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
 * Bounded: one live ticket per account key (a new one replaces it), a global
 * ceiling (refuse new at capacity, never evict a live one — a person may be
 * mid-session), a per-IP (/64) daily cap, and expiry as the remover.
 * Owns `tickets`.
 */
import { randomBytes } from 'crypto';
import {
  pickRoles, requestCommitOf, sameSet, signTicket, verifyTicket, TICKET_TTL_MS, type JudgePick, type JudgeTicket,
} from '../../src/core/judge-protocol.js';
import { BAKED_ATTESTERS } from '../../src/engine/core/trusted-attesters.js';
import type { AttesterKey } from '../identity-keys.js';

/** ~400 B each → ~4 MB at the cap. */
export const MAX_TICKETS = 10_000;

interface Stored { ticket: JudgeTicket; usedAsJudge: boolean; usedAsChecker: boolean }

/** `${relay key}:${network}:${accountId}` → the account's one live ticket (keyed by relay too: tests run two in one process). Insertion order = issue order (one TTL), so expiry is a prefix. */
export const tickets = new Map<string, Stored>();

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
): JudgeTicket | null {
  prune(now);
  const key = `${attester.pub}:${network}:${accountId}`;
  // A replayed (or repeated: two bases, one relay) request: the same ticket, no new nonce.
  const live = tickets.get(key);
  if (live && live.ticket.requestCommit === requestCommit && live.ticket.expiresAt >= now) return live.ticket;
  if (!live && tickets.size >= MAX_TICKETS) return null;
  const ticket = signTicket({
    attesterPub: attester.pub, network, accountId, requestCommit,
    nonce: randomBytes(16).toString('hex'), issuedAt: now, expiresAt: now + TICKET_TTL_MS,
  }, attester.priv);
  tickets.delete(key);   // re-insert at the end: keeps the map in expiry order
  tickets.set(key, { ticket, usedAsJudge: false, usedAsChecker: false });
  return ticket;
}

export interface Hello {
  network: string;
  accountId: string;
  requestId: string;
  tickets: unknown[];
}

export type HelloCheck = { ok: true; pick: JudgePick } | { ok: false; error: string };

/**
 * Admit a session in `role` on this relay: every ticket genuine and for this
 * request, exactly the pick set, our own ticket the one we issued, live and
 * unspent in this role, and the pick naming us. Spends the ticket on success.
 */
export function admitHello(
  h: Hello, role: 'judge' | 'checker', self: string, set: readonly string[], now = Date.now(),
): HelloCheck {
  if (typeof h.accountId !== 'string' || !/^0[23][0-9a-f]{64}$/.test(h.accountId)) return { ok: false, error: 'accountId malformed' };
  if (typeof h.requestId !== 'string' || !/^[0-9a-f]{32}$/.test(h.requestId)) return { ok: false, error: 'requestId malformed' };
  if (!Array.isArray(h.tickets) || h.tickets.length > 16) return { ok: false, error: 'tickets malformed' };
  const commit = requestCommitOf(h.requestId);
  const ts: JudgeTicket[] = [];
  for (const t of h.tickets) {
    if (!verifyTicket(t, h.network, h.accountId, commit)) return { ok: false, error: 'a ticket does not verify for this request' };
    ts.push(t);
  }
  if (!sameSet(ts.map(t => t.attesterPub), set)) return { ok: false, error: 'tickets are not exactly the pick set' };
  const stored = tickets.get(`${self}:${h.network}:${h.accountId}`);
  const mine = ts.find(t => t.attesterPub === self);
  if (!stored || !mine || stored.ticket.nonce !== mine.nonce || stored.ticket.requestCommit !== commit) {
    return { ok: false, error: 'not the ticket this relay issued for this account' };
  }
  if (stored.ticket.expiresAt < now) return { ok: false, error: 'ticket expired' };
  if (role === 'judge' ? stored.usedAsJudge : stored.usedAsChecker) return { ok: false, error: `ticket already spent as ${role}` };
  let pick: JudgePick;
  try { pick = pickRoles(h.network, h.accountId, h.requestId, ts); } catch (e) { return { ok: false, error: (e as Error).message }; }
  if ((role === 'judge' ? pick.judge : pick.checker) !== self) return { ok: false, error: `this relay is not the picked ${role}` };
  if (role === 'judge') stored.usedAsJudge = true; else stored.usedAsChecker = true;
  return { ok: true, pick };
}

/** Wipe (generation.ts): tickets name accounts the wipe destroyed. */
export function clearTickets(): void { tickets.clear(); }
