/**
 * A server's own chain (storage-node.md §3, engine/core/head-check.ts → publishQuorum): its next block is created
 * only once the block before it is held by the publish quorum of its relays, and one write at a time, from creating
 * the block until it is saved, so two writers never build on one head. The browser sets no gate: its writes run as
 * they always have.
 */
import type { Block } from '../../engine/core/block';
import { MAX_FUTURE_SKEW_MS } from '../../engine/core/timestamps';

export interface OwnWriteGate {
  /** Runs `write` if `pub`'s chain may take its next block now; undefined when not yet (the caller's own loop retries). */
  run<T>(pub: string, write: () => Promise<T>): Promise<T | undefined>;
  /** The relays' head index for `pub`, from enough of them to count; undefined when too few answered. */
  relayHeadIndex(pub: string): Promise<number | undefined>;
}

/** `write` through `gate` when there is one; without one, exactly `write()`. */
export function gated<T>(gate: OwnWriteGate | undefined, pub: string, write: () => Promise<T>): Promise<T | undefined> {
  return gate ? gate.run(pub, write) : write();
}

/** After a block is written, how long before its relays are first asked whether they hold it. ASSUMED. */
export const FIRST_ASK_MS = 2_000;
/** The longest wait between two asks about one head: relays down for hours cost one round per this. ASSUMED. */
export const MAX_ASK_INTERVAL_MS = 5 * 60_000;

export interface QuorumGateDeps {
  /** The chains this gate rules (the server's own); any other write runs ungated. */
  governs(pub: string): boolean;
  chain(pub: string): readonly Block[];
  /** One round: does the publish quorum hold block `hash` now? */
  onQuorum(hash: string): Promise<boolean>;
  relayHeadIndex(pub: string): Promise<number | undefined>;
  /** Durable before it resolves. */
  save(block: Block): Promise<void>;
  publish(block: Block): void;
  /** What an operator must see: every write waits while a head is refused (SCREENING.md §2, §27). */
  log?(m: string): void;
  now?(): number;
  /** Runs `fn` after `ms`; returns the cancel. */
  later?(fn: () => void, ms: number): () => void;
}

const timer = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  (t as { unref?: () => void }).unref?.();
  return () => clearTimeout(t);
};

interface Ask { hash: string; index: number; since: number; at: number; interval: number; refused: boolean; cancel: () => void }

export class QuorumWriteGate implements OwnWriteGate {
  /** Per chain: the newest head known to be on the quorum, never asked about again. One entry per governed chain. */
  private readonly confirmed = new Map<string, string>();
  /**
   * Per chain: the unconfirmed head, since when it waits, when it may next be asked about, and whether the relays
   * refused it yet. Replaced per head, removed on confirmation. Its timer asks even when nothing more is written: a
   * block lost on the way while the connection stays up would otherwise wait on no relay for the next write.
   */
  private readonly asks = new Map<string, Ask>();
  /** Per governed chain: when the relays' head may next be asked for after too few answered; removed on an answer. */
  private readonly headAsks = new Map<string, { at: number; interval: number }>();
  /** Per chain: the end of the queue of writes; removed when the last one ends. */
  private readonly tails = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(private readonly d: QuorumGateDeps) {}

  private now(): number { return this.d.now?.() ?? performance.now(); }
  private log(m: string): void { (this.d.log ?? ((l: string) => console.warn(`[OwnWrites] ${l}`)))(m); }

  /** The head the relays refused that every write of `pub` waits for, and since when; undefined when none was refused. */
  waiting(pub: string): { index: number; waitedMs: number } | undefined {
    const ask = this.asks.get(pub);
    return ask?.refused ? { index: ask.index, waitedMs: this.now() - ask.since } : undefined;
  }

  /** The quorum holds `hash` (a caller that waited for it): writing on it asks nothing. */
  confirm(pub: string, hash: string): void {
    this.confirmed.set(pub, hash);
    const ask = this.asks.get(pub);
    if (ask?.hash !== hash) return;   // a newer head still waits
    ask.cancel();
    this.asks.delete(pub);
  }

  /** Asks whether the head is on the quorum, sending it again until it is; writes nothing. */
  async settle(pub: string): Promise<void> { await this.run(pub, async () => undefined); }

  private setAsk(pub: string, ask: Omit<Ask, 'cancel'>): void {
    this.asks.get(pub)?.cancel();
    const cancel = this.stopped ? () => {} : (this.d.later ?? timer)(() => {
      const due = this.asks.get(pub);
      if (this.stopped || due?.hash !== ask.hash) return;
      due.at = Math.min(due.at, this.now());   // a timer may fire a moment early
      this.settle(pub).catch((e: unknown) => this.log(`own chain #${ask.index} not asked about: ${(e as Error).message}`));
    }, ask.interval);
    this.asks.set(pub, { ...ask, cancel });
  }

  async run<T>(pub: string, write: () => Promise<T>): Promise<T | undefined> {
    if (!this.d.governs(pub)) return write();
    const before = this.tails.get(pub) ?? Promise.resolve();
    let release!: () => void;
    const tail = before.then(() => new Promise<void>(r => { release = r; }));
    this.tails.set(pub, tail);
    await before;
    try {
      if (this.stopped || !await this.mayWrite(pub) || this.stopped) return undefined;
      const from = this.d.chain(pub).at(-1)?.index ?? -1;
      try { return await write(); } finally { await this.saveWritten(pub, from); }
    } finally {
      release();
      if (this.tails.get(pub) === tail) this.tails.delete(pub);
    }
  }

  private async mayWrite(pub: string): Promise<boolean> {
    const head = this.d.chain(pub).at(-1);
    if (!head || this.confirmed.get(pub) === head.hash) return true;
    const ask = this.asks.get(pub);
    if (ask?.hash === head.hash && this.now() < ask.at) return false;
    if (await this.d.onQuorum(head.hash)) { this.confirm(pub, head.hash); return true; }
    // Saved but perhaps never gossiped (relays down when it was written): send it again, ask later.
    this.d.publish(head);
    const same = ask?.hash === head.hash;
    const interval = same ? Math.min(ask.interval * 2, MAX_ASK_INTERVAL_MS) : FIRST_ASK_MS;
    const since = same ? ask.since : this.now();
    this.setAsk(pub, { hash: head.hash, index: head.index, since, at: this.now() + interval, interval, refused: true });
    const ahead = head.timestamp - Date.now();
    this.log(`own chain #${head.index} is not on the publish quorum of its relays after ${Math.round((this.now() - since) / 1000)} s:`
      + ` sent again, every own-chain write waits, next ask in ${interval / 1000} s`
      + (ahead > MAX_FUTURE_SKEW_MS ? `; it is dated ${Math.round(ahead / 60_000)} min ahead of this clock, and relays hold`
        + ' such a block back until then: check the system clock' : ''));
    return false;
  }

  private async saveWritten(pub: string, from: number): Promise<void> {
    const chain = this.d.chain(pub);
    let i = chain.length;
    while (i > 0 && chain[i - 1]!.index > from) i--;
    const written = chain.slice(i);
    const head = written.at(-1);
    if (!head) return;
    const at = this.now() + FIRST_ASK_MS;
    this.setAsk(pub, { hash: head.hash, index: head.index, since: this.now(), at, interval: FIRST_ASK_MS, refused: false });
    try {
      for (const b of written) await this.d.save(b);
    } catch (e) {
      // Not thrown on: a disk error would end the process from a timer. Unsaved means not gossiped; the next ask
      // sends the head again, saved first.
      this.log(`own chain #${head.index} not saved: ${(e as Error).message}; saved and sent again at the next ask`);
      return;
    }
    for (const b of written) this.d.publish(b);
  }

  async relayHeadIndex(pub: string): Promise<number | undefined> {
    if (this.stopped) return undefined;
    if (!this.d.governs(pub)) return this.d.relayHeadIndex(pub);
    const wait = this.headAsks.get(pub);
    if (wait && this.now() < wait.at) return undefined;
    const stated = await this.d.relayHeadIndex(pub).catch(() => undefined);
    if (stated !== undefined) { this.headAsks.delete(pub); return stated; }
    // Relays down for hours: a claim loop asks one round per interval, as the writes do.
    const interval = wait ? Math.min(wait.interval * 2, MAX_ASK_INTERVAL_MS) : FIRST_ASK_MS;
    this.headAsks.set(pub, { at: this.now() + interval, interval });
    return undefined;
  }

  /** No write starts after this; resolves once the one under way is saved. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const ask of this.asks.values()) ask.cancel();
    await Promise.all([...this.tails.values()]);
  }
}
