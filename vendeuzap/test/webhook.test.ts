import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { type DB, openDb } from '../src/db.js';
import { reconcileWebhooks } from '../src/webhook-sync.js';

let db: DB;
let app: FastifyInstance;
const realFetch = globalThis.fetch;
const evoCalls: string[] = [];
let hookOf: Record<string, unknown> = {};
let state = 'open';
let logoutDead = false;

/** Evolution de mentira: guarda o webhook de cada instância e registra as chamadas. */
function fakeEvolution() {
  config.evolution.url = 'http://evolution.test';
  config.evolution.apiKey = 'k';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith('http://evolution.test')) return realFetch(input, init);
    const path = url.replace('http://evolution.test', '');
    evoCalls.push(`${init?.method ?? 'GET'} ${path}`);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (path.startsWith('/instance/connectionState/')) return json({ instance: { state } });
    if (path.startsWith('/instance/logout/') && logoutDead) return json({ status: 500, error: 'Internal Server Error', response: { message: ['Error: Connection Closed'] } }, 500);
    if (path.startsWith('/instance/delete/')) return json({ status: 'SUCCESS' });
    if (path.startsWith('/instance/create')) return json({ qrcode: { base64: 'data:image/png;base64,AAAA' } });
    if (path.startsWith('/webhook/find/')) return json(hookOf[path.split('/').pop()!] ?? {}, 200);
    if (path.startsWith('/webhook/set/')) {
      const b = JSON.parse(String(init?.body)).webhook;
      hookOf[path.split('/').pop()!] = { url: b.url, enabled: b.enabled, events: b.events };
      return json({ ok: true });
    }
    return json({}, 404);
  }) as typeof fetch;
}

const addClient = (slug: string, token: string, lastWebhook: number | null = null) =>
  Number(db.prepare(`INSERT INTO clients (name, slug, whatsapp_number, evolution_instance, webhook_token, report_token, api_token, last_webhook_at)
                     VALUES (?, ?, '5511900000000', ?, ?, ?, ?, ?)`).run(slug, slug, slug, token, `r-${slug}`, `a-${slug}`, lastWebhook).lastInsertRowid);

before(async () => {
  db = openDb(':memory:');
  app = await buildApp(db);
  config.baseUrl = 'https://vz.test';
  fakeEvolution();
});
beforeEach(() => { db.prepare('DELETE FROM clients').run(); state = 'open'; hookOf = {}; });
afterEach(() => { evoCalls.length = 0; });

test('Webhook por eventos da Evolution (…/messages-upsert) também é aceito', async () => {
  const id = addClient('marcela', 'tok-marcela');
  const url = '/webhooks/evolution/tok-marcela/messages-upsert';
  const r = await app.inject({ method: 'POST', url, payload: { event: 'messages.upsert', instance: 'marcela', data: {} } });
  assert.equal(r.statusCode, 200, r.body);
  assert.ok((db.prepare('SELECT last_webhook_at v FROM clients WHERE id = ?').get(id) as { v: number }).v, 'marca como conectado');
  assert.equal((await app.inject({ method: 'POST', url: '/webhooks/evolution/token-errado/messages-upsert', payload: {} })).statusCode, 404);
});

test('liga sozinho o WhatsApp conectado que está sem webhook', async () => {
  addClient('sem-hook', 'tok-a');
  hookOf = {};
  assert.equal(await reconcileWebhooks(db, () => {}), 1);
  assert.deepEqual(hookOf['sem-hook'], { url: 'https://vz.test/webhooks/evolution/tok-a', enabled: true, events: ['MESSAGES_UPSERT', 'SEND_MESSAGE', 'LABELS_EDIT', 'LABELS_ASSOCIATION'] });
});

test('corrige o webhook do Vendeuzap quando faltam os eventos de mensagem', async () => {
  addClient('sem-eventos', 'tok-b');
  hookOf = { 'sem-eventos': { url: 'https://vz.test/webhooks/evolution/tok-b', enabled: true, events: ['CONNECTION_UPDATE'] } };
  assert.equal(await reconcileWebhooks(db, () => {}), 1);
  assert.ok((hookOf['sem-eventos'] as { events: string[] }).events.includes('MESSAGES_UPSERT'));
});

test('nunca troca o webhook de outra ferramenta nem mexe no que já funciona', async () => {
  addClient('outra-ferramenta', 'tok-c');
  addClient('ja-ok', 'tok-d');
  addClient('ja-recebeu', 'tok-e', 1700000000);
  addClient('sem-webhook', 'tok-f');
  hookOf = {
    'outra-ferramenta': { url: 'https://crm.exemplo/hook', enabled: true, events: ['MESSAGES_UPSERT'] },
    'ja-ok': { url: 'https://vz.test/webhooks/evolution/tok-d', enabled: true, events: ['MESSAGES_UPSERT'] },
  };
  const before = JSON.stringify(hookOf);
  state = 'open';
  const fixed = await reconcileWebhooks(db, () => {});
  assert.equal(fixed, 1, 'só quem estava sem webhook é ligado');
  assert.ok(hookOf['sem-webhook']);
  assert.equal(JSON.stringify({ a: hookOf['outra-ferramenta'], b: hookOf['ja-ok'] }), JSON.stringify({ a: JSON.parse(before)['outra-ferramenta'], b: JSON.parse(before)['ja-ok'] }));
  assert.ok(!evoCalls.some((c) => c.includes('ja-recebeu')), 'quem já recebeu mensagens nem é consultado');
});

test('instância inexistente na Evolution é ignorada, e erro de uma não derruba as outras', async () => {
  addClient('fantasma', 'tok-g');
  addClient('normal', 'tok-h');
  hookOf = {};
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes('/connectionState/fantasma')) return new Response('{}', { status: 404 });
    if (String(input).includes('/webhook/find/normal') && !init?.method) return new Response('boom', { status: 500 });
    return orig(input, init);
  }) as typeof fetch;
  const logs: string[] = [];
  assert.equal(await reconcileWebhooks(db, (m) => logs.push(m)), 0);
  assert.ok(logs.some((l) => l.includes('normal')), 'erro registrado no log');
  globalThis.fetch = orig;
});

const admin = { authorization: `Basic ${Buffer.from(`${config.admin.user}:${config.admin.password}`).toString('base64')}` };

test('conexão travada: "Desconectar" falha com Connection Closed e o painel recria a instância sozinho', async () => {
  const id = addClient('travada', 'tok-t');
  logoutDead = true;
  const r = await app.inject({ method: 'POST', url: `/admin/clients/${id}/whatsapp/logout`, headers: admin });
  logoutDead = false;
  assert.equal(r.statusCode, 303);
  assert.match(decodeURIComponent(r.headers.location as string), /recriamos a instância/);
  const calls = evoCalls.join('\n');
  assert.match(calls, /DELETE \/instance\/delete\/travada/);
  assert.match(calls, /POST \/instance\/create/);
  assert.match(calls, /POST \/webhook\/set\/travada/, 'webhook religado');
});

test('"Reconectar do zero" recria a instância e liga o webhook', async () => {
  const id = addClient('reset', 'tok-r');
  const r = await app.inject({ method: 'POST', url: `/admin/clients/${id}/whatsapp/reset`, headers: admin });
  assert.equal(r.statusCode, 303);
  assert.match(decodeURIComponent(r.headers.location as string), /Conexão recriada/);
  assert.match(evoCalls.join('\n'), /DELETE \/instance\/delete\/reset[\s\S]*POST \/instance\/create[\s\S]*POST \/webhook\/set\/reset/);
});
