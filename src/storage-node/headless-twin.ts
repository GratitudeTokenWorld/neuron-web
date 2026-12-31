/**
 * Two copies of one disk running at once (a cloned machine, a backup started beside the original) hold one key and one
 * chain, and two writers fork it for good. The start check cannot see it: while neither has written, both hold the
 * head every relay states (engine/core/head-check.ts). Their presence beacons show it: the key signs them, and the
 * address in them is new at every start, so a beacon of this key under another address, signed again and again after
 * this start, comes from another machine that is running now.
 *
 * One stops, and one goes on serving: the greater address stops. A relay can hide a twin, never invent one.
 */
import { PRESENCE_MAX_SKEW_MS, presencePayload, presenceRepostMs, type SignedPresence } from '../engine/content/presence';
import { verifyStorageMsg } from '../network/storage-signing';

/** Other addresses remembered: more copies than this at once are found in turn. */
const MAX_SEEN = 16;

export interface TwinWatch {
  /** Another copy may be running: nothing goes on the chain until that is settled. */
  suspected(): boolean;
  stop(): void;
}

export function watchTwin(o: {
  pub: string;
  address: () => Promise<string | undefined>;
  /** The beacons the relays hold for `pub`, unverified. */
  ask: () => Promise<unknown[]>;
  /** Post this node's beacon again: a relay keeps only the newest, so the other copy sees this one by it. */
  repost: () => Promise<void>;
  /** This copy must stop. Called once. */
  onTwin: (why: string) => void;
  log: (m: string) => void;
  now?: () => number;
  /** Monotonic: a clock set right after boot must not make the last run's beacon look newer than this start. */
  elapsed?: () => number;
  everyMs?: number;
}): TwinWatch {
  const now = o.now ?? Date.now, elapsed = o.elapsed ?? (() => performance.now());
  const from = elapsed();
  /** Another address → the newest time it signed. One time alone may be the last run's, on a clock that was ahead. */
  const seen = new Map<string, number>();
  let suspected = false, stopped = false, told = false, shown = false;

  const round = async () => {
    const mine = await o.address();
    if (!mine) return;
    const beacons = (await o.ask()).filter((e): e is SignedPresence => {
      const { beacon: b, signature } = (e ?? {}) as Partial<SignedPresence>;
      return !!b && b.pub === o.pub && Number.isFinite(b.ts) && typeof b.smokeAddr === 'string' && b.ts <= now() + PRESENCE_MAX_SKEW_MS
        && verifyStorageMsg(signature, presencePayload(b), o.pub);
    });
    if (stopped) return;
    // The beacon of the start itself is too close to it to tell a twin anything, and the next is a re-post period away
    // (two copies started together took 40 min, MEASURED on a local relay): one more, once past that.
    if (!shown && elapsed() - from > 2 * PRESENCE_MAX_SKEW_MS) { shown = true; await o.repost(); }
    if (beacons.length === 0) return;
    const { ts, smokeAddr } = beacons.reduce((a, b) => b.beacon.ts > a.beacon.ts ? b : a).beacon;
    const other = smokeAddr!;
    suspected = other !== mine && ts > now() - (elapsed() - from) + PRESENCE_MAX_SKEW_MS;
    if (!suspected) return;
    const before = seen.get(other);
    if (before === undefined && seen.size >= MAX_SEEN) seen.clear();
    seen.set(other, Math.max(ts, before ?? ts));
    if (before !== undefined && ts > before) {
      if (mine > other) {
        stopped = true;
        clearInterval(timer);
        o.onTwin('another copy of this node is running with the same key (a cloned machine, or a backup beside the original?). '
          + 'Two of them would freeze the account, so this one stops. Keep one and delete the other\'s data directory; '
          + 'for a second server, start with init on an empty one');
        return;
      }
      if (!told) o.log('another copy of this node is running with the same key (a cloned machine, or a backup beside the original?): it is told to stop; delete its data directory');
      told = true;
    }
    await o.repost();
  };

  let busy = false;
  const tick = () => {
    if (busy || stopped) return;
    busy = true;
    void round().catch((e: unknown) => o.log(`could not look for another copy of this node: ${(e as Error).message}`)).finally(() => { busy = false; });
  };
  // Six looks in one re-post period: two copies find each other within two of them. ASSUMED, one small GET per relay.
  const timer = setInterval(tick, o.everyMs ?? Math.max(5_000, presenceRepostMs() / 6));
  timer.unref();
  tick();
  return { suspected: () => suspected, stop: () => { stopped = true; clearInterval(timer); } };
}
