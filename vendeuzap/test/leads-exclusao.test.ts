import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { createLoginToken } from '../src/auth.js';
import { config } from '../src/config.js';
import { type DB, now, openDb } from '../src/db.js';
import type { EvolutionEvent } from '../src/integrations/evolution.js';
import { clientStats } from '../src/stats.js';
import { handleEvolutionEvent } from '../src/tracking.js';
import type { Client } from '../src/types.js';

let db: DB;
let app: FastifyInstance;
const realFetch = globalThis.fetch;
const evoCalls: string[] = [];
let deleteStatus = 200;
const admin = { authorization: `Basic ${Buffer.from(`${config.admin.user}:${config.admin.password}`).toString('base64')}` };
const form = { 'content-type': 'application/x-www-form-urlencoded' };
const DAY = 86400;

const msg = (phone: string, ts: number, over: Partial<Extract<EvolutionEvent, { type: 'message' }>> = {}): EvolutionEvent => ({
  type: 'message', instance: 'loja', fromMe: false, phone, jid: `${phone}@s.whatsapp.net`, lid: null, pushName: 'Maria',
  messageId: `${phone}-${ts}`, timestamp: ts, text: 'oi, quero saber o preço', ad: null, ...over,
});

const addClient = (slug: string, name = `Loja ${slug}`): Client => {
  const id = Number(db.prepare(`INSERT INTO clients (name, slug, whatsapp_number, evolution_instance, webhook_token, report_token, api_token)
    VALUES (?, ?, '5511900000000', ?, ?, ?, ?)`).run(name, slug, slug, `w-${slug}`, `r-${slug}`, `a-${slug}`).lastInsertRowid);
  return db.prepare('SELECT * FROM clients WHERE id = ?').get(id) as Client;
};
const count = (table: string, clientId: number) => (db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE client_id = ?`).get(clientId) as { n: number }).n;

before(async () => {
  db = openDb(':memory:');
  app = await buildApp(db);
  config.evolution.url = 'http://evolution.test';
  config.evolution.apiKey = 'k';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith('http://evolution.test')) return realFetch(input, init);
    evoCalls.push(`${init?.method ?? 'GET'} ${url.replace('http://evolution.test', '')}`);
    return deleteStatus === 200 ? new Response('{"status":"SUCCESS"}') : new Response('{"error":"boom"}', { status: deleteStatus });
  }) as typeof fetch;
});
beforeEach(() => { evoCalls.length = 0; deleteStatus = 200; });
afterEach(() => undefined);

test('leads: a mesma pessoa falando várias vezes é UM lead, contado na data do 1º contato', () => {
  const c = addClient('contagem');
  const t = now();
  // Maria fala 3 vezes na mesma semana; João fala 1 vez hoje
  assert.match(handleEvolutionEvent(db, c, msg('5511911110001', t - 6 * DAY)).action, /lead criado/);
  assert.equal(handleEvolutionEvent(db, c, msg('5511911110001', t - 3 * DAY)).action, 'mensagem registrada');
  assert.equal(handleEvolutionEvent(db, c, msg('5511911110001', t - 60)).action, 'mensagem registrada');
  handleEvolutionEvent(db, c, msg('5511911110002', t - 120, { pushName: 'João' }));

  const s7 = clientStats(db, c.id, 7);
  assert.equal(s7.leads, 2, 'duas pessoas, não 4 conversas');
  const maria = db.prepare(`SELECT messages_in, first_message_at FROM contacts WHERE phone = '5511911110001'`).get() as { messages_in: number; first_message_at: number };
  assert.equal(maria.messages_in, 3, 'as mensagens são contadas à parte');
  assert.equal(maria.first_message_at, t - 6 * DAY);
  assert.equal(count('contacts', c.id), 2);
  // O evento de Lead para Meta/GA4 sai uma vez por pessoa
  const leadEvents = db.prepare(`SELECT COUNT(DISTINCT event_id) n FROM events WHERE client_id = ? AND kind = 'lead'`).get(c.id) as { n: number };
  assert.ok(leadEvents.n <= 2);
});

test('leads: quem já era lead e volta a falar não entra como novo no período seguinte', () => {
  const c = addClient('retorno');
  const t = now();
  handleEvolutionEvent(db, c, msg('5511922220001', t - 40 * DAY)); // 1º contato há 40 dias
  handleEvolutionEvent(db, c, msg('5511922220001', t - 60)); // volta hoje
  assert.equal(clientStats(db, c.id, 7).leads, 0, 'não é lead novo desta semana');
  assert.equal(clientStats(db, c.id, 30).leads, 0);
  assert.equal(clientStats(db, c.id, 90).leads, 1, 'conta uma vez, no período do 1º contato');
});

test('o painel fala em leads, e não em conversas', async () => {
  const c = addClient('rotulos');
  handleEvolutionEvent(db, c, msg('5511933330001', now() - 60));
  const home = await app.inject({ method: 'GET', url: `/admin/clients/${c.id}`, headers: admin });
  assert.match(home.body, /Leads novos/);
  assert.match(home.body, />Leads</, 'aba Leads');
  assert.ok(!/Conversas novas/.test(home.body));
  const list = await app.inject({ method: 'GET', url: `/admin/clients/${c.id}/contacts`, headers: admin });
  assert.match(list.body, /<b>1<\/b> lead ·/);
  assert.match(list.body, />Novos</);
  assert.match(list.body, /Novo<\/span>/);
  const rep = await app.inject({ method: 'GET', url: '/report/r-rotulos/leads' });
  assert.equal(rep.statusCode, 200);
  assert.match(rep.body, /Leads do WhatsApp/);
  // links antigos do relatório continuam funcionando
  const old = await app.inject({ method: 'GET', url: '/report/r-rotulos/conversas?periodo=7' });
  assert.equal(old.statusCode, 301);
  assert.equal(old.headers.location, '/report/r-rotulos/leads?periodo=7');
});

test('exclusão: pede o nome, apaga o cliente e tudo o que depende dele, sem mexer nos outros', async () => {
  const c = addClient('apagar', 'Clínica Sorriso');
  const other = addClient('fica', 'Outra Loja');
  for (const cl of [c, other]) {
    handleEvolutionEvent(db, cl, msg('5511944440001', now() - 100));
    db.prepare(`INSERT INTO tracking_links (client_id, slug, name) VALUES (?, ?, 'Bio')`).run(cl.id, `bio-${cl.id}`);
  }
  const contact = db.prepare('SELECT id FROM contacts WHERE client_id = ?').get(c.id) as { id: number };
  db.prepare(`INSERT INTO sales (client_id, contact_id, value, currency, detected_by) VALUES (?, ?, 100, 'BRL', 'manual')`).run(c.id, contact.id);
  assert.ok(count('contacts', c.id) && count('sales', c.id) && count('tracking_links', c.id));

  const page = await app.inject({ method: 'GET', url: `/admin/clients/${c.id}/edit`, headers: admin });
  assert.match(page.body, /Excluir cliente/);
  assert.match(page.body, /<b>1 lead<\/b>, <b>1 venda<\/b>/);

  // nome errado: nada acontece
  const wrong = await app.inject({ method: 'POST', url: `/admin/clients/${c.id}/delete`, headers: { ...admin, ...form }, payload: 'confirm=Outro+Nome' });
  assert.equal(wrong.statusCode, 303);
  assert.match(decodeURIComponent(String(wrong.headers.location)), /não confere/);
  assert.ok(db.prepare('SELECT 1 FROM clients WHERE id = ?').get(c.id));
  // sem confirmação nenhuma
  await app.inject({ method: 'POST', url: `/admin/clients/${c.id}/delete`, headers: { ...admin, ...form }, payload: '' });
  assert.ok(db.prepare('SELECT 1 FROM clients WHERE id = ?').get(c.id));

  // nome certo (maiúsculas e espaços não importam)
  const ok = await app.inject({ method: 'POST', url: `/admin/clients/${c.id}/delete`, headers: { ...admin, ...form }, payload: 'confirm=++cl%C3%ADnica++SORRISO' });
  assert.equal(ok.statusCode, 303);
  assert.match(decodeURIComponent(String(ok.headers.location)), /^\/admin\?msg=Cliente "Clínica Sorriso" excluído\./);
  assert.equal(db.prepare('SELECT 1 FROM clients WHERE id = ?').get(c.id), undefined);
  for (const t of ['contacts', 'sales', 'tracking_links', 'events', 'clicks', 'labels']) assert.equal(count(t, c.id), 0, t);
  assert.ok(db.prepare('SELECT 1 FROM clients WHERE id = ?').get(other.id), 'outro cliente intacto');
  assert.equal(count('contacts', other.id), 1);
  assert.equal(count('tracking_links', other.id), 1);
  assert.equal(evoCalls.length, 0, 'sem a opção marcada, a Evolution não é tocada');
  assert.equal((await app.inject({ method: 'GET', url: '/report/r-apagar/leads' })).statusCode, 404, 'o relatório some junto');
});

test('exclusão com a instância da Evolution: apaga junto, e se falhar não exclui nada', async () => {
  const a = addClient('com-instancia', 'Cliente A');
  deleteStatus = 500;
  const fail = await app.inject({ method: 'POST', url: `/admin/clients/${a.id}/delete`, headers: { ...admin, ...form }, payload: 'confirm=Cliente+A&delete_instance=1' });
  assert.match(decodeURIComponent(String(fail.headers.location)), /Nada foi excluído/);
  assert.ok(db.prepare('SELECT 1 FROM clients WHERE id = ?').get(a.id));

  deleteStatus = 200;
  evoCalls.length = 0;
  const ok = await app.inject({ method: 'POST', url: `/admin/clients/${a.id}/delete`, headers: { ...admin, ...form }, payload: 'confirm=Cliente+A&delete_instance=1' });
  assert.match(decodeURIComponent(String(ok.headers.location)), /instância apagada/);
  assert.deepEqual(evoCalls, ['DELETE /instance/delete/com-instancia']);
  assert.equal(db.prepare('SELECT 1 FROM clients WHERE id = ?').get(a.id), undefined);

  // instância que já não existe na Evolution (404) não impede a exclusão
  const b = addClient('sem-instancia', 'Cliente B');
  deleteStatus = 404;
  const gone = await app.inject({ method: 'POST', url: `/admin/clients/${b.id}/delete`, headers: { ...admin, ...form }, payload: 'confirm=Cliente+B&delete_instance=1' });
  assert.match(decodeURIComponent(String(gone.headers.location)), /excluído/);
  assert.equal(db.prepare('SELECT 1 FROM clients WHERE id = ?').get(b.id), undefined);
});

test('exclusão: cliente logado (autoatendimento) não vê o botão nem consegue excluir', async () => {
  const accId = Number(db.prepare(`INSERT INTO accounts (plan, cycle, numbers_allowed, status, stripe_subscription_id) VALUES ('essencial','mensal',1,'active','sub_x')`).run().lastInsertRowid);
  const userId = Number(db.prepare(`INSERT INTO users (email, account_id) VALUES ('cliente@loja.com', ?)`).run(accId).lastInsertRowid);
  const mine = addClient('minha', 'Minha Loja');
  db.prepare('UPDATE clients SET account_id = ? WHERE id = ?').run(accId, mine.id);
  const login = await app.inject({ method: 'GET', url: `/entrar/${createLoginToken(db, userId, 3600)}` });
  const cookie = String(login.headers['set-cookie']).split(';')[0];

  const edit = await app.inject({ method: 'GET', url: `/admin/clients/${mine.id}/edit`, headers: { cookie } });
  assert.equal(edit.statusCode, 200);
  assert.ok(!edit.body.includes('Excluir cliente'));
  const del = await app.inject({ method: 'POST', url: `/admin/clients/${mine.id}/delete`, headers: { cookie, ...form }, payload: 'confirm=Minha+Loja' });
  assert.equal(del.statusCode, 404);
  assert.ok(db.prepare('SELECT 1 FROM clients WHERE id = ?').get(mine.id));
});

test('exclusão: avisa quando o cliente tem assinatura ativa (não cancela a cobrança)', async () => {
  const accId = Number(db.prepare(`INSERT INTO accounts (plan, cycle, numbers_allowed, status, stripe_subscription_id) VALUES ('profissional','mensal',3,'active','sub_y')`).run().lastInsertRowid);
  const c = addClient('assinante', 'Assinante');
  db.prepare('UPDATE clients SET account_id = ? WHERE id = ?').run(accId, c.id);
  const page = await app.inject({ method: 'GET', url: `/admin/clients/${c.id}/edit`, headers: admin });
  assert.match(page.body, /não cancela a cobrança/);
});
