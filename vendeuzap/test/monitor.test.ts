import assert from 'node:assert/strict';
import { before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { type DB, openDb } from '../src/db.js';
import { outbox } from '../src/email.js';
import { checkConnections, confirmedAlerts, silenceLimitHours } from '../src/monitor.js';

let db: DB;
let app: FastifyInstance;
const realFetch = globalThis.fetch;
const states: Record<string, string> = {};
let evolutionDown = false;
const HOUR = 3600;
const NOW = 1_800_000_000;
const admin = { authorization: `Basic ${Buffer.from(`${config.admin.user}:${config.admin.password}`).toString('base64')}` };

before(async () => {
  db = openDb(':memory:');
  app = await buildApp(db);
  config.baseUrl = 'https://vz.test';
  config.email.notify = 'agencia@exemplo.com';
  config.email.resendApiKey = '';
  config.evolution.url = 'http://evolution.test';
  config.evolution.apiKey = 'k';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith('http://evolution.test')) return realFetch(input, init);
    if (evolutionDown) throw new Error('fetch failed');
    const inst = url.split('/').pop()!;
    if (url.includes('/instance/connectionState/')) {
      return states[inst] === 'missing' ? new Response('{}', { status: 404 }) : new Response(JSON.stringify({ instance: { state: states[inst] ?? 'open' } }));
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
});

beforeEach(() => {
  db.prepare('DELETE FROM clients').run();
  for (const k of Object.keys(states)) delete states[k];
  evolutionDown = false;
  outbox.length = 0;
});

/** Cliente com `contacts` contatos ativos na última semana e última mensagem do webhook há `silentH` horas. */
function addClient(slug: string, opts: { contacts: number; silentH: number | null }): number {
  const id = Number(db.prepare(`INSERT INTO clients (name, slug, whatsapp_number, evolution_instance, webhook_token, report_token, api_token, last_webhook_at)
    VALUES (?, ?, '5511900000000', ?, ?, ?, ?, ?)`).run(`Cliente ${slug}`, slug, slug, `w-${slug}`, `r-${slug}`, `a-${slug}`, opts.silentH === null ? null : NOW - opts.silentH * HOUR).lastInsertRowid);
  for (let i = 0; i < opts.contacts; i++) {
    db.prepare(`INSERT INTO contacts (client_id, phone, messages_in, last_message_at) VALUES (?, ?, 1, ?)`).run(id, `55119${slug.length}${String(i).padStart(7, '0')}`, NOW - 3600);
  }
  return id;
}

test('limite de silêncio depende do movimento do cliente', () => {
  const movimentado = addClient('movimentado', { contacts: 12, silentH: 0 });
  const medio = addClient('medio', { contacts: 4, silentH: 0 });
  const parado = addClient('parado', { contacts: 1, silentH: 0 });
  assert.equal(silenceLimitHours(db, movimentado, NOW), 14);
  assert.equal(silenceLimitHours(db, medio, NOW), 36);
  assert.equal(silenceLimitHours(db, parado, NOW), null);
});

test('conectado mas mudo: avisa na 2ª verificação, uma vez só, e avisa quando volta', async () => {
  const id = addClient('marcela', { contacts: 20, silentH: 28 });
  const logs: string[] = [];
  let r = await checkConnections(db, (m) => logs.push(m), NOW);
  assert.equal(r.confirmed, 0, '1ª verificação só anota');
  assert.equal(outbox.length, 0);
  assert.equal(confirmedAlerts(db).size, 0, 'o painel só mostra alerta confirmado');

  r = await checkConnections(db, (m) => logs.push(m), NOW + 600);
  assert.equal(r.confirmed, 1);
  assert.equal(outbox.length, 1);
  assert.match(outbox[0].subject, /sem mensagens: Cliente marcela/);
  assert.match(outbox[0].text, /há 28 h/);
  assert.match(outbox[0].text, /\/admin\/clients\/\d+\/setup/);
  assert.equal(confirmedAlerts(db).get(id)?.kind, 'silent');

  await checkConnections(db, () => {}, NOW + 1200);
  await checkConnections(db, () => {}, NOW + 1800);
  assert.equal(outbox.length, 1, 'sem e-mails repetidos enquanto o problema durar');

  // Chegou mensagem: volta ao normal
  db.prepare('UPDATE clients SET last_webhook_at = ? WHERE id = ?').run(NOW + 1900, id);
  r = await checkConnections(db, () => {}, NOW + 2400);
  assert.equal(r.resolved, 1);
  assert.equal(outbox.length, 2);
  assert.match(outbox[1].subject, /voltou ao normal/);
  assert.equal(confirmedAlerts(db).size, 0);
});

test('desconectado (401, QR vencido) é detectado; instalação em andamento não alerta', async () => {
  addClient('caiu', { contacts: 5, silentH: 2 });
  addClient('instalando', { contacts: 0, silentH: null }); // nunca recebeu mensagem
  addClient('sumiu', { contacts: 5, silentH: 1 });
  states.caiu = 'close';
  states.instalando = 'connecting';
  states.sumiu = 'missing';
  await checkConnections(db, () => {}, NOW);
  const r = await checkConnections(db, () => {}, NOW + 600);
  assert.equal(r.confirmed, 2);
  const kinds = [...confirmedAlerts(db).values()].map((a) => a.kind);
  assert.deepEqual(kinds, ['disconnected', 'disconnected']);
  assert.ok(outbox.every((e) => /desconectado/.test(e.subject)));
  assert.ok(!outbox.some((e) => /instalando/.test(e.subject)));
});

test('sem alarme falso: conexão normal, pouco movimento, ou Evolution fora do ar', async () => {
  addClient('normal', { contacts: 20, silentH: 1 });
  addClient('devagar', { contacts: 1, silentH: 80 });
  await checkConnections(db, () => {}, NOW);
  await checkConnections(db, () => {}, NOW + 600);
  assert.equal(confirmedAlerts(db).size, 0);
  assert.equal(outbox.length, 0);

  addClient('muda', { contacts: 20, silentH: 30 });
  evolutionDown = true;
  const logs: string[] = [];
  await checkConnections(db, (m) => logs.push(m), NOW);
  await checkConnections(db, (m) => logs.push(m), NOW + 600);
  assert.equal(confirmedAlerts(db).size, 0, 'se a Evolution não responde, não dá para afirmar nada');
  assert.ok(logs.some((l) => l.includes('não foi possível verificar')));
});

test('o painel mostra a faixa de alerta e o selo vermelho', async () => {
  const id = addClient('marcela2', { contacts: 20, silentH: 28 });
  await checkConnections(db, () => {}, NOW);
  await checkConnections(db, () => {}, NOW + 600);
  const lista = await app.inject({ method: 'GET', url: '/admin', headers: admin });
  assert.match(lista.body, /Sem receber mensagens/);
  const page = await app.inject({ method: 'GET', url: `/admin/clients/${id}`, headers: admin });
  assert.match(page.body, /Conectado, mas sem receber mensagens/);
  assert.match(page.body, /Ver o que fazer/);
});
