/**
 * Vigia a conexão do WhatsApp de cada cliente e avisa a agência antes do cliente reclamar.
 *
 * Dois problemas são detectados (só para clientes que já receberam mensagens; quem está em instalação não conta):
 * - desconectado: a instância caiu (código 401, QR Code vencido, instância removida) ou ficou "connecting";
 * - sem mensagens: a instância aparece como conectada, mas não recebe nada há muito mais tempo do que o normal
 *   do cliente. É o travamento que acontece, por exemplo, depois de reiniciar a Evolution.
 *
 * Para não dar alarme falso, a condição precisa se repetir em 2 verificações seguidas. O aviso por e-mail
 * sai uma vez por problema (e outra quando volta ao normal). O painel mostra o alerta enquanto durar.
 */
import { config } from './config.js';
import type { DB } from './db.js';
import { now } from './db.js';
import { connectionAlertEmail, connectionRecoveredEmail, sendEmail } from './email.js';
import { evolutionConfigured, getInstanceState } from './integrations/evolution.js';
import type { Client } from './types.js';

export type AlertKind = 'disconnected' | 'silent';
export interface ConnectionAlert {
  id: number;
  client_id: number;
  kind: AlertKind;
  detail: string | null;
  strikes: number;
  opened_at: number;
  notified_at: number | null;
  resolved_at: number | null;
}

const CONFIRM_STRIKES = 2;

export const openAlert = (db: DB, clientId: number): ConnectionAlert | undefined =>
  db.prepare('SELECT * FROM connection_alerts WHERE client_id = ? AND resolved_at IS NULL').get(clientId) as ConnectionAlert | undefined;

/** Alertas confirmados (já notificados) por cliente, para o painel. */
export function confirmedAlerts(db: DB): Map<number, ConnectionAlert> {
  const rows = db.prepare('SELECT * FROM connection_alerts WHERE resolved_at IS NULL AND strikes >= ?').all(CONFIRM_STRIKES) as ConnectionAlert[];
  return new Map(rows.map((r) => [r.client_id, r]));
}

/**
 * Quanto tempo sem mensagens é estranho para este cliente. Depende do movimento dos últimos 7 dias:
 * muito movimento (10+ contatos) = 14 h (cobre a noite); pouco (3 a 9) = 36 h; quase nenhum = não avalia.
 */
export function silenceLimitHours(db: DB, clientId: number, at = now()): number | null {
  const n = (db.prepare('SELECT COUNT(*) n FROM contacts WHERE client_id = ? AND messages_in > 0 AND last_message_at >= ?').get(clientId, at - 7 * 86400) as { n: number }).n;
  if (n >= 10) return 14;
  if (n >= 3) return 36;
  return null;
}

const hoursText = (s: number) => (s < 48 * 3600 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86400)} dias`);

interface Problem {
  kind: AlertKind;
  detail: string;
}

async function evaluate(db: DB, c: Client, at: number): Promise<Problem | null> {
  if (!c.last_webhook_at) return null; // ainda em instalação
  const state = await getInstanceState(c.evolution_instance);
  if (state === 'missing') return { kind: 'disconnected', detail: 'A instância deste WhatsApp não existe mais na Evolution.' };
  if (state === 'close' || state === 'connecting') {
    return { kind: 'disconnected', detail: 'O WhatsApp está desconectado na Evolution (precisa ler o QR Code de novo).' };
  }
  const limit = silenceLimitHours(db, c.id, at);
  const silent = at - c.last_webhook_at;
  if (limit !== null && silent > limit * 3600) {
    return { kind: 'silent', detail: `Conectado, mas sem receber mensagens há ${hoursText(silent)} (o normal deste número é receber várias por dia).` };
  }
  return null;
}

/** Uma rodada de verificação. Devolve quantos alertas foram confirmados e resolvidos. */
export async function checkConnections(
  db: DB, log: (m: string) => void = console.log, at = now(),
): Promise<{ confirmed: number; resolved: number }> {
  const out = { confirmed: 0, resolved: 0 };
  if (!evolutionConfigured()) return out;
  const clients = db.prepare(`SELECT * FROM clients WHERE active = 1 AND evolution_instance != ''`).all() as Client[];
  for (const c of clients) {
    let problem: Problem | null;
    try {
      problem = await evaluate(db, c, at);
    } catch (err) {
      log(`monitor: não foi possível verificar ${c.name}: ${(err as Error).message}`);
      continue; // Evolution fora do ar ou erro pontual: não abre nem fecha alerta
    }
    const panelUrl = `${config.baseUrl}/admin/clients/${c.id}/setup`;
    const open = openAlert(db, c.id);
    if (!problem) {
      if (open) {
        db.prepare('UPDATE connection_alerts SET resolved_at = ? WHERE id = ?').run(at, open.id);
        if (open.notified_at) {
          out.resolved++;
          log(`monitor: ${c.name} voltou ao normal`);
          if (config.email.notify) await sendEmail(connectionRecoveredEmail(config.email.notify, { name: c.name, panelUrl }), log);
        }
      }
      continue;
    }
    if (!open || open.kind !== problem.kind) {
      if (open) db.prepare('UPDATE connection_alerts SET resolved_at = ? WHERE id = ?').run(at, open.id);
      db.prepare('INSERT INTO connection_alerts (client_id, kind, detail, opened_at) VALUES (?, ?, ?, ?)').run(c.id, problem.kind, problem.detail, at);
      continue;
    }
    db.prepare('UPDATE connection_alerts SET strikes = strikes + 1, detail = ? WHERE id = ?').run(problem.detail, open.id);
    if (open.strikes + 1 >= CONFIRM_STRIKES && !open.notified_at) {
      db.prepare('UPDATE connection_alerts SET notified_at = ? WHERE id = ?').run(at, open.id);
      out.confirmed++;
      log(`monitor: ${c.name}: ${problem.detail}`);
      if (config.email.notify) await sendEmail(connectionAlertEmail(config.email.notify, { name: c.name, kind: problem.kind, detail: problem.detail, panelUrl }), log);
    }
  }
  return out;
}

/** Roda um minuto depois de subir e a cada 10 minutos. */
export function startMonitor(db: DB, log: (m: string) => void): () => void {
  const run = () => void checkConnections(db, log).catch((err) => log(`monitor: ${(err as Error).message}`));
  const first = setTimeout(run, 60_000);
  const timer = setInterval(run, 10 * 60_000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
