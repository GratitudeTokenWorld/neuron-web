/**
 * D14 — server-side liveness judging: the messages the client and the relays
 * exchange, and every rule more than one party must compute identically (the
 * judge/checker pick, the receipt a judge signs, which frames a checker may
 * ask for). Pure: hashing and engine keys only, so the browser, the relay and
 * the tests run the same code. Protocol: ARCHITECTURE.md §10.6.
 *
 * 1. TICKETS. The client draws `requestId` and sends only its hash
 *    (`requestCommit`), signed by the ACCOUNT key with a time bound, to every
 *    relay of the pick set; each relay answers a signed ticket carrying a
 *    fresh random `nonce`. 2. PICK. Once it holds every
 *    ticket the client reveals `requestId`; the seed hashes it with every nonce,
 *    so the client could not grind it against nonces it had not seen, and no
 *    relay could predict it from a hash. 3. The JUDGE streams the whole session
 *    and signs a receipt over the hash of every frame it analysed. 4. The
 *    CHECKER verifies that receipt, draws the frames it wants AFTER the
 *    transcript is fixed, and re-judges them itself.
 *
 * No finalised-block source exists yet (the committee is not live), so the
 * relays' nonces stand in for "latest finalised block" in DECISIONS D14. A
 * client can still discard tickets and ask again — retries are bounded by the
 * relays' ticket caps, not prevented (see ARCHITECTURE §10.6 → residuals).
 */
import { lengthPrefixed } from '../engine/core/attestation';
import { hash, hashHex, hashJson, hexToBytes, bytesToHex, type Hex } from '../engine/core/hash';
import { sign, verify } from '../engine/core/keys';
import { isSealPub, SEAL_PUB_CHARS } from './sealed-box';

const TICKET_DOMAIN = 'neuron-judge-ticket-v1';
const TICKET_REQUEST_DOMAIN = 'neuron-judge-ticket-request-v2';
const PICK_DOMAIN = 'neuron-judge-pick-v1';
const RECEIPT_DOMAIN = 'neuron-judge-receipt-v1';

/**
 * How long a ticket stays spendable: queue (≤ 10 min) + a judged session
 * (setup ≤ 70 s + actions ≤ 135 s) + the spot-check, with room. ASSUMED, not
 * measured — the honest session length is still UNKNOWN (d0-d14 §3.4).
 */
export const TICKET_TTL_MS = 30 * 60 * 1000;

const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const PUB = /^0[23][0-9a-f]{64}$/;
/** The shape of a sealed box's key (sealed-box.ts): what a released share is sealed to. Read in full once, by the relay that is asked for a ticket. */
const looksSealPub = (x: unknown): boolean => typeof x === 'string' && x.length === SEAL_PUB_CHARS && /^0[23][0-9a-f]+$/.test(x);

/**
 * What a judged session is FOR — signed into every ticket and receipt, so a
 * session judged for one purpose can never be spent on the other.
 * `open`: personhood attestations for a new account (judge + checker attest).
 * `recovery`: each custodian among the judge and checker releases ITS OWN
 * Shamir share on its own judgement (relay/recovery.ts → releaseOnJudgement).
 * `rebind`: each of the two adds the face it judged to the human it already
 * holds for the account (relay/face-rebind.ts); requested by the account key.
 */
export type JudgePurpose = 'open' | 'recovery' | 'rebind';
export const isPurpose = (x: unknown): x is JudgePurpose => x === 'open' || x === 'recovery' || x === 'rebind';

export interface JudgeTicket {
  attesterPub: Hex;
  purpose: JudgePurpose;
  network: string;
  accountId: Hex;
  /** sha256(requestId), hex. */
  requestCommit: Hex;
  /** 16 random bytes, hex — this relay's contribution to the pick. */
  nonce: Hex;
  issuedAt: number;
  expiresAt: number;
  /**
   * Recovery only ('' otherwise): the client's one-time key (sealed-box.ts), fixed
   * before the session. This relay seals its share to THIS key, read from its
   * own stored ticket — so whoever replays the session's receipt and frames
   * cannot have the share wrapped to themselves.
   */
  ephPub: string;
  sig: Hex;
}

type TicketFields = Omit<JudgeTicket, 'sig'>;

function ticketMessage(t: TicketFields): Uint8Array {
  return lengthPrefixed([TICKET_DOMAIN, t.purpose, t.network, t.accountId, t.requestCommit, t.nonce,
    String(t.issuedAt), String(t.expiresAt), t.attesterPub, t.ephPub]);
}

export function signTicket(t: TicketFields, priv: Hex): JudgeTicket {
  return { ...t, sig: sign(ticketMessage(t), priv) };
}

/** Shape, binding and signature; the window is the caller's (it owns the clock). */
export function verifyTicket(t: unknown, network: string, accountId: Hex, requestCommit: Hex, purpose: JudgePurpose = 'open'): t is JudgeTicket {
  if (!t || typeof t !== 'object') return false;
  const x = t as Record<string, unknown>;
  if (x.purpose !== purpose || typeof x.ephPub !== 'string' || (purpose === 'recovery' ? !looksSealPub(x.ephPub) : x.ephPub !== '')) return false;
  if (typeof x.attesterPub !== 'string' || !PUB.test(x.attesterPub) || x.network !== network
    || x.accountId !== accountId || x.requestCommit !== requestCommit
    || typeof x.nonce !== 'string' || !HEX32.test(x.nonce) || typeof x.sig !== 'string'
    || !Number.isSafeInteger(x.issuedAt) || !Number.isSafeInteger(x.expiresAt)) return false;
  return verify(x.sig, ticketMessage(x as unknown as TicketFields), x.attesterPub);
}

/**
 * A ticket request, signed by the account's engine key over (purpose, network,
 * account, requestCommit, ts): only the key holder can make a relay issue —
 * and so replace — that account's live ticket (ARCHITECTURE §13 S38 (f)). The
 * fresh requestCommit is the nonce; `ts` bounds a replay to
 * TICKET_REQUEST_SKEW_MS, and a replay inside it gets the same ticket back.
 */
export interface TicketRequest {
  purpose: SignedPurpose;
  accountId: Hex;
  requestCommit: Hex;
  ts: number;
  sig: Hex;
}

/** The purposes only an account's key may ask for; recovery has its own unsigned request. */
export type SignedPurpose = Exclude<JudgePurpose, 'recovery'>;

/** How far a ticket request's `ts` may sit from the relay's clock, either way. ASSUMED: clock skew plus a slow request. */
export const TICKET_REQUEST_SKEW_MS = 2 * 60 * 1000;

function ticketRequestMessage(purpose: SignedPurpose, network: string, accountId: Hex, requestCommit: Hex, ts: number): Uint8Array {
  return lengthPrefixed([TICKET_REQUEST_DOMAIN, purpose, network, accountId, requestCommit, String(ts)]);
}

export function signTicketRequest(
  network: string, account: { pub: Hex; priv: Hex }, requestCommit: Hex, ts = Date.now(), purpose: SignedPurpose = 'open',
): TicketRequest {
  return { purpose, accountId: account.pub, requestCommit, ts, sig: sign(ticketRequestMessage(purpose, network, account.pub, requestCommit, ts), account.priv) };
}

export type TicketRequestCheck = { ok: true; request: TicketRequest } | { ok: false; status: 400 | 403; error: string };

/** Shape, time bound, and the account key's signature. */
export function checkTicketRequest(x: unknown, network: string, now = Date.now()): TicketRequestCheck {
  const b = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
  const purpose = b.purpose ?? 'open';
  if ((purpose !== 'open' && purpose !== 'rebind')
    || typeof b.accountId !== 'string' || !PUB.test(b.accountId) || typeof b.requestCommit !== 'string' || !HEX64.test(b.requestCommit)
    || !Number.isSafeInteger(b.ts) || typeof b.sig !== 'string') {
    return { ok: false, status: 400, error: 'purpose (open or rebind), accountId (engine key), requestCommit (sha256 hex), ts and sig (the account key\'s signature) required' };
  }
  if (Math.abs(now - (b.ts as number)) > TICKET_REQUEST_SKEW_MS) return { ok: false, status: 400, error: 'ticket request ts is outside the allowed window' };
  if (!verify(b.sig, ticketRequestMessage(purpose, network, b.accountId, b.requestCommit, b.ts as number), b.accountId)) {
    return { ok: false, status: 403, error: 'ticket request must be signed by the account key' };
  }
  return { ok: true, request: { purpose, accountId: b.accountId, requestCommit: b.requestCommit, ts: b.ts as number, sig: b.sig } };
}

/**
 * A RECOVERY ticket request. Unsigned: the person recovering holds no key
 * yet. It can therefore displace nothing — recovery tickets are keyed by
 * (account, requestCommit), never one-per-account — and a relay issues one
 * only for an account it holds a share for, not locked out (service.ts).
 */
export interface RecoveryTicketRequest {
  purpose: 'recovery';
  accountId: Hex;
  requestCommit: Hex;
  ephPub: string;
}

export type RecoveryTicketRequestCheck = { ok: true; request: RecoveryTicketRequest } | { ok: false; status: 400; error: string };

export function checkRecoveryTicketRequest(x: unknown): RecoveryTicketRequestCheck {
  const b = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
  if (b.purpose !== 'recovery' || typeof b.accountId !== 'string' || !PUB.test(b.accountId)
    || typeof b.requestCommit !== 'string' || !HEX64.test(b.requestCommit) || !isSealPub(b.ephPub)) {
    return { ok: false, status: 400, error: 'purpose \'recovery\', accountId (engine key), requestCommit (sha256 hex) and ephPub (sealed-box key, hex) required' };
  }
  return { ok: true, request: { purpose: 'recovery', accountId: b.accountId, requestCommit: b.requestCommit, ephPub: b.ephPub } };
}

// ── A recovery share on its way, to a relay and back ─────────────────────────

/** A share as a custodian releases it: sealed to the key in its own ticket, under `shareContext('release', …)`. */
export interface WrappedShare { sealed: Hex; x?: number; ts: number }

/** What a sealed share is, whose, and of which split: one of another opens as nothing. */
export const shareContext = (way: 'store' | 'release', network: string, accountId: string, x: number | undefined, ts: number): string =>
  `recovery-share:${way}:${network}:${accountId}:${x ?? 'whole'}:${ts}`;

/** What the owner signs to store one: the sealed bytes, so nobody can put another share in their place. */
export const recoverySharePayload = (accountId: string, network: string, x: number | undefined, sealed: string, ts: number): string =>
  `${shareContext('store', network, accountId, x, ts)}:${sealed}`;

/** The key a relay takes shares under, in its attester's name. */
export interface SealOffer { attesterPub: Hex; sealPub: Hex; sig: Hex }
const sealOfferMessage = (attesterPub: Hex, sealPub: Hex): Uint8Array => lengthPrefixed(['neuron-seal-offer-v1', attesterPub, sealPub]);
export const signSealOffer = (sealPub: Hex, by: { pub: Hex; priv: Hex }): SealOffer =>
  ({ attesterPub: by.pub, sealPub, sig: sign(sealOfferMessage(by.pub, sealPub), by.priv) });
/** The key to seal to, if one of `trusted` offers it. */
export function sealPubOf(x: unknown, trusted: ReadonlySet<Hex>): Hex | undefined {
  const o = (x && typeof x === 'object' ? x : {}) as Partial<SealOffer>;
  if (typeof o.attesterPub !== 'string' || !trusted.has(o.attesterPub) || typeof o.sig !== 'string' || !isSealPub(o.sealPub)) return undefined;
  return verify(o.sig, sealOfferMessage(o.attesterPub, o.sealPub), o.attesterPub) ? o.sealPub : undefined;
}

export function requestCommitOf(requestId: Hex): Hex {
  return hashHex(hexToBytes(requestId));
}

export function newRequestId(): Hex {
  return bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

export interface JudgePick {
  /** The pick set, sorted by key: the order both relays index into. */
  participants: Hex[];
  judge: Hex;
  /** null when the pick set has one member (a lone dev relay). */
  checker: Hex | null;
  /** Binds a receipt to exactly this ticket set: hash of the sorted (pub, nonce) pairs. */
  ticketsDigest: Hex;
}

/**
 * The roles, from the revealed requestId and every ticket. Deterministic, so
 * the client and both relays agree. Throws on a malformed set — callers verify
 * each ticket first; this only refuses what would make the pick ambiguous.
 */
export function pickRoles(network: string, accountId: Hex, requestId: Hex, tickets: readonly JudgeTicket[]): JudgePick {
  if (!HEX32.test(requestId)) throw new Error('requestId must be 16 bytes of hex');
  const sorted = [...tickets].sort((a, b) => (a.attesterPub < b.attesterPub ? -1 : a.attesterPub > b.attesterPub ? 1 : 0));
  if (sorted.length === 0) throw new Error('no tickets');
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.attesterPub === sorted[i - 1]!.attesterPub) throw new Error('two tickets from one relay');
  }
  const pairs = sorted.flatMap(t => [t.attesterPub, t.nonce]);
  const ticketsDigest = hashHex(lengthPrefixed(pairs));
  const seed = hash(lengthPrefixed([PICK_DOMAIN, network, accountId, requestId, ...pairs]));
  const n = sorted.length;
  // 48 bits of the seed: modulo bias ≤ n / 2^48.
  const a = seedInt(seed, 0);
  const judgeIdx = a % n;
  let checker: Hex | null = null;
  if (n >= 2) {
    const b = seedInt(seed, 6);
    checker = sorted[(judgeIdx + 1 + (b % (n - 1))) % n]!.attesterPub;
  }
  return { participants: sorted.map(t => t.attesterPub), judge: sorted[judgeIdx]!.attesterPub, checker, ticketsDigest };
}

function seedInt(seed: Uint8Array, at: number): number {
  let v = 0;
  for (let i = 0; i < 6; i++) v = v * 256 + seed[at + i]!;
  return v;
}

// ── The judge's transcript and receipt ──────────────────────────────────────

/** One frame the judge ANALYSED (frames it dropped as stale are not in it). */
export interface FrameRecord {
  /** sha256 of the JPEG bytes as received. */
  h: Hex;
  /** ms since the session started, on the judge's clock — what the detectors were fed. */
  t: number;
  /** Detector input size used (224 or 320): a re-judge must use the same. */
  s: number;
}

export interface ActionSegment {
  action: string;
  /** First analysed frame of the action, and the frame its detector passed on. */
  from: number;
  pass: number;
}

/** Indices into `frames` — what each stage of the session was judged on. */
export interface JudgeSegments {
  /** Depth sweep: the frame that framed the start, then the frame confirming each leg (sweepLeg is judged on consecutive pairs). */
  legs: number[];
  /** The frames the neutral baseline was the median of. */
  baseline: number[];
  actions: ActionSegment[];
  /**
   * Single-face frames from the "Relax your face" holds between actions — a
   * face at rest, where comparing descriptors is fair (mid-action one person
   * measured 0.501 apart, capture.ts). At most MAX_REST_FRAMES.
   */
  rests: number[];
  /** The frames the descriptor was computed on. */
  samples: number[];
}

export interface JudgeReceipt {
  /** Signed: a recovery receipt is never a creation receipt, nor the reverse. */
  purpose: JudgePurpose;
  network: string;
  accountId: Hex;
  requestId: Hex;
  ticketsDigest: Hex;
  /**
   * open: the anchor nullifier the judged attestation commits to — signed here, so a checker never takes it from
   * the client. recovery: '' (nothing is attested; each custodian matches the account's own binding).
   */
  nullifier: string;
  frames: FrameRecord[];
  segments: JudgeSegments;
  issuedAt: number;
  judgePub: Hex;
  sig: Hex;
}

type ReceiptFields = Omit<JudgeReceipt, 'sig'>;

export function transcriptHash(frames: readonly FrameRecord[], segments: JudgeSegments): Hex {
  return hashJson({ frames, segments });
}

function receiptMessage(r: ReceiptFields): Uint8Array {
  return lengthPrefixed([RECEIPT_DOMAIN, r.purpose, r.network, r.accountId, r.requestId, r.ticketsDigest, r.nullifier,
    transcriptHash(r.frames, r.segments), String(r.issuedAt), r.judgePub]);
}

export function signReceipt(r: ReceiptFields, priv: Hex): JudgeReceipt {
  return { ...r, sig: sign(receiptMessage(r), priv) };
}

export interface TranscriptRules {
  /** Most analysed frames a session may claim (bounds what a checker parses). */
  maxFrames: number;
  /** calibration.ts FRAMES. */
  baselineFrames: number;
  /** calibration.ts LEGS.length — the legs array is one longer (the start frame). */
  legs: number;
  /** The actions a session must contain (every expression and one head turn). */
  actions: number;
  /** matching.ts ENROLLMENT_SAMPLES. */
  samples: number;
}

/**
 * Shape and bounds of a receipt, before its signature is even checked (each
 * check costs a hash over attacker bytes). Undefined = well-formed.
 */
export function receiptProblem(r: unknown, rules: TranscriptRules): string | undefined {
  if (!r || typeof r !== 'object') return 'no receipt';
  const x = r as Record<string, unknown>;
  for (const k of ['network', 'accountId', 'requestId', 'ticketsDigest', 'nullifier', 'judgePub', 'sig']) {
    if (typeof x[k] !== 'string') return `receipt.${k} missing`;
  }
  if (!PUB.test(x.judgePub as string) || !HEX64.test(x.ticketsDigest as string) || !HEX32.test(x.requestId as string)) return 'receipt keys malformed';
  if (!isPurpose(x.purpose)) return 'receipt purpose malformed';
  if (x.purpose === 'open' ? !/^[0-9a-f-]{1,64}#\d{1,4}$/i.test(x.nullifier as string) : x.nullifier !== '') return 'receipt nullifier malformed';
  if (!Number.isSafeInteger(x.issuedAt)) return 'receipt.issuedAt malformed';
  const frames = x.frames;
  if (!Array.isArray(frames) || frames.length === 0 || frames.length > rules.maxFrames) return 'receipt frame count out of range';
  let last = 0;
  for (const f of frames) {
    const ff = f as Record<string, unknown>;
    if (!ff || typeof ff.h !== 'string' || !HEX64.test(ff.h) || !Number.isSafeInteger(ff.t) || (ff.t as number) < last
      || (ff.s !== 224 && ff.s !== 320)) return 'receipt frame record malformed';
    last = ff.t as number;
  }
  const n = frames.length;
  const idx = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) < n;
  const s = x.segments as Record<string, unknown> | undefined;
  if (!s || typeof s !== 'object') return 'receipt segments missing';
  const list = (v: unknown, len: number) => Array.isArray(v) && v.length === len && v.every(idx);
  if (!list(s.legs, rules.legs + 1) || !(s.legs as number[]).every((v, i, a) => i === 0 || v > a[i - 1]!)) return 'receipt legs malformed';
  if (!list(s.baseline, rules.baselineFrames)) return 'receipt baseline malformed';
  if (!list(s.samples, rules.samples)) return 'receipt samples malformed';
  if (!Array.isArray(s.actions) || s.actions.length !== rules.actions) return 'receipt actions malformed';
  const seen = new Set<string>();
  for (const a of s.actions as unknown[]) {
    const aa = a as Record<string, unknown>;
    if (!aa || typeof aa.action !== 'string' || seen.has(aa.action) || !idx(aa.from) || !idx(aa.pass)
      || (aa.pass as number) < (aa.from as number)) return 'receipt action segment malformed';
    seen.add(aa.action);
  }
  if (!Array.isArray(s.rests) || s.rests.length === 0 || s.rests.length > MAX_REST_FRAMES || !s.rests.every(idx)) return 'receipt rests malformed';
  return undefined;
}

export function verifyReceipt(r: JudgeReceipt): boolean {
  return verify(r.sig, receiptMessage(r), r.judgePub);
}

// ── The spot-check draw ─────────────────────────────────────────────────────

/** Rest frames whose descriptor the checker compares with its own canonical. */
export const SPOT_REST_FRAMES = 3;
/** Rest frames a receipt may list (the judge keeps an even spread of at most this many). */
export const MAX_REST_FRAMES = 64;
/** The longest action segment a checker will replay — bounds its CPU per check (~15 fps × 15 s ACTION_TIMEOUT_MS). */
export const MAX_SEGMENT_FRAMES = 240;

export interface SpotDraw {
  /** Which action segment is replayed in full. */
  action: ActionSegment;
  /** Rest frames drawn for the descriptor comparison. */
  rests: number[];
  /** Every frame index the client must upload, sorted, unique. */
  indices: number[];
}

/**
 * What a checker asks for, drawn with `rng` (crypto-random on the relay) only
 * after the receipt is fixed: every frame the deterministic re-checks need
 * (depth legs, baseline, samples), ONE whole action segment, and a few rest
 * frames. A client learns the draw only after it can no longer change frames.
 */
export function drawSpotCheck(segments: JudgeSegments, rng: (n: number) => number): SpotDraw | undefined {
  const replayable = segments.actions.filter(a => a.pass - a.from + 1 <= MAX_SEGMENT_FRAMES);
  if (replayable.length === 0) return undefined;
  const action = replayable[rng(replayable.length)]!;
  const rests: number[] = [];
  for (let i = 0; i < SPOT_REST_FRAMES; i++) rests.push(segments.rests[rng(segments.rests.length)]!);
  const all = new Set<number>([...segments.legs, ...segments.baseline, ...segments.samples, ...rests]);
  for (let i = action.from; i <= action.pass; i++) all.add(i);
  return { action, rests, indices: [...all].sort((a, b) => a - b) };
}
