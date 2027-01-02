/**
 * Labels (D37, DECISIONS 2027-01-01): a person signs "this account, or this public file, shows X". Relays keep the statements off the chain, count each person once and give out
 * numbers, never names. A number decides nothing: what is blurred or hidden is each reader's own filter, on their own device ({@link actionFor}).
 *
 * Crowds are real people, and nothing here tells a crowd that lies from one that does not. So strangers' counts do nothing until a reader asks for it.
 */
import { hashHex, utf8ToBytes, type Hex } from './hash.js';
import { sign, verify, type KeyPair } from './keys.js';
import { DAY_MS } from './vote.js';

/** A fixed list: free text would be a place for insults. A new one comes with a new version. */
export const LABELS = ['pornography', 'violence', 'spam', 'scam', 'fake'] as const;
export type Label = typeof LABELS[number];

export const LABEL_DAYS = 180;
/** A later date would keep its maker from changing their mind, and the label from ending. */
export const AHEAD_DAYS = 2;
/** Of one person. ASSUMED. */
export const MAX_LIVE = 100, MAX_NEW_A_DAY = 20;
/** Of fewer people than this a relay says only that there are some ({@link SOME}): who they are could be guessed. */
export const FEW = 5;
/** Stands for 1 to {@link FEW} − 1 people. */
export const SOME = 1;
export const LATELY_DAYS = 7;
/** Subjects in one question. */
export const ASK_MAX = 50;

/** `a:` and an account's key, or `f:` and a file's address. */
export type Subject = string;
const KEY = /^0[23][0-9a-f]{64}$/, CID = /^[a-zA-Z0-9]{20,128}$/, SIG = /^[0-9a-f]{128}$/;
export const isSubject = (s: unknown): s is Subject => typeof s === 'string' && ((s.startsWith('a:') && KEY.test(s.slice(2))) || (s.startsWith('f:') && isFileAddress(s.slice(2))));
export const isFileAddress = (s: unknown): s is string => typeof s === 'string' && CID.test(s);
/** Files one device refuses to keep (network/storage/refused.ts). ASSUMED: far more than anybody says by hand; some 120 KB of what a browser keeps. */
export const MAX_REFUSED = 2_000;
export const isFile = (s: Subject): boolean => s.startsWith('f:');

/** `on: false` takes it back. `at`: the signer's own clock, which orders only what one person said. */
export interface SignedLabel { subject: Subject; label: Label; on: boolean; at: number; by: Hex; sig: string }
const payload = (network: string, l: Omit<SignedLabel, 'sig'>): string => `label-v1|${network}|${l.subject}|${l.label}|${l.on ? 'on' : 'off'}|${l.at}|${l.by}`;
export const signLabel = (network: string, l: Omit<SignedLabel, 'sig' | 'by'>, key: KeyPair): SignedLabel => { const q = { ...l, by: key.pub }; return { ...q, sig: sign(payload(network, q), key.priv) }; };
/** What somebody sent: a clean copy, or undefined. Whether its signer is a person is the caller's to know. */
export function readLabel(x: unknown, network: string): SignedLabel | undefined {
  const l = x as SignedLabel | null;
  if (!l || !isSubject(l.subject) || !LABELS.includes(l.label) || typeof l.on !== 'boolean' || !Number.isSafeInteger(l.at) || l.at < 0 || !KEY.test(String(l.by)) || !SIG.test(String(l.sig))) return undefined;
  const q = { subject: l.subject, label: l.label, on: l.on, at: l.at, by: l.by };
  return verify(l.sig, payload(network, q), q.by) ? { ...q, sig: l.sig } : undefined;
}
/** The later of two things one person said about one subject and label, the same in whatever order they arrive; of two with one time, the one taken back. */
export const laterLabel = (a: SignedLabel | undefined, b: SignedLabel): SignedLabel => (!a || b.at > a.at || (b.at === a.at && a.on && !b.on) ? b : a);
export const endsAt = (l: Pick<SignedLabel, 'at'>): number => l.at + LABEL_DAYS * DAY_MS;

// ── What a relay answers ──────────────────────────────────────────────────────

/** `people`, `lately` (of them, who said it in the last seven days): 0, {@link SOME}, or the number from {@link FEW} on. `self`: said by the account itself, or by who published the file. */
export interface Count { label: Label; people: number; lately: number; self: boolean }
export const rounded = (n: number): number => (n > 0 && n < FEW ? SOME : n);
/** Only subjects this relay knows; one without labels has an empty list. */
export interface LabelsAnswer { day: number; of: Array<[Subject, Count[]]> }
/** Signed with the asker's own time, so an old answer cannot be given again. */
export const labelsPayload = (network: string, ts: number, body: string): string => `labels-v1|${network}|${ts}|${hashHex(utf8ToBytes(body))}`;
/** "What have I said?" Asked by a person, and answered to nobody else. */
export const minePayload = (network: string, pub: Hex, ts: number): string => `label-mine-v1|${network}|${pub}|${ts}`;

export function readLabelsAnswer(x: unknown): LabelsAnswer | undefined {
  const a = x as LabelsAnswer | null, isCount = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) >= 0;
  const ok = a && typeof a === 'object' && isCount(a.day) && Array.isArray(a.of) && a.of.length <= ASK_MAX && a.of.every(r => Array.isArray(r) && isSubject(r[0]) && Array.isArray(r[1]) && r[1].length <= LABELS.length
    && r[1].every(c => !!c && LABELS.includes(c.label) && isCount(c.people) && isCount(c.lately) && typeof c.self === 'boolean'));
  return ok ? a : undefined;
}

/**
 * What several relays say of one subject, each with one answer: the middle number, of two the lower. So one relay alone can neither hide a count nor invent one.
 * Undefined: fewer than `need` answered, and nothing is known.
 */
export function middleOf(answers: ReadonlyArray<readonly Count[]>, need = 2): Count[] | undefined {
  if (answers.length === 0 || answers.length < need) return undefined;
  const middle = (xs: number[]): number => xs.sort((a, b) => b - a)[Math.floor(xs.length / 2)]!;
  return LABELS.map(label => {
    const said = answers.map(a => a.find(c => c.label === label)), people = middle(said.map(c => c?.people ?? 0));
    return { label, people, lately: Math.min(people, middle(said.map(c => c?.lately ?? 0))), self: middle(said.map(c => (c?.self ? 1 : 0))) === 1 };
  }).filter(c => c.people > 0 || c.self);
}

// ── The reader's own filter ───────────────────────────────────────────────────

export type Action = 'show' | 'blur' | 'hide';
const STRENGTH: readonly Action[] = ['show', 'blur', 'hide'];
/** `self`: what is done with what its own publisher labelled. `labels`: what is done once so many people say so. `accounts`: hidden here, whatever anybody says. */
export interface LabelFilter { self: Action; labels: Record<Label, { action: Action; from: number }>; accounts: Hex[] }
export const FROM_DEFAULT = 20, MAX_HIDDEN = 1_000;
export const defaultFilter = (): LabelFilter => ({ self: 'blur', labels: Object.fromEntries(LABELS.map(l => [l, { action: 'show', from: FROM_DEFAULT }])) as LabelFilter['labels'], accounts: [] });

/** What was kept, field by field: whatever cannot be read is as it is for everybody. */
export function readFilter(x: unknown): LabelFilter {
  const f = defaultFilter(), g = x as Partial<LabelFilter> | null, action = (a: unknown, or: Action): Action => (STRENGTH.includes(a as Action) ? a as Action : or);
  if (!g || typeof g !== 'object') return f;
  for (const l of LABELS) {
    const c = g.labels?.[l];
    f.labels[l] = { action: action(c?.action, 'show'), from: Number.isSafeInteger(c?.from) && c!.from >= FEW ? c!.from : FROM_DEFAULT };
  }
  return { self: action(g.self, 'blur'), labels: f.labels, accounts: Array.isArray(g.accounts) ? [...new Set(g.accounts.filter(a => KEY.test(String(a))))].slice(-MAX_HIDDEN) : [] };
}

/** What this reader wants done, and for which labels. The publisher's own word needs no crowd. */
export function actionFor(filter: LabelFilter, counts: readonly Count[], account?: Hex): { action: Action; because: Label[] } {
  if (account !== undefined && filter.accounts.includes(account)) return { action: 'hide', because: [] };
  let n = 0;
  const because: Label[] = [];
  for (const c of counts) {
    const { action, from } = filter.labels[c.label], k = Math.max(c.self ? STRENGTH.indexOf(filter.self) : 0, c.self || c.people >= from ? STRENGTH.indexOf(action) : 0);
    if (k > 0) because.push(c.label);
    n = Math.max(n, k);
  }
  return { action: STRENGTH[n]!, because };
}
