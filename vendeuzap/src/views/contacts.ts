/**
 * Lista de conversas (leads): filtros, ordenação e tabela, compartilhados entre o painel
 * (agência e cliente logado) e o relatório do cliente (link somente leitura).
 *
 * Ordem padrão: pelo PRIMEIRO contato (first_message_at), do mais novo para o mais antigo.
 * Filtro de entrada: tudo, hoje, 7, 14 ou 30 dias, ou um intervalo de datas.
 */
import { config } from '../config.js';
import type { DB } from '../db.js';
import { now } from '../db.js';
import type { Contact } from '../types.js';
import { ago, brl, dt, html, initials, type Raw, raw, SOURCE_LABEL, sourceChip, STATUS_PILL } from './html.js';

export type Period = 'all' | 'today' | '7' | '14' | '30' | 'custom';
export const PERIODS: [Period, string][] = [
  ['all', 'Todo o período'],
  ['today', 'Hoje'],
  ['7', '7 dias'],
  ['14', '14 dias'],
  ['30', '30 dias'],
  ['custom', 'Personalizado'],
];
export const PAGE_SIZE = 50;

export interface ContactFilters {
  q: string;
  status: '' | 'lead' | 'qualified' | 'customer';
  source: string;
  period: Period;
  from: string; // AAAA-MM-DD, só no período personalizado
  to: string;
  order: 'new' | 'old';
  page: number;
}

export type ContactRow = Contact & { campaign: string | null; sales_total: number | null };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v: unknown) => (typeof v === 'string' ? v : '');

export function parseContactFilters(qs: Record<string, unknown>): ContactFilters {
  const q = str(qs.q).trim().slice(0, 80);
  const status = (['lead', 'qualified', 'customer'] as const).find((s) => s === qs.status) ?? '';
  const source = Object.keys(SOURCE_LABEL).includes(str(qs.source)) ? str(qs.source) : '';
  let from = DATE_RE.test(str(qs.from)) ? str(qs.from) : '';
  let to = DATE_RE.test(str(qs.to)) ? str(qs.to) : '';
  if (from && to && from > to) [from, to] = [to, from];
  let period = PERIODS.map(([p]) => p).find((p) => p === qs.periodo) ?? 'all';
  // Datas preenchidas sem escolher o período contam como personalizado
  if (period === 'all' && (from || to)) period = 'custom';
  const order = qs.ordem === 'old' ? 'old' : 'new';
  const page = Math.max(1, Math.min(10000, Number.parseInt(str(qs.pagina), 10) || 1));
  return { q, status, source, period, from, to, order, page };
}

/** Início do dia (00:00) de uma data AAAA-MM-DD no fuso do painel, em segundos. */
export function startOfDay(date: string, tz = config.timezone): number {
  const [y, m, d] = date.split('-').map(Number);
  const utc = Date.UTC(y, m - 1, d);
  const offsetAt = (t: number) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      }).formatToParts(new Date(t)).map((x) => [x.type, Number(x.value)]),
    );
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t;
  };
  let t = utc - offsetAt(utc);
  t = utc - offsetAt(t); // reajusta se o fuso mudou de horário de verão entre os dois instantes
  return Math.floor(t / 1000);
}

/** Hoje (AAAA-MM-DD) no fuso do painel. */
export const todayIn = (tz = config.timezone, at = Date.now()): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));

/** Intervalo de entrada (primeira mensagem) em segundos: [since, until), ou nulo para "sem limite". */
export function entryRange(f: ContactFilters, at = now()): { since: number | null; until: number | null } {
  switch (f.period) {
    case 'today':
      return { since: startOfDay(todayIn(config.timezone, at * 1000)), until: null };
    case '7':
    case '14':
    case '30':
      return { since: at - Number(f.period) * 86400, until: null };
    case 'custom':
      return {
        since: f.from ? startOfDay(f.from) : null,
        // O dia final entra inteiro: vale até 00:00 do dia seguinte
        until: f.to ? startOfDay(f.to) + 86400 : null,
      };
    default:
      return { since: null, until: null };
  }
}

const CONTACT_SELECT = `SELECT c.*, COALESCE(k.utm_campaign, c.ad_title) campaign,
  (SELECT SUM(value) FROM sales s WHERE s.contact_id = c.id) sales_total
  FROM contacts c LEFT JOIN clicks k ON k.id = c.click_id`;

export function queryContacts(db: DB, clientId: number, f: ContactFilters): { rows: ContactRow[]; total: number; pages: number; page: number } {
  const { since, until } = entryRange(f);
  const where = `WHERE c.client_id = @client AND c.messages_in > 0
    AND (@q = '' OR c.phone LIKE @like OR c.push_name LIKE @like)
    AND (@status = '' OR c.status = @status) AND (@source = '' OR c.source = @source)
    AND (@since IS NULL OR c.first_message_at >= @since) AND (@until IS NULL OR c.first_message_at < @until)`;
  const params = { client: clientId, q: f.q, like: `%${f.q}%`, status: f.status, source: f.source, since, until };
  const total = (db.prepare(`SELECT COUNT(*) n FROM contacts c ${where}`).get(params) as { n: number }).n;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(f.page, pages);
  const dir = f.order === 'old' ? 'ASC' : 'DESC';
  const rows = db
    .prepare(`${CONTACT_SELECT} ${where} ORDER BY c.first_message_at ${dir}, c.id ${dir} LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }) as ContactRow[];
  return { rows, total, pages, page };
}

/** Conversas mais recentes (visão geral): também ordenadas pela entrada. */
export function recentContacts(db: DB, clientId: number, limit = 6): ContactRow[] {
  return db
    .prepare(`${CONTACT_SELECT} WHERE c.client_id = ? AND c.messages_in > 0 ORDER BY c.first_message_at DESC, c.id DESC LIMIT ?`)
    .all(clientId, limit) as ContactRow[];
}

export function formatPhone(p: string): string {
  const m = p.match(/^55(\d{2})(\d{4,5})(\d{4})$/);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : `+${p}`;
}

// ---------------------------------------------------------------------------
// Componentes
// ---------------------------------------------------------------------------

/** Monta o endereço da lista mantendo os filtros e trocando só o que foi pedido. */
export function filterUrl(base: string, f: ContactFilters, over: Partial<ContactFilters> = {}): string {
  const g = { ...f, page: 1, ...over };
  const p = new URLSearchParams();
  if (g.q) p.set('q', g.q);
  if (g.status) p.set('status', g.status);
  if (g.source) p.set('source', g.source);
  if (g.period !== 'all') p.set('periodo', g.period);
  if (g.period === 'custom') {
    if (g.from) p.set('from', g.from);
    if (g.to) p.set('to', g.to);
  }
  if (g.order === 'old') p.set('ordem', 'old');
  if (g.page > 1) p.set('pagina', String(g.page));
  return p.size ? `${base}?${p}` : base;
}

export function filtersBar(base: string, f: ContactFilters): Raw {
  const hidden = (name: string, v: string) => (v ? html`<input type="hidden" name="${name}" value="${v}">` : '');
  return html`<div class="filters-stack">
    <div class="filters">
      <span class="muted small flabel">Entrou</span>
      <div class="seg">${PERIODS.filter(([p]) => p !== 'custom').map(([p, l]) => html`<a class="${f.period === p ? 'on' : ''}" href="${filterUrl(base, f, { period: p, from: '', to: '' })}">${l}</a>`)}
        <a class="${f.period === 'custom' ? 'on' : ''}" href="${filterUrl(base, f, { period: 'custom' })}">Personalizado</a></div>
    </div>
    ${f.period === 'custom'
      ? html`<form class="filters" method="get" action="${base}">
          <span class="muted small flabel">De</span><input type="date" name="from" value="${f.from}" aria-label="Data inicial">
          <span class="muted small flabel">até</span><input type="date" name="to" value="${f.to}" aria-label="Data final">
          <input type="hidden" name="periodo" value="custom">
          ${hidden('q', f.q)}${hidden('status', f.status)}${hidden('source', f.source)}${f.order === 'old' ? hidden('ordem', 'old') : ''}
          <button class="sm">Aplicar</button></form>`
      : ''}
    <form class="filters" method="get" action="${base}">
      <div class="seg">${([['', 'Todas'], ['lead', 'Leads'], ['qualified', 'Qualificados'], ['customer', 'Clientes']] as const).map(([k, l]) => html`<a class="${f.status === k ? 'on' : ''}" href="${filterUrl(base, f, { status: k })}">${l}</a>`)}</div>
      ${hidden('status', f.status)}${f.period !== 'all' ? hidden('periodo', f.period) : ''}${f.period === 'custom' ? html`${hidden('from', f.from)}${hidden('to', f.to)}` : ''}${f.order === 'old' ? hidden('ordem', 'old') : ''}
      <select name="source" onchange="this.form.submit()" aria-label="Origem"><option value="">Todas as origens</option>
        ${Object.entries(SOURCE_LABEL).map(([k, l]) => html`<option value="${k}" ${f.source === k ? raw('selected') : ''}>${l}</option>`)}</select>
      <input name="q" value="${f.q}" placeholder="Buscar nome ou telefone" aria-label="Buscar">
    </form></div>`;
}

function pager(base: string, f: ContactFilters, page: number, pages: number): Raw {
  if (pages <= 1) return html``;
  return html`<div class="pager">
    ${page > 1 ? html`<a class="btn ghost sm" href="${filterUrl(base, f, { page: page - 1 })}">← Anterior</a>` : ''}
    <span class="muted small">Página ${page} de ${pages}</span>
    ${page < pages ? html`<a class="btn ghost sm" href="${filterUrl(base, f, { page: page + 1 })}">Próxima →</a>` : ''}</div>`;
}

/**
 * Tabela de conversas. `actions` (só no painel) devolve os botões de cada linha;
 * sem ela a tabela é somente leitura, como no relatório do cliente.
 */
export function contactsTable(rows: ContactRow[], currency: string, actions?: (c: ContactRow) => Raw): Raw {
  if (!rows.length) {
    return html`<div class="empty"><b>Nenhuma conversa encontrada</b>As conversas aparecem aqui assim que o WhatsApp receber mensagens. Se há filtros ativos, tente ampliar o período.</div>`;
  }
  return html`<div class="table-wrap"><table>
  <tr><th>Contato</th><th>Origem</th><th>Situação</th><th>Entrou em</th><th class="hide-sm">Última mensagem</th><th class="num">Comprou</th>${actions ? html`<th></th>` : ''}</tr>
  ${rows.map(
    (c) => html`<tr>
      <td><div class="person"><span class="avatar">${initials(c.push_name)}</span><div><b>${c.push_name || 'Sem nome'}</b><span>${formatPhone(c.phone)}</span></div></div></td>
      <td>${sourceChip(c.source)}${c.campaign ? html`<div class="muted small" style="margin-top:3px">${c.campaign}</div>` : ''}</td>
      <td>${STATUS_PILL[c.status]}</td>
      <td title="${ago(c.first_message_at)}">${dt(c.first_message_at)}</td>
      <td class="muted hide-sm" title="${dt(c.last_message_at)}">${ago(c.last_message_at)}</td>
      <td class="num">${c.sales_total ? html`<b>${brl(c.sales_total, currency)}</b>` : html`<span class="muted">—</span>`}</td>
      ${actions ? html`<td class="num">${actions(c)}</td>` : ''}</tr>`,
  )}</table></div>`;
}

/** Cabeçalho da lista: total, ordem atual (com botão para inverter) e paginação. */
export function listSummary(base: string, f: ContactFilters, total: number, page: number, pages: number): Raw {
  const first = f.order === 'new' ? 'mais recentes primeiro' : 'mais antigas primeiro';
  return html`<div class="list-sum"><span class="muted small"><b>${total}</b> conversa${total === 1 ? '' : 's'} · ordenadas pela entrada, ${first}
    · <a href="${filterUrl(base, f, { order: f.order === 'new' ? 'old' : 'new' })}">inverter ordem</a></span>${pager(base, f, page, pages)}</div>`;
}

export const pagerBottom = (base: string, f: ContactFilters, page: number, pages: number): Raw => pager(base, f, page, pages);
