import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { type DB, openDb } from '../src/db.js';
import { entryRange, parseContactFilters, startOfDay, todayIn } from '../src/views/contacts.js';

let db: DB;
let app: FastifyInstance;
const auth = { authorization: `Basic ${Buffer.from(`${config.admin.user}:${config.admin.password}`).toString('base64')}` };
const DAY = 86400;
const nowS = () => Math.floor(Date.now() / 1000);
let clientId = 0;

/** Ordem em que os nomes aparecem no HTML da lista. */
const order = (body: string, names: string[]) =>
  names.map((n) => [n, body.indexOf(`<b>${n}</b>`)] as const).filter(([, i]) => i >= 0).sort((a, b) => a[1] - b[1]).map(([n]) => n);

before(async () => {
  db = openDb(':memory:');
  app = await buildApp(db);
  clientId = Number(
    db.prepare(`INSERT INTO clients (name, slug, whatsapp_number, evolution_instance, webhook_token, report_token, api_token)
                VALUES ('Ótica Visão', 'otica', '5511900000000', 'otica', 'wh', 'rep-conv', 'api')`).run().lastInsertRowid,
  );
  const add = (name: string, phone: string, firstAgoS: number, lastAgoS: number, source = 'organic') =>
    db.prepare(`INSERT INTO contacts (client_id, phone, push_name, source, messages_in, first_message_at, last_message_at)
                VALUES (?, ?, ?, ?, 3, ?, ?)`).run(clientId, phone, name, source, nowS() - firstAgoS, nowS() - lastAgoS);
  // Sábado (6 dias atrás) e a pessoa que falou por último: a ordem NÃO pode seguir a última mensagem
  add('Sabado', '5511911110001', 6 * DAY, 60, 'ctwa');
  add('Segunda', '5511911110002', 3 * DAY, 3 * DAY - 60, 'link');
  add('Terca A', '5511911110003', 100 * 60, 90 * 60, 'ctwa');
  add('Terca B', '5511911110004', 40 * 60, 30 * 60, 'tag');
  add('Antiga', '5511911110005', 40 * DAY, 40 * DAY - 60);
});

test('ordem padrão: pela primeira mensagem, do mais novo para o mais antigo', async () => {
  const r = await app.inject({ method: 'GET', url: `/admin/clients/${clientId}/contacts`, headers: auth });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(order(r.body, ['Sabado', 'Segunda', 'Terca A', 'Terca B', 'Antiga']), ['Terca B', 'Terca A', 'Segunda', 'Sabado', 'Antiga']);
  // Inverter coloca os mais antigos primeiro
  const inv = await app.inject({ method: 'GET', url: `/admin/clients/${clientId}/contacts?ordem=old`, headers: auth });
  assert.deepEqual(order(inv.body, ['Sabado', 'Segunda', 'Terca A', 'Terca B', 'Antiga']), ['Antiga', 'Sabado', 'Segunda', 'Terca A', 'Terca B']);
});

test('filtros de entrada: hoje, 7, 14, 30 dias e personalizado', async () => {
  const names = ['Sabado', 'Segunda', 'Terca A', 'Terca B', 'Antiga'];
  const get = async (qs: string) => order((await app.inject({ method: 'GET', url: `/admin/clients/${clientId}/contacts?${qs}`, headers: auth })).body, names);
  assert.deepEqual(await get('periodo=7'), ['Terca B', 'Terca A', 'Segunda', 'Sabado']);
  assert.deepEqual(await get('periodo=30'), ['Terca B', 'Terca A', 'Segunda', 'Sabado']);
  assert.deepEqual(await get('periodo=3'), ['Terca B', 'Terca A', 'Segunda', 'Sabado', 'Antiga'], 'período inválido vira "todo o período"');
  assert.deepEqual(await get('periodo=14'), ['Terca B', 'Terca A', 'Segunda', 'Sabado']);
  // Hoje: quem entrou depois da meia-noite no fuso do painel (os de 40 e 100 min atrás, se já passou da meia-noite)
  const hoje = await get('periodo=today');
  const meia = startOfDay(todayIn());
  const esperado = [['Terca B', 40 * 60], ['Terca A', 100 * 60]].filter(([, a]) => nowS() - (a as number) >= meia).map(([n]) => n);
  assert.deepEqual(hoje, esperado);
  // Personalizado: só o dia de 3 dias atrás (data no fuso do painel)
  const d = todayIn(config.timezone, Date.now() - 3 * DAY * 1000);
  assert.deepEqual(await get(`from=${d}&to=${d}`), ['Segunda'], 'datas sem período contam como personalizado; o dia final entra inteiro');
  // Combina com origem
  assert.deepEqual(await get('periodo=7&source=ctwa'), ['Terca A', 'Sabado']);
});

test('datas: início do dia no fuso do painel e intervalo personalizado inclusivo', () => {
  // São Paulo é UTC-3 o ano todo
  assert.equal(startOfDay('2026-03-10', 'America/Sao_Paulo'), Date.UTC(2026, 2, 10, 3) / 1000);
  assert.equal(startOfDay('2026-03-10', 'UTC'), Date.UTC(2026, 2, 10) / 1000);
  const f = parseContactFilters({ from: '2026-03-12', to: '2026-03-10' });
  assert.equal(f.period, 'custom');
  assert.deepEqual([f.from, f.to], ['2026-03-10', '2026-03-12'], 'datas invertidas são corrigidas');
  const r = entryRange(f);
  assert.equal(r.until! - r.since!, 3 * DAY, '10, 11 e 12 inclusive');
  assert.equal(parseContactFilters({ from: 'lixo', status: 'x', ordem: 'y', pagina: '-5' }).page, 1);
});

test('"Personalizado" sem datas mostra os campos de data e não filtra nada ainda', async () => {
  const r = await app.inject({ method: 'GET', url: '/report/rep-conv/conversas?periodo=custom' });
  assert.match(r.body, /name="from"/);
  assert.match(r.body, /name="to"/);
  assert.deepEqual(order(r.body, ['Sabado', 'Segunda', 'Terca A', 'Terca B', 'Antiga']).length, 5);
  assert.ok(!(await app.inject({ method: 'GET', url: '/report/rep-conv/conversas?periodo=7' })).body.includes('name="from"'));
});

test('relatório do cliente: conversas com nome, telefone, origem e última mensagem, só leitura', async () => {
  const r = await app.inject({ method: 'GET', url: '/report/rep-conv/conversas' });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(order(r.body, ['Sabado', 'Segunda', 'Terca A', 'Terca B']), ['Terca B', 'Terca A', 'Segunda', 'Sabado']);
  assert.match(r.body, /\(11\) 91111-0004/, 'telefone completo');
  assert.match(r.body, /Entrou em/);
  assert.match(r.body, /Última mensagem/);
  assert.match(r.body, /Anúncio no WhatsApp/);
  assert.ok(!/\/admin\/contacts\//.test(r.body), 'sem botões de editar');
  const f = await app.inject({ method: 'GET', url: '/report/rep-conv/conversas?periodo=7&source=tag' });
  assert.deepEqual(order(f.body, ['Sabado', 'Segunda', 'Terca A', 'Terca B']), ['Terca B']);
  assert.equal((await app.inject({ method: 'GET', url: '/report/token-errado/conversas' })).statusCode, 404);
  const resumo = await app.inject({ method: 'GET', url: '/report/rep-conv' });
  assert.match(resumo.body, /href="\/report\/rep-conv\/conversas"/);
  // Link do relatório de um cliente não mostra contatos de outro
  db.prepare(`INSERT INTO clients (name, slug, whatsapp_number, evolution_instance, webhook_token, report_token, api_token)
              VALUES ('Outro', 'outro', '5511900000001', 'outro', 'wh2', 'rep-outro', 'api2')`).run();
  assert.ok(!(await app.inject({ method: 'GET', url: '/report/rep-outro/conversas' })).body.includes('Terca B'));
});

test('paginação: 50 por página', async () => {
  const ins = db.prepare(`INSERT INTO contacts (client_id, phone, push_name, messages_in, first_message_at, last_message_at) VALUES (?, ?, ?, 1, ?, ?)`);
  for (let i = 0; i < 60; i++) ins.run(clientId, `551192000${String(i).padStart(4, '0')}`, `Em massa ${i}`, nowS() - 365 * DAY - i, nowS());
  const p1 = await app.inject({ method: 'GET', url: '/report/rep-conv/conversas', headers: {} });
  assert.match(p1.body, /Página 1 de 2/);
  const p2 = await app.inject({ method: 'GET', url: '/report/rep-conv/conversas?pagina=2' });
  assert.match(p2.body, /Página 2 de 2/);
  assert.match(p2.body, /← Anterior/);
});
