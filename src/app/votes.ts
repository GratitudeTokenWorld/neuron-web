/**
 * Votes on new versions, on a person's device (rules: engine/core/vote.ts; the relays' part: relay/votes.ts). What a vote is, is said by more than half of the relays this app
 * trusts, each under its own signature: a question stops the app until it is answered, so no other relay may ask one. While a vote is open, this device says once a day that it was
 * used, and sends its people's answers again, for a relay may have been away.
 */
import { sign, verify } from '../engine/core/keys';
import { countedPayload, DAY_MS, dayOf, majority, readProposal, readTally, readVotesAnswer, resultOf, signBacking, signBallot, signProposal, signUsed, VOTE_DAYS, voteId, votesPayload, wasCounted, type Ballot, type Proposal, type Result, type Shown, type Tally, type VoteKind, type VotesAnswer } from '../engine/core/vote';
import type { NeuronNode } from '../network/node';
import { attesterHttpBases } from './attesters';
import type { KV } from './device-seal';
import { NeuronError } from './errors';
import { signerFor, type Wallet } from './wallet';

/** What is asked. `release`: what would run, a git commit or a SHA-256. `attesters`: it changes who judges faces, and needs two thirds. */
export interface VoteQuestion { id: string; name: string; text: string; release: string; kind: VoteKind; by: string }
export interface OpenVote extends VoteQuestion { /** Milliseconds: answers count until then, and the last one counts. */ until: number; /** The answers given on this device, by public key. */ answers: Record<string, boolean> }
export interface WaitingProposal extends VoteQuestion { backers: number; needed: number }
/** `result` is absent while a relay has not said what it counted. `disputed`: more than half of the relays say that one of them counted otherwise than its people answered. */
export interface EndedVote extends VoteQuestion { endedAt: number; result?: Result; disputed?: true }
/** How a person was counted. */
export type HowCounted = 'yes' | 'no' | 'no answer' | 'not counted';
/** What was answered on this device. */
interface Kept { until: number; by: Record<string, Ballot> }
export interface VoteOverview { open: OpenVote[]; waiting: WaitingProposal[]; ended: EndedVote[] }

const ANSWERS = 'neuronchain_votes', FIRST_LOOK_MS = 10_000, LOOK_EVERY_MS = 3 * 3_600_000, WAIT_MS = 15_000, ANSWER_MAX = 2_000_000;

export class Votes {
  last: VoteOverview = { open: [], waiting: [], ended: [] };
  private readonly hearers = new Set<(v: VoteOverview) => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** What this device has said of itself: `day vote-or-nothing key`. */
  private sent = new Set<string>();
  constructor(private readonly node: Pick<NeuronNode, 'ledger' | 'getKnownRelays'>, private readonly wallet: Wallet, private readonly store: KV, private readonly ask: typeof fetch = (...a) => fetch(...a)) {}

  start(): void { this.stop(); this.next(FIRST_LOOK_MS); }
  stop(): void { clearTimeout(this.timer); this.timer = undefined; }
  private next(ms: number): void { this.timer = setTimeout(() => { void this.look().catch(() => {}).finally(() => { if (this.timer) this.next(LOOK_EVERY_MS); }); }, ms); }
  onChange(f: (v: VoteOverview) => void): () => void { this.hearers.add(f); return () => { this.hearers.delete(f); }; }

  /** Asks the relays, and does what is due each day while a vote is open. */
  async look(now = Date.now()): Promise<VoteOverview> {
    const said = await this.answers(now), { network } = this.node.ledger, need = majority(this.referees.size);
    const questions = new Map<string, Proposal>(), know = (x: unknown): string | undefined => {
      const p = x as Proposal, id = p && typeof p === 'object' ? voteId(p) : '';
      if (!questions.has(id)) { const q = readProposal(x, network); if (!q) return undefined; questions.set(id, q); }
      return id;
    };
    const asked = ({ id }: { id: string }): VoteQuestion => { const { name, text, release, kind, by } = questions.get(id)!; return { id, name, text, release, kind, by }; };
    /** What more than half say: of each thing, every relay's word once. */
    const agreed = <T>(of: (a: VotesAnswer) => T[], key: (x: T) => string | undefined): Map<string, T[]> => {
      const m = new Map<string, T[]>();
      for (const a of said) { const own = new Map(of(a).map(x => [key(x), x])); for (const [k, x] of own) if (k) m.set(k, [...m.get(k) ?? [], x]); }
      return m;
    };
    const open = [...agreed(a => a.open, o => { const id = know(o.proposal); return id && `${id} ${o.from}`; })].filter(([, xs]) => xs.length >= need).map(([k]) => ({ id: k.split(' ')[0]!, from: Number(k.split(' ')[1]) }))
      .filter(o => now < (o.from + VOTE_DAYS) * DAY_MS);
    const mine = this.kept(), ended = agreed(a => a.ended, e => know(e.proposal));
    // By its own end only: a relay that does not list it may have been away, or lie, and the answer must be sent again.
    for (const [id, k] of Object.entries(mine)) if (now >= k.until) delete mine[id];
    this.keep(mine);
    this.last = {
      open: open.map(o => ({ ...asked(o), until: (o.from + VOTE_DAYS) * DAY_MS, answers: Object.fromEntries(Object.entries(mine[o.id]?.by ?? {}).map(([pub, b]) => [pub, b.yes])) })),
      // How many back it: what more than half of the relays have at least.
      waiting: [...agreed(a => a.waiting, w => know(w.proposal))].filter(([id, ws]) => ws.length >= need && !open.some(o => o.id === id)).map(([id, ws]) => ({
        ...asked({ id }), backers: middle(ws.map(w => w.backers), need), needed: middle(said.map(a => a.needed), need) })).sort((a, b) => b.backers - a.backers),
      ended: [...ended].filter(([, es]) => es.length >= need).map(([id, es]) => {
        const tallies = new Map<string, Tally>();
        for (const e of es) for (const c of e.tallies) { const t = readTally(c, network, this.referees); if (t && !tallies.has(t.by)) tallies.set(t.by, t); }
        const result = resultOf(questions.get(id)!.kind, id, [...tallies.values()], this.referees);
        return { ...asked({ id }), endedAt: (es[0]!.from + VOTE_DAYS) * DAY_MS, ...(result ? { result } : {}), ...([...this.referees].some(r => es.filter(e => e.differs.includes(r)).length >= need) ? { disputed: true as const } : {}) };
      }).sort((a, b) => b.endedAt - a.endedAt),
    };
    if (this.last.open.length > 0) await this.daily(now);
    for (const f of this.hearers) f(this.last);
    return this.last;
  }

  /** An account's answer; the last one counts. */
  async vote(pub: string, id: string, yes: boolean, now = Date.now()): Promise<void> {
    const key = this.person(pub), v = this.last.open.find(o => o.id === id);
    if (!v) throw new NeuronError('NOT_FOUND', 'That vote is not open');
    const mine = this.kept(), ballot = signBallot(this.node.ledger.network, { vote: id, yes, at: Math.max(now, (mine[id]?.by[pub]?.at ?? 0) + 1) }, key);
    await this.send({ ballot });
    this.keep({ ...this.kept(), [id]: { until: v.until, by: { ...this.kept()[id]?.by, [pub]: ballot } } });
    v.answers[pub] = yes;
  }

  /** Asks everybody whether `release` should be the next version, once enough people back it. The one who asks backs it. */
  async propose(pub: string, q: { name: string; text: string; release: string; kind?: VoteKind }, now = Date.now()): Promise<string> {
    const key = this.person(pub), { network } = this.node.ledger;
    const proposal = signProposal({ network, day: dayOf(now), kind: q.kind ?? 'version', release: q.release.trim().toLowerCase(), name: q.name.trim(), text: q.text.trim() }, key), id = voteId(proposal);
    if (!readProposal(proposal, network)) throw new NeuronError('INVALID_INPUT', 'A proposal must have a name of up to 80 characters, a text of up to 2,000, and the git commit or SHA-256 of the version');
    await this.send({ proposal, backing: signBacking(network, id, now, key) });
    return id;
  }

  async back(pub: string, id: string, now = Date.now()): Promise<void> {
    const key = this.person(pub);
    await this.send({ backing: signBacking(this.node.ledger.network, id, now, key) });
  }

  /** How this person was counted in a vote that is over, as proven by the relay that counted them; for 30 days. The relays tell nobody else. */
  async howCounted(pub: string, id: string, ts = Date.now()): Promise<HowCounted> {
    const key = this.person(pub), { network } = this.node.ledger, sig = sign(countedPayload(network, id, pub, ts), key.priv);
    const got = await Promise.all(attesterHttpBases(this.node).map(async (b): Promise<HowCounted | undefined> => {
      try {
        const r = await this.ask(`${b}/votes?${new URLSearchParams({ network, ts: String(ts), vote: id, person: pub, sig })}`, { signal: AbortSignal.timeout(WAIT_MS) });
        if (r.status === 404) return 'not counted';
        const a = await r.json() as { tally?: unknown; shown?: Shown }, t = readTally(a.tally, network, this.referees), s = a.shown;
        return r.ok && t?.vote === id && s && Array.isArray(s.proof) && wasCounted(t, pub, s) ? (s.answer === undefined ? 'no answer' : s.answer ? 'yes' : 'no') : undefined;
      } catch { return undefined; }
    }));
    const counted = got.find(g => g && g !== 'not counted');
    if (counted) return counted;
    if (got.length > 0 && got.every(g => g === 'not counted')) return 'not counted';
    throw new NeuronError('NOT_ENOUGH_RELAYS', 'Not every relay answered. Try again.');
  }

  private get referees(): ReadonlySet<string> { return this.node.ledger.identityPolicy.trustedAttesters; }
  /** A device has no vote of its own: its person has one. */
  private person(pub: string) {
    const acc = this.wallet.get(pub);
    if (this.node.ledger.isSubAccount(pub)) throw new NeuronError('NOT_PERMITTED', 'This is a device of an account; the account itself votes');
    return signerFor(acc);
  }

  private async daily(now: number): Promise<void> {
    const day = dayOf(now), mine = this.kept(), { network } = this.node.ledger, todo: Array<[string, object]> = [
      ...this.wallet.accounts.map((a): [string, object] => [`${day} ${a.pub}`, { used: signUsed(network, day, signerFor(a)) }]),
      ...Object.values(mine).flatMap(k => Object.values(k.by)).map((ballot): [string, object] => [`${day} ${ballot.vote} ${ballot.person}`, { ballot }]),
    ];
    this.sent = new Set([...this.sent].filter(k => k.startsWith(`${day} `)));
    for (const [k, body] of todo) if (!this.sent.has(k)) await this.send(body, 'all').then(() => { this.sent.add(k); }, () => {});   // tried again at the next look
  }

  /** To every relay. One is enough, for they tell each other; `all`: throws unless each took it. */
  private async send(body: object, all?: 'all'): Promise<void> {
    const bases = attesterHttpBases(this.node), got = await Promise.all(bases.map(async b => {
      try {
        const r = await this.ask(`${b}/vote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ network: this.node.ledger.network, ...body }), signal: AbortSignal.timeout(WAIT_MS) });
        return r.ok ? true : r.status === 400 ? String((await r.json() as { error?: unknown }).error ?? 'refused') : undefined;
      } catch { return undefined; }
    }));
    if (all ? got.length > 0 && got.every(g => g === true) : got.includes(true)) return;
    const why = got.find(g => typeof g === 'string');
    throw why ? new NeuronError('NOT_PERMITTED', `Refused: ${why}`) : new NeuronError('NOT_ENOUGH_RELAYS', 'No relay answered. Try again.');
  }

  /** One signed answer of each relay this app trusts. */
  private async answers(ts: number): Promise<VotesAnswer[]> {
    const { network } = this.node.ledger, by = new Map<string, VotesAnswer>();
    await Promise.all(attesterHttpBases(this.node).map(async b => {
      try {
        const r = await this.ask(`${b}/votes?network=${network}&ts=${ts}`, { signal: AbortSignal.timeout(WAIT_MS) }), who = r.headers.get('x-referee') ?? '', text = r.ok && this.referees.has(who) ? await r.text() : '';
        if (!text || text.length > ANSWER_MAX || by.has(who) || !verify(r.headers.get('x-referee-sig') ?? '', votesPayload(network, ts, text), who)) return;
        const a = readVotesAnswer(JSON.parse(text));
        if (a) by.set(who, a);
      } catch { /* it did not answer */ }
    }));
    return [...by.values()];
  }

  private every(): Record<string, Record<string, Kept>> { try { return JSON.parse(this.store.getItem(ANSWERS) ?? '{}') as Record<string, Record<string, Kept>>; } catch { return {}; } }
  /** Vote → what was answered here, as signed: of this network. */
  private kept(): Record<string, Kept> { return this.every()[this.node.ledger.network] ?? {}; }
  private keep(mine: Record<string, Kept>): void {
    const { [this.node.ledger.network]: _old, ...others } = this.every(), all = Object.keys(mine).length > 0 ? { ...others, [this.node.ledger.network]: mine } : others;
    if (Object.keys(all).length > 0) this.store.setItem(ANSWERS, JSON.stringify(all)); else this.store.removeItem(ANSWERS);
  }
}

/** The `need`-th largest: so many relays say at least this. */
const middle = (xs: number[], need: number): number => xs.filter(x => Number.isSafeInteger(x) && x >= 0).sort((a, b) => b - a)[need - 1] ?? 0;
