/**
 * Judge tickets (D14): this relay's half of the pick. A ticket commits this
 * relay to a fresh random nonce for (network, account key, requestCommit);
 * the client reveals requestId only once it holds every relay's ticket, and
 * every relay recomputes the same roles from them (judge-protocol.ts →
 * pickRoles). Each ticket is spendable ONCE per role, so a client cannot run
 * a second judged session — or draw a second spot-check sample — on one pick.
 *
 * Issued only on a request signed by the account key (service.ts →
 * checkTicketRequest), so only the key's holder can replace a live ticket
 * (S38 (f)); a repeat for the same live requestCommit returns the same ticket.
 *
 * Recovery tickets (purpose 'recovery') are unsigned — the person recovering
 * holds no key — so they replace nothing: keyed by (account, requestCommit),
 * issued only for an account this relay holds a share for (service.ts).
 *
 * Bounded: one live open ticket per account key (a new one replaces it), a global
 * ceiling (refuse new at capacity, never evict a live one — a person may be
 * mid-session), a per-IP (/64) daily cap, and expiry as the remover.
 * Owns `tickets`.
 */
import { randomBytes } from 'crypto';
import {
  pickRoles, requestCommitOf, signTicket, verifyTicket, TICKET_TTL_MS, type JudgePick, type JudgePurpose, type JudgeTicket,
} from '../../src/core/judge-protocol.js';
import { BAKED_ATTESTERS, IDENTITY_QUORUM } from '../../src/engine/core/trusted-attesters.js';
import type { AttesterKey } from '../identity-keys.js';

/** ~400 B each → ~4 MB at the cap. */
export const MAX_TICKETS = 10_000;

interface Stored {
  ticket: JudgeTicket; usedAsJudge: boolean; usedAsChecker: boolean;
  /** Attesters this relay itself found unable to take part (absence.ts): a session may lack exactly these. */
  absent: string[];
  absenceAsks: number;
}

/** Each ask costs a question to every peer; tickets are capped per address, so this bounds the total. */
export const MAX_ABSENCE_ASKS = 3;

/**
 * `${relay key}:${network}:${accountId}` → the account's one live open ticket (`…:rebind:${accountId}`: its one
 * live rebind ticket, so neither displaces the other); recovery tickets under
 * `${relay key}:${network}:recovery:${accountId}:${requestCommit}` (keyed by relay too: tests run two in one
 * process). Insertion order = issue order (one TTL), so expiry is a prefix.
 */
export const tickets = new Map<string, Stored>();

export function ticketKey(self: string, network: string, accountId: string, purpose: JudgePurpose, requestCommit: string): string {
  if (purpose === 'open') return `${self}:${network}:${accountId}`;
  return purpose === 'rebind' ? `${self}:${network}:rebind:${accountId}` : `${self}:${network}:recovery:${accountId}:${requestCommit}`;
}

function prune(now: number): void {
  for (const [k, s] of tickets) {
    if (s.ticket.expiresAt >= now) break;
    tickets.delete(k);
  }
}

/**
 * Who this relay picks among for `network`: the BAKED set (both relays must
 * agree, and a client that chose the set could choose among subsets). A lone
 * LOCAL_ONLY dev relay picks among itself only — ⚠ dev only; `devSelfOnly`
 * is refused for a baked key (service.ts).
 */
export function pickSet(network: string, self: string, devSelfOnly: boolean): string[] {
  if (devSelfOnly) return [self];
  return [...(Object.hasOwn(BAKED_ATTESTERS, network) ? BAKED_ATTESTERS[network]! : [])];
}

export function issueTicket(
  network: string, accountId: string, requestCommit: string, attester: AttesterKey, now = Date.now(),
  purpose: JudgePurpose = 'open', ephPub = '',
): JudgeTicket | null {
  prune(now);
  const key = ticketKey(attester.pub, network, accountId, purpose, requestCommit);
  // A replayed (or repeated: two bases, one relay) request: the same ticket, no new nonce.
  const live = tickets.get(key);
  if (live && live.ticket.requestCommit === requestCommit && live.ticket.expiresAt >= now) return live.ticket;
  if (!live && tickets.size >= MAX_TICKETS) return null;
  const ticket = signTicket({
    attesterPub: attester.pub, purpose, ephPub, network, accountId, requestCommit,
    nonce: randomBytes(16).toString('hex'), issuedAt: now, expiresAt: now + TICKET_TTL_MS,
  }, attester.priv);
  tickets.delete(key);   // re-insert at the end: keeps the map in expiry order
  tickets.set(key, { ticket, usedAsJudge: false, usedAsChecker: false, absent: [], absenceAsks: 0 });
  return ticket;
}

export interface Hello {
  /** Absent = 'open' (service.ts normalises it before admitHello). */
  purpose?: JudgePurpose;
  network: string;
  accountId: string;
  requestId: string;
  tickets: unknown[];
}

/** `ephPub`: from THIS relay's stored ticket, never from the hello. */
export type HelloCheck = { ok: true; pick: JudgePick; ephPub: string } | { ok: false; error: string };

type Checked = { ok: true; pick: JudgePick; stored: Stored; missing: string[] } | { ok: false; error: string };

/**
 * What every use of a ticket set must pass: each ticket genuine and for this
 * request, from distinct members of the pick set and never fewer than the
 * quorum, our own the one we issued and live, and the pick over them.
 */
function checkHello(h: Hello, self: string, set: readonly string[], now: number): Checked {
  if (typeof h.accountId !== 'string' || !/^0[23][0-9a-f]{64}$/.test(h.accountId)) return { ok: false, error: 'accountId malformed' };
  if (typeof h.requestId !== 'string' || !/^[0-9a-f]{32}$/.test(h.requestId)) return { ok: false, error: 'requestId malformed' };
  if (!Array.isArray(h.tickets) || h.tickets.length > 16) return { ok: false, error: 'tickets malformed' };
  const purpose = h.purpose ?? 'open';
  const commit = requestCommitOf(h.requestId);
  const ts: JudgeTicket[] = [];
  for (const t of h.tickets) {
    if (!verifyTicket(t, h.network, h.accountId, commit, purpose)) return { ok: false, error: 'a ticket does not verify for this request' };
    ts.push(t);
  }
  const pubs = new Set(ts.map(t => t.attesterPub));
  if (pubs.size !== ts.length || ts.some(t => !set.includes(t.attesterPub))) return { ok: false, error: 'tickets are not from the pick set' };
  const missing = set.filter(p => !pubs.has(p)).sort();
  if (missing.length && pubs.size < IDENTITY_QUORUM) return { ok: false, error: 'too few relays: tickets are missing' };
  const stored = tickets.get(ticketKey(self, h.network, h.accountId, purpose, commit));
  const mine = ts.find(t => t.attesterPub === self);
  if (!stored || !mine || stored.ticket.nonce !== mine.nonce || stored.ticket.requestCommit !== commit) {
    return { ok: false, error: 'not the ticket this relay issued for this account' };
  }
  if (stored.ticket.expiresAt < now) return { ok: false, error: 'ticket expired' };
  let pick: JudgePick;
  try { pick = pickRoles(h.network, h.accountId, h.requestId, ts); } catch (e) { return { ok: false, error: (e as Error).message }; }
  return { ok: true, pick, stored, missing };
}

/**
 * Admit a session in `role` on this relay: a valid ticket set (checkHello),
 * lacking only relays this one has itself found unable to take part, our
 * ticket unspent in this role, and the pick naming us. Spends it on success.
 */
export function admitHello(
  h: Hello, role: 'judge' | 'checker', self: string, set: readonly string[], now = Date.now(),
): HelloCheck {
  const c = checkHello(h, self, set, now);
  if (!c.ok) return c;
  const { pick, stored, missing } = c;
  if (missing.some(p => !stored.absent.includes(p))) return { ok: false, error: 'a ticket is missing from a relay not confirmed offline' };
  if (role === 'judge' ? stored.usedAsJudge : stored.usedAsChecker) return { ok: false, error: `ticket already spent as ${role}` };
  if ((role === 'judge' ? pick.judge : pick.checker) !== self) return { ok: false, error: `this relay is not the picked ${role}` };
  if (role === 'judge') stored.usedAsJudge = true; else stored.usedAsChecker = true;
  return { ok: true, pick, ephPub: stored.ticket.ephPub };
}

/**
 * Before the camera starts: may this session run without the relays whose
 * tickets are missing? Only a relay the pick names is asked, and what it finds
 * is kept on its own ticket, so the later hello needs no second look — a relay
 * that comes back mid-session does not cost the person their check.
 */
export async function confirmAbsent(
  h: Hello, self: string, set: readonly string[], problem: (missing: readonly string[]) => Promise<string | undefined>, now = Date.now(),
): Promise<{ ok: true } | { ok: false; error: string }> {
  const c = checkHello(h, self, set, now);
  if (!c.ok) return c;
  if (c.pick.judge !== self && c.pick.checker !== self) return { ok: false, error: 'this relay is not in the pick' };
  if (c.missing.every(p => c.stored.absent.includes(p))) return { ok: true };
  if (c.stored.absenceAsks >= MAX_ABSENCE_ASKS) return { ok: false, error: 'asked too often on one ticket - start again' };
  c.stored.absenceAsks++;
  const why = await problem(c.missing);
  if (why) return { ok: false, error: why };
  c.stored.absent = c.missing;
  return { ok: true };
}

/** Wipe (generation.ts): tickets name accounts the wipe destroyed. */
export function clearTickets(network?: string): void {
  for (const [k, s] of tickets) if (network === undefined || s.ticket.network === network) tickets.delete(k);
}
