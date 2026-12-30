/**
 * The client half of a judged session (D14; protocol in core/judge-protocol.ts
 * and relay/judge/service.ts): tickets from every attester relay, the pick,
 * the camera streamed to the picked JUDGE, then the frames the picked CHECKER
 * draws. No UI here — the caller supplies frames and renders cues — so the
 * same code runs in the browser and against real relays in a Node test.
 *
 * The client never decides liveness and never sends a descriptor: what it
 * holds afterwards are two attestations, the judge-minted nullifier, and the
 * frames the judge acknowledged as analysed (only those can be asked for) —
 * or, for a RECOVERY session, the share each custodian released on its own
 * judgement, wrapped to this attempt's ephemeral key.
 */
import type { TypedAttestation } from '../engine/core/attestation';
import { CAMERA_STATUS } from '../core/camera-status-text';
import type { Hex } from '../engine/core/hash';
import {
  newRequestId, pickRoles, requestCommitOf, signTicketRequest, verifyTicket,
  type JudgePick, type JudgePurpose, type JudgeReceipt, type JudgeTicket, type SignedPurpose,
} from '../core/judge-protocol';
import type { CaptureCue } from '../core/face/cues';

declare const __TEST_FACE__: boolean | undefined;

export interface JudgeTickets {
  purpose: JudgePurpose;
  network: string;
  accountId: Hex;
  requestId: Hex;
  tickets: JudgeTicket[];
  pick: JudgePick;
  /** attesterPub → the HTTP base its ticket came from ('' = same origin). */
  baseOf: Map<Hex, string>;
  /** Recovery: the ECDH key every released share is wrapped to (private half non-extractable). */
  eph?: EphKeys;
}

/** An ECDH key pair, typed without the DOM lib (the relay's tsconfig has none). */
export type EphKeys = Extract<Awaited<ReturnType<typeof crypto.subtle.generateKey>>, { privateKey: unknown }>;

/** A share as a custodian released it (relay/recovery.ts → releaseOnJudgement). */
export interface WrappedShare { ephPub: string; iv: string; ct: string; x?: number; ts: number }

/**
 * One ticket from each relay in `bases` whose key is in `trusted`, each request
 * signed by the account key (S38 (f)). Asked one at a time: two bases can be
 * one relay (the origin and its baked address); one signed request per
 * attempt, so a relay asked twice returns the same ticket.
 */
export async function requestTickets(
  bases: readonly string[], network: string, account: { pub: Hex; priv: Hex }, trusted: ReadonlySet<Hex>, required: number,
  fetchFn: typeof fetch = fetch, purpose: SignedPurpose = 'open',
): Promise<JudgeTickets | { error: string }> {
  const requestId = newRequestId();
  const request = signTicketRequest(network, account, requestCommitOf(requestId), Date.now(), purpose);
  return collectTickets(bases, network, account.pub, requestId, purpose, request, trusted, required, fetchFn);
}

/**
 * RECOVERY tickets for `accountId`, whose key the caller does not hold: the
 * request is unsigned and carries a fresh ephemeral ECDH key, signed into each
 * ticket — every custodian wraps its share to it and to nothing else.
 */
export async function requestRecoveryTickets(
  bases: readonly string[], network: string, accountId: Hex, trusted: ReadonlySet<Hex>, required: number,
  fetchFn: typeof fetch = fetch,
): Promise<JudgeTickets | { error: string }> {
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']) as EphKeys;
  const ephPub = toHex(new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey)));
  const requestId = newRequestId();
  const request = { purpose: 'recovery', accountId, requestCommit: requestCommitOf(requestId), ephPub };
  const got = await collectTickets(bases, network, accountId, requestId, 'recovery', request, trusted, required, fetchFn);
  return 'error' in got ? got : { ...got, eph };
}

const toHex = (b: Uint8Array): string => Array.from(b).map(x => x.toString(16).padStart(2, '0')).join('');

async function collectTickets(
  bases: readonly string[], network: string, accountId: Hex, requestId: Hex, purpose: JudgePurpose, request: object,
  trusted: ReadonlySet<Hex>, required: number, fetchFn: typeof fetch,
): Promise<JudgeTickets | { error: string }> {
  const requestCommit = requestCommitOf(requestId);
  const byPub = new Map<Hex, JudgeTicket>();
  const baseOf = new Map<Hex, string>();
  const refusals: string[] = [];
  for (const base of bases) {
    try {
      const res = await fetchFn(`${base}/judge/ticket`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': network },
        body: JSON.stringify(request), signal: AbortSignal.timeout(6000),
      });
      const body = await res.json().catch(() => ({})) as JudgeTicket & { error?: string };
      if (!res.ok) { refusals.push(body.error ?? `HTTP ${res.status}`); continue; }
      if (!verifyTicket(body, network, accountId, requestCommit, purpose) || !trusted.has(body.attesterPub)) continue;
      byPub.set(body.attesterPub, body);
      if (!baseOf.has(body.attesterPub)) baseOf.set(body.attesterPub, base);
    } catch { /* unreachable — counted below */ }
  }
  const tickets = [...byPub.values()];
  if (tickets.length < required) {
    return { error: `Reached ${tickets.length} of the ${required} attester relays needed${refusals.length ? ` (${refusals[0]})` : ''}` };
  }
  const got: JudgeTickets = { purpose, network, accountId, requestId, tickets, pick: pickRoles(network, accountId, requestId, tickets), baseOf };
  if (tickets.length < trusted.size) {
    const error = await confirmAbsent(got, fetchFn);
    if (error) return { error: refusals.length ? `${error} (${refusals[0]})` : error };
  }
  return got;
}

/**
 * Some relay gave no ticket: both picked relays must find for themselves that
 * it cannot take part (relay/judge/absence.ts), and they are asked now — not
 * after a person has sat through the camera session.
 */
async function confirmAbsent(t: JudgeTickets, fetchFn: typeof fetch): Promise<string | undefined> {
  const picked = [t.pick.judge, t.pick.checker].filter((p): p is Hex => !!p);
  const answers = await Promise.all(picked.map(async (pub) => {
    try {
      const res = await fetchFn(`${t.baseOf.get(pub) ?? ''}/judge/absent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': t.network },
        body: JSON.stringify(hello(t, '')), signal: AbortSignal.timeout(15_000),
      });
      const body = await res.json().catch(() => ({})) as { ok?: boolean; error?: string };
      return res.ok && body.ok === true ? undefined : body.error ?? `HTTP ${res.status}`;
    } catch { return 'A relay stopped answering - try again'; }
  }));
  return answers.find(a => a !== undefined);
}

export interface JudgeUi {
  /** Queue place, connection state. */
  status(text: string): void;
  cue(cue: CaptureCue): void;
  steps(done: number, active: number, total: number): void;
  /** The current camera frame as JPEG, or null if none is ready. */
  frame(): Promise<Uint8Array | null>;
}

export type JudgeFailure = { kind: string; reason?: string; action?: string };

/** open: `attestation` + `nullifier`; recovery: `share`; rebind: `rebound`. */
export type JudgeOutcome =
  | { ok: true; attestation?: TypedAttestation; nullifier?: string; share?: WrappedShare; rebound?: boolean; receipt: JudgeReceipt; frames: Map<number, Uint8Array> }
  | { ok: false; failure?: JudgeFailure; refusal?: string; error: string; retryAfterS?: number };

export type SpotOutcome =
  | { ok: true; attestation?: TypedAttestation; nullifier?: string; share?: WrappedShare; rebound?: boolean }
  | { ok: false; failure?: JudgeFailure; refusal?: string; error: string; retryAfterS?: number };

/** The relay's websocket URL for `path`, from its HTTP base ('' = same origin). */
export function wsUrl(base: string, path: string): string {
  if (!base) {
    const l = (globalThis as unknown as { location: { protocol: string; host: string } }).location;
    return `${l.protocol === 'https:' ? 'wss:' : 'ws:'}//${l.host}${path}`;
  }
  return base.replace(/^http/, 'ws') + path;
}

/** Why a socket closed, for a person (relay/judge/service.ts close codes). */
const CLOSED: Record<number, string> = {
  4000: 'The check ran out of time',
  4001: 'The connection was too slow — try again',
  4002: 'Waited too long in line — try again',
  4003: 'The camera stream stopped',
  4409: 'A check from this network is already running',
  4429: 'Too many checks from this network today',
  4503: 'Too many people are being checked — try again shortly',
};

const hello = (t: JudgeTickets, username: string) =>
  ({ type: 'hello', purpose: t.purpose, network: t.network, accountId: t.accountId, requestId: t.requestId, tickets: t.tickets, username });

/**
 * How long a judged session waits on the relay before it gives up and says so.
 * `silentMs`: once running, the relay acks every frame; its slowest ack is a
 * hung worker (FRAME_TIMEOUT_MS 10 s) plus the second-size look (another 10 s).
 */
export const JUDGE_DEADLINES = {
  firstReplyMs: 15_000,
  queuedMs: 11 * 60_000,
  silentMs: 30_000,
};

/** No more often than this, even with a free slot: ~15 fps, above the ~8 fps one worker analyses (d0-d14 §3.2). */
const MIN_FRAME_GAP_MS = 66;

/**
 * Stream the camera to the picked judge until it answers. Each frame is acked
 * once (`got`); only frames acked `used` are in the receipt, and of those only
 * the ones a spot-check could ask for are kept once the receipt arrives.
 */
export function judgeSession(t: JudgeTickets, username: string, ui: JudgeUi, deadlines: typeof JUDGE_DEADLINES = JUDGE_DEADLINES, closed?: AbortSignal): Promise<JudgeOutcome> {
  const base = t.baseOf.get(t.pick.judge) ?? '';
  if (closed?.aborted) return Promise.resolve({ ok: false, error: 'Cancelled' });
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl(base, '/judge/session'));
    ws.binaryType = 'arraybuffer';
    const sent = new Map<number, Uint8Array>();
    const used: Uint8Array[] = [];
    let seq = 0, inFlight = 3, streaming = false, pumping = false, settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (o: JudgeOutcome) => {
      if (settled) return;
      settled = true; streaming = false; clearTimeout(timer); resolve(o);
      try { ws.close(); } catch { /* closed */ }
    };
    const arm = (ms: number, error: string) => { clearTimeout(timer); timer = setTimeout(() => finish({ ok: false, error }), ms); };
    arm(deadlines.firstReplyMs, 'No answer — try again');
    // Closing the socket is what frees the relay's place for the next person.
    closed?.addEventListener('abort', () => finish({ ok: false, error: 'Cancelled' }), { once: true });

    const pump = async () => {
      if (pumping) return;
      pumping = true;
      try {
        while (streaming && sent.size < inFlight && ws.readyState === WebSocket.OPEN) {
          const started = Date.now();
          const f = await ui.frame();
          if (f && streaming && ws.readyState === WebSocket.OPEN) { sent.set(seq++, f); ws.send(f as Uint8Array<ArrayBuffer>); }
          const wait = MIN_FRAME_GAP_MS - (Date.now() - started);
          await new Promise(r => setTimeout(r, Math.max(f ? wait : 100, 0)));
        }
      } finally { pumping = false; }
    };

    ws.onopen = () => { ui.status(CAMERA_STATUS.connecting); ws.send(JSON.stringify(hello(t, username))); };
    ws.onmessage = (ev) => {
      if (settled || typeof ev.data !== 'string') return;
      let m: Record<string, unknown>;
      try { m = JSON.parse(ev.data) as Record<string, unknown>; } catch { return; }
      // Every message re-arms: in line the relay's queue TTL decides; once running it answers every frame.
      if (m.type === 'queue') arm(deadlines.queuedMs, 'Waited too long in line — try again');
      else arm(deadlines.silentMs, 'The connection stopped — try again');
      switch (m.type) {
        case 'queue': ui.status(CAMERA_STATUS.queue(m.ahead as number)); break;
        case 'start': inFlight = Math.max(1, Math.min(8, Number(m.inFlight) || 3)); streaming = true; ui.status(''); void pump(); break;
        case 'cue': ui.cue(m.cue as CaptureCue); break;
        case 'steps': ui.steps(m.done as number, m.active as number, m.total as number); break;
        case 'got': {
          const b = sent.get(m.seq as number);
          sent.delete(m.seq as number);
          if (m.used && b) used.push(b);
          void pump();
          break;
        }
        case 'result': {
          if (!m.ok) { finish({ ok: false, failure: m.failure as JudgeFailure, refusal: m.refusal as string, error: String(m.error ?? 'Your face check was not accepted'), ...retry(m) }); break; }
          const receipt = m.receipt as JudgeReceipt;
          finish({
            ok: true, attestation: m.attestation as TypedAttestation | undefined, nullifier: m.nullifier as string | undefined,
            share: m.share as WrappedShare | undefined, rebound: m.rebound === true, receipt, frames: drawable(receipt, used),
          });
          break;
        }
      }
    };
    ws.onclose = (ev) => finish({ ok: false, error: CLOSED[ev.code] ?? 'Lost the connection — try again' });
    ws.onerror = () => { /* onclose follows */ };
  });
}

const retry = (m: Record<string, unknown>) => (typeof m.retryAfterS === 'number' ? { retryAfterS: m.retryAfterS } : {});

/** The frames a checker could draw (judge-protocol.ts → drawSpotCheck), by transcript index. */
function drawable(receipt: JudgeReceipt, used: readonly Uint8Array[]): Map<number, Uint8Array> {
  const s = receipt.segments;
  const keep = new Set<number>([...s.legs, ...s.baseline, ...s.samples, ...s.rests]);
  for (const a of s.actions) for (let i = a.from; i <= a.pass; i++) keep.add(i);
  const out = new Map<number, Uint8Array>();
  for (const i of keep) if (used[i]) out.set(i, used[i]);
  return out;
}

/**
 * How long the client waits on each phase of a spot-check before it gives up
 * and says so (relay/judge/service.ts LIMITS) — a socket with no deadline left
 * a person on a spinner (TESTPLAN T1, 2026-12-20). Each is armed when its
 * phase starts and re-armed by the next message.
 */
export const SPOT_DEADLINES = {
  /** Socket open + the relay's first answer: it replies to a hello at once (start, queue or refusal). */
  firstReplyMs: 15_000,
  /** In line: the relay's own queue TTL (LIMITS.queueMs, 10 min) closes the socket first; this covers a silent drop. */
  queuedMs: 11 * 60_000,
  /** From `need` to `result`: the relay's upload cap (spotUploadMs 60 s) + its analysis cap (spotAnalyseMs 60 s) + 30 s. */
  verdictMs: 150_000,
};

/** Answer the picked checker's draw with the frames the judge analysed. */
export function spotCheck(
  t: JudgeTickets, username: string, receipt: JudgeReceipt, frames: ReadonlyMap<number, Uint8Array>, status: (s: string) => void,
  deadlines: typeof SPOT_DEADLINES = SPOT_DEADLINES, closed?: AbortSignal,
): Promise<SpotOutcome> {
  if (closed?.aborted) return Promise.resolve({ ok: false, error: 'Cancelled' });
  const base = t.pick.checker ? t.baseOf.get(t.pick.checker) ?? '' : '';
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (o: SpotOutcome) => {
      if (settled) return;
      settled = true; clearTimeout(timer); resolve(o);
      try { ws.close(); } catch { /* closed */ }
    };
    const arm = (ms: number, error: string) => { clearTimeout(timer); timer = setTimeout(() => finish({ ok: false, error }), ms); };
    let ws: WebSocket;
    try { ws = new WebSocket(wsUrl(base, '/judge/spot')); } catch { finish({ ok: false, error: 'Could not connect — try again' }); return; }
    arm(deadlines.firstReplyMs, 'No answer — try again');
    closed?.addEventListener('abort', () => finish({ ok: false, error: 'Cancelled' }), { once: true });
    ws.onopen = () => { status(CAMERA_STATUS.checking); ws.send(JSON.stringify({ ...hello(t, username), receipt })); };
    ws.onmessage = (ev) => {
      if (settled || typeof ev.data !== 'string') return;
      let m: Record<string, unknown>;
      try { m = JSON.parse(ev.data) as Record<string, unknown>; } catch { return; }
      if (m.type === 'queue') {
        status(CAMERA_STATUS.queue(m.ahead as number));
        arm(deadlines.queuedMs, 'Waited too long in line — try again');
      } else if (m.type === 'start') {
        status(CAMERA_STATUS.checking);
        arm(deadlines.firstReplyMs, 'The connection stopped — try again');
      } else if (m.type === 'need') {
        const indices = m.indices as number[];
        const missing = indices.find(i => !frames.has(i));
        if (missing !== undefined) { finish({ ok: false, error: 'Your face check could not be confirmed — try again' }); return; }
        status(CAMERA_STATUS.checking);
        arm(deadlines.verdictMs, 'The check took too long — try again');
        for (const i of indices) ws.send(frames.get(i)! as Uint8Array<ArrayBuffer>);
        // Sent once the socket's buffer has drained: from here on the wait is the relay's analysis.
        const drained = () => {
          if (settled) return;
          if (ws.bufferedAmount > 0) { setTimeout(drained, 250); return; }
          status(CAMERA_STATUS.checking);
        };
        drained();
      } else if (m.type === 'result') {
        if (m.ok) finish({ ok: true, attestation: m.attestation as TypedAttestation | undefined, nullifier: m.nullifier as string | undefined, share: m.share as WrappedShare | undefined, rebound: m.rebound === true });
        else finish({ ok: false, failure: m.failure as JudgeFailure, refusal: m.refusal as string, error: String(m.error ?? 'Your face check could not be confirmed'), ...retry(m) });
      }
    };
    ws.onclose = (ev) => finish({ ok: false, error: CLOSED[ev.code] ?? 'Lost the connection — try again' });
    ws.onerror = () => { /* onclose follows */ };
  });
}

/**
 * ⚠ DEV ONLY — REMOVE BEFORE PRODUCTION (CLAUDE.md table). A judged
 * attestation — or, for recovery tickets, a released share — for a synthetic
 * descriptor from a LOCAL_ONLY + TEST_FACE relay; every other relay answers 404. Callers reach it only under TEST_FACE_BUILD.
 */
export async function devSyntheticJudgement(
  t: JudgeTickets, username: string, descriptor: number[], fetchFn: typeof fetch = fetch,
): Promise<SpotOutcome> {
  // Here too, not only where it is called: with two pages in the build the bundler keeps what one of them might use.
  if (typeof __TEST_FACE__ !== 'undefined' && !__TEST_FACE__) throw new Error('not in this build');
  const base = t.baseOf.get(t.pick.judge) ?? '';
  const res = await fetchFn(`${base}/judge/dev-synthetic`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': t.network },
    body: JSON.stringify({ ...hello(t, username), descriptor }),
  });
  const body = await res.json().catch(() => ({})) as { attestation?: TypedAttestation; nullifier?: string; share?: WrappedShare; rebound?: boolean; error?: string; refusal?: string; retryAfterS?: number };
  if (res.ok && t.purpose === 'rebind' && body.rebound) return { ok: true, rebound: true };
  if (res.ok && t.purpose === 'recovery' && body.share) return { ok: true, share: body.share };
  if (!res.ok || !body.attestation || !body.nullifier) return { ok: false, refusal: body.refusal, error: body.error ?? `HTTP ${res.status}`, ...retry(body) };
  return { ok: true, attestation: body.attestation, nullifier: body.nullifier };
}
