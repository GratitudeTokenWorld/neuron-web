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
 * Run the plan: race the mesh under `meshDeadlineMs`, and only on a miss race
 * custody — so a provider is never paid for a read the mesh would have served
 * (DECISIONS.md #69) and popular reads come off the custody fleet
 * (ARCHITECTURE.md §8.1, §11). `timeoutMs` bounds the whole read.
 */
export async function fetchInStages<T>(
  plan: Pick<FetchPlan, 'mesh' | 'custody'>,
  fetchFromPeer: (peer: string) => Promise<T>,
  timeoutMs: number,
  onMeshMiss: () => void,
  meshDeadlineMs = MESH_FIRST_DEADLINE_MS,
): Promise<T> {
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`retrieve timeout after ${timeoutMs}ms`)), timeoutMs));

  const tryStage = async (stage: readonly string[], budgetMs: number): Promise<T> => {
    if (stage.length === 0) throw new Error('no peers in stage');
    const deadline = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('stage deadline')), budgetMs));
    return Promise.race([Promise.any(stage.map(fetchFromPeer)), deadline]);
  };

  if (plan.mesh.length > 0) {
    const mesh = Promise.any(plan.mesh.map(fetchFromPeer));
    mesh.catch(() => { /* raced below; a miss is reported there */ });
    const deadline = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('stage deadline')), meshDeadlineMs));
    try {
      return await Promise.race([mesh, deadline, timeout]);
    } catch {
      // Logged by the caller: a silent fall-through is indistinguishable from
      // the mesh never being tried (SCREENING.md §2).
      onMeshMiss();
      // Custody JOINS the mesh fetches still in flight rather than replacing
      // them: a fresh WebRTC dial takes ~1.6–2 s through the relay (MEASURED,
      // T9 traces 2026-12-20) against this deadline, and with no custody peer
      // abandoning it turned a read that was arriving into "Content not found".
      const custody = tryStage(plan.custody, timeoutMs);
      custody.catch(() => { /* raced below */ });
      return Promise.race([Promise.any([mesh, custody]), timeout]);
    }
  }
  return Promise.race([tryStage(plan.custody, timeoutMs), timeout]);
}
