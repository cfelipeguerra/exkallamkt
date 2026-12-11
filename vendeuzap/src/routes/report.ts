import type { FastifyInstance } from 'fastify';
import type { DB } from '../db.js';
import { clientStats } from '../stats.js';
import type { Client } from '../types.js';
import { campaignsCard, funnelCard, kpiRow, sourcesCard } from '../views/components.js';
import { contactsTable, filtersBar, formatPhone, listSummary, pagerBottom, parseContactFilters, queryContacts } from '../views/contacts.js';
import { ago, brl, dt, html, initials, layout, sourceChip, type Raw } from '../views/html.js';

const tabsOf = (token: string, on: 'resumo' | 'leads'): Raw => html`<nav class="tabs">
  <a class="${on === 'resumo' ? 'on' : ''}" href="/report/${token}">Resumo</a>
  <a class="${on === 'leads' ? 'on' : ''}" href="/report/${token}/leads">Leads</a></nav>`;

/** Relatório somente leitura para o cliente final (link com token secreto). */
export function registerReportRoutes(app: FastifyInstance, db: DB): void {
  const byToken = (token: string) => db.prepare('SELECT * FROM clients WHERE report_token = ?').get(token) as Client | undefined;

  /** Lista de leads: nome, telefone, origem, entrada e última mensagem. Sem botões de edição. */
  // Endereço antigo (links já enviados): redireciona para a lista de leads
  app.get('/report/:token/conversas', async (req, reply) => {
    const { token } = req.params as { token: string };
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    return reply.redirect(`/report/${token}/leads${qs}`, 301);
  });

  app.get('/report/:token/leads', async (req, reply) => {
    const { token } = req.params as { token: string };
    const c = byToken(token);
    if (!c) return reply.code(404).type('text/plain').send('Relatório não encontrado');
    const f = parseContactFilters(req.query as Record<string, unknown>);
    const base = `/report/${token}/leads`;
    const { rows, total, pages, page } = queryContacts(db, c.id, f);
    const body = html`
    <div class="page-head"><div><h1>${c.name}</h1><p class="sub">Leads do WhatsApp · atualizado em tempo real</p></div></div>
    ${tabsOf(token, 'leads')}
    <div class="card">${filtersBar(base, f)}${listSummary(base, f, total, page, pages)}${contactsTable(rows, c.currency)}${pagerBottom(base, f, page, pages)}</div>
    <p class="help" style="text-align:center;margin-top:20px">Por segurança, o conteúdo das mensagens não é armazenado: mostramos quem chamou, de onde veio e quando.</p>`;
    reply.header('X-Robots-Tag', 'noindex').type('text/html').send(layout(`Leads ${c.name}`, body, { nav: false }));
  });

  app.get('/report/:token', async (req, reply) => {
    const { token } = req.params as { token: string };
    const c = byToken(token);
    if (!c) return reply.code(404).type('text/plain').send('Relatório não encontrado');
    const days = [7, 30, 90].includes(Number((req.query as { d?: string }).d)) ? Number((req.query as { d?: string }).d) : 30;
    const s = clientStats(db, c.id, days);
    const sales = db
      .prepare(
        `SELECT s.value, s.currency, s.created_at, c.source, c.push_name, c.phone FROM sales s JOIN contacts c ON c.id = s.contact_id
         WHERE s.client_id = ? ORDER BY s.created_at DESC LIMIT 10`,
      )
      .all(c.id) as { value: number; currency: string; created_at: number; source: string; push_name: string | null; phone: string }[];

    const body = html`
    <div class="page-head"><div><h1>${c.name}</h1><p class="sub">Vendas pelo WhatsApp · atualizado em tempo real</p></div>
      <div class="seg">${[7, 30, 90].map((d) => html`<a class="${d === days ? 'on' : ''}" href="?d=${d}">${d} dias</a>`)}</div></div>
    ${tabsOf(token, 'resumo')}
    ${kpiRow(s, c.currency)}
    <div class="grid g2" style="margin-top:16px">${sourcesCard(s, c.currency)}${funnelCard(s)}</div>
    <div style="margin-top:16px">${campaignsCard(s, c.currency)}</div>
    <div class="card" style="margin-top:16px"><div class="card-head"><h2>Últimas vendas</h2></div>
      ${sales.length ? html`<div class="table-wrap"><table>
        ${sales.map(
          (r) => html`<tr><td><div class="person"><span class="avatar">${initials(r.push_name)}</span><div><b>${r.push_name || 'Cliente'}</b><span>${formatPhone(r.phone)} · <span title="${dt(r.created_at)}">${ago(r.created_at)}</span></span><div style="margin-top:4px">${sourceChip(r.source)}</div></div></div></td><td class="num"><b>${brl(r.value, r.currency)}</b></td></tr>`,
        )}</table></div>`
      : html`<div class="empty"><b>Nenhuma venda registrada ainda</b></div>`}
    </div>
    <p class="help" style="text-align:center;margin-top:20px"><a href="/report/${token}/leads">Ver todos os leads →</a></p>`;
    reply.header('X-Robots-Tag', 'noindex').type('text/html').send(layout(`Relatório ${c.name}`, body, { nav: false }));
  });
}
