/**
 * What each of a server's relays holds of its own chain, from existing queries (engine/core/head-check.ts says
 * which): one relay at a time, one entry per relay, an unreached relay as unreached — never a union, which would
 * let one relay's silence read as another's answer.
 */
import type { LocalChain, RelayHead } from '../engine/core/head-check';
import { verifyBlock } from '../engine/core/block';
import { blockFromBase64 } from '../engine/core/block-codec';
import { relayHttpBase } from '../network/account-resolver';

export interface AskOptions { fetchFn?: typeof fetch; timeoutMs?: number }

/** How many relays must hold a block before the next is written. A majority: ASSUMED, not measured. */
export function publishQuorum(relays: number): number { return Math.floor(relays / 2) + 1; }

/** Does the relay at `base` hold block `hash`? A 404 is no; undefined: it could not be asked. */
async function holds(base: string, network: string, hash: string, o: AskOptions): Promise<boolean | undefined> {
  const { fetchFn = (...a) => fetch(...a), timeoutMs = 5_000 } = o;
  try {
    const res = await fetchFn(`${base}/block?hash=${encodeURIComponent(hash)}&network=${encodeURIComponent(network)}`,
      { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return false;
    if (!res.ok) return undefined;
    const body = await res.json() as { block?: unknown };
    if (typeof body.block !== 'string') return undefined;
    const block = blockFromBase64(body.block);
    return block.hash === hash && verifyBlock(block);
  } catch { return undefined; }
}

export async function relayHeads(
  relays: readonly string[], network: string, pub: string, local: Pick<LocalChain, 'index' | 'hashAt'>, o: AskOptions = {},
): Promise<RelayHead[]> {
  const { fetchFn = (...a) => fetch(...a), timeoutMs = 5_000 } = o;
  const out: RelayHead[] = [];
  for (const addr of relays) {
    const base = relayHttpBase(addr);
    let headIndex: number;
    try {
      if (!base) throw new Error('no HTTP base');
      const res = await fetchFn(`${base}/pending-sends?pub=${encodeURIComponent(pub)}&network=${encodeURIComponent(network)}`,
        { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const body = await res.json() as { headIndex?: unknown };
      // An older relay answers a bare array: it states no head, so it confirms nothing.
      if (!Number.isSafeInteger(body.headIndex)) throw new Error('no headIndex');
      headIndex = body.headIndex as number;
    } catch { out.push({ reached: false }); continue; }
    const at = Math.min(local.index, headIndex);
    const ours = at >= 0 ? local.hashAt(at) : undefined;
    if (ours === undefined) { out.push({ reached: true, headIndex, at, hashes: [] }); continue; }
    const held = await holds(base, network, ours, { fetchFn, timeoutMs });
    out.push(held === undefined ? { reached: false } : { reached: true, headIndex, at, hashes: held ? [ours] : [] });
  }
  return out;
}

/** Waits until `quorum` relays hold block `hash`; false once `withinMs` has passed. */
export async function onQuorum(
  relays: readonly string[], network: string, hash: string, quorum: number, withinMs: number, o: AskOptions & { pollMs?: number } = {},
): Promise<boolean> {
  const deadline = performance.now() + withinMs;   // monotonic: a clock stepped at boot moves neither way
  for (;;) {
    let holding = 0;
    for (const addr of relays) {
      const base = relayHttpBase(addr);
      if (base && await holds(base, network, hash, o) === true) holding++;
    }
    if (holding >= quorum) return true;
    if (performance.now() >= deadline) return false;
    await new Promise(r => setTimeout(r, o.pollMs ?? 1_000));
  }
}

/**
 * The highest index the relays archive for `pub`, once at least `need` of them answered (head-check.ts: every set
 * that large meets the quorum holding the newest published block); undefined when fewer did.
 */
export async function answeredHeadIndex(
  relays: readonly string[], network: string, pub: string, need: number, o: AskOptions = {},
): Promise<number | undefined> {
  const { fetchFn = (...a) => fetch(...a), timeoutMs = 5_000 } = o;
  const answers = await Promise.all(relays.map(async (addr) => {
    const base = relayHttpBase(addr);
    if (!base) return undefined;
    try {
      const res = await fetchFn(`${base}/pending-sends?pub=${encodeURIComponent(pub)}&network=${encodeURIComponent(network)}`,
        { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return undefined;
      const { headIndex } = await res.json() as { headIndex?: unknown };
      return Number.isSafeInteger(headIndex) && (headIndex as number) >= -1 ? headIndex as number : undefined;
    } catch { return undefined; }
  }));
  const stated = answers.filter((a): a is number => a !== undefined);
  return stated.length >= Math.max(1, need) ? Math.max(...stated) : undefined;
}
