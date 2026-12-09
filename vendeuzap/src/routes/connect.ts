import type { FastifyInstance, FastifyReply } from 'fastify';
import { verifyConnectToken } from '../auth.js';
import { connectCreate, connectPair, connectStatus } from '../connect.js';
import type { DB } from '../db.js';
import { evolutionConfigured, getInstanceState, type InstanceState } from '../integrations/evolution.js';
import type { Client } from '../types.js';
import { html, layout, type Raw } from '../views/html.js';
import { qrPanel } from '../views/qr.js';

/**
 * Página pública para o cliente conectar o próprio WhatsApp: o link (enviado pela agência) leva a um
 * QR Code e a um código de pareamento, sem login. O link é assinado, vale 7 dias e só serve a este número.
 */
export function registerConnectRoutes(app: FastifyInstance, db: DB): void {
  const clientOf = (t: string): Client | undefined => {
    const id = verifyConnectToken(t);
    return id ? (db.prepare('SELECT * FROM clients WHERE id = ?').get(id) as Client | undefined) : undefined;
  };
  const expired = (reply: FastifyReply) =>
    reply.code(404).header('X-Robots-Tag', 'noindex').type('text/html').send(
      layout('Link expirado', html`<div class="card" style="max-width:520px;margin:40px auto 0"><h1 style="font-size:24px">Link expirado</h1>
        <p class="sub">Este link de conexão não vale mais. Peça um novo para a equipe que cuida do seu atendimento.</p></div>`, { nav: false }),
    );
  const page = (c: Client, body: Raw, flash: string | null = null) =>
    layout(`Conectar WhatsApp · ${c.name}`, html`<div style="max-width:760px;margin:0 auto">
      <div class="page-head"><div><h1>Conectar o WhatsApp</h1><p class="sub">${c.name}</p></div></div>${body}</div>`, { nav: false, flash });

  app.get('/conectar/:t', async (req, reply) => {
    const { t } = req.params as { t: string };
    const c = clientOf(t);
    if (!c) return expired(reply);
    reply.header('X-Robots-Tag', 'noindex').header('Cache-Control', 'no-store').type('text/html');
    const msg = (req.query as { msg?: string }).msg ?? null;
    if (!evolutionConfigured()) {
      return page(c, html`<div class="card"><p class="muted">A conexão automática ainda não está disponível. Fale com a equipe que cuida do seu atendimento.</p></div>`);
    }
    let state: InstanceState;
    try {
      state = await getInstanceState(c.evolution_instance);
    } catch {
      return page(c, html`<div class="card"><p class="muted">Não foi possível falar com o servidor do WhatsApp agora. Tente de novo em alguns minutos.</p></div>`);
    }
    if (state === 'open') {
      return page(c, html`<div class="card"><h2 style="margin-top:0">✓ WhatsApp conectado</h2>
        <p class="muted">Tudo certo! O número está conectado. Agora é só atender normalmente: as conversas aparecem para a equipe automaticamente.</p>
        <p class="help">Você pode fechar esta página.</p></div>`, msg);
    }
    if (state === 'missing') {
      return page(c, html`<div class="card"><p class="muted">Vamos gerar o QR Code para conectar o número <b>${c.name}</b>. Você vai precisar do celular com esse WhatsApp na mão.</p>
        <form method="post" action="/conectar/${t}/criar"><button>Gerar QR Code</button></form></div>`, msg);
    }
    return page(c, html`<div class="card">${qrPanel(c, `/conectar/${t}/status`, { pairOpen: true, who: 'deste WhatsApp' })}
      <p class="help" style="margin-top:14px">Está abrindo esta página <b>no próprio celular</b>? Então não dá para ler o QR Code na mesma tela: use "Conectar com um código" acima.</p></div>`, msg);
  });

  app.post('/conectar/:t/criar', async (req, reply) => {
    const { t } = req.params as { t: string };
    const c = clientOf(t);
    if (!c) return expired(reply);
    try {
      await connectCreate(c);
      return reply.redirect(`/conectar/${t}`, 303);
    } catch (err) {
      return reply.redirect(`/conectar/${t}?msg=${encodeURIComponent(`Não foi possível gerar o QR Code: ${(err as Error).message.slice(0, 120)}`)}`, 303);
    }
  });

  app.get('/conectar/:t/status', async (req, reply) => {
    const c = clientOf((req.params as { t: string }).t);
    if (!c) return reply.code(404).send({ state: 'error', error: 'link expirado' });
    reply.header('Cache-Control', 'no-store');
    return connectStatus(c, (req.query as { number?: string }).number);
  });

  app.post('/conectar/:t/pair', async (req, reply) => {
    const c = clientOf((req.params as { t: string }).t);
    if (!c) return reply.code(404).send({ state: 'error', error: 'link expirado' });
    reply.header('Cache-Control', 'no-store');
    return connectPair(c, String(((req.body as Record<string, string>) || {}).number || ''));
  });
}
