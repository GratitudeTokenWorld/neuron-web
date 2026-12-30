/**
 * Calibration results, held to be ASKED for (DECISIONS.md D11 option a, in
 * D8's shape): a prober POSTs its signed result about a provider together with
 * its own open block; a selecting node GETs the results about the providers it
 * is weighing. No topic carries them. A relay can withhold a result but not
 * forge one: the client re-verifies every signature and every prober's open
 * (storage/calibration-book.ts), and asks every relay it knows.
 *
 * Bounded (SCREENING.md §1): per (network, provider) the newest result of at
 * most MAX_PROBERS_PER_PROVIDER probers — the lowest-ranked under this relay's
 * secret salt (`probeSlotRank`), never the freshest, so posting more often or
 * more recently buys no slot (ARCHITECTURE §13 S39 (b)) — each dropped one
 * window after its prober signed it (sweepProbeResults) and when a
 * lower-ranked prober displaces it; at most MAX_RESULTS_PER_PROBER per
 * prober, MAX_PROBE_RESULTS in all besides. A prober's open is held while it has a
 * result here and goes with its last one. In memory: a restart empties it, and
 * probers post again at their next calibration.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { randomBytes } from 'crypto';
import { verify as engineVerify } from '../src/engine/core/keys.js';
import {
  calibrationWindowMs, checkSignedProbeResult, probeSlotFor, probeSlotRank, type ProbeResultRefusal, type SignedProbeResult,
} from '../src/engine/content/probe-result.js';
import { attestedOpenFor } from './engine-blocks.js';
import { networkHeader, networkParam, readJsonBody } from './http-util.js';
import {
  checkAndRecordIp, getClientIp, ipCalibrationGetLog, ipCalibrationPostLog,
  CALIBRATION_GET_IP_MAX, CALIBRATION_POST_IP_MAX, PRESENCE_IP_WINDOW_MS,
} from './rate-limit.js';
import { ofNetwork } from './network-keys.js';

/**
 * Results held at once, all networks. ASSUMED: each costs ~0.4 KB plus, at
 * worst, its own prober's ~0.75 KB open — ~60 MB at the cap. The per-provider
 * bound and the window are the real limits; this is the backstop.
 */
export const MAX_PROBE_RESULTS = 50_000;
/**
 * Results one prober may have held at once, across providers. An honest
 * prober measures only holders of its own content, one per spot-check sweep;
 * ASSUMED generous. Without it ONE attested account (from many addresses)
 * could fill MAX_PROBE_RESULTS with results about made-up keys and evict
 * everyone's; with it that takes MAX_PROBE_RESULTS / this ≈ 98 humans.
 */
export const MAX_RESULTS_PER_PROBER = 512;
/** Providers one GET may name — the presence query's bound (MAX_PRESENCE_QUERY). */
export const MAX_CALIBRATION_QUERY = 64;
/**
 * How long a result is served: one calibration window at production timing.
 * A client applies its own profile's window to what it is served, so a `fast`
 * dev client simply ignores the older ones.
 */
export const PROBE_RESULT_TTL_MS = calibrationWindowMs();

/**
 * This process's slot salt: secret and random, so no prober can know its rank
 * before its open is attested. Held in memory with the results it orders — a
 * restart empties both.
 */
let slotSalt: Uint8Array = randomBytes(32);

/** `${network}:${provider}:${prober}` → the prober's newest result. Insertion order = last update, oldest first. */
export const probeResultStore = new Map<string, SignedProbeResult>();
/** `${network}:${provider}` → its probers here (≤ MAX_PROBERS_PER_PROVIDER). */
const probersOf = new Map<string, Set<string>>();
/** `${network}:${prober}` → its verified open block, and how many held results it backs. */
const proberOpens = new Map<string, { open: string; refs: number }>();

const resultKey = (network: string, provider: string, prober: string) => `${network}:${provider}:${prober}`;
const providerKey = (network: string, provider: string) => `${network}:${provider}`;
const proberKey = (network: string, prober: string) => `${network}:${prober}`;

export type CalibrationPostResult = ProbeResultRefusal | 'stored' | 'stale' | 'unattested' | 'crowded' | 'prober-full';

/** Drop one held result, and its prober's open when nothing else rests on it. */
function drop(key: string): void {
  const env = probeResultStore.get(key);
  if (!env) return;
  probeResultStore.delete(key);
  const { network, provider, prober } = env.result;
  const set = probersOf.get(providerKey(network, provider));
  set?.delete(prober);
  if (set && set.size === 0) probersOf.delete(providerKey(network, provider));
  const o = proberOpens.get(proberKey(network, prober));
  if (o && --o.refs <= 0) proberOpens.delete(proberKey(network, prober));
}

/**
 * Admit a result (the rules above). `attested(open, prober, network)` = the
 * open rule admission applies; tests inject it.
 */
export function acceptProbeResult(
  raw: unknown, network: string, now = Date.now(),
  attested: (open: unknown, prober: string, network: string) => boolean = attestedOpenFor,
): CalibrationPostResult {
  const checked = checkSignedProbeResult(raw, {
    network, now, windowMs: PROBE_RESULT_TTL_MS,
    verify: (sig, payload, pub) => engineVerify(sig, payload, pub),
  });
  if ('refused' in checked) return checked.refused;
  const env = checked.ok;
  const { provider, prober } = env.result;
  // After the signature: a free key's result costs a verify; an open costs a human.
  const pk = proberKey(network, prober);
  const posted = (raw as { open?: unknown }).open;
  const openText = proberOpens.get(pk)?.open ?? (attested(posted, prober, network) ? posted as string : undefined);
  if (openText === undefined) return 'unattested';

  const key = resultKey(network, provider, prober);
  const prev = probeResultStore.get(key);
  if (prev && prev.result.ts >= env.result.ts) return 'stale';   // T3: orders this prober's own results only
  if (!prev && (proberOpens.get(pk)?.refs ?? 0) >= MAX_RESULTS_PER_PROBER) return 'prober-full';
  const pkey = providerKey(network, provider);
  if (!prev) {
    // Full: the worst-ranked held prober gives way to a better-ranked one —
    // never to a fresher one (S39 (b)).
    const slot = probeSlotFor(probersOf.get(pkey) ?? [], prober, p => probeSlotRank(slotSalt, provider, p));
    if (slot === 'crowded') return 'crowded';
    if ('evict' in slot) drop(resultKey(network, provider, slot.evict));
  }
  drop(key);                        // re-insert below: the map stays oldest-update first
  probeResultStore.set(key, env);
  const set = probersOf.get(pkey) ?? new Set<string>();
  set.add(prober);
  probersOf.set(pkey, set);
  const o = proberOpens.get(pk);
  if (o) o.refs++;
  else proberOpens.set(pk, { open: openText, refs: 1 });
  while (probeResultStore.size > MAX_PROBE_RESULTS) {
    const first = probeResultStore.keys().next().value as string | undefined;
    if (first === undefined) break;
    drop(first);
  }
  return 'stored';
}

/**
 * The held results about the providers named, still within the window, and
 * the open block of each prober they name. Bounded by MAX_CALIBRATION_QUERY ×
 * MAX_PROBERS_PER_PROVIDER.
 */
export function lookupProbeResults(
  network: string, providers: readonly string[], now = Date.now(),
): { results: SignedProbeResult[]; opens: Record<string, string> } {
  const results: SignedProbeResult[] = [];
  const opens: Record<string, string> = {};
  for (const provider of new Set(providers.slice(0, MAX_CALIBRATION_QUERY))) {
    for (const prober of probersOf.get(providerKey(network, provider)) ?? []) {
      const env = probeResultStore.get(resultKey(network, provider, prober));
      if (!env || now - env.result.ts > PROBE_RESULT_TTL_MS) continue;
      results.push(env);
      const o = proberOpens.get(proberKey(network, prober));
      if (o) opens[prober] = o.open;
    }
  }
  return { results, opens };
}

/** Drop results past the window — on a timer (server.ts), never per request. */
export function sweepProbeResults(now = Date.now()): number {
  let dropped = 0;
  for (const [key, env] of [...probeResultStore]) {
    if (now - env.result.ts > PROBE_RESULT_TTL_MS) { drop(key); dropped++; }
  }
  return dropped;
}

/** Held opens — for tests: every one must back a held result. */
export function heldProberOpens(): number { return proberOpens.size; }

/** A reset: one network's results, and the opens they rest on. */
export function forgetProbeResults(network: string) {
  for (const key of [...probeResultStore.keys()]) if (ofNetwork(key, network)) drop(key);
}

/** Empty the store and draw a new salt — or set one (tests). */
export function clearProbeResults(salt: Uint8Array = randomBytes(32)) {
  probeResultStore.clear(); probersOf.clear(); proberOpens.clear(); slotSalt = salt;
}

const REPLY: Record<CalibrationPostResult, [number, string?]> = {
  stored: [200],
  stale: [200],                 // the prober's own older copy: not an error
  crowded: [200],               // MAX_PROBERS_PER_PROVIDER better-ranked probers already held
  'prober-full': [429, 'this prober already has MAX_RESULTS_PER_PROBER results held — retry as they age out'],
  malformed: [400, 'result{network, prober, provider, size, knee, ceiling, judged, samples, ts[, throughput{bytesPerSec, bytes, samples}]} and signature required'],
  'wrong-network': [400, 'result is for another network than x-network'],
  'self-probe': [400, 'a provider does not probe itself'],
  future: [400, 'result timestamp is in the future'],
  expired: [400, 'result is older than one calibration window'],
  'bad-signature': [403, 'signature must be the prober key\'s over the result'],
  unattested: [403, 'open must be the prober\'s own attested open block'],
};

const json = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };

/** POST /calibration — a prober's signed result and its open block (x-network header). */
export async function handleCalibrationPost(req: IncomingMessage, res: ServerResponse) {
  if (!checkAndRecordIp(ipCalibrationPostLog, getClientIp(req), CALIBRATION_POST_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) {
    res.writeHead(429, json);
    res.end(JSON.stringify({ error: `Rate limit: max ${CALIBRATION_POST_IP_MAX} results per IP per minute` })); return;
  }
  let body: unknown;
  try { body = await readJsonBody(req); } catch (e) {
    res.writeHead(400, json);
    res.end(JSON.stringify({ error: (e as Error).message })); return;
  }
  const result = acceptProbeResult(body, networkHeader(req));
  const [status, error] = REPLY[result];
  res.writeHead(status, json);
  res.end(JSON.stringify(error ? { error } : { ok: true, stored: result === 'stored' }));
}

/** GET /calibration?network=<n>&provider=<a>&provider=<b>… — at most MAX_CALIBRATION_QUERY providers. */
export function handleCalibrationGet(req: IncomingMessage, res: ServerResponse) {
  if (!checkAndRecordIp(ipCalibrationGetLog, getClientIp(req), CALIBRATION_GET_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) {
    res.writeHead(429, json);
    res.end(JSON.stringify({ error: `Rate limit: max ${CALIBRATION_GET_IP_MAX} calibration queries per IP per minute` })); return;
  }
  const q = new URL(req.url!, 'http://localhost').searchParams;
  const providers = q.getAll('provider').filter(p => /^0[23][0-9a-f]{64}$/.test(p));
  if (providers.length === 0 || providers.length > MAX_CALIBRATION_QUERY) {
    res.writeHead(400, json);
    res.end(JSON.stringify({ error: `name 1–${MAX_CALIBRATION_QUERY} provider keys as provider=…` })); return;
  }
  res.writeHead(200, json);
  res.end(JSON.stringify(lookupProbeResults(networkParam(q), providers)));
}
