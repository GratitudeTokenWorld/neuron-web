/**
 * A server's earnings go to its owner (DECISIONS D33.1; storage-node.md §3, "Payouts"). The node sends what its chain
 * can spend to the main account in its own genesis, never to an address from a setting, an argument or a relay.
 * No float is kept: a server commits no files, so its blocks carry no storage charge (D2), and nothing else is ever
 * charged to its chain. What is sent and when is read from the chain, so a restart or a crash cannot send twice.
 */
import { verifyBlock, type Block } from '../engine/core/block.js';
import { blockFromBase64 } from '../engine/core/block-codec.js';
import type { CheckpointPolicy } from '../engine/core/checkpoint.js';
import { subCutBlockError } from '../engine/core/sub-cut.js';
import { message } from './program-process.js';

/**
 * Least time between two forwards, by the chain's own timestamps. ASSUMED. Settlement pays at most once per period
 * (30 storage epochs, DERIVED from settlementPeriodMs), so a forward usually follows a settlement: about 12 sends a
 * year, each a receive on the main's chain.
 */
export const FORWARD_INTERVAL_MS = 24 * 3600_000;
/** How often the node looks. ASSUMED. */
export const FORWARD_CHECK_MS = 3600_000;
/** Less than this stays on the chain, so dust does not add a block a day. ASSUMED; DERIVED: what about 100 MiB served mints. */
export const MIN_FORWARD_MILLI = 100n;

export type ForwardResult =
  | { sent: { amount: bigint; hash: string } }
  | { wait: string }
  | { revoked: true }
  | { error: string };

/** The parent a sub-account genesis names; undefined for any other chain. */
export function payeeOf(chain: readonly Block[]): string | undefined {
  const g = chain[0];
  return g?.type === 'sub-open' ? g.parent : undefined;
}

/** The chain's last send to its own main. */
export function lastForward(chain: readonly Block[]): Block | undefined {
  const to = payeeOf(chain);
  for (let i = chain.length - 1; i > 0; i--) if (chain[i]!.type === 'send' && chain[i]!.recipient === to) return chain[i];
  return undefined;
}

/** What to send now and to whom, from the own chain and what it can spend (pending credit excluded, D16). */
export function forwardPlan(chain: readonly Block[], spendable: bigint, now: number): { amount: bigint; to: string } | { wait: string } {
  const to = payeeOf(chain);
  if (!to) return { wait: 'not a device of an account' };
  const last = lastForward(chain);
  if (last && now - last.timestamp < FORWARD_INTERVAL_MS) return { wait: 'forwarded less than a day ago' };
  if (spendable < MIN_FORWARD_MILLI) return { wait: `less than ${MIN_FORWARD_MILLI} milli-UNIT to forward` };
  return { amount: spendable, to };
}

/**
 * Did the device's own main revoke it, in a block a relay served with its genesis (relay/block-queries.ts →
 * selectGenesisBlocks)? A relay can hide a revoke, never forge one: it needs the main's signature and the referees'
 * cut. A hidden one costs a send past the cut, which backs nothing (ARCHITECTURE §10.7).
 */
export function revokeServed(answers: readonly (readonly string[])[], sub: string, main: string, policy: CheckpointPolicy): boolean {
  for (const texts of answers) {
    for (const text of texts) {
      let b: Block;
      try { b = blockFromBase64(text); } catch { continue; }
      if (b.type === 'sub-revoke' && b.recipient === sub && b.accountId === main && verifyBlock(b) && !subCutBlockError(b, policy)) return true;
    }
  }
  return false;
}

/** The last forward as `status` shows it. */
export function forwardFigures(chain: readonly Block[]): { amount: string; at: string; hash: string } | 'none yet' {
  const last = lastForward(chain);
  return last ? { amount: String(last.amount ?? 0n), at: new Date(last.timestamp).toISOString(), hash: last.hash } : 'none yet';
}

export interface ForwardDeps {
  /** One try (ServerNode.forwardEarnings). */
  forward(): Promise<ForwardResult>;
  log(m: string): void;
  sleep(ms: number): Promise<void>;
  stopped(): boolean;
}

/** Tries every FORWARD_CHECK_MS until the program stops or the device is revoked. */
export async function keepForwarding(d: ForwardDeps): Promise<void> {
  let said = '';
  while (!d.stopped()) {
    const r = await d.forward().catch((e: unknown): ForwardResult => ({ error: message(e) }));
    if ('revoked' in r) { d.log('this device was revoked by its account: it forwards nothing more'); return; }
    if ('sent' in r) d.log(`forwarded ${r.sent.amount} milli-UNIT to the account (block ${r.sent.hash.slice(0, 12)}…)`);
    // A wait is the usual answer; an error is said once until it changes.
    const now = 'error' in r ? `not forwarded: ${r.error}` : '';
    if (now && now !== said) d.log(now);
    said = now;
    if (d.stopped()) return;
    await d.sleep(FORWARD_CHECK_MS);
  }
}
