/**
 * The vote on new versions, as a relay runs it (rules: engine/core/vote.ts; D30). It keeps what people signed while a vote is open, and when it is over counts the people it
 * JUDGED itself. All relays get the same statements, from the apps and from one another, so each can also work out what every other one should have counted, and says where it
 * differs. Advisory: nothing but the apps' question hangs on it.
 *
 * Every table here goes with its vote; what stays is a proposal with its counts ({@link ENDED_DAYS}) and how long those behind a failed one must wait.
 */
import type { IncomingMessage, ServerResponse } from 'http';
import type { Hex } from '../src/engine/core/hash.js';
import { sign, verify, type KeyPair } from '../src/engine/core/keys.js';
import { agreed, countedPayload, CountedTree, counts, DAY_MS, dayOf, isOpen, laterBacking, laterBallot, majority, nextVote, readBacking, readBallot, readPick, readProposal, readTally, readUsed, resultOf,
  signPick, signTally, sponsorsNeeded, VOTE_DAYS, voteId, votesPayload, waitDays, WAITS_DAYS, weekOf, type Backing, type Ballot, type Counted, type Pick, type Proposal, type Tally, type UsedDay, type VotesAnswer } from '../src/engine/core/vote.js';
import { VOTES_FILE } from './config.js';
import { networkParam, readJsonBody } from './http-util.js';
import { forgetNetwork } from './network-keys.js';
import { durableSaver, readStored } from './persist.js';
import { checkAndRecordIp, getClientIp, ipVoteLog, ipVotesLog, PRESENCE_IP_WINDOW_MS, VOTE_IP_MAX, VOTES_IP_MAX } from './rate-limit.js';

/** "Used today" is kept as it was signed for so many days; of older ones, who it was, which another relay believes only from most of them. */
const STAMP_DAYS = 3;
/** A count missing for so long: the vote ends without a result, and nobody waits for it. */
const GIVE_UP_DAYS = 14;
/** A proposal with its counts stays so long; how each person was counted, only until they have had time to look. */
const ENDED_DAYS = 400, LOOK_DAYS = 30;
/** The next day's picks and questions: the other relays have had a new day by then. And how often they are asked. */
const AFTER_MS = DAY_MS / 288, ASK_EVERY_MS = DAY_MS / 144;
/** Of one network. ASSUMED: what one file, written anew each minute, can hold. */
const MAX_PEOPLE = 20_000, MAX_PROPOSALS = 1_000;
/** Entries of one answer between relays: under the 4 MB that are read of it (backfill.ts). And pages asked for of one thing. */
const PAGE = 5_000, PROPOSALS_PAGE = 200, MAX_PAGES = 30;
/** What one relay may cost in one step; after that, as after its first false signature, it has not answered. Above `OPENS_ASKED` people it lies. */
const RELAY_MS = 60_000, OPENS_ASKED = 1_000, OPENS_AT_ONCE = 50;
const SHOWN_WAITING = 50, SHOWN_ENDED = 20, CHUNK = 20, CLOCK_MS = 5 * 60_000;

/** `sure`: more than half of the relays have it open. */
interface Vote { proposal: Proposal; from: number; sure?: true; ballots: Map<Hex, { b: Ballot; got: number }>; tallies: Map<Hex, Tally>; /** Those this relay judged, as it counted them. */ mine?: Counted[] }
interface Ended { proposal: Proposal; from: number; tallies: Tally[]; differs: Hex[]; mine: Counted[] }
interface Net {
  proposals: Map<Hex, Proposal>;
  backing: Map<Hex, Backing>;
  waits: Map<Hex, { failed: number; until: number }>;
  /** First day of a week → relay → its pick. */
  picks: Map<number, Map<Hex, Pick>>;
  votes: Map<Hex, Vote>;
  /** Day → who used the software. While a vote is open. */
  used: Map<number, Set<Hex>>;
  /** The same as they were signed, for the other relays. */
  stamps: Map<number, Map<Hex, UsedDay>>;
  /** Days every other relay has told its statements of. */
  pulled: Set<number>;
  ended: Map<Hex, Ended>;
  askedAt: number;
}
const nets = new Map<string, Net>(), busy = new Set<string>();
const netOf = (network: string): Net => {
  let n = nets.get(network);
  if (!n) nets.set(network, n = { proposals: new Map(), backing: new Map(), waits: new Map(), picks: new Map(), votes: new Map(), used: new Map(), stamps: new Map(), pulled: new Set(), ended: new Map(), askedAt: 0 });
  return n;
};
const saver = durableSaver(VOTES_FILE, () => JSON.stringify([...nets].map(([k, n]) => [k, {
  proposals: [...n.proposals], backing: [...n.backing], waits: [...n.waits], picks: [...n.picks].map(([d, m]) => [d, [...m]]), pulled: [...n.pulled], ended: [...n.ended],
  used: [...n.used].map(([d, s]) => [d, [...s]]), stamps: [...n.stamps].map(([d, m]) => [d, [...m]]),
  votes: [...n.votes].map(([id, v]) => [id, { ...v, ballots: [...v.ballots], tallies: [...v.tallies] }]),
}])));
/** What this relay signed and has not on disk: shown to nobody, or after a crash it could sign another. */
const unsaved = new Set<Pick | Tally>();
async function save(): Promise<void> { const now = [...unsaved]; await saver.save(); for (const x of now) unsaved.delete(x); }
const trees = new WeakMap<Counted[], CountedTree>();
const treeOf = (mine: Counted[]): CountedTree => { let c = trees.get(mine); if (!c) trees.set(mine, c = new CountedTree(mine)); return c; };

export interface VoteDeps {
  me: KeyPair;
  referees: readonly Hex[];
  /** Whose device it is: the account itself, or its main. Undefined: nobody's known here, or a device that was taken off. */
  personOf: (device: Hex) => Hex | undefined;
  /** An account with an attested open of its own, and who judged it. */
  judgeOf: (person: Hex) => Hex | undefined;
  /** The day that account was opened. */
  openedOn: (person: Hex) => number | undefined;
  /** People with an account before that day. */
  people: (day: number) => number;
  /** An account's first blocks here, and how this archive takes one from another relay: two relays that each know another one of a key that signed two would both count that person. */
  opensOf: (person: Hex) => string[];
  takeOpen: (open: string) => void;
  /** How many other relays there are; and the answer of the one with this number to this path, or nothing. */
  peers: number;
  ask: (path: string, relay: number) => Promise<unknown>;
}

const openOn = (n: Net, day: number): Vote[] => [...n.votes.values()].filter(v => isOpen(v.from, day));
const backersOf = (n: Net, id: Hex): Hex[] => [...n.backing.values()].filter(b => b.vote === id).map(b => b.person);
/** Every waiting proposal with how many are behind it. */
function waiting(n: Net): Array<{ id: Hex; proposal: Proposal; backers: number }> {
  const k = new Map<Hex, number>();
  for (const { vote } of n.backing.values()) k.set(vote, (k.get(vote) ?? 0) + 1);
  return [...n.proposals].map(([id, proposal]) => ({ id, proposal, backers: k.get(id) ?? 0 }));
}
/** What some relay would begin, or has: its maker cannot take it back from under the vote, and it is taken however old it is. */
const picked = (n: Net): Set<Hex | null> => new Set([...n.picks.values()].flatMap(m => [...m.values()].map(x => x.vote)));

// ── What people send. Each returns what is wrong with it. ─────────────────────

/** `oldest`: made so many days ago at most. */
function takeProposal(n: Net, network: string, x: unknown, t: VoteDeps, day: number, oldest = 1, wanted = picked(n)): string | undefined {
  const maker = (x as Proposal | null)?.by;
  if (maker && !t.personOf(String(maker))) return 'only an account of a person may propose';   // a stranger's signature is not worth checking
  const p = readProposal(x, network);
  if (!p) return 'not a signed proposal';
  const id = voteId(p);
  if (n.proposals.has(id) || n.votes.has(id) || n.ended.has(id)) return undefined;
  if (!t.judgeOf(p.by)) return 'only an account of a person may propose';
  if (!wanted.has(id)) {
    if (p.day > day + 1 || p.day < day - oldest) return 'made on another day';
    // One waiting proposal a person: the later day's, then the higher id, so that all relays keep the same.
    const other = [...n.proposals].find(([k, q]) => q.by === p.by && !wanted.has(k));
    if (other) {
      if (other[1].day > p.day || (other[1].day === p.day && other[0] > id)) return 'this account has a newer proposal';
      n.proposals.delete(other[0]);
    } else if (n.proposals.size >= MAX_PROPOSALS) {
      // The one fewest people are behind makes room, the oldest first.
      const last = waiting(n).filter(w => !wanted.has(w.id)).sort((a, b) => a.backers - b.backers || a.proposal.day - b.proposal.day)[0];
      if (!last || last.backers > 1) return 'this relay keeps no more proposals';
      n.proposals.delete(last.id);
    }
  }
  n.proposals.set(id, p);
  saver.mark();
  return undefined;
}

function takeBacking(n: Net, network: string, x: unknown, t: VoteDeps, day: number): string | undefined {
  const who = (x as Backing | null)?.person;
  if (who && !t.personOf(String(who))) return 'only an account of a person may back a proposal';
  const b = readBacking(x, network);
  if (!b) return 'not a signed backing';
  const had = n.backing.get(b.person), w = n.waits.get(b.person);
  if (had && had.vote === b.vote) return undefined;
  if (!n.proposals.has(b.vote)) return 'no such proposal is waiting';
  if (!t.judgeOf(b.person)) return 'only an account of a person may back a proposal';
  if (w && day < w.until) return `a proposal this account backed has failed: it may back another in ${w.until - day} days`;
  // Also once this relay has named it for the week, or its backers would leave as it begins and wait for nothing.
  if (had && (n.votes.has(had.vote) || n.picks.get(weekOf(day))?.get(t.me.pub)?.vote === had.vote)) return 'what this account backed is being voted on';
  if (had && laterBacking(had, b) === had) return 'this account has backed another since';
  if (!had && n.backing.size >= MAX_PEOPLE) return 'this relay keeps no more backings';
  n.backing.set(b.person, b);
  saver.mark();
  return undefined;
}

/** `got`: the day it came in, here or at the relay that passes it on. */
function takeBallot(n: Net, network: string, x: unknown, t: VoteDeps, got: number): string | undefined {
  const who = (x as Ballot | null)?.person;
  if (who && !t.personOf(String(who))) return 'only an account of a person may vote';
  const b = readBallot(x, network), v = b && n.votes.get(b.vote);
  if (!b) return 'not a signed ballot';
  if (!v || v.mine || !isOpen(v.from, got)) return 'that vote is not open';
  const had = v.ballots.get(b.person);
  if (had && laterBallot(had.b, b) === had.b) return undefined;
  if (!t.judgeOf(b.person)) return 'only an account of a person may vote';
  // A later day written into it would keep its maker from changing it.
  if (b.at > (got + 2) * DAY_MS) return 'the clock of this device is wrong';
  if (!had && v.ballots.size >= MAX_PEOPLE) return 'this relay keeps no more ballots';
  v.ballots.set(b.person, { b, got });
  saver.mark();
  return undefined;
}

function wasHere(n: Net, day: number, person: Hex): void { n.used.set(day, (n.used.get(day) ?? new Set()).add(person)); saver.mark(); }
function takeUsed(n: Net, network: string, x: unknown, t: VoteDeps, day: number): string | undefined {
  const device = (x as UsedDay | null)?.device, person = device && t.personOf(String(device)), stamps = n.stamps.get(day) ?? new Map<Hex, UsedDay>();
  if (!person) return 'no account of a person';
  // One a person: whichever of their devices came first.
  if (openOn(n, day).length === 0 || n.used.get(day)?.has(person)) return undefined;
  const u = readUsed(x, network);
  if (!u) return 'not a signed day';
  if (u.day !== day) return 'another day';
  if (!t.judgeOf(person)) return 'no account of a person';
  if (stamps.size >= MAX_PEOPLE) return 'this relay counts no more people';
  n.stamps.set(day, stamps.set(person, u));
  wasHere(n, day, person);
  return undefined;
}

// ── The days ──────────────────────────────────────────────────────────────────

/** Every minute: take what the other relays have, begin a vote, count one that is over. Returns what the log says. */
export async function votesTick(network: string, t: VoteDeps, now = Date.now()): Promise<string[]> {
  if (!t.referees.includes(t.me.pub) || busy.has(network)) return [];
  busy.add(network);
  try { return await step(network, t, now); } finally { busy.delete(network); }
}

async function step(network: string, t: VoteDeps, now: number): Promise<string[]> {
  const n = netOf(network), day = dayOf(now), said: string[] = [], trusted = new Set(t.referees), others = t.referees.length - 1, gone = (): boolean => nets.get(network) !== n;
  await save();
  if (now - day * DAY_MS < AFTER_MS || (now - n.askedAt < ASK_EVERY_MS && now >= n.askedAt)) return said;
  n.askedAt = now;
  /** `id from` → how many other relays have it open. */
  const openThere = new Map<string, number>(), from = new Peers(t, `/vote-sync?network=${network}`);
  for (const a of await from.all()) said.push(...await takeSmall(n, network, a, t, day, trusted, openThere));
  // What more than half have open; on the word of one, it could fill this relay with proposals.
  for (const [k, relays] of openThere) if (relays < majority(t.referees.length)) openThere.delete(k);
  const wanted = new Set([...picked(n), ...[...openThere.keys()].map(k => k.split(' ')[0]!)]), known = new Set([...n.proposals.values(), ...[...n.votes.values(), ...n.ended.values()].map(v => v.proposal)].map(p => p.sig));
  await from.pull('part=proposals', p => (known.has((p as Proposal | null)?.sig ?? '') ? undefined : takeProposal(n, network, p, t, day, WAITS_DAYS, wanted)));
  await from.pull('part=backing', b => { const g = b as Backing | null; return n.backing.get(g?.person ?? '')?.sig === g?.sig ? undefined : takeBacking(n, network, b, t, day); });
  if (gone()) return said;

  const week = weekOf(day), picks = n.picks.get(week) ?? new Map<Hex, Pick>();
  if (!picks.has(t.me.pub)) {
    // Later in the week, as after a start from nothing: whatever the others have begun, never one of its own.
    const mine = signPick(network, week, day === week ? nextVote(waiting(n), sponsorsNeeded(t.people(day))) ?? null : null, t.me);
    unsaved.add(mine);
    n.picks.set(week, picks.set(t.me.pub, mine));
    saver.mark();
  }
  // On its first day by what the relays named. Later only if more than half have it open besides this one: a pick held back for weeks would begin a vote with a day left to answer.
  const begin = new Map<Hex, number>(), named = day === week ? agreed(picks.values(), t.referees.length) : undefined;
  // And only if this relay, too, has enough people behind it: a pick is one relay's word.
  if (named && backersOf(n, named).length >= sponsorsNeeded(t.people(day))) begin.set(named, week);
  for (const k of openThere.keys()) { const [id, since] = k.split(' ') as [Hex, string]; begin.set(id, Number(since)); }
  for (const [id, from] of begin) {
    const q = n.proposals.get(id);
    if (!q || !isOpen(from, day)) continue;
    n.proposals.delete(id);
    n.votes.set(id, { proposal: q, from, ballots: new Map(), tallies: new Map() });
    for (const d of n.pulled) if (d >= from) n.pulled.delete(d);   // asked for before this one was known here: without its ballots
    saver.mark();
    said.push(`[Vote] ${network}: "${q.name}" ${id.slice(0, 12)}… is open until day ${from + VOTE_DAYS}, backed by ${backersOf(n, id).length}`);
  }
  for (const [id, v] of n.votes) {
    if (v.sure) continue;
    if ((openThere.get(`${id} ${v.from}`) ?? 0) + 1 >= majority(t.referees.length)) { v.sure = true; saver.mark(); }
    else if (day > v.from + STAMP_DAYS) { n.votes.delete(id); n.proposals.set(id, v.proposal); saver.mark(); said.push(`[Vote] ${network}: ${id.slice(0, 12)}… was begun by this relay alone, and waits again`); }
  }

  // The statements of each day that is over, from every other relay. Not without one of them: it may be the only one somebody reached.
  const first = Math.min(...[...n.votes.values()].filter(v => !v.mine).map(v => v.from));
  for (let d = day - 1; d >= first; d--) if (!n.pulled.has(d)) {
    const whole = await takeDay(n, network, t, from, d, day, others);
    if (gone()) return said;
    if (whole) { n.pulled.add(d); saver.mark(); }
    else if (day - d > STAMP_DAYS) break;   // those before would fail too; the last days came first, from whoever answers, while they have them
  }

  for (const [id, v] of n.votes) {
    const over = v.from + VOTE_DAYS;
    if (day < over) continue;
    const all = Array.from({ length: VOTE_DAYS }, (_, i) => v.from + i).every(d => n.pulled.has(d));
    if (!v.mine && all && !lists.has(v)) lists.set(v, ((await countedBy(n, v, t)).get(t.me.pub) ?? []).map(c => c.person));
    if (!v.mine && all && await shareOpens(t, from, id, lists.get(v)!) >= others) {
      const mine = (await countedBy(n, v, t)).get(t.me.pub) ?? [];
      if (gone()) return said;
      v.mine = mine;
      const tally = signTally(network, id, treeOf(mine), t.me);
      unsaved.add(tally);
      v.tallies.set(t.me.pub, tally);
      saver.mark();
    }
    const result = resultOf(v.proposal.kind, id, [...v.tallies.values()], trusted);
    if (!result && day < over + GIVE_UP_DAYS) continue;
    const here = await countedBy(n, v, t), differs: Hex[] = [];
    if (gone()) return said;
    for (const c of v.tallies.values()) if (c.by !== t.me.pub) {
      const own = signTally(network, id, new CountedTree(here.get(c.by) ?? []), t.me);
      if (own.root === c.root) continue;
      differs.push(c.by);
      said.push(`[Vote] ${network} ${id.slice(0, 12)}…: ${c.by.slice(0, 12)}… counted ${c.yes} yes, ${c.no} no of ${c.group}; by what this relay holds it is ${own.yes}, ${own.no} of ${own.group}`);
    }
    for (const p of backersOf(n, id)) {
      n.backing.delete(p);
      if (result?.passed) n.waits.delete(p);
      else if (result) { const failed = (n.waits.get(p)?.failed ?? 0) + 1; n.waits.set(p, { failed, until: over + waitDays(failed) }); }
    }
    n.ended.set(id, { proposal: v.proposal, from: v.from, tallies: [...v.tallies.values()], differs, mine: v.mine ?? [] });
    n.votes.delete(id);
    saver.mark();
    said.push(`[Vote] ${network}: "${v.proposal.name}" ${id.slice(0, 12)}… ${result ? `${result.passed ? 'passed' : 'failed'}: ${result.yes} yes, ${result.no} no, of ${result.group} who count` : `has no result: ${v.tallies.size} of ${t.referees.length} relays counted`}`);
  }
  sweep(n, day);
  await save();
  return said;
}

const breath = () => new Promise<void>(r => setImmediate(r));

/** Everybody who voted or used the software on enough of the days, by who judged them. */
async function countedBy(n: Net, v: Vote, t: VoteDeps): Promise<Map<Hex, Counted[]>> {
  const days = new Map<Hex, number>(), by = new Map<Hex, Counted[]>();
  for (const [d, people] of n.used) if (isOpen(v.from, d)) for (const p of people) days.set(p, (days.get(p) ?? 0) + 1);
  let k = 0;
  for (const person of new Set([...v.ballots.keys(), ...days.keys()])) {
    const b = v.ballots.get(person)?.b;
    if (!counts(days.get(person) ?? 0, !!b) || (v.proposal.kind === 'attesters' && (t.openedOn(person) ?? Infinity) >= v.proposal.day)) continue;
    const judge = t.judgeOf(person);   // checks signatures
    if (judge) { const of = by.get(judge) ?? []; of.push({ person, ...(b ? { answer: b.yes } : {}) }); by.set(judge, of); }
    if (++k % CHUNK === 0) await breath();
  }
  return by;
}

function sweep(n: Net, day: number): void {
  const first = Math.min(...[...n.votes.values()].map(v => v.from)), wanted = picked(n), drop = <K>(m: { keys(): Iterable<K>; delete(k: K): boolean }, old: (k: K) => boolean): void => { for (const k of m.keys()) if (old(k)) { m.delete(k); saver.mark(); } };
  drop(n.picks, d => d < weekOf(day) - VOTE_DAYS);
  drop(n.proposals, id => day - n.proposals.get(id)!.day > WAITS_DAYS && !wanted.has(id));
  drop(n.backing, p => { const id = n.backing.get(p)!.vote; return !n.proposals.has(id) && !n.votes.has(id); });
  drop(n.waits, p => day > n.waits.get(p)!.until + ENDED_DAYS);
  // With no vote `first` is Infinity, and all go.
  drop(n.used, d => d < first); drop(n.pulled, d => d < first);
  drop(n.stamps, d => d < Math.max(first, day - STAMP_DAYS));
  drop(n.ended, id => day > n.ended.get(id)!.from + VOTE_DAYS + ENDED_DAYS);
  for (const e of n.ended.values()) if (e.mine.length > 0 && day > e.from + VOTE_DAYS + LOOK_DAYS) { e.mine = []; saver.mark(); }
}

// ── Between relays ────────────────────────────────────────────────────────────

async function each(x: unknown, f: (e: unknown) => unknown): Promise<void> {
  if (Array.isArray(x)) for (let i = 0; i < x.length; i++) { f(x[i]); if (i % CHUNK === CHUNK - 1) await breath(); }   // 3 ms a signature
}
/** The other relays during one step. One that sends a false signature, more than a page or takes too long has not answered, for the rest of it: it could else keep this relay busy for hours. */
class Peers {
  private readonly out = new Set<number>();
  private readonly took: number[];
  constructor(private readonly t: VoteDeps, private readonly path: string) { this.took = Array.from({ length: t.peers }, () => 0); }

  private async one(i: number, query: string): Promise<unknown> {
    if (this.out.has(i)) return null;
    const began = performance.now(), a = await this.t.ask(this.path + (query && `&${query}`), i);
    if ((this.took[i]! += performance.now() - began) > RELAY_MS) this.out.add(i);
    return a ?? null;
  }
  async all(query = ''): Promise<unknown[]> { return (await Promise.all(this.took.map((_, i) => this.one(i, query)))).filter(a => a !== null); }

  /** All pages of one thing from each. `take` says what is wrong with an entry. Returns how many relays gave everything. */
  async pull(query: string, take: (e: unknown, relay: number) => string | undefined | void): Promise<number> {
    const whole = await Promise.all(this.took.map(async (_, i) => {
      for (let page = 0, after = ''; page < MAX_PAGES; page++) {
        const a = await this.one(i, `${query}&after=${after}`) as { of?: unknown; more?: unknown } | null, began = performance.now();
        if (!a) return false;
        const of = Array.isArray(a.of) ? a.of as unknown[] : [];
        if (of.length > PAGE) this.out.add(i);
        for (let k = 0; k < of.length && !this.out.has(i); k++) {
          if (take(of[k], i)?.startsWith('not a signed')) this.out.add(i);
          if (k % CHUNK === CHUNK - 1) await breath();   // 3 ms a signature
        }
        if ((this.took[i]! += performance.now() - began) > RELAY_MS) this.out.add(i);
        if (this.out.has(i)) return false;
        if (typeof a.more !== 'string' || !/^[0-9a-f]+$/.test(a.more) || a.more <= after) return true;
        after = a.more;
      }
      return false;
    }));
    return whole.filter(Boolean).length;
  }
}

/** Vote → the people this relay would count as its own, before it knows whom another counts too. */
const lists = new WeakMap<Vote, Hex[]>();
/** Whom another relay also counts as its own has signed two first blocks, and each knows another one: this relay takes theirs, and the rule then names one of the two. */
async function shareOpens(t: VoteDeps, from: Peers, id: Hex, mine: readonly Hex[]): Promise<number> {
  const own = new Set(mine), both = new Set<Hex>();
  const answered = await from.pull(`part=mine&vote=${id}`, p => { if (typeof p === 'string' && own.has(p) && both.size < OPENS_ASKED) both.add(p); });
  const ask = [...both];
  for (let i = 0; i < ask.length; i += OPENS_AT_ONCE) await from.pull(`part=opens${ask.slice(i, i + OPENS_AT_ONCE).map(p => `&pub=${p}`).join('')}`, o => { if (typeof o === 'string') t.takeOpen(o); });
  return answered;
}

/** Picks, counts and what is open: always few. Before their signatures are checked those known are passed over, for the same come every ten minutes. */
async function takeSmall(n: Net, network: string, raw: unknown, t: VoteDeps, day: number, trusted: ReadonlySet<Hex>, openThere: Map<string, number>): Promise<string[]> {
  const a = raw as { open?: unknown; picks?: unknown; tallies?: unknown } | null, said: string[] = [], own = new Set<string>();
  await each(a?.open, o => { if (Array.isArray(o) && /^[0-9a-f]{64}$/.test(String(o[0])) && Number.isSafeInteger(o[1]) && o[1] === weekOf(o[1] as number)) own.add(`${o[0]} ${o[1]}`); });
  for (const k of own) openThere.set(k, (openThere.get(k) ?? 0) + 1);
  await each(a?.picks, x => {
    if (n.picks.get((x as Pick | null)?.from ?? -1)?.has((x as Pick | null)?.by ?? '')) return;   // its first stands
    const p = readPick(x, network, trusted);
    if (!p || p.by === t.me.pub || p.from !== weekOf(p.from) || !isOpen(p.from, day)) return;
    n.picks.set(p.from, (n.picks.get(p.from) ?? new Map<Hex, Pick>()).set(p.by, p));
    saver.mark();
  });
  await each(a?.tallies, x => {
    const g = x as Tally | null, v = n.votes.get(g?.vote ?? ''), had = v?.tallies.get(g?.by ?? '');
    if (!v || !g || g.by === t.me.pub || day < v.from + VOTE_DAYS || had?.sig === g.sig) return;
    const c = readTally(x, network, trusted);
    if (!c) return;
    if (!had) { v.tallies.set(c.by, c); saver.mark(); }
    else if (had.root !== c.root) said.push(`[Vote] ${network} ${c.vote.slice(0, 12)}…: ${c.by.slice(0, 12)}… has signed two different counts`);
  });
  return said;
}
/** What people signed on day `d`. False: a relay did not answer. */
async function takeDay(n: Net, network: string, t: VoteDeps, from: Peers, d: number, day: number, others: number): Promise<boolean> {
  const of = `day=${d}&part=`;
  const ballots = await from.pull(`${of}ballots`, b => { const g = b as Ballot | null; return n.votes.get(g?.vote ?? '')?.ballots.get(g?.person ?? '')?.b.sig === g?.sig ? undefined : takeBallot(n, network, b, t, d); });
  if (day - d <= STAMP_DAYS) return await from.pull(`${of}used`, u => takeUsed(n, network, u, t, d)) >= others && ballots >= others;
  // This relay was away for longer than the statements are kept: who was there by the word of more than half of the relays, or one could make voters' No out of people who were not.
  const by = new Map<string, Set<number>>();
  const answered = await from.pull(`${of}seen`, (p, relay) => { if (typeof p === 'string' && (by.has(p) || by.size < MAX_PEOPLE)) by.set(p, (by.get(p) ?? new Set()).add(relay)); });
  if (answered < others || ballots < others) return false;
  for (const [p, relays] of by) if (relays.size >= Math.min(others, majority(others + 1)) && t.judgeOf(p)) { wasHere(n, d, p); await breath(); }
  return true;
}

/**
 * GET /vote-sync?network=[&part=&after=[&day=][&vote=][&pub=…]]: for the other relays only. Without a part: picks, counts and what is open. `part`: a page of the proposals, the backings, what people
 * signed on `day` (`ballots`, `used`; `seen`: only who it was), which says who used the software, the people it counts as its own in `vote` (`mine`), or the first blocks of these `pub` (`opens`).
 */
export function handleVoteSync(req: IncomingMessage, res: ServerResponse, fromRelay: boolean, depsOf: (network: string) => VoteDeps): void {
  if (!fromRelay) { send(res, 403, {}); return; }
  const q = new URL(req.url!, 'http://localhost').searchParams, network = networkParam(q), n = nets.get(network), part = q.get('part'), day = Number(q.get('day'));
  if (!n) { send(res, 200, {}); return; }
  if (part === null) {
    send(res, 200, { open: [...n.votes].map(([id, v]) => [id, v.from]), picks: [...n.picks.values()].flatMap(m => [...m.values()]).filter(p => !unsaved.has(p)),
      tallies: [...[...n.votes.values()].flatMap(v => [...v.tallies.values()]), ...[...n.ended.values()].sort((a, b) => b.from - a.from).slice(0, SHOWN_ENDED).flatMap(e => e.tallies)].filter(c => !unsaved.has(c)) });
    return;
  }
  const after = q.get('after') ?? '';
  const page = (all: Iterable<[string, unknown]>, size = PAGE): void => {
    const rest = [...all].filter(([k]) => k > after).sort((a, b) => (a[0] < b[0] ? -1 : 1)), of = rest.slice(0, size);
    send(res, 200, { of: of.map(([, x]) => x), ...(rest.length > size ? { more: of[size - 1]![0] } : {}) });
  };
  if (part === 'proposals') page([...n.proposals, ...[...n.votes].map(([id, v]): [string, Proposal] => [id, v.proposal])], PROPOSALS_PAGE);
  else if (part === 'backing') page(n.backing);
  else if (part === 'ballots') page([...n.votes].flatMap(([id, v]) => [...v.ballots].filter(([, x]) => x.got === day).map(([p, x]): [string, Ballot] => [id + p, x.b])));
  else if (part === 'used') page(n.stamps.get(day) ?? []);
  else if (part === 'seen') page([...n.used.get(day) ?? []].map((p): [string, string] => [p, p]));
  else if (part === 'mine') {
    const id = q.get('vote') ?? '', v = n.votes.get(id), e = n.ended.get(id), mine = (v?.mine ?? e?.mine)?.map(c => c.person) ?? (v && lists.get(v));
    if (mine) page(mine.map((p): [string, string] => [p, p])); else send(res, 404, {});   // not counted yet: asked again
  } else if (part === 'opens') page([...new Set(q.getAll('pub').slice(0, OPENS_AT_ONCE))].flatMap(p => depsOf(network).opensOf(p).slice(0, 4).map((o, i): [string, string] => [`${p}${i}`, o])));
  else send(res, 400, {});
}

// ── What an app asks and sends ────────────────────────────────────────────────

const send = (res: ServerResponse, status: number, body: unknown): void => { res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(body)); };

/** POST /vote {network, proposal?, backing?, ballot?, used?}: an app sends its day's statement and its ballot again each day while a vote is open. */
export async function handleVote(req: IncomingMessage, res: ServerResponse, depsOf: (network: string) => VoteDeps, now = Date.now()): Promise<void> {
  if (!checkAndRecordIp(ipVoteLog, getClientIp(req), VOTE_IP_MAX, now, PRESENCE_IP_WINDOW_MS)) { send(res, 429, { error: `Rate limit: max ${VOTE_IP_MAX} per IP per minute` }); return; }
  const body = await readJsonBody(req) as Record<string, unknown> | null, network = networkParam(new URLSearchParams({ network: String(body?.network) })), n = netOf(network), t = depsOf(network), day = dayOf(now), wrong: string[] = [];
  const take = (x: unknown, f: (n: Net, network: string, x: unknown, t: VoteDeps, day: number) => string | undefined): void => { const e = x === undefined ? undefined : f(n, network, x, t, day); if (e) wrong.push(e); };
  take(body?.proposal, (...a) => takeProposal(...a)); take(body?.backing, takeBacking); take(body?.ballot, takeBallot); take(body?.used, takeUsed);
  send(res, wrong.length > 0 ? 400 : 200, wrong.length > 0 ? { error: wrong.join('; ') } : { ok: true });
}

/** GET /votes?network=&ts=[&vote=&person=&sig=]: what waits for backers, what is open and what has ended, signed; or, to that person alone, how they were counted. */
export function handleVotes(req: IncomingMessage, res: ServerResponse, depsOf: (network: string) => VoteDeps, now = Date.now()): void {
  if (!checkAndRecordIp(ipVotesLog, getClientIp(req), VOTES_IP_MAX, now, PRESENCE_IP_WINDOW_MS)) { send(res, 429, { error: `Rate limit: max ${VOTES_IP_MAX} per IP per minute` }); return; }
  const q = new URL(req.url!, 'http://localhost').searchParams, network = networkParam(q), n = netOf(network), t = depsOf(network), id = q.get('vote'), ts = Number(q.get('ts')), day = dayOf(now);
  if (!Number.isSafeInteger(ts) || ts < 0) { send(res, 400, { error: 'ts is missing' }); return; }
  if (id !== null) {
    const person = q.get('person') ?? '', sig = q.get('sig') ?? '';
    if (!(Math.abs(now - ts) <= CLOCK_MS) || !/^0[23][0-9a-f]{64}$/.test(person) || !/^[0-9a-f]{128}$/.test(sig) || !verify(sig, countedPayload(network, id, person, ts), person)) { send(res, 403, { error: 'the question must be signed by the person it is about, now' }); return; }
    const e = n.ended.get(id) ?? n.votes.get(id), tally = e && [...e.tallies.values()].find(c => c.by === t.me.pub && !unsaved.has(c)), shown = tally && treeOf(e!.mine ?? []).show(person);
    send(res, shown ? 200 : 404, shown ? { tally, shown } : { error: 'not counted here' });
    return;
  }
  const answer: VotesAnswer = {
    needed: sponsorsNeeded(t.people(day)),
    // Of those as many are behind, the newest first: a few accounts could else keep every later one from being seen.
    waiting: waiting(n).sort((a, b) => b.backers - a.backers || b.proposal.day - a.proposal.day).slice(0, SHOWN_WAITING).map(({ proposal, backers }) => ({ proposal, backers })),
    open: openOn(n, day).map(v => ({ proposal: v.proposal, from: v.from })),
    ended: [...n.ended.values(), ...[...n.votes.values()].filter(v => !isOpen(v.from, day)).map(v => ({ ...v, differs: [] }))].sort((a, b) => b.from - a.from).slice(0, SHOWN_ENDED)
      .map(e => ({ proposal: e.proposal, from: e.from, tallies: [...e.tallies.values()].filter(c => !unsaved.has(c)), differs: e.differs })),
  };
  const body = JSON.stringify(answer);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'x-referee, x-referee-sig', 'x-referee': t.me.pub, 'x-referee-sig': sign(votesPayload(network, ts, body), t.me.priv) });
  res.end(body);
}

export async function loadVotes(): Promise<void> {
  type Stored = { proposals: Array<[Hex, Proposal]>; backing: Array<[Hex, Backing]>; waits: Array<[Hex, { failed: number; until: number }]>; picks: Array<[number, Array<[Hex, Pick]>]>; pulled: number[];
    ended: Array<[Hex, Ended]>; used: Array<[number, Hex[]]>; stamps: Array<[number, Array<[Hex, UsedDay]>]>; votes: Array<[Hex, Omit<Vote, 'ballots' | 'tallies'> & { ballots: Array<[Hex, { b: Ballot; got: number }]>; tallies: Array<[Hex, Tally]> }]> };
  for (const [k, s] of (await readStored(VOTES_FILE) as Array<[string, Stored]> | null) ?? []) {
    nets.set(k, { proposals: new Map(s.proposals), backing: new Map(s.backing), waits: new Map(s.waits), picks: new Map(s.picks.map(([d, m]) => [d, new Map(m)])), pulled: new Set(s.pulled), ended: new Map(s.ended),
      used: new Map(s.used.map(([d, p]) => [d, new Set(p)])), stamps: new Map(s.stamps.map(([d, m]) => [d, new Map(m)])), votes: new Map(s.votes.map(([id, v]) => [id, { ...v, ballots: new Map(v.ballots), tallies: new Map(v.tallies) }])), askedAt: 0 });
  }
}
export const saveVotes = (): Promise<void> => saver.save();
/** Wipe, and tests. */
export function clearVotes(network?: string): void { forgetNetwork(network, nets); saver.mark(); }
