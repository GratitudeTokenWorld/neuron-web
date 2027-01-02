/**
 * Labels (rules: engine/core/label.ts; the relays' part: relay/labels.ts; D37), on a person's device: what the trusted relays say of an account or a public file, saying something
 * oneself, and the reader's own filter, which stays here.
 *
 * The address of a private file goes to no relay from here: a file must show that it is public ({@link Labels.mustBePublic}) before anything is asked or said about it.
 */
import { type KeyPair, sign, verify } from '../engine/core/keys';
import { ASK_MAX, type Count, endsAt, isSubject, LABELS, type Label, type LabelFilter, labelsPayload, laterLabel, middleOf, minePayload, readFilter, readLabel, readLabelsAnswer, signLabel, type SignedLabel, type Subject } from '../engine/core/label';
import { dayOf } from '../engine/core/vote';
import type { NeuronNode } from '../network/node';
import { attesterHttpBases } from './attesters';
import type { KV } from './device-seal';
import { NeuronError } from './errors';

/** An account by its public key, or a public file by its CID. */
export type LabelSubject = { account: string } | { file: string };
/** `people`: how many say so; 1 stands for fewer than five, for the relays say no more. `lately`: how many of them in the last seven days, told the same way. `self`: the account, or who published the file, says so. */
export type LabelCount = Count;
/** What a person here has said. It ends by itself at `endsAt`, unless it is said again. */
export type OwnLabel = LabelSubject & { label: Label; endsAt: number };

const WAIT_MS = 8_000, ANSWER_MAX = 200_000, KEPT_MAX = 500;
const subjectOf = (s: LabelSubject): Subject => {
  const t = s && typeof s === 'object' ? ('account' in s ? `a:${s.account}` : `f:${s.file}`) : '';
  if (!isSubject(t)) throw new NeuronError('INVALID_INPUT', 'A public key as `account`, or a CID as `file`, is needed');
  return t;
};
const named = (s: Subject): LabelSubject => (s.startsWith('a:') ? { account: s.slice(2) } : { file: s.slice(2) });

export class Labels {
  /** Numbers change once a day. */
  private kept = new Map<Subject, Count[]>();
  private keptOn = '';
  constructor(private readonly node: Pick<NeuronNode, 'ledger' | 'getKnownRelays' | 'store' | 'storage'>, private readonly ask: typeof fetch = (...a) => fetch(...a)) {}

  /** In the order asked. Null: not known, since fewer than two of the relays this app trusts answered with it. */
  async of(subjects: readonly LabelSubject[], now = Date.now()): Promise<(LabelCount[] | null)[]> {
    const all = subjects.map(subjectOf);
    for (const s of new Set(all)) if (s.startsWith('f:')) await this.mustBePublic(s.slice(2));
    const today = `${this.node.ledger.network} ${dayOf(now)}`;
    if (this.keptOn !== today) { this.kept.clear(); this.keptOn = today; }
    const open = [...new Set(all)].filter(s => !this.kept.has(s)), got = new Map<Subject, Count[]>();
    for (let i = 0; i < open.length; i += ASK_MAX) for (const [s, c] of await this.askRelays(open.slice(i, i + ASK_MAX), now)) got.set(s, c);
    const out = all.map(s => got.get(s) ?? this.kept.get(s) ?? null);
    for (const [s, c] of got) { if (this.kept.size >= KEPT_MAX) this.kept.delete(this.kept.keys().next().value!); this.kept.set(s, c); }
    return out;
  }

  private async askRelays(subjects: readonly Subject[], ts: number): Promise<Map<Subject, Count[]>> {
    const { network } = this.node.ledger, said = new Map<string, Map<Subject, Count[]>>(), out = new Map<Subject, Count[]>();
    await Promise.all(attesterHttpBases(this.node).map(async b => {
      try {
        const r = await this.ask(`${b}/labels?network=${network}&ts=${ts}${subjects.map(s => `&of=${s}`).join('')}`, { signal: AbortSignal.timeout(WAIT_MS) });
        const who = r.headers.get('x-referee') ?? '', text = r.ok && this.referees.has(who) ? await r.text() : '';
        if (!text || text.length > ANSWER_MAX || said.has(who) || !verify(r.headers.get('x-referee-sig') ?? '', labelsPayload(network, ts, text), who)) return;
        const a = readLabelsAnswer(JSON.parse(text));
        if (a && Math.abs(a.day - dayOf(ts)) <= 2) said.set(who, new Map(a.of));   // one that stopped counting knows nothing of today
      } catch { /* it did not answer */ }
    }));
    for (const s of subjects) {
      // One relay is enough only where there is no other: on a developer's computer.
      const counts = middleOf([...said.values()].flatMap(m => { const c = m.get(s); return c ? [c] : []; }), Math.min(2, this.referees.size));
      if (counts) out.set(s, counts);
    }
    return out;
  }

  /** `on: false` takes it back. */
  async say(key: KeyPair, subject: LabelSubject, label: Label, on: boolean, now = Date.now()): Promise<void> {
    const s = subjectOf(subject);
    if (!LABELS.includes(label)) throw new NeuronError('INVALID_INPUT', `A label is one of ${LABELS.join(', ')}`);
    // What was said may be taken back also when the file is gone; its address is at the relays already.
    const before = (await this.said(key, now).catch(() => [])).find(l => l.subject === s && l.label === label);
    if (s.startsWith('f:') && !before) await this.mustBePublic(s.slice(2));
    const { network } = this.node.ledger, body = JSON.stringify({ network, label: signLabel(network, { subject: s, label, on, at: Math.max(now, (before?.at ?? 0) + 1) }, key) });
    const got = await Promise.all(attesterHttpBases(this.node).map(async b => {
      try {
        // As text/plain a browser sends it to another address without asking that address first.
        const r = await this.ask(`${b}/label`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body, signal: AbortSignal.timeout(WAIT_MS) });
        return r.ok ? true : r.status === 400 ? String((await r.json() as { error?: unknown }).error ?? 'refused').slice(0, 200) : undefined;
      } catch { return undefined; }
    }));
    if (got.includes(true)) return;   // the relays tell one another
    const why = got.find(g => typeof g === 'string');
    throw why ? new NeuronError('NOT_PERMITTED', `Refused: ${why}`) : new NeuronError('NOT_ENOUGH_RELAYS', 'No relay answered. Try again.');
  }

  /** What this person has said and not taken back, from any of their devices, the newest first. */
  async mine(key: KeyPair, now = Date.now()): Promise<OwnLabel[]> {
    return (await this.said(key, now)).filter(l => l.on && endsAt(l) > now).sort((a, b) => b.at - a.at).map(l => ({ ...named(l.subject), label: l.label, endsAt: endsAt(l) }));
  }
  /** Only what this person's own devices signed: a relay could else show a later one of somebody else, and nothing could be taken back. */
  private async said(key: KeyPair, ts: number): Promise<SignedLabel[]> {
    const { ledger } = this.node, { network } = ledger, me = ledger.rootOf(key.pub), by = new Map<string, SignedLabel>(), sig = sign(minePayload(network, key.pub, ts), key.priv);
    const answered = await Promise.all(attesterHttpBases(this.node).map(async b => {
      try {
        const r = await this.ask(`${b}/my-labels?${new URLSearchParams({ network, pub: key.pub, ts: String(ts), sig })}`, { signal: AbortSignal.timeout(WAIT_MS) }), text = r.ok ? await r.text() : '';
        const { of } = JSON.parse(text.length > ANSWER_MAX ? '' : text) as { of: unknown[] };
        for (const x of of.slice(0, 300)) { const l = readLabel(x, network), k = l && `${l.subject}|${l.label}`; if (l && k && (l.by === key.pub || ledger.rootOf(l.by) === me)) by.set(k, laterLabel(by.get(k), l)); }
        return true;
      } catch { return false; }
    }));
    if (!answered.includes(true)) throw new NeuronError('NOT_ENOUGH_RELAYS', 'No relay answered. Try again.');
    return [...by.values()];
  }

  /** What is not kept for others on this device. No relay is asked or told. */
  refused(): string[] { return this.node.storage.refused.list(); }
  async refuse(file: string, on: boolean): Promise<void> {
    subjectOf({ file });
    if (!on) { this.node.storage.refused.remove(file); return; }
    try { await this.node.storage.refused.add(file); } catch (e) { throw new NeuronError('NOT_PERMITTED', `Not refused: ${(e as Error).message}`); }
  }

  private get referees(): ReadonlySet<string> { return this.node.ledger.identityPolicy.trustedAttesters; }

  /** By this device's own record, or by the description that is here already: looking for it would tell the relays its address. */
  private async mustBePublic(cid: string): Promise<void> {
    if (this.node.storage.getFileIndex().get(cid)?.public) return;
    if (!this.node.store.isStarted()) throw new NeuronError('NOT_STARTED', 'The node is not started');
    if (!await this.node.store.hasLocalBlock(cid)) throw new NeuronError('NOT_FOUND', 'This device does not know yet whether the file is public: call checkFile first');
    // Without a key: the description of a private file cannot be read at all.
    if ((await this.node.store.checkAvailability(cid).catch(() => undefined))?.meta?.encrypted !== false) throw new NeuronError('NOT_PERMITTED', 'Only a public file can have labels');
  }
}

const FILTER = 'neuronchain_label_filter';
export function loadFilter(store: KV): LabelFilter { try { return readFilter(JSON.parse(store.getItem(FILTER) ?? 'null')); } catch { return readFilter(null); } }
export const saveFilter = (store: KV, f: LabelFilter): void => store.setItem(FILTER, JSON.stringify(readFilter(f)));
