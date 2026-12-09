import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { createConnectToken, verifyConnectToken } from '../src/auth.js';
import { config } from '../src/config.js';
import { type DB, openDb } from '../src/db.js';

let db: DB;
let app: FastifyInstance;
const realFetch = globalThis.fetch;
const calls: string[] = [];
let state = 'missing';
const admin = { authorization: `Basic ${Buffer.from(`${config.admin.user}:${config.admin.password}`).toString('base64')}` };

before(async () => {
  db = openDb(':memory:');
  app = await buildApp(db);
  config.baseUrl = 'https://vz.test';
  config.evolution.url = 'http://evolution.test';
  config.evolution.apiKey = 'k';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith('http://evolution.test')) return realFetch(input, init);
    const path = url.replace('http://evolution.test', '');
    calls.push(`${init?.method ?? 'GET'} ${path}`);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (path.startsWith('/instance/connectionState/')) return state === 'missing' ? json({}, 404) : json({ instance: { state } });
    if (path.startsWith('/instance/connect/')) return json({ base64: 'data:image/png;base64,QRQR', pairingCode: 'ABCD1234' });
    if (path.startsWith('/instance/create')) { state = 'connecting'; return json({ qrcode: { base64: 'data:image/png;base64,QRQR' } }); }
    if (path.startsWith('/webhook/set/')) return json({ ok: true });
    if (path.startsWith('/webhook/find/')) return json({ url: null, enabled: false });
    return json({}, 404);
  }) as typeof fetch;
  db.prepare(`INSERT INTO clients (name, slug, whatsapp_number, evolution_instance, webhook_token, report_token, api_token)
              VALUES ('Dra Marcela', 'marcela', '558387984983', 'marcela', 'tok-m', 'r1', 'a1')`).run();
  db.prepare(`INSERT INTO clients (name, slug, whatsapp_number, evolution_instance, webhook_token, report_token, api_token)
              VALUES ('Outro', 'outro', '5511900000001', 'outro', 'tok-o', 'r2', 'a2')`).run();
});
beforeEach(() => { calls.length = 0; });
afterEach(() => { state = 'missing'; });

test('link de conexão: assinado, expira e só vale para o cliente dele', () => {
  const t = createConnectToken(1);
  assert.equal(verifyConnectToken(t), 1);
  const [id, exp, sig] = t.split('.');
  assert.equal(verifyConnectToken(`2.${exp}.${sig}`), null, 'trocar o cliente invalida a assinatura');
  assert.equal(verifyConnectToken(`${id}.${Number(exp) + 99999}.${sig}`), null, 'estender a validade invalida a assinatura');
  assert.equal(verifyConnectToken(createConnectToken(1, -1)), null, 'expirado');
  assert.equal(verifyConnectToken('lixo'), null);
});

test('página pública: sem instância oferece gerar o QR Code, e criar liga o webhook', async () => {
  const t = createConnectToken(1);
  const page = await app.inject({ method: 'GET', url: `/conectar/${t}` });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Gerar QR Code/);
  assert.match(page.body, /Dra Marcela/);
  const criar = await app.inject({ method: 'POST', url: `/conectar/${t}/criar` });
  assert.equal(criar.statusCode, 303);
  assert.equal(criar.headers.location, `/conectar/${t}`);
  assert.match(calls.join('\n'), /POST \/instance\/create[\s\S]*POST \/webhook\/set\/marcela/);
});

test('página pública: aguardando leitura mostra o QR Code e o código de pareamento', async () => {
  state = 'connecting';
  const t = createConnectToken(1);
  const page = await app.inject({ method: 'GET', url: `/conectar/${t}` });
  assert.match(page.body, new RegExp(`data-qr="/conectar/${t.replace(/\./g, '\\.')}/status"`));
  assert.match(page.body, /<details class="more" open>/, 'código de pareamento já aberto (cliente no celular)');
  assert.match(page.body, /no próprio celular/);
  const st = await app.inject({ method: 'GET', url: `/conectar/${t}/status` });
  assert.equal(st.json().base64, 'data:image/png;base64,QRQR');
  assert.equal(st.json().pairingCode, 'ABCD1234');
  const pair = await app.inject({ method: 'POST', url: `/conectar/${t}/pair`, payload: 'number=(83) 98798-4983', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(pair.statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/conectar/${t}/pair`, payload: 'number=123', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).json().state, 'error');
});

test('página pública: já conectado mostra a confirmação', async () => {
  state = 'open';
  const page = await app.inject({ method: 'GET', url: `/conectar/${createConnectToken(1)}` });
  assert.match(page.body, /WhatsApp conectado/);
  assert.ok(!/data-qr/.test(page.body));
});

test('link inválido ou expirado não abre nada nem consulta a Evolution', async () => {
  for (const url of ['/conectar/abc', `/conectar/${createConnectToken(1, -1)}`, `/conectar/${createConnectToken(1)}x`]) {
    const r = await app.inject({ method: 'GET', url });
    assert.equal(r.statusCode, 404, url);
    assert.match(r.body, /Link expirado/);
  }
  assert.equal((await app.inject({ method: 'GET', url: '/conectar/abc/status' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/conectar/abc/pair', payload: {} })).statusCode, 404);
  assert.equal(calls.length, 0);
});

test('painel da agência mostra o link e o botão de enviar pelo WhatsApp', async () => {
  state = 'connecting';
  const r = await app.inject({ method: 'GET', url: '/admin/clients/1/setup', headers: admin });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Enviar link de conexão para o cliente/);
  assert.match(r.body, /https:\/\/vz\.test\/conectar\/1\.\d+\./);
  assert.match(r.body, /wa\.me\/558387984983\?text=/);
});
