/**
 * Block field normalization: engine accountId/amount/sourceHash vs the legacy
 * AccountBlock accountPub/receiveAmount/sendFrom the renderers still read. Pure.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import type { Block as EngineBlock } from '../api/neuronchain-api';

export type AnyBlock = Record<string, unknown>;
export type ExplorerBlock = EngineBlock;
/** The account that authored a block (engine accountId, falling back to legacy accountPub). */
export function blockAccount(b: AnyBlock): string {
  return String(b.accountId ?? b.accountPub ?? '');
}
/** Amount moved by a send/receive block, as a number (engine amount is bigint). */
export function blockAmount(b: AnyBlock): number {
  const a = b.amount ?? b.receiveAmount ?? 0;
  return typeof a === 'bigint' ? Number(a) : Number(a);
}
/**
 * A storage block's capacity as display text, or undefined. Coerced, because a
 * deregister's capacityGB is unvalidated and these rows are raw innerHTML.
 */
export function storageCapacityText(b: ExplorerBlock): string | undefined {
  const n = Number(b.storage?.capacityGB);
  if (!Number.isFinite(n)) return undefined;
  return b.type === 'storage-deregister' ? `-${n} GB` : `${n} GB`;
}
