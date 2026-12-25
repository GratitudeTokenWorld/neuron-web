/**
 * Who to ask for a block that is not local, and in what order — the peer
 * fallback table and the two-stage (cache mesh, then custody) fetch plan.
 */

/**
 * Peer addresses retained as block-fetch fallbacks — an LRU bound, not a
 * capacity estimate: what matters is that the set has a remover (SCREENING.md §1c).
 */
export const MAX_PEER_FALLBACKS = 256;

/**
 * How long the cache mesh gets before the read falls back to custody. ASSUMED
 * and deliberately short: it bounds the added latency of a mesh MISS, which
 * must stay well under the ~3 s users will wait for an image. Replace with a
 * high percentile of measured successful mesh fetches (DECISIONS.md D6).
 */
export const MESH_FIRST_DEADLINE_MS = 1_500;

/**
 * Peers raced in parallel for one block — the amplification bound. Holders and
 * caching readers are in the priority list or recently useful; asking everyone
 * cost more without a better hit rate.
 */
export const MAX_PARALLEL_FETCH = 8;

/**
 * Peers that might hold a block, most-recently-seen last. BOUNDED (LRU) rather
 * than removed: it is how reader-caches are found without announcing
 * (SCREENING.md §1c).
 */
export class PeerFallbacks {
  #set = new Set<string>();

  constructor(private readonly max = MAX_PEER_FALLBACKS) {}

  add(addr: string): void {
    if (!addr) return;
    // Delete-then-add moves it to the end: `Set` insertion order makes this an LRU.
    this.#set.delete(addr);
    this.#set.add(addr);
    while (this.#set.size > this.max) {
      const oldest = this.#set.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#set.delete(oldest);
    }
  }

  /** A peer answered — keep it near the front of the queue. */
  touch(addr: string): void {
    if (this.#set.has(addr)) this.add(addr);
  }

  /** Oldest first. */
  all(): string[] {
    return Array.from(this.#set);
  }

  get size(): number { return this.#set.size; }
}

export interface FetchPlan {
  candidates: string[];
  /** Stage 1: peers not known to be registered providers (reader caches). */
  mesh: string[];
  /** Stage 2: everyone else. */
  custody: string[];
}

/**
 * Priority peers first, then fallbacks most-recent first, capped at
 * `MAX_PARALLEL_FETCH` (SCREENING.md §1c: a block not on one of these is a job
 * for repair, not for asking more peers). Without a classifier there is no
 * mesh stage — unknown never refuses a read.
 */
export function planFetch(
  priorityPeers: readonly string[] | undefined,
  fallbacksOldestFirst: readonly string[],
  isProviderAddr?: (addr: string) => boolean,
  maxParallel = MAX_PARALLEL_FETCH,
): FetchPlan {
  const prioritySet = new Set(priorityPeers ?? []);
  const candidates = [
    ...Array.from(prioritySet),
    ...[...fallbacksOldestFirst].reverse().filter(p => !prioritySet.has(p)),
  ].slice(0, maxParallel);
  const mesh = isProviderAddr ? candidates.filter(p => !isProviderAddr(p)) : [];
  const custody = candidates.filter(p => !mesh.includes(p));
  return { candidates, mesh, custody };
}

/**
 * First bytes asked of every candidate. A block this small arrives whole in
 * that one round trip; a larger one is then downloaded from ONE peer. Racing
 * whole blocks sent up to MAX_PARALLEL_FETCH times the bytes read, because the
 * transport cannot cancel a loser (sim/popular-file.ts).
 */
export const PROBE_BYTES = 16 * 1024;

/** No byte from the running download(s) for this long: another peer that answered joins. ASSUMED. */
export const STALL_MS = 2_000;

/** A download still running after this long gets company, then again at each doubling: a trickling peer cannot hold a read. ASSUMED. */
export const SLOW_MS = 8_000;

export interface BlockSource<T> {
  /** Ask for the first PROBE_BYTES: the block itself if that is all of it, undefined if there is more; rejects when the peer cannot serve it. */
  probe(peer: string): Promise<T | undefined>;
  /** The whole block, verified. `progress` on every piece received. */
  whole(peer: string, progress: () => void): Promise<T>;
}

/**
 * Run the plan: ask the mesh first, and custody only when no mesh peer is
 * serving by `meshDeadlineMs`, or the mesh fails or stalls — so a provider is
 * not paid for a read the mesh serves (DECISIONS.md #69; ARCHITECTURE.md §8.1,
 * §11). Custody JOINS the mesh requests still in flight, never replaces them: a
 * fresh WebRTC dial takes ~1.6–2 s (MEASURED, T9 traces 2026-12-20), and
 * abandoning it turned a read that was arriving into "Content not found".
 * `timeoutMs` bounds the whole read.
 */
export function fetchInStages<T>(
  plan: Pick<FetchPlan, 'mesh' | 'custody'>,
  source: BlockSource<T>,
  timeoutMs: number,
  onMeshMiss: () => void,
  meshDeadlineMs = MESH_FIRST_DEADLINE_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const ready: string[] = [];           // answered the probe, not downloading yet
    let probing = 0, running = 0, wanted = 1, over = false;
    let custodyAsked = false;
    let lastByteAt = Date.now();
    let lastError: unknown = new Error('no peers in stage');
    const timers: ReturnType<typeof setTimeout>[] = [];
    const end = (settle: () => void) => {
      if (over) return;
      over = true;
      for (const t of timers) clearTimeout(t);
      clearInterval(stall);
      settle();
    };
    const pump = () => {
      while (!over && running < wanted && ready.length > 0) {
        running++;
        lastByteAt = Date.now();
        source.whole(ready.shift()!, () => { lastByteAt = Date.now(); }).then(
          (v) => end(() => resolve(v)),
          (e) => { lastError = e; running--; next(); },
        );
      }
    };
    const ask = (peers: readonly string[]) => {
      probing += peers.length;
      for (const p of peers) {
        source.probe(p).then(
          (v) => { probing--; if (v !== undefined) end(() => resolve(v)); else { ready.push(p); pump(); } },
          (e) => { lastError = e; probing--; next(); },
        );
      }
    };
    const askCustody = () => {
      if (over || custodyAsked) return;
      custodyAsked = true;
      // Logged by the caller: a silent fall-through is indistinguishable from
      // the mesh never being tried (SCREENING.md §2).
      if (plan.mesh.length > 0) onMeshMiss();
      ask(plan.custody);
    };
    /** Something ended: start what is waiting, and give up only when nothing is left anywhere. */
    const next = () => {
      pump();
      if (over || running > 0 || probing > 0) return;
      askCustody();
      if (running === 0 && probing === 0) end(() => reject(lastError));
    };
    const addOne = () => {
      wanted = running + 1;
      pump();
      if (running < wanted) askCustody();
    };
    const slow = (ms: number) => timers.push(setTimeout(() => { if (running > 0) addOne(); slow(ms * 2); }, ms));

    const stall = setInterval(() => {
      if (running > 0 && Date.now() - lastByteAt >= STALL_MS) { lastByteAt = Date.now(); addOne(); }
    }, STALL_MS / 4);
    slow(SLOW_MS);
    timers.push(setTimeout(() => end(() => reject(new Error(`retrieve timeout after ${timeoutMs}ms`))), timeoutMs));
    if (plan.mesh.length > 0) {
      timers.push(setTimeout(() => { if (running === 0) askCustody(); }, meshDeadlineMs));
      ask(plan.mesh);
    } else {
      askCustody();
      next();
    }
  });
}
