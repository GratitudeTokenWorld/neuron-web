/**
 * The vote on a new version (D30; DECISIONS 2026-12-24): open for 30 days, every person once and alike; it passes with Yes from more than half of the group, and the group is
 * everybody who used the software on 10 of those days, plus everybody who voted. So who was there and did not vote counts as No, and staying away helps nobody.
 *
 * Nothing of it is on the chain (the smallest chain wins, DECISIONS 2026-12-29): ballots and days are signed statements that the relays keep while the vote is open, and what
 * stays is each relay's signed count. A relay counts the people IT judged (open-log.ts), so the counts add up and nobody has to hold everybody.
 *
 * Advisory until the relays belong to several independent parties: they make the electorate, so they could decide any vote.
 */
import { hash, hashHex, hexToBytes, bytesToHex, utf8ToBytes, type Hex } from './hash.js';
import { sign, verify, type KeyPair } from './keys.js';
import { LogTree } from './accumulator.js';
import { verifyMerkleProof } from './accumulator.js';

export const VOTE_DAYS = 30, USED_DAYS = 10;
/** People's days, never the storage clock's: that one runs faster in tests of it. */
export const DAY_MS = 86_400_000;
export const dayOf = (ms: number): number => Math.floor(ms / DAY_MS);
/** At most one vote begins a week, on days that divide by it: each one stops everybody's app until they answer. */
export const BEGINS_EVERY = 7;
/** A proposal waits this long for people to stand behind it. */
export const WAITS_DAYS = 60;
/** People who must stand behind a proposal before everybody is asked: one in a thousand, and never fewer than three. ASSUMED. */
export const sponsorsNeeded = (people: number): number => Math.max(3, Math.ceil(people / 1000));
/** Who stood behind a proposal that failed waits this many days until the next: twice as long each time. */
export const waitDays = (failed: number): number => VOTE_DAYS * 2 ** Math.min(failed, 10);

/** `attesters`: the version changes who may judge faces. Those who make the electorate must not be chosen by people they have just made. */
export type VoteKind = 'version' | 'attesters';
/** `release`: what would run, a git commit or a SHA-256. Made by a person, who stands behind it by making it. */
export interface Proposal { network: string; by: Hex; day: number; kind: VoteKind; release: string; name: string; text: string; sig: string }
/** `at`: the voter's own clock, which orders only their own ballots: the last one counts. */
export interface Ballot { vote: Hex; person: Hex; yes: boolean; at: number; sig: string }
export interface Backing { vote: Hex; person: Hex; at: number; sig: string }
/** "This device was used today": said by any device of the person, believed on that day only. */
export interface UsedDay { device: Hex; day: number; sig: string }

const HEX32 = /^[0-9a-f]{64}$/, RELEASE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, KEY = /^0[23][0-9a-f]{64}$/, SIG = /^[0-9a-f]{128}$/, NAME_MAX = 80, TEXT_MAX = 2_000;
const isDay = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
/** No control characters but the line's end: each takes six bytes on its way. */
const text = (x: unknown, max: number): x is string => typeof x === 'string' && x.length <= max && x.trim().length > 0 && !/[\u0000-\u0009\u000b-\u001f\u007f\ud800-\udfff]/u.test(x);

const proposalPayload = (p: Omit<Proposal, 'sig'>): string => `vote-proposal-v1|${JSON.stringify([p.network, p.by, p.day, p.kind, p.release, p.name, p.text])}`;
/** What ballots name: everything that is asked, and who asks. */
export const voteId = (p: Omit<Proposal, 'sig'>): Hex => hashHex(utf8ToBytes(proposalPayload(p)));
const ballotPayload = (network: string, b: Omit<Ballot, 'sig'>): string => `vote-ballot-v1|${network}|${b.vote}|${b.person}|${b.yes ? 'yes' : 'no'}|${b.at}`;
const backingPayload = (network: string, b: Omit<Backing, 'sig'>): string => `vote-backing-v1|${network}|${b.vote}|${b.person}|${b.at}`;
const usedPayload = (network: string, device: Hex, day: number): string => `vote-used-v1|${network}|${device}|${day}`;

export const signProposal = (p: Omit<Proposal, 'sig' | 'by'>, key: KeyPair): Proposal => { const q = { ...p, by: key.pub }; return { ...q, sig: sign(proposalPayload(q), key.priv) }; };
export const signBallot = (network: string, b: Omit<Ballot, 'sig' | 'person'>, key: KeyPair): Ballot => { const q = { ...b, person: key.pub }; return { ...q, sig: sign(ballotPayload(network, q), key.priv) }; };
export const signBacking = (network: string, vote: Hex, at: number, key: KeyPair): Backing => { const q = { vote, person: key.pub, at }; return { ...q, sig: sign(backingPayload(network, q), key.priv) }; };
export const signUsed = (network: string, day: number, key: KeyPair): UsedDay => ({ device: key.pub, day, sig: sign(usedPayload(network, key.pub, day), key.priv) });

/** Each reads what somebody sent: a clean copy, or undefined. Whether the signer is a person with an account is the caller's to know. */
export function readProposal(x: unknown, network: string): Proposal | undefined {
  const p = x as Proposal | null;
  if (!p || p.network !== network || !KEY.test(String(p.by)) || !isDay(p.day) || (p.kind !== 'version' && p.kind !== 'attesters') || !RELEASE.test(String(p.release)) || !text(p.name, NAME_MAX) || !text(p.text, TEXT_MAX) || !SIG.test(String(p.sig))) return undefined;
  const q = { network, by: p.by, day: p.day, kind: p.kind, release: p.release, name: p.name, text: p.text };
  return verify(p.sig, proposalPayload(q), q.by) ? { ...q, sig: p.sig } : undefined;
}
export function readBallot(x: unknown, network: string): Ballot | undefined {
  const b = x as Ballot | null;
  if (!b || !HEX32.test(String(b.vote)) || !KEY.test(String(b.person)) || typeof b.yes !== 'boolean' || !isDay(b.at) || !SIG.test(String(b.sig))) return undefined;
  const q = { vote: b.vote, person: b.person, yes: b.yes, at: b.at };
  return verify(b.sig, ballotPayload(network, q), q.person) ? { ...q, sig: b.sig } : undefined;
}
export function readBacking(x: unknown, network: string): Backing | undefined {
  const b = x as Backing | null;
  if (!b || !HEX32.test(String(b.vote)) || !KEY.test(String(b.person)) || !isDay(b.at) || !SIG.test(String(b.sig))) return undefined;
  const q = { vote: b.vote, person: b.person, at: b.at };
  return verify(b.sig, backingPayload(network, q), q.person) ? { ...q, sig: b.sig } : undefined;
}
export function readUsed(x: unknown, network: string): UsedDay | undefined {
  const u = x as UsedDay | null;
  if (!u || !KEY.test(String(u.device)) || !isDay(u.day) || !SIG.test(String(u.sig))) return undefined;
  return verify(u.sig, usedPayload(network, u.device, u.day), u.device) ? { device: u.device, day: u.day, sig: u.sig } : undefined;
}

/** The later of a person's two ballots, the same wherever they arrive in whatever order; of two with one time, the No. */
export const laterBallot = (a: Ballot | undefined, b: Ballot): Ballot => (!a || b.at > a.at || (b.at === a.at && a.yes && !b.yes) ? b : a);

/** Which of a person's two backings stands, the same wherever they arrive in whatever order; of two with one time, the one for the lower id. */
export const laterBacking = (a: Backing | undefined, b: Backing): Backing => (!a || b.at > a.at || (b.at === a.at && b.vote < a.vote) ? b : a);

/** The last day on which a vote could begin, `day` included. */
export const weekOf = (day: number): number => day - (day % BEGINS_EVERY);
/** The next one after `day`. */
export const beginsAfter = (day: number): number => weekOf(day) + BEGINS_EVERY;
export const isOpen = (from: number, day: number): boolean => day >= from && day < from + VOTE_DAYS;
/** Of those with enough people behind them, the one with most; then the lowest id, so that relays which know the same pick the same. */
export const nextVote = (ready: ReadonlyArray<{ id: Hex; backers: number }>, needed: number): Hex | undefined =>
  ready.filter(r => r.backers >= needed).sort((a, b) => b.backers - a.backers || (a.id < b.id ? -1 : 1))[0]?.id;

/** Which vote a relay would begin in a week; `vote` null: none. It begins when more than half of them name the same: a backer who shows up at one relay at midnight must not split them. */
export interface Pick { from: number; by: Hex; vote: Hex | null; sig: string }
const pickPayload = (network: string, p: Omit<Pick, 'sig'>): string => `vote-pick-v1|${network}|${p.from}|${p.by}|${p.vote ?? 'none'}`;
export const signPick = (network: string, from: number, vote: Hex | null, key: KeyPair): Pick => { const q = { from, by: key.pub, vote }; return { ...q, sig: sign(pickPayload(network, q), key.priv) }; };
export function readPick(x: unknown, network: string, trusted: ReadonlySet<Hex>): Pick | undefined {
  const p = x as Pick | null;
  if (!p || !trusted.has(p.by) || !isDay(p.from) || (p.vote !== null && !HEX32.test(String(p.vote))) || !SIG.test(String(p.sig))) return undefined;
  const q = { from: p.from, by: p.by, vote: p.vote };
  return verify(p.sig, pickPayload(network, q), q.by) ? { ...q, sig: p.sig } : undefined;
}
export const majority = (relays: number): number => Math.floor(relays / 2) + 1;
/**
 * One pick of each relay. When all have picked and most of them something, but not the same, it is the one named most, then the lowest: or a few people who back another proposal at
 * each relay just before midnight could keep every vote from beginning, and never have to wait for one that failed.
 */
export function agreed(picks: Iterable<Pick>, relays: number): Hex | undefined {
  const all = [...picks], n = new Map<Hex, number>();
  for (const { vote } of all) if (vote !== null) n.set(vote, (n.get(vote) ?? 0) + 1);
  const [first] = [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)), some = all.filter(p => p.vote !== null).length;
  return first && (first[1] >= majority(relays) || (all.length === relays && some >= majority(relays))) ? first[0] : undefined;
}

/** What a relay tells an app, signed with the app's own time: anybody may run a relay, and the app stops until a vote is answered. */
export const votesPayload = (network: string, ts: number, body: string): string => `votes-v1|${network}|${ts}|${hashHex(utf8ToBytes(body))}`;
export interface Waiting { proposal: Proposal; backers: number }
export interface Open { proposal: Proposal; from: number }
/** `differs`: the relays that counted otherwise than this one would have, by what it holds. */
export interface Ended { proposal: Proposal; from: number; tallies: Tally[]; differs: Hex[] }
/** `needed`: how many people must stand behind a proposal. */
export interface VotesAnswer { needed: number; waiting: Waiting[]; open: Open[]; ended: Ended[] }
/** What one relay answered, or undefined if any of it is not what it should be. The proposals and counts in it are still to be read, each by itself. */
export function readVotesAnswer(x: unknown): VotesAnswer | undefined {
  const a = x as VotesAnswer | null, thing = (e: unknown): boolean => typeof e === 'object' && e !== null && typeof (e as Waiting).proposal === 'object' && (e as Waiting).proposal !== null;
  const list = (l: unknown, ok: (e: never) => boolean): boolean => Array.isArray(l) && l.length <= 100 && l.every(e => thing(e) && ok(e as never));
  return a && typeof a === 'object' && isDay(a.needed) && list(a.waiting, (w: Waiting) => isDay(w.backers)) && list(a.open, (o: Open) => isDay(o.from))
    && list(a.ended, (e: Ended) => isDay(e.from) && Array.isArray(e.tallies) && e.tallies.length <= 100 && Array.isArray(e.differs) && e.differs.length <= 100) ? a : undefined;
}
/** "How was I counted?" How somebody voted is told to nobody else. */
export const countedPayload = (network: string, vote: string, person: string, ts: number): string => `vote-counted-v1|${network}|${vote}|${person}|${ts}`;

/** More than half of the group; for who judges faces, two thirds. */
export const passes = (kind: VoteKind, group: number, yes: number): boolean => (kind === 'attesters' ? yes > 0 && 3 * yes >= 2 * group : yes >= Math.floor(group / 2) + 1);

/** One person as a relay counts them. `answer` undefined: used the software on enough days, and did not vote. */
export interface Counted { person: Hex; answer?: boolean }
export const counts = (days: number, voted: boolean): boolean => voted || days >= USED_DAYS;
const leafOf = (c: Counted): Uint8Array => hash(utf8ToBytes(`vote-counted-v1|${c.person}|${c.answer === undefined ? '-' : c.answer ? 'yes' : 'no'}`));

/** What a relay says of the people it judged. `root`: over all of them, so that each can see how they were counted. */
export interface Tally { vote: Hex; by: Hex; group: number; yes: number; no: number; root: Hex; sig: string }
const tallyPayload = (network: string, t: Omit<Tally, 'sig'>): string => `vote-tally-v1|${network}|${t.vote}|${t.by}|${t.group}|${t.yes}|${t.no}|${t.root}`;

/** The people a relay counted, in the order of their keys. */
export class CountedTree {
  readonly #at = new Map<Hex, number>();
  readonly #tree = new LogTree();
  readonly people: readonly Counted[];
  constructor(people: readonly Counted[]) {
    this.people = [...people].sort((a, b) => (a.person < b.person ? -1 : 1));
    this.people.forEach((c, i) => { this.#at.set(c.person, i); this.#tree.append(leafOf(c)); });
  }
  get root(): Hex { return bytesToHex(this.#tree.root()); }
  /** How `person` was counted, with its path; undefined: not in the group. */
  show(person: Hex): Shown | undefined {
    const index = this.#at.get(person), answer = index === undefined ? undefined : this.people[index]!.answer;
    return index === undefined ? undefined : { ...(answer === undefined ? {} : { answer }), index, proof: this.#tree.prove(index).map(bytesToHex) };
  }
}
export interface Shown { answer?: boolean; index: number; proof: Hex[] }
export function signTally(network: string, vote: Hex, { people, root }: CountedTree, key: KeyPair): Tally {
  const t = { vote, by: key.pub, group: people.length, yes: people.filter(c => c.answer === true).length, no: people.filter(c => c.answer === false).length, root };
  return { ...t, sig: sign(tallyPayload(network, t), key.priv) };
}
export function readTally(x: unknown, network: string, trusted: ReadonlySet<Hex>): Tally | undefined {
  const t = x as Tally | null;
  if (!t || !trusted.has(t.by) || !HEX32.test(String(t.vote)) || ![t.group, t.yes, t.no].every(isDay) || t.yes + t.no > t.group || !HEX32.test(String(t.root)) || !SIG.test(String(t.sig))) return undefined;
  const q = { vote: t.vote, by: t.by, group: t.group, yes: t.yes, no: t.no, root: t.root };
  return verify(t.sig, tallyPayload(network, q), q.by) ? { ...q, sig: t.sig } : undefined;
}
export const wasCounted = (t: Tally, person: Hex, s: Shown): boolean =>
  verifyMerkleProof(hexToBytes(t.root), leafOf({ person, ...(s.answer === undefined ? {} : { answer: s.answer }) }), s.index, t.group, s.proof.map(hexToBytes));

export interface Result { group: number; yes: number; no: number; passed: boolean }
/** One count of every relay, added up. Undefined while one is missing: its people are then not "nobody". */
export function resultOf(kind: VoteKind, vote: Hex, tallies: readonly Tally[], trusted: ReadonlySet<Hex>): Result | undefined {
  const by = new Map(tallies.filter(t => t.vote === vote && trusted.has(t.by)).map(t => [t.by, t]));
  if (trusted.size === 0 || by.size !== trusted.size) return undefined;
  const sum = (f: (t: Tally) => number): number => [...by.values()].reduce((a, t) => a + f(t), 0), group = sum(t => t.group), yes = sum(t => t.yes);
  return { group, yes, no: sum(t => t.no), passed: passes(kind, group, yes) };
}
