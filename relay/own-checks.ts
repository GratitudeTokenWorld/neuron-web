/**
 * This relay as the checker, while the network has too few people to draw from (day-checks.ts → DRAWN_FROM; docs/research/2026-12-29/check-to-payment.md §5). The same walk over the same
 * signed shelf, but the holder comes for it: it asks "now?" with each sign of life, and at a moment of the day only the relay knows it is given the relay's one number.
 * Then the hash must be here within the limit, and the pieces with their proofs after it.
 *
 * One number a holder, day and shelf (`kind`: day-check.ts); that it was given is on disk before it is, or a restart would give a second try. Gone after LATE_DAYS.
 */
import { randomBytes } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import { DAY_SLOTS, dayOf } from '../src/engine/content/checker-draw.js';
import { answerError, decodeWalk, giveNumber, kindOf, MAX_WALK_BYTES, numberOfWalk, ownAskPayload, type ShelfKind } from '../src/engine/content/day-check.js';
import { fillerLatestMs, fillerLie, fillerWalkError, fillerWithinMs } from '../src/engine/content/filler.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { walkError } from '../src/engine/content/shelf-root.js';
import type { Hex } from '../src/engine/core/hash.js';
import { verify } from '../src/engine/core/keys.js';
import { TIMED_LIMIT_MS } from '../src/network/smoke/timed.js';
import { OWN_CHECKS_FILE } from './config.js';
import { noteFillerLie, shelfOn } from './day-pay.js';
import { networkHeader, readJsonBody } from './http-util.js';
import { durableSaver, readStored } from './persist.js';
import { checkAndRecordIp, DAY_PAY_IP_MAX, getClientIp, ipDayPayLog, PRESENCE_IP_WINDOW_MS } from './rate-limit.js';
import { forgetNetwork } from './network-keys.js';

/** What passed on a day is kept this long: a relay states a day only when the others answer, and a link between them may be down for days while holders pass at both. ASSUMED. */
export const LATE_DAYS = 7;
const CLOCK_MS = 10 * 60_000, PROOF_WITHIN_MS = 60_000;
interface Own { /** When it is given the number. */ due: number; given?: true; /** The shelf it passed over. */ passed?: Hex; /** Its own signed answer was wrong. */ failed?: true }
/** Between the number and the proof; in memory: after a restart the day's one try is gone. */
interface Going { number: Hex; sent: number; hash?: Hex; ms?: number; token?: string }
const table = new Map<string, Own>();        // by keyOf
const going = new Map<string, Going>();
const saver = durableSaver(OWN_CHECKS_FILE, () => JSON.stringify([...table]));
const keyOf = (network: string, day: number, holder: Hex, kind?: ShelfKind): string => `${network} ${day} ${holder}${kind ? ` ${kind}` : ''}`;
const KINDS = [undefined, 'free', 'filler'] as const;

export const ownPassed = (network: string, day: number, holder: Hex, kind?: ShelfKind): Hex | undefined => table.get(keyOf(network, day, holder, kind))?.passed;
/** Of the paid shelf only. */
export const ownFailed = (network: string, day: number, holder: Hex): boolean => table.get(keyOf(network, day, holder))?.failed === true;

export type OwnAnswer = { wait: true } | { over: true } | { pi: Hex; checker: Hex } | { refused: string };
/** "Now?" The number is given once. */
export async function askOwn(network: string, raw: unknown, relay: { pub: Hex; priv: Hex }, few: boolean, now = Date.now()): Promise<OwnAnswer> {
  const q = raw as { holder?: unknown; ts?: unknown; sig?: unknown } | null, holder = q?.holder, today = dayOf(now), { kind } = kindOf(q as { kind?: unknown } | null);
  if (typeof holder !== 'string' || typeof q?.ts !== 'number' || !(Math.abs(now - q.ts) <= CLOCK_MS) || typeof q.sig !== 'string') return { refused: 'malformed' };
  if (!few) return { refused: 'people are drawn' };
  const shelf = shelfOn(network, holder, today, kind);
  if (!shelf) return { refused: 'no shelf of today' };                      // its signature was checked then: the key is one
  if (!verify(q.sig, ownAskPayload(network, relay.pub, holder, q.ts, kind), holder)) return { refused: 'malformed' };
  const key = keyOf(network, today, holder, kind), left = (today + 1) * STORAGE_EPOCH_MS - now;
  let own = table.get(key);
  if (!own) {
    if (kind === 'filler' && left < fillerLatestMs()) return { over: true };
    // It asks once in each part of a day; none is planned for the last two.
    own = { due: now + Math.floor((randomBytes(4).readUInt32BE() / 2 ** 32) * Math.max(0, left - (2 * STORAGE_EPOCH_MS) / DAY_SLOTS)) };
    for (const k of table.keys()) if (Number(k.split(' ')[1]) < today - LATE_DAYS) table.delete(k);
    table.set(key, own);
    saver.mark();
  }
  if (own.given) return { over: true };
  if (now < own.due) return { wait: true };
  if (kind === 'filler' && now > own.due + fillerWithinMs()) return { over: true };   // or it would come when it has it
  own.given = true;
  saver.mark();
  await saver.save();
  const pi = giveNumber(shelf, relay.priv);
  for (const [k, g] of going) if (now - g.sent > 2 * PROOF_WITHIN_MS) going.delete(k);
  going.set(key, { number: numberOfWalk(shelf, relay.pub, pi)!, sent: Date.now() });
  return { pi, checker: relay.pub };
}
/** The number has left: the time runs from here. */
const started = (network: string, holder: Hex, kind: ShelfKind | undefined, now = Date.now()): void => { const g = going.get(keyOf(network, dayOf(now), holder, kind)); if (g && !g.hash) g.sent = now; };

export function answerOwn(network: string, raw: unknown, now = Date.now()): { token: string } | { refused: string } {
  const q = raw as { holder?: unknown; hash?: unknown; sig?: unknown } | null, holder = typeof q?.holder === 'string' ? q.holder : '', { kind } = kindOf(q as { kind?: unknown } | null), key = keyOf(network, dayOf(now), holder, kind);
  const g = going.get(key), shelf = shelfOn(network, holder, dayOf(now), kind);
  if (!g || !shelf || g.hash) return { refused: 'no number is out' };
  if (now - g.sent > TIMED_LIMIT_MS) { log(network, holder, `too late, ${now - g.sent} ms`); going.delete(key); return { refused: 'too late' }; }
  if (answerError(shelf, g.number, q!.hash, q!.sig)) return { refused: 'malformed' };
  g.hash = q!.hash as Hex; g.ms = now - g.sent; g.token = randomBytes(16).toString('hex');
  return { token: g.token };
}

/** Where a walk of this holder may be under way. */
const keysOf = (network: string, holder: Hex, now: number): string[] => [0, 1].flatMap(d => KINDS.map(kind => keyOf(network, dayOf(now) - d, holder, kind)));
/** A pass over a block of filler takes 12 ms; other holders' answers, which are timed, must come through in between. */
const between = (): Promise<void> => new Promise(done => { setImmediate(done); });
export async function proveOwn(network: string, holder: Hex, token: string, proof: Uint8Array, now = Date.now()): Promise<{ passed: boolean } | { refused: string }> {
  // A walk may end just after midnight: it is of the day its number was given on.
  const key = keysOf(network, holder, now).find(k => going.get(k)?.token === token), g = key === undefined ? undefined : going.get(key);
  if (!g || !g.token || now - g.sent > PROOF_WITHIN_MS) return { refused: 'no walk to prove' };
  going.delete(key!);
  const day = Number(key!.split(' ')[1]), kind = KINDS.find(k => key === keyOf(network, day, holder, k)), shelf = shelfOn(network, holder, day, kind)!, steps = decodeWalk(proof);
  let wrong = !steps ? 'not a proof' : kind === 'filler' ? fillerWalkError(holder, shelf.root, g.number, g.hash!, steps) : walkError(shelf.root, g.number, g.hash!, steps);
  if (kind === 'filler' && !wrong && await fillerLie(network, holder, shelf.root, steps!, Math.random, between)) { wrong = 'filler that is not what it must be'; noteFillerLie(network, holder, day); }
  const own = table.get(key!);   // a wipe may have come in between
  if (own && !wrong) { own.passed = shelf.root.hash; saver.mark(); }
  // One cut short on its way says nothing of the holder.
  else if (own && steps) { own.failed = true; saver.mark(); }
  log(network, holder, (kind === 'free' ? 'its free files, ' : kind === 'filler' ? 'its empty space, ' : '') + (wrong ?? `passed in ${g.ms} ms over ${(shelf.root.bytes / 1_048_576).toFixed(1)} MB for ${shelf.root.people} people`));
  return { passed: !wrong };
}
const log = (network: string, holder: Hex, what: string): void => console.log(`[Checks] ${network}: this relay checked ${holder.slice(0, 12)}…: ${what.replace(/[^\x20-\x7e]/g, '')}`);

const json = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
async function bytesOf(req: IncomingMessage): Promise<Uint8Array | null> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const p of req as AsyncIterable<Buffer>) { n += p.length; if (n > MAX_WALK_BYTES) return null; parts.push(p); }
  return new Uint8Array(Buffer.concat(parts));
}
/** POST /own-check, /own-answer (JSON) and /own-proof?holder=&token= (bytes), x-network header. */
export async function handleOwnCheck(req: IncomingMessage, res: ServerResponse, relay: { pub: Hex; priv: Hex }, few: (network: string) => boolean): Promise<void> {
  const send = (status: number, body: unknown): void => { res.writeHead(status, json); res.end(JSON.stringify(body)); };
  const network = networkHeader(req), url = new URL(req.url!, 'http://localhost');
  if (!checkAndRecordIp(ipDayPayLog, getClientIp(req), DAY_PAY_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) { req.resume(); send(429, { refused: 'too many requests' }); return; }
  try {
    if (url.pathname === '/own-proof') {
      const holder = url.searchParams.get('holder') ?? '', token = url.searchParams.get('token') ?? '';
      if (!token || !keysOf(network, holder, Date.now()).some(k => going.get(k)?.token === token)) { req.resume(); send(409, { refused: 'no walk to prove' }); return; }
      const proof = await bytesOf(req), out = proof ? await proveOwn(network, holder, token, proof) : { refused: 'too large' };
      await saver.save();
      send(200, out);
      return;
    }
    const body = await readJsonBody(req) as { holder?: unknown; kind?: unknown };
    if (url.pathname === '/own-answer') { send(200, answerOwn(network, body)); return; }
    const out = await askOwn(network, body, relay, few(network));
    send(200, out);
    if ('pi' in out) started(network, body.holder as Hex, kindOf(body).kind);
  } catch (e) { send(400, { refused: (e as Error).message }); }
}

export async function loadOwnChecks(): Promise<void> { for (const [k, o] of (await readStored(OWN_CHECKS_FILE) as Array<[string, Own]> | null) ?? []) table.set(k, o); }
export const saveOwnChecks = (): Promise<void> => saver.save();
/** Wipe, and tests. */
export function clearOwnChecks(network?: string): void { forgetNetwork(network, table, going); saver.mark(); }
