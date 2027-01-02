/**
 * The owner's side of the daily pay (engine/content/day-pay.ts; docs/research/2026-12-29/check-to-payment.md §2): who keeps what of this account's files,
 * signed, at every relay. Without a line a holder earns nothing from it, and keeps it only while it has room to spare (room.ts); so the free gigabyte has lines too.
 *
 * Once an hour, and only what changed. A holder is asked which files it has when one is to be added, or one it still keeps leaves the line; what was deleted it finds out by itself.
 */

import { FREE_SMALL_BYTES } from '../../engine/content/gives';
import { LINE_AGAIN_DAYS, MAX_LINES, partOf, restOf, signLines, type Line, type LinesPost } from '../../engine/content/day-pay';
import { REDUNDANCY_TARGET } from '../../engine/content/custody';
import { SLICES_AIM } from '../../engine/content/slices';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { fileWord, lineOf, pairSecret, type PieceBlock } from '../../engine/content/line-names';
import type { SmokeStore } from '../smoke-store';
import { numbersIn, parseHolderList } from '../../engine/content/holder-list';
import { lineAskPayload, LISTS_AT_ONCE, MAX_LINE_FILES, type LineAsk } from './line-book';
import { listIsSigned } from './stand-in';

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
export interface PaidFile { cid: string; /** Not known of one another device placed. */ parts?: readonly string[]; holders: readonly string[]; /** In slices: each holder's, who has other blocks than the next (slice-files.ts). */ numbers?: ReadonlyMap<string, number>; /** Its slice lists, when another device placed it. */ lists?: readonly string[] }
/** A file as one holder has it. CIDs have no `#`. */
const asHeld = (f: PaidFile, holder: string): string => (f.numbers ? `${f.cid}#${f.numbers.get(holder)}` : f.cid);

export interface OwnerLinesDeps {
  store: Pick<SmokeStore, 'isStarted' | 'askLine'>;
  network: () => string;
  /** The accounts whose keys are here, as key pairs of the engine. */
  owners: () => Array<{ pub: string; priv: string }>;
  deviceId: () => string;
  /** Is this file in the account's record, whichever of its devices placed it? */
  isOwn: (owner: string, cid: string) => boolean;
  /** Is it kept in slices, by that record? */
  inSlices: (cid: string) => boolean;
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
  /** The lines each referee has from this owner, and the bytes it would have on them at most (`MyPay.list`); undefined when one did not answer. */
  given: (owner: string) => Promise<Array<{ lines: GivenLine[]; list: number }> | undefined>;
  /** What each referee says; undefined: no answer. */
  post: (p: LinesPost) => Promise<Array<string | undefined>>;
}

/**
 * Which files are on whose line: up to ten holders a file, or fifty of one in slices: as many as the fee counts (kept.ts). In all no more than what is reserved, or the relays take nothing. Files in the order
 * they are covered, so what does not fit is the newest. Of the holders those that are there first, and of them who has a line already. One that is away
 * keeps its line until ten others have the file: to an app that has just started everybody is away. `stands`: what each one's line still takes up at the
 * relays, given up in the last days or not; only what comes on top of it needs room. `now`: what each one's line is over today: while there is more than may be, none grows, also not
 * one the relays ended.
 */
export function planLines(
  files: ReadonlyArray<{ file: PaidFile; bytes: number }>, reserved: number, holder: { lined(h: string): boolean; live(h: string): boolean; paid(h: string): boolean },
  stands: ReadonlyMap<string, number> = new Map(), now: (h: string) => number = () => Infinity,
): Map<string, PaidFile[]> {
  const out = new Map<string, PaidFile[]>(), planned = new Map<string, number>();
  let left = reserved - [...stands.values()].reduce((n, b) => n + b, 0);
  for (const { file, bytes } of files) {
    const rank = (h: string): number => (holder.live(h) ? (holder.lined(h) ? 0 : 1) : holder.lined(h) ? 2 : 3);
    const first = [0, 1, 2].flatMap(k => file.holders.filter(h => holder.paid(h) && rank(h) === k)).slice(0, file.numbers ? SLICES_AIM : REDUNDANCY_TARGET);
    for (const h of first) {
      const mine = out.get(h) ?? [];
      const had = planned.get(h) ?? 0, room = stands.get(h) ?? 0, more = Math.max(room, had + bytes) - Math.max(room, had);
      if ((more > 0 && more > left) || (left < 0 && had + bytes > now(h)) || mine.length >= MAX_LINE_FILES) continue;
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

/**
 * What each relay would take of an owner's lines (relay/day-pay.ts `acceptLines`), or it refuses the whole message. They may have different lines of this person, when two accounts each came first at
 * another one: then both give what all take, and nothing is taken away on one relay's word.
 */
interface AtOne { list: number; sum: number; lines: Map<string, { bytes: number; stands: number }> }
export class Takes {
  private readonly at: AtOne[];
  constructor(answers: ReadonlyArray<{ lines: readonly GivenLine[]; list: number }>) {
    this.at = answers.map(a => ({ list: a.list, sum: a.lines.reduce((s, l) => s + l.stands, 0), lines: new Map(a.lines.map(l => [`${l.holder} ${l.part}`, { bytes: l.bytes, stands: l.stands }])) }));
  }
  /** Noted as given if so. */
  take(part: string, { holder, bytes }: Line): boolean {
    const key = `${holder} ${part}`, more = (r: AtOne): number => Math.max(0, bytes - (r.lines.get(key)?.stands ?? 0));
    if (!this.at.every(r => bytes <= (r.lines.get(key)?.bytes ?? 0) || r.sum + more(r) <= r.list)) return false;
    for (const r of this.at) { const stands = Math.max(bytes, r.lines.get(key)?.stands ?? 0); r.sum += more(r); r.lines.set(key, { bytes, stands }); }
    return true;
  }
}

/** The files of the first part, whose kept bytes fit what everybody has free, by the copies they are meant to have; and the rest (day-pay.ts `restOf`). */
export function splitFiles<F extends { file: PaidFile; bytes: number }>(files: readonly F[]): [F[], F[]] {
  let sum = 0;
  const at = files.findIndex(({ file, bytes }) => (sum += bytes * (file.numbers ? SLICES_AIM : REDUNDANCY_TARGET)) > FREE_SMALL_BYTES);
  return at < 0 ? [[...files], []] : [files.slice(0, at), files.slice(at)];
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
    const said = await deps.given(owner.pub);
    if (!said?.length) return 0;
    const answers = said.map(a => a.lines), may = Math.min(...said.map(a => a.list)), takes = new Takes(said);
    const inPart = (p: string) => new Given(answers.map(a => new Map(a.filter(l => l.part === p).map(l => [l.holder, l]))));
    const parts = [part, restOf(part)], others = [...new Set(answers.flat().filter(l => !parts.includes(l.part) && l.stands > 0).map(l => l.part))];
    const sum = (m: ReadonlyMap<string, number>): number => [...m.values()].reduce((s, b) => s + b, 0), given = parts.map(inPart), taken = others.reduce((n, p) => n + sum(inPart(p).stands()), 0);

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
    const many = [...given, ...others.map(inPart)].reduce((k, g) => k + g.holders().length, 0);
    let n = 0, first = 0;
    for (const [i, files] of splitFiles(sized).entries()) {
      const r = await this.forPart(owner, parts[i]!, given[i]!, files, { room: may - taken - (i === 0 ? sum(given[1]!.stands()) : first), takes, blocks, unsure, any: sized.length > 0, many, now });
      n += r.n;
      first = r.stands;
    }
    for (const p of others) n += await this.afterDeletion(owner, p, inPart(p), now, takes);
    return n;
  }

  private async forPart(
    owner: { pub: string; priv: string }, part: string, own: Given, sized: ReadonlyArray<{ file: PaidFile; bytes: number }>,
    { room, takes, blocks, unsure, any, many, now }: { room: number; takes: Takes; blocks: ReadonlyMap<string, PieceBlock[]>; unsure: ReadonlySet<string>; any: boolean; many: number; now: number },
  ): Promise<{ n: number; /** What it takes up at the relays from now on. */ stands: number }> {
    const { deps } = this, me = deps.personOf(owner.pub), lined = (h: string) => own.has(h), stood = own.stands();
    const plan = planLines(sized, room, { lined, live: h => deps.isLive(h) && !deps.goneSoon(h), paid: h => { const p = deps.personOf(h); return p === undefined ? lined(h) : p !== me; } }, stood, h => own.last(h)?.bytes ?? 0);
    const size = (holder: string, files: readonly PaidFile[]): number => files.reduce((n, f) => n + blocks.get(asHeld(f, holder))!.reduce((s, b) => s + b.size, 0), 0);
    await deps.findAddresses([...plan.keys()].filter(h => !deps.addrOf(h))).catch(() => 0);

    const lines: Line[] = [];
    // An account with lines has files: seeing none, this device has not read its own record yet.
    if (any) for (const h of own.holders()) {
      if (!plan.has(h) && !unsure.has(h)) { lines.push({ holder: h, filesRoot: NOTHING, bytes: 0 }); this.agreed.delete(`${owner.pub} ${h} ${part}`); }
    }
    const soon = now - GROWN_AGAIN_MS(many), waits = (holder: string, files: readonly PaidFile[]): boolean => {
      const had = own.alike(holder), kept = this.agreed.get(`${owner.pub} ${holder} ${part}`), cids = new Set(files.map(f => asHeld(f, holder)));
      return !!had && had.bytes > 0 && had.number > soon && size(holder, files) > had.bytes && (!kept || [...kept].every(c => cids.has(c)));
    };
    for (const [holder, files] of plan) if (!unsure.has(holder) && !waits(holder, files)) await this.add(lines, owner, part, holder, files, blocks, own);
    const n = await this.give(owner.pub, part, lines, Math.max(now, own.newest() + 1), takes);
    return { n, stands: [...new Set([...stood.keys(), ...plan.keys()])].reduce((s, h) => s + Math.max(stood.get(h) ?? 0, size(h, plan.get(h) ?? [])), 0) };
  }

  /**
   * A file placed by another device of this account was deleted here or there, and that device has not come back: its holders' lines say more than they
   * have, and would pay nothing for all the rest. They tell what is left, and this device signs for it in that one's place.
   */
  private async afterDeletion(owner: { pub: string; priv: string }, part: string, given: Given, now: number, takes: Takes): Promise<number> {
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
        const left = [...new Set(Array.isArray(list) ? list.slice(0, MAX_LINE_FILES) as unknown[] : [])].filter((c): c is string => typeof c === 'string' && deps.isOwn(owner.pub, c));
        const sliced = await this.slicedAt(to, owner, part, holder, left.filter(deps.inSlices));
        for (const cid of left) {
          const file: PaidFile = { cid, holders: [holder], ...sliced.get(cid) }, b = await deps.blocksOf(owner.pub, file, holder);
          if (!b) throw new Error('one of its files cannot be read now');
          files.push(file);
          blocks.set(asHeld(file, holder), b);
        }
        await this.add(lines, owner, part, holder, files, blocks, given);
        this.lookedAt.set(key, at);
      } catch (e) { console.log(`[StorageManager] ${holder.slice(0, 12)}… does not say what is left of another device's files: ${e instanceof Error ? e.message : String(e)}`); }
    }
    return this.give(owner.pub, part, lines, Math.max(now, given.newest() + 1), takes);
  }

  /** What a holder has of files in slices that another device placed, by the lists this account signed: its word alone could name slices of anything. One without such a list goes off the line. */
  private async slicedAt(to: string, owner: { pub: string }, part: string, holder: string, cids: string[]): Promise<Map<string, Pick<PaidFile, 'numbers' | 'lists'>>> {
    const out = new Map<string, Pick<PaidFile, 'numbers' | 'lists'>>();
    for (let i = 0; i < cids.length; i += LISTS_AT_ONCE) {
      const page = cids.slice(i, i + LISTS_AT_ONCE), shown = JSON.parse(new TextDecoder().decode(await this.ask(to, owner, part, holder, page, ''))) as unknown;
      for (const [k, cid] of page.entries()) {
        const list = parseHolderList(Array.isArray(shown) ? shown[k] : undefined), number = list && numbersIn(list)?.get(holder);
        if (!list || typeof number !== 'number' || list.cid !== cid || list.owner !== owner.pub || !listIsSigned(list, this.deps.network())) continue;
        out.set(cid, { numbers: new Map([[holder, number]]), lists: list.slices!.lists });
      }
    }
    return out;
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
    return this.deps.store.askLine(to, { ...q, sig: this.deps.sign(lineAskPayload(this.deps.network(), q), owner.pub) }, words ? files.length : 0);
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

  private async give(owner: string, part: string, all: Line[], number: number, takes: Takes): Promise<number> {
    const { deps } = this;
    // What makes room goes first.
    const lines = all.sort((a, b) => a.bytes - b.bytes).filter(l => takes.take(part, l));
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
  /** A slice list of a file another device placed, read from its holder once and not for each of fifty. */
  async list(cid: string, read: () => Promise<Uint8Array | undefined>): Promise<Uint8Array | undefined> {
    const known = await this.store.notes.read('own-pieces', cid), bytes = known ?? await read();
    if (bytes && !known) await this.store.notes.write('own-pieces', cid, bytes);
    return bytes ?? undefined;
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
