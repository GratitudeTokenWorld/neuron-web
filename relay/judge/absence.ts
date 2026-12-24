/**
 * When a session may run without a ticket from every attester (D0b.4, S57).
 *
 * The pick is drawn from ALL attesters because a client that could leave one
 * out could steer who judges it. So a missing ticket is accepted only when the
 * relays that were drawn see for themselves that its relay cannot take part:
 * it does not answer them, or it says so, signed (it runs no judge, or holds
 * no share / face for this account). Both drawn relays ask, so no single relay
 * can wave another away. Residual: whoever can knock a relay offline for both
 * steers the draw to the rest (ARCHITECTURE §13 S57).
 *
 * Everything unclear fails closed: only a transport failure counts as "down" —
 * an HTTP error, a rate limit or an unsigned answer is a relay that is up.
 */
import { randomBytes } from 'crypto';
import { isPurpose, type JudgePurpose } from '../../src/core/judge-protocol.js';
import { lengthPrefixed } from '../../src/engine/core/attestation.js';
import { sign, verify } from '../../src/engine/core/keys.js';
import type { AttesterKey } from '../identity-keys.js';

/** A relay's signed word on whether it can judge for this account. `challenge` is the asker's, so an old "no" cannot be replayed. */
export interface AbleAnswer {
  attesterPub: string; network: string; accountId: string; purpose: JudgePurpose; challenge: string; able: boolean; sig: string;
}

const payload = (a: Omit<AbleAnswer, 'sig'>) =>
  lengthPrefixed(['neuron-judge-able-v1', a.network, a.accountId, a.purpose, a.challenge, a.able ? '1' : '0', a.attesterPub]);

export function ableAnswer(q: Pick<AbleAnswer, 'network' | 'accountId' | 'purpose' | 'challenge'>, able: boolean, attester: AttesterKey): AbleAnswer {
  const body = { network: q.network, accountId: q.accountId, purpose: q.purpose, challenge: q.challenge, able, attesterPub: attester.pub };
  return { ...body, sig: sign(payload(body), attester.priv) };
}

function verifyAble(x: unknown, q: AbleQuestion): x is AbleAnswer {
  const a = x as AbleAnswer | null;
  if (!a || typeof a !== 'object' || typeof a.attesterPub !== 'string' || typeof a.sig !== 'string' || typeof a.able !== 'boolean') return false;
  if (a.network !== q.network || a.accountId !== q.accountId || a.purpose !== q.purpose || a.challenge !== q.challenge) return false;
  try { return verify(a.sig, payload(a), a.attesterPub); } catch { return false; }
}

export interface AbleQuestion { network: string; accountId: string; purpose: JudgePurpose; challenge: string }

/** The question in a request URL, or null if malformed. */
export function parseQuestion(network: string, url: string): AbleQuestion | null {
  const p = new URL(url, 'http://x').searchParams;
  const accountId = p.get('account') ?? '', purpose = p.get('purpose'), challenge = p.get('challenge') ?? '';
  return /^0[23][0-9a-f]{64}$/.test(accountId) && isPurpose(purpose) && /^[0-9a-f]{32}$/.test(challenge)
    ? { network, accountId, purpose, challenge } : null;
}

/** One peer's reply: its body, `down` (no connection, twice), or `unclear` (something answered, but not with a statement). */
export type PeerReply = { body: unknown } | 'down' | 'unclear';
export type AskPeers = (q: AbleQuestion) => Promise<PeerReply[]>;

const ASK_TIMEOUT_MS = 4_000;

/** Ask every configured peer; one entry per base. */
export function peerAbleAsker(bases: readonly string[], timeoutMs = ASK_TIMEOUT_MS): AskPeers {
  const ask = async (base: string, q: AbleQuestion): Promise<PeerReply> => {
    let res: Response;
    try {
      res = await fetch(`${base}/judge/able?account=${q.accountId}&purpose=${q.purpose}&challenge=${q.challenge}`,
        { headers: { 'x-network': q.network }, signal: AbortSignal.timeout(timeoutMs) });
    } catch { return 'down'; }
    try { return res.ok ? { body: await res.json() as unknown } : 'unclear'; } catch { return 'unclear'; }
  };
  return q => Promise.all(bases.map(async (b) => {
    const first = await ask(b, q);
    return first === 'down' ? ask(b, q) : first;   // one lost packet is not an outage
  }));
}

/**
 * Why `missing` may NOT be left out, or undefined when it may. A peer that is
 * down cannot say which key it holds, so the down ones are matched by count:
 * every missing key that did not answer needs its own unreachable peer. (So
 * PEER_RELAYS must name every attester: an unlisted one can never be missed.)
 */
export function absenceProblem(missing: readonly string[], q: AbleQuestion, replies: readonly PeerReply[]): string | undefined {
  if (replies.includes('unclear')) return 'a relay answered without saying whether it can take part - try again shortly';
  const said = new Map<string, boolean>();
  let down = 0;
  for (const r of replies) {
    if (r === 'down') { down++; continue; }
    if (r === 'unclear') continue;
    if (!verifyAble(r.body, q)) return 'a relay answered without saying whether it can take part - try again shortly';
    // Two bases can be one relay; its "able" wins.
    said.set(r.body.attesterPub, (said.get(r.body.attesterPub) ?? false) || r.body.able);
  }
  if (missing.some(p => said.get(p) === true)) return 'a relay you did not get a ticket from is online - try again so it can take part';
  const silent = missing.filter(p => !said.has(p)).length;
  return silent > down ? 'this relay cannot tell whether the missing relay is online' : undefined;
}

export const newChallenge = (): string => randomBytes(16).toString('hex');
