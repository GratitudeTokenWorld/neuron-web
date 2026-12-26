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
 * Holders the file's owner listed (D32 (a)) asked for one block, in the first
 * stage. ASSUMED: with half the list stale, 6 find a holder above 99 % of the
 * time (sim/popular-file.ts), and two places stay for reader caches.
 */
export const MAX_LISTED_FIRST = 6;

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
  /** Stage 1: holders the owner listed, and peers not known to be registered providers (reader caches). */
  mesh: string[];
  /** Stage 2: everyone else. */
  custody: string[];
  /** Named by a holder list, so not trusted to hold the others back (fetchInStages). */
  listed?: string[];
  /** Served this file's previous block: waited for, up to the mesh deadline, before another is started. */
  first?: string;
}

/**
 * Priority peers first, then fallbacks most-recent first, capped at
 * `MAX_PARALLEL_FETCH` (SCREENING.md §1c: a block not on one of these is a job
 * for repair, not for asking more peers). Without a classifier there is no
 * mesh stage — unknown never refuses a read.
 *
 * `listed` (the owner's holder list) only ADDS probes: every candidate of the
 * plan without it is still asked, so a wholly false list hides no source.
 * `served` is the peer that served this file's previous block.
 */
export function planFetch(
  priorityPeers: readonly string[] | undefined,
  fallbacksOldestFirst: readonly string[],
  isProviderAddr?: (addr: string) => boolean,
  maxParallel = MAX_PARALLEL_FETCH,
  listed: readonly string[] = [],
  served?: string,
): FetchPlan {
  const prioritySet = new Set(priorityPeers ?? []);
  const candidates = [
    ...Array.from(prioritySet),
    ...[...fallbacksOldestFirst].reverse().filter(p => !prioritySet.has(p)),
  ].slice(0, maxParallel);
  const mesh = isProviderAddr ? candidates.filter(p => !isProviderAddr(p)) : [];
  const ahead = [...new Set([...(served ? [served] : []), ...listed])].slice(0, MAX_LISTED_FIRST);
  if (ahead.length === 0) return { candidates, mesh, custody: candidates.filter(p => !mesh.includes(p)) };
  const stage1 = [...new Set([...ahead, ...mesh])].slice(0, maxParallel);
  const rest = candidates.filter(p => !stage1.includes(p));
  return { candidates: [...stage1, ...rest], mesh: stage1, custody: rest, listed: [...listed], first: served };
}

/**
 * First bytes asked of every candidate. A block this small arrives whole in
 * that one round trip; a larger one is then downloaded from ONE peer. Racing
 * whole blocks sent up to MAX_PARALLEL_FETCH times the bytes read, because the
 * transport cannot cancel a loser (sim/popular-file.ts).
 */
export const PROBE_BYTES = 16 * 1024;

/** The running download(s) are judged over windows this long: nothing received, or too little, and another peer joins. ASSUMED. */
export const STALL_MS = 2_000;

/**
 * Below this the running downloads are stalled: a chunk could not arrive within
 * a read's 600 s (DERIVED). "Any byte" as the test let one byte a second hold a
 * read. Judged on their sum, so a reader's own slow link is not a stall sooner.
 */
export const MIN_BYTES_PER_S = Math.ceil(8 * 1024 * 1024 / 600);

/** Once a listed peer has disappointed, others get this long to answer before a second listed one starts: a fresh dial takes ~1.6–2 s (T9). */
export const OUTSIDER_GRACE_MS = 3_000;

/** A download still running after this long gets company, then again at each doubling: a trickling peer cannot hold a read. ASSUMED. */
export const SLOW_MS = 8_000;

export interface BlockSource<T> {
  /** Ask for the first PROBE_BYTES: the block itself if that is all of it, undefined if there is more; rejects when the peer cannot serve it. */
  probe(peer: string): Promise<T | undefined>;
  /** The whole block, verified. `progress` with the size of every piece received. */
  whole(peer: string, progress: (bytes: number) => void): Promise<T>;
  /** The read ended without this peer, which had been sending below MIN_BYTES_PER_S. */
  tooSlow?(peer: string): void;
}

/**
 * Run the plan: ask the mesh first, and custody only when no mesh peer is
 * serving by `meshDeadlineMs`, or the mesh fails or stalls — so a provider is
 * not paid for a read the mesh serves (DECISIONS.md #69; ARCHITECTURE.md §8.1,
 * §11). Custody JOINS the mesh requests still in flight, never replaces them: a
 * fresh WebRTC dial takes ~1.6–2 s (MEASURED, T9 traces 2026-12-20), and
 * abandoning it turned a read that was arriving into "Content not found".
 *
 * A listed peer never holds the others back: custody is asked at the deadline
 * unless its download is moving, and at its first stall, failure or SLOW_MS at
 * the latest; every later pick prefers a peer no list named.
 * `timeoutMs` bounds the whole read.
 */
export function fetchInStages<T>(
  plan: Pick<FetchPlan, 'mesh' | 'custody' | 'listed' | 'first'>,
  source: BlockSource<T>,
  timeoutMs: number,
  onMeshMiss: () => void,
  meshDeadlineMs = MESH_FIRST_DEADLINE_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const listed = new Set(plan.listed);
    const ready: string[] = [];           // answered the probe, not downloading yet
    const running = new Map<string, { since: number; bytes: number }>();
    let probing = 0, othersProbing = 0, wanted = 1, started = false, over = false;
    let awaited = plan.first;
    let custodyAsked = false;
    let othersUntil = 0;
    let windowAt = Date.now(), windowBytes = 0, slowWindows = 0;
    let lastError: unknown = new Error('no peers in stage');
    const timers: ReturnType<typeof setTimeout>[] = [];
    const end = (settle: () => void, winner?: string) => {
      if (over) return;
      over = true;
      for (const t of timers) clearTimeout(t);
      clearInterval(stall);
      for (const [p, d] of running) {
        const ms = Date.now() - d.since;
        if (p !== winner && ms >= STALL_MS && d.bytes < MIN_BYTES_PER_S * ms / 1_000) source.tooSlow?.(p);
      }
      settle();
    };
    const onlyListedRun = () => running.size > 0 && [...running.keys()].every(p => listed.has(p));
    /** The next peer to download from, or undefined to wait for a better one. */
    const pick = (): string | undefined => {
      if (awaited !== undefined) return undefined;
      if (!started) return ready.shift();
      const i = ready.findIndex(p => !listed.has(p));
      if (i >= 0) return ready.splice(i, 1)[0];
      if (running.size > 0 && othersProbing > 0 && Date.now() < othersUntil) return undefined;
      return ready.shift();
    };
    const pump = () => {
      while (!over && running.size < wanted) {
        const peer = pick();
        if (peer === undefined) return;
        started = true;
        const download = { since: Date.now(), bytes: 0 };
        running.set(peer, download);
        windowAt = Date.now(); windowBytes = 0;
        source.whole(peer, (n) => { download.bytes += n; windowBytes += n; }).then(
          (v) => end(() => resolve(v), peer),
          (e) => { lastError = e; running.delete(peer); if (listed.has(peer)) askCustody(); next(); },
        );
      }
    };
    const ask = (peers: readonly string[]) => {
      const others = peers.filter(p => !listed.has(p)).length;
      probing += peers.length; othersProbing += others;
      for (const p of peers) {
        const answered = () => {
          probing--;
          if (!listed.has(p)) othersProbing--;
          if (p === awaited) { awaited = undefined; return true; }
          return false;
        };
        source.probe(p).then(
          (v) => {
            const wasAwaited = answered();
            if (v !== undefined) { end(() => resolve(v), p); return; }
            if (wasAwaited) ready.unshift(p); else ready.push(p);
            pump();
          },
          (e) => { lastError = e; answered(); next(); },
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
      if (over || running.size > 0 || probing > 0) return;
      askCustody();
      if (running.size === 0 && probing === 0) end(() => reject(lastError));
    };
    const addOne = () => {
      if (onlyListedRun()) {
        askCustody();
        if (othersUntil === 0) {
          othersUntil = Date.now() + OUTSIDER_GRACE_MS;
          timers.push(setTimeout(pump, OUTSIDER_GRACE_MS));
        }
      }
      wanted = running.size + 1;
      pump();
      if (running.size < wanted) askCustody();
    };
    const slow = (ms: number) => timers.push(setTimeout(() => { if (running.size > 0) addOne(); slow(ms * 2); }, ms));

    const stall = setInterval(() => {
      const ms = Date.now() - windowAt, bytes = windowBytes;
      if (running.size === 0 || ms < STALL_MS) return;
      windowAt = Date.now(); windowBytes = 0;
      if (bytes === 0) { addOne(); return; }
      if (bytes >= MIN_BYTES_PER_S * ms / 1_000) return;
      // Trickling: company after 1, 2, 4, 8 … windows, so a reader's slow link is not split ever further.
      slowWindows++;
      if ((slowWindows & (slowWindows - 1)) === 0) addOne();
    }, STALL_MS / 4);
    slow(SLOW_MS);
    timers.push(setTimeout(() => end(() => reject(new Error(`retrieve timeout after ${timeoutMs}ms`))), timeoutMs));
    if (plan.mesh.length > 0) {
      timers.push(setTimeout(() => {
        awaited = undefined;
        pump();
        const got = [...running.values()].reduce((n, d) => n + d.bytes, 0);
        if (running.size === 0 || (onlyListedRun() && got < MIN_BYTES_PER_S * meshDeadlineMs / 1_000)) askCustody();
      }, meshDeadlineMs));
      ask(plan.mesh);
    } else {
      askCustody();
      next();
    }
  });
}
