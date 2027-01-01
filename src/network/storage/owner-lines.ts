/**
 * The owner's side of the daily pay (engine/content/day-pay.ts; docs/research/2026-12-29/check-to-payment.md §2): who keeps what of this account's files,
 * signed, at every relay. Without a line a holder earns nothing from it, and keeps it only while it has room to spare (room.ts); so the free gigabyte has lines too.
 *
 * Once an hour, and only what changed. A holder is asked which files it has when one is to be added, or one it still keeps leaves the line; what was deleted it finds out by itself.
 */

import { LINE_AGAIN_DAYS, MAX_LINES, partOf, signLines, type Line, type LinesPost } from '../../engine/content/day-pay';
import { PAID_COPIES } from '../../engine/content/escrow';
import { SLICES_MAX } from '../../engine/content/slices';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { FREE_TIER_BYTES } from '../../engine/content/storage-price';
import { fileWord, lineOf, pairSecret, type PieceBlock } from '../../engine/content/line-names';
import type { SmokeStore } from '../smoke-store';
import { lineAskPayload, MAX_LINE_FILES, type LineAsk } from './line-book';

/** A part of the account's lines that another of its devices signed is only touched when a file was deleted since and that device has not said so for this long. */
export const OTHERS_PART_MS = () => 2 * STORAGE_EPOCH_MS;
/**
 * A line that only grows is changed no sooner: a holder's shelf is signed once a day, and the relays take so many changes of a person a day (relay/day-pay.ts).
 * New lines, those that end and those that lost a file go at once.
 */
export const GROWN_AGAIN_MS = (lines: number) => STORAGE_EPOCH_MS / (lines > 500 ? 1 : 4);
const NOTHING = '0'.repeat(64);

export interface GivenLine { holder: string; part: string; number: number; filesRoot: string; bytes: number; /** The most a version of it that still counts was over. */ stands: number }
/** `holders`: those that were shown to have it, away or not, in the order they came. */
export interface PaidFile { cid: string; /** Not known of one another device placed. */ parts?: readonly string[]; holders: readonly string[]; /** In slices: each holder's, who has other blocks than the next (slice-files.ts). */ numbers?: ReadonlyMap<string, number> }
/** A file as one holder has it. CIDs have no `#`. */
const asHeld = (f: PaidFile, holder: string): string => (f.numbers ? `${f.cid}#${f.numbers.get(holder)}` : f.cid);

export interface OwnerLinesDeps {
  store: Pick<SmokeStore, 'isStarted' | 'askLine'>;
  network: () => string;
  /** The accounts whose keys are here, as key pairs of the engine. */
  owners: () => Array<{ pub: string; priv: string }>;
  /** Bytes the account's last checkpoint pays for, or 0: it has the free gigabyte. Less while the relays take no more (relay/day-pay.ts): a message over that is refused whole, lost copies made again included. */
  reservedOf: (owner: string) => number;
  deviceId: () => string;
  /** Is this file in the account's record, whichever of its devices placed it? */
  isOwn: (owner: string, cid: string) => boolean;
  /** When a file of these accounts was last deleted, by any of their devices. */
  lastWithdrawal: () => number;
  /** Those this device placed, in the order they are covered. */
  filesOf: (owner: string) => PaidFile[];
  /** The blocks this holder has of one of its files; undefined: cannot be read now. */
  blocksOf: (owner: string, file: PaidFile, holder: string) => Promise<PieceBlock[] | undefined>;
  /** Its lease runs, as far as this device knows. */
  isLive: (holder: string) => boolean;
  /** Paused longer than a lease, or leaving for good: it keeps its line only until ten others have the file. */
  goneSoon: (holder: string) => boolean;
  /** The person behind a key; undefined while that is not known. A line for a device of the same person pays nothing. */
  personOf: (pub: string) => string | undefined;
  addrOf: (pub: string) => string | undefined;
  findAddresses: (pubs: string[]) => Promise<unknown>;
  sign: (payload: string, owner: string) => string;
  /** The lines each referee has from this owner; undefined when one did not answer. */
  given: (owner: string) => Promise<GivenLine[][] | undefined>;
  /** What each referee says; undefined: no answer. */
  post: (p: LinesPost) => Promise<Array<string | undefined>>;
}

/**
 * Which files are on whose line: up to ten holders a file, or all of one in slices, which has more than ten for the room of five, in all no more than ten times what is reserved, or the relays take nothing. Files in the order
 * they are covered, so what does not fit is the newest. Of the holders those that are there first, and of them who has a line already. One that is away
 * keeps its line until ten others have the file: to an app that has just started everybody is away. `stands`: what each one's line still takes up at the
 * relays, given up in the last days or not; only what comes on top of it needs room.
 */
export function planLines(
  files: ReadonlyArray<{ file: PaidFile; bytes: number }>, reserved: number, holder: { lined(h: string): boolean; live(h: string): boolean; paid(h: string): boolean },
  stands: ReadonlyMap<string, number> = new Map(),
): Map<string, PaidFile[]> {
  const out = new Map<string, PaidFile[]>(), planned = new Map<string, number>();
  let left = PAID_COPIES * reserved - [...stands.values()].reduce((n, b) => n + b, 0);
  for (const { file, bytes } of files) {
    const rank = (h: string): number => (holder.live(h) ? (holder.lined(h) ? 0 : 1) : holder.lined(h) ? 2 : 3);
    const first = [0, 1, 2].flatMap(k => file.holders.filter(h => holder.paid(h) && rank(h) === k)).slice(0, file.numbers ? SLICES_MAX : PAID_COPIES);
    for (const h of first) {
      const mine = out.get(h) ?? [];
      const had = planned.get(h) ?? 0, room = stands.get(h) ?? 0, more = Math.max(room, had + bytes) - Math.max(room, had);
      if ((more > 0 && more > left) || mine.length >= MAX_LINE_FILES) continue;
      left -= more;
      planned.set(h, had + bytes);
      mine.push(file);
      out.set(h, mine);
    }
  }
  return out;
}

/** The lines of one part, as each referee has them. */
class Given {
  constructor(private readonly at: ReadonlyArray<ReadonlyMap<string, GivenLine>>) {}
  private all(h: string): GivenLine[] { return this.at.flatMap(m => m.get(h) ?? []); }
  has(h: string): boolean { return this.all(h).some(l => l.bytes > 0); }
  holders(): string[] { return [...new Set(this.at.flatMap(m => [...m.keys()]))].filter(h => this.has(h)); }
  /** What all of them have alike. */
  alike(h: string): GivenLine | undefined {
    const l = this.all(h);
    return l.length === this.at.length && l.every(x => x.number === l[0]!.number && x.filesRoot === l[0]!.filesRoot && x.bytes === l[0]!.bytes) ? l[0] : undefined;
  }
  /** The newest any of them has. */
  last(h: string): { filesRoot: string; bytes: number } | undefined {
    const l = this.all(h).sort((a, b) => b.number - a.number)[0];
    return l && l.bytes > 0 ? { filesRoot: l.filesRoot, bytes: l.bytes } : undefined;
  }
  newestOf(h: string): number { return Math.max(0, ...this.all(h).map(l => l.number)); }
  newest(): number { return Math.max(0, ...this.at.flatMap(m => [...m.values()].map(l => l.number))); }
  stands(): Map<string, number> { return new Map([...new Set(this.at.flatMap(m => [...m.keys()]))].map(h => [h, Math.max(...this.all(h).map(l => l.stands))])); }
}

export class OwnerLines {
  private running = false;
  /** `owner holder part` → the files both keep to. In memory: after a start a holder is asked once more, if anything changed. */
  private readonly agreed = new Map<string, Set<string>>();
  /** `owner holder part` of another device → the last deletion it was looked at for. */
  private readonly lookedAt = new Map<string, number>();
  constructor(private readonly deps: OwnerLinesDeps) {}

  /** Returns how many lines were given. */
  async round(now = Date.now()): Promise<number> {
    if (this.running || !this.deps.store.isStarted()) return 0;
    this.running = true;
    let n = 0;
    try { for (const o of this.deps.owners()) n += await this.forOwner(o, now); } finally { this.running = false; }
    return n;
  }

  private async forOwner(owner: { pub: string; priv: string }, now: number): Promise<number> {
    const { deps } = this, part = partOf(owner.pub, deps.deviceId());
    const answers = await deps.given(owner.pub);
    if (!answers?.length) return 0;
    const reserved = Math.max(deps.reservedOf(owner.pub), FREE_TIER_BYTES);   // after the answers: they may say that less is taken now
    const inPart = (p: string) => new Given(answers.map(a => new Map(a.filter(l => l.part === p).map(l => [l.holder, l]))));
    const own = inPart(part), others = [...new Set(answers.flat().filter(l => l.part !== part && l.stands > 0).map(l => l.part))];
    const taken = others.reduce((n, p) => n + [...inPart(p).stands().values()].reduce((s, b) => s + b, 0), 0);

    const blocks = new Map<string, PieceBlock[]>(), sized: Array<{ file: PaidFile; bytes: number }> = [], unsure = new Set<string>();
    for (const file of deps.filesOf(owner.pub)) {
      if (file.holders.length === 0) continue;
      let bytes = 0;
      for (const h of file.numbers ? file.holders : file.holders.slice(0, 1)) {
        const b = await deps.blocksOf(owner.pub, file, h);
        // Its holders' lines stay as they are, or one manifest that cannot be read now would take a file off all of them.
        if (!b) { for (const x of file.holders) unsure.add(x); bytes = 0; break; }
        blocks.set(asHeld(file, h), b);
        bytes = b.reduce((s, x) => s + x.size, 0);   // the slices of a file are all of one size
      }
      if (bytes > 0) sized.push({ file, bytes });
    }
    const me = deps.personOf(owner.pub), lined = (h: string) => own.has(h);
    const plan = planLines(sized, reserved - taken / PAID_COPIES, { lined, live: h => deps.isLive(h) && !deps.goneSoon(h), paid: h => { const p = deps.personOf(h); return p === undefined ? lined(h) : p !== me; } }, own.stands());
    await deps.findAddresses([...plan.keys()].filter(h => !deps.addrOf(h))).catch(() => 0);

    const lines: Line[] = [];
    // An account with lines has files: seeing none, this device has not read its own record yet.
    if (sized.length > 0) for (const h of own.holders()) {
      if (!plan.has(h) && !unsure.has(h)) { lines.push({ holder: h, filesRoot: NOTHING, bytes: 0 }); this.agreed.delete(`${owner.pub} ${h} ${part}`); }
    }
    const soon = now - GROWN_AGAIN_MS([own, ...others.map(inPart)].reduce((k, g) => k + g.holders().length, 0)), waits = (holder: string, files: readonly PaidFile[]): boolean => {
      const had = own.alike(holder), kept = this.agreed.get(`${owner.pub} ${holder} ${part}`), cids = new Set(files.map(f => asHeld(f, holder)));
      return !!had && had.bytes > 0 && had.number > soon && files.reduce((n, f) => n + blocks.get(asHeld(f, holder))!.reduce((s, b) => s + b.size, 0), 0) > had.bytes && (!kept || [...kept].every(c => cids.has(c)));
    };
    for (const [holder, files] of plan) if (!unsure.has(holder) && !waits(holder, files)) await this.add(lines, owner, part, holder, files, blocks, own);
    let n = await this.give(owner.pub, part, lines, Math.max(now, own.newest() + 1));
    for (const p of others) n += await this.afterDeletion(owner, p, inPart(p), now);
    return n;
  }

  /**
   * A file placed by another device of this account was deleted here or there, and that device has not come back: its holders' lines say more than they
   * have, and would pay nothing for all the rest. They tell what is left, and this device signs for it in that one's place.
   */
  private async afterDeletion(owner: { pub: string; priv: string }, part: string, given: Given, now: number): Promise<number> {
    const { deps } = this, at = deps.lastWithdrawal(), lines: Line[] = [];
    if (now - at < OTHERS_PART_MS()) return 0;
    for (const holder of given.holders()) {
      const key = `${owner.pub} ${holder} ${part}`;
      if (given.newestOf(holder) > at || this.lookedAt.get(key) === at || !deps.isLive(holder)) continue;
      if (!deps.addrOf(holder)) await deps.findAddresses([holder]).catch(() => 0);
      const to = deps.addrOf(holder);
      if (!to) continue;
      try {
        const list = JSON.parse(new TextDecoder().decode(await this.ask(to, owner, part, holder, [], ''))) as unknown;
        const files: PaidFile[] = [], blocks = new Map<string, PieceBlock[]>();
        for (const cid of new Set(Array.isArray(list) ? list.slice(0, MAX_LINE_FILES) : [])) {
          if (typeof cid !== 'string' || !deps.isOwn(owner.pub, cid)) continue;
          const file = { cid, holders: [holder] }, b = await deps.blocksOf(owner.pub, file, holder);
          if (!b) throw new Error('one of its files cannot be read now');
          files.push(file);
          blocks.set(cid, b);
        }
        await this.add(lines, owner, part, holder, files, blocks, given);
        this.lookedAt.set(key, at);
      } catch (e) { console.log(`[StorageManager] ${holder.slice(0, 12)}… does not say what is left of another device's files: ${e instanceof Error ? e.message : String(e)}`); }
    }
    return this.give(owner.pub, part, lines, Math.max(now, given.newest() + 1));
  }

  private async add(lines: Line[], owner: { pub: string; priv: string }, part: string, holder: string, files: PaidFile[], blocks: ReadonlyMap<string, PieceBlock[]>, given: Given): Promise<void> {
    const had = given.alike(holder);
    let line: { filesRoot: string; bytes: number } | undefined;
    try { line = await this.lineFor(owner, part, holder, files, blocks, had); } catch (e) {
      console.log(`[StorageManager] No new line for ${holder.slice(0, 12)}… yet: ${e instanceof Error ? e.message : String(e)}`);
      // The relays differ about the one there is: said again, or its shelf falls at one of them.
      line = had ? undefined : given.last(holder);
    }
    if (line) lines.push({ holder, ...line });
  }

  private ask(to: string, owner: { pub: string }, part: string, holder: string, files: string[], words: string): Promise<Uint8Array> {
    const q: Omit<LineAsk, 'sig'> = { owner: owner.pub, part, holder, to, ts: Date.now(), files, words };
    return this.deps.store.askLine(to, { ...q, sig: this.deps.sign(lineAskPayload(this.deps.network(), q), owner.pub) }, files.length);
  }

  /** Undefined: the line there is stands. Throws when the holder must be asked and does not answer. */
  private async lineFor(owner: { pub: string; priv: string }, part: string, holder: string, files: PaidFile[], blocks: ReadonlyMap<string, PieceBlock[]>, had: GivenLine | undefined): Promise<{ filesRoot: string; bytes: number } | undefined> {
    const { deps } = this, network = deps.network(), secret = pairSecret(network, owner, holder), key = `${owner.pub} ${holder} ${part}`;
    const of = (fs: PaidFile[]) => (fs.length === 0 ? { filesRoot: NOTHING, bytes: 0 } : lineOf(secret, fs.map(f => blocks.get(asHeld(f, holder))!)));
    const old = !!had && had.number < Date.now() - LINE_AGAIN_DAYS * STORAGE_EPOCH_MS;
    const same = (l: { filesRoot: string; bytes: number }) => !old && l.filesRoot === had?.filesRoot && l.bytes === had!.bytes;
    const all = of(files);
    if (same(all)) return undefined;
    const kept = this.agreed.get(key);
    let set = files;
    const now = new Set(files.map(f => asHeld(f, holder)));
    if (files.length > 0 && (!kept || ![...now].every(c => kept.has(c)) || [...kept].some(c => !now.has(c) && deps.isOwn(owner.pub, c.split('#')[0]!)))) {
      const to = deps.addrOf(holder);
      if (!to) throw new Error('its address is not known');
      const bits = await this.ask(to, owner, part, holder, files.map(f => f.cid), files.map(f => fileWord(secret, blocks.get(asHeld(f, holder))!)).join(''));
      set = files.filter((_, i) => bits[i >> 3]! & (1 << (i & 7)));
      if (set.length < files.length) console.log(`[StorageManager] ${holder.slice(0, 12)}… has ${set.length} of ${files.length} file(s) ready for its line`);
    }
    this.agreed.set(key, new Set(set.map(f => asHeld(f, holder))));
    const line = of(set);
    return same(line) || (line.bytes === 0 && !had) ? undefined : line;
  }

  private async give(owner: string, part: string, lines: Line[], number: number): Promise<number> {
    const { deps } = this;
    // What makes room goes first.
    lines.sort((a, b) => a.bytes - b.bytes);
    for (let i = 0; i < lines.length; i += MAX_LINES) {
      const post = signLines({ network: deps.network(), owner, part, number, lines: lines.slice(i, i + MAX_LINES) }, p => deps.sign(p, owner));
      const said = await deps.post(post);
      if (said.length === 0 || said.some(s => s !== 'stored')) {
        console.warn(`[StorageManager] ${post.lines.length} line(s) of ${owner.slice(0, 12)}… not at every relay (${said.map(s => s ?? 'no answer').join(', ')}): given again within the hour`);
        return 0;
      }
    }
    if (lines.length > 0) console.log(`[StorageManager] ${lines.length} line(s) of ${owner.slice(0, 12)}… given to the relays`);
    return lines.length;
  }
}

/** The blocks of this account's own files, for its lines: from each file's manifest, read once. */
export class OwnPieces {
  private readonly known = new Map<string, PieceBlock[]>();
  constructor(
    private readonly store: Pick<SmokeStore, 'notes'>,
    /** The file's manifest block and what it lists; undefined: cannot be read now. */
    private readonly read: (owner: string, cid: string, from: readonly string[]) => Promise<PieceBlock[] | undefined>,
  ) {}

  async of(owner: string, file: PaidFile): Promise<PieceBlock[] | undefined> {
    let b = this.known.get(file.cid) ?? await this.noted(file.cid);
    if (!b) {
      b = await this.read(owner, file.cid, file.holders);
      if (!b) return undefined;
      if (file.parts) await this.store.notes.write('own-pieces', file.cid, new TextEncoder().encode(JSON.stringify(b)));
    }
    this.known.set(file.cid, b);
    return b;
  }
  private async noted(cid: string): Promise<PieceBlock[] | undefined> {
    const raw = await this.store.notes.read('own-pieces', cid);
    try { return raw && JSON.parse(new TextDecoder().decode(raw)) as PieceBlock[]; } catch { return undefined; }
  }

  /** Files that are no longer this device's. */
  async forget(files: { has(cid: string): boolean }): Promise<void> {
    for (const c of this.known.keys()) if (!files.has(c)) this.known.delete(c);
    for (const c of await this.store.notes.list('own-pieces')) if (!files.has(c)) await this.store.notes.drop('own-pieces', c);
  }
}
