/**
 * Mantém o WhatsApp de cada cliente ligado ao Vendeuzap sem ninguém precisar clicar em "Ligar".
 * Para clientes que ainda não enviaram nenhuma mensagem ao webhook, confere a instância na Evolution e,
 * se ela estiver sem webhook (ou com os eventos de mensagem faltando), configura o do Vendeuzap.
 * Nunca substitui o webhook de OUTRA ferramenta: nesse caso o painel avisa e a agência decide.
 */
import { config } from './config.js';
import type { DB } from './db.js';
import {
  evolutionConfigured, findInstanceWebhook, getInstanceState, setInstanceWebhook, webhookHasMessages, webhookIsOurs,
} from './integrations/evolution.js';
import type { Client } from './types.js';

export const webhookUrlFor = (c: Pick<Client, 'webhook_token'>): string => `${config.baseUrl}/webhooks/evolution/${c.webhook_token}`;

export async function reconcileWebhooks(db: DB, log: (m: string) => void = console.log): Promise<number> {
  if (!evolutionConfigured()) return 0;
  const clients = db
    .prepare(`SELECT * FROM clients WHERE active = 1 AND last_webhook_at IS NULL AND evolution_instance != ''`)
    .all() as Client[];
  let fixed = 0;
  for (const c of clients) {
    try {
      if ((await getInstanceState(c.evolution_instance)) === 'missing') continue;
      const hook = await findInstanceWebhook(c.evolution_instance);
      const url = webhookUrlFor(c);
      if (webhookIsOurs(hook, url) && webhookHasMessages(hook)) continue;
      if (hook?.enabled && hook.url && hook.url !== url) continue; // webhook de outra ferramenta: não mexe
      await setInstanceWebhook(c.evolution_instance, url);
      fixed++;
      log(`webhook ligado automaticamente: ${c.name} (${c.evolution_instance})`);
    } catch (err) {
      log(`webhook de ${c.name}: ${(err as Error).message}`);
    }
  }
  return fixed;
}

/** Roda pouco depois de subir e a cada 10 minutos. */
export function startWebhookSync(db: DB, log: (m: string) => void): () => void {
  const run = () => void reconcileWebhooks(db, log).catch((err) => log(`sincronização de webhooks: ${(err as Error).message}`));
  const first = setTimeout(run, 30_000);
  const timer = setInterval(run, 10 * 60_000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
