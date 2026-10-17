/**
 * Block field normalization: engine accountId/amount/sourceHash vs the legacy
 * AccountBlock accountPub/receiveAmount/sendFrom the renderers still read. Pure.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import type { Block as EngineBlock } from '../engine/core/block';

export type AnyBlock = Record<string, unknown>;
/** `contractData` is the legacy payload field: never set on an engine block, so branches reading it are inert. */
export type ExplorerBlock = EngineBlock & { contractData?: string };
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
