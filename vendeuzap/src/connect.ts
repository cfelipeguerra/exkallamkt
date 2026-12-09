/**
 * Conexão do WhatsApp pela Evolution: lógica compartilhada entre o painel (agência e cliente logado)
 * e a página pública de conexão (link enviado ao cliente).
 */
import { config } from './config.js';
import {
  connectInstance, createInstance, getInstanceState, type QrInfo, requestPairingCode, setInstanceWebhook,
} from './integrations/evolution.js';
import { normalizePhone } from './lib/util.js';
import type { Client } from './types.js';

export type ConnectInfo = Partial<Omit<QrInfo, 'state'>> & { state: string; error?: string };

export const webhookUrlOf = (c: Pick<Client, 'webhook_token'>): string => `${config.baseUrl}/webhooks/evolution/${c.webhook_token}`;

/** Estado da conexão para a tela de QR Code: devolve o QR Code atual, ou "open" quando já conectou. */
export async function connectStatus(c: Client, number?: string): Promise<ConnectInfo> {
  try {
    const state = await getInstanceState(c.evolution_instance);
    if (state === 'missing' || state === 'open') return { state };
    return await connectInstance(c.evolution_instance, normalizePhone(number || ''));
  } catch (err) {
    return { state: 'error', error: (err as Error).message.slice(0, 200) };
  }
}

/** Gera o código de pareamento para o número informado (recria a instância ainda não conectada) e liga o webhook. */
export async function connectPair(c: Client, rawNumber: string): Promise<ConnectInfo> {
  const number = normalizePhone(rawNumber || '');
  if (!number || number.length < 12) return { state: 'error', error: 'Informe o número com DDD.' };
  try {
    const info = await requestPairingCode(c.evolution_instance, number);
    if (info.state !== 'open') await setInstanceWebhook(c.evolution_instance, webhookUrlOf(c));
    if (info.state !== 'open' && !info.pairingCode) {
      return { ...info, error: 'O WhatsApp Manager não devolveu o código. Aguarde alguns segundos: ele aparece aqui assim que for gerado.' };
    }
    return info;
  } catch (err) {
    return { state: 'error', error: (err as Error).message.slice(0, 200) };
  }
}

/** Cria a instância (se ainda não existe) já com o webhook, para o QR Code aparecer. */
export async function connectCreate(c: Client): Promise<void> {
  if ((await getInstanceState(c.evolution_instance)) === 'missing') await createInstance(c.evolution_instance);
  await setInstanceWebhook(c.evolution_instance, webhookUrlOf(c));
}
