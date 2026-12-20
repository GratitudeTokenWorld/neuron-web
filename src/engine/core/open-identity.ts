import { GENESIS_PREV, MINT_AMOUNT, verifyBlock, type BlockContent } from './block.js';
import { blockFromBase64 } from './block-codec.js';
import { checkQuorum, countsUnder, type QuorumPolicy, type TypedAttestation } from './attestation.js';
import { isBlockTimestamp } from './timestamps.js';
import type { Hex } from './hash.js';

/**
 * THE open-block rule (D0): genesis shape, the exact grant, and identity — a
 * trusted quorum that signed THIS account key on THIS network, each for a
 * window holding the open's timestamp (T5). One function for consensus
 * (`EngineLedger.addBlock`), light verification (`verifyAccountHead`) and
 * relay admission. Pure in the block and a static policy, so replay order
 * (accountId-then-index) cannot change its answer, and it never reads the
 * local clock (a stale-RTC device must still validate, d0-d14 §4.5).
 */

/** Refused before any signature is verified: each one costs a verify. */
export const MAX_OPEN_ATTESTATIONS = 8;

export function checkOpenBlock(block: BlockContent, policy: QuorumPolicy): string | undefined {
  if (block.type !== 'open' || block.index !== 0 || block.previousHash !== GENESIS_PREV) return 'bad genesis';
  if (!isBlockTimestamp(block.timestamp)) return 'timestamp must be a safe non-negative integer';
  if (block.balance !== MINT_AMOUNT) return 'open must mint exactly the genesis amount';
  return checkOpenIdentity(block, policy);
}

/**
 * The longest open block a message may carry as base64 of its binary encoding.
 * MEASURED (block-codec v1): 732 chars with 2 attestations, 1,956 with the 8
 * MAX_OPEN_ATTESTATIONS allows.
 */
export const MAX_OPEN_TEXT_CHARS = 4_096;

/**
 * Is `accountId` an attested account — does `openText` (its open block, binary
 * as base64) open `accountId`'s own chain under THE open rule? How a message
 * proves its signer is one human without the receiver holding its chain: the
 * D18 claimant (storage/claims.ts), the D11 prober (content/probe-result.ts)
 * and the relay's check of the same (relay/engine-blocks.ts). Anything
 * malformed, oversized, or another key's open is simply not attested.
 */
export function attestedOpenText(openText: unknown, accountId: string, policy: QuorumPolicy | undefined): boolean {
  if (!policy || typeof openText !== 'string' || openText.length > MAX_OPEN_TEXT_CHARS) return false;
  try {
    const block = blockFromBase64(openText);
    return block.accountId === accountId && verifyBlock(block) && checkOpenBlock(block, policy) === undefined;
  } catch {
    return false;
  }
}

function checkOpenIdentity(block: BlockContent, policy: QuorumPolicy): string | undefined {
  const atts: unknown = block.attestations;
  if (typeof block.identityCommitment !== 'string' || !block.identityCommitment) return 'open missing identity commitment';
  if (!Array.isArray(atts) || atts.length === 0) return 'open carries no attestations';
  if (atts.length > MAX_OPEN_ATTESTATIONS) return 'open carries too many attestations';
  const pubs = new Set<unknown>();
  for (const a of atts) {
    const pub = (a as { attesterPub?: unknown } | null)?.attesterPub;
    if (pubs.has(pub)) return 'open repeats an attester';
    pubs.add(pub);
  }
  const q = checkQuorum(atts, { accountId: block.accountId, claimHash: block.identityCommitment, at: block.timestamp }, policy);
  return q.ok ? undefined : `identity quorum failed: ${q.reason}`;
}

/**
 * The honest author's open: only the attestations that count (untrusted
 * relays' are dropped), and a timestamp inside every one's window —
 * `clamp(now, max issuedAt, min expiresAt)` (d0-d14 §4.5). Clamping keeps a
 * slow PIN step or a skewed device clock from producing an invalid open.
 * Undefined when the counting attestations share no window.
 */
export function authorOpenIdentity(
  attestations: readonly TypedAttestation[],
  accountId: Hex,
  claimHash: Hex,
  policy: QuorumPolicy,
  now: number,
): { attestations: TypedAttestation[]; timestamp: number } | undefined {
  const kept: TypedAttestation[] = [];
  const seen = new Set<Hex>();
  for (const a of attestations) {
    if (seen.has(a.attesterPub) || !countsUnder(a, { accountId, claimHash }, policy)) continue;
    seen.add(a.attesterPub);
    // Only the signed fields: a relay's answer may carry more, and the block
    // encoding refuses a key it does not carry (block-codec.ts).
    kept.push({
      attesterPub: a.attesterPub, type: a.type, typeVersion: a.typeVersion, claimHash: a.claimHash,
      issuedAt: a.issuedAt, expiresAt: a.expiresAt, sig: a.sig,
    });
    if (kept.length === MAX_OPEN_ATTESTATIONS) break;
  }
  if (kept.length === 0) return undefined;
  const from = Math.max(...kept.map(a => a.issuedAt));
  const to = Math.min(...kept.map(a => a.expiresAt));
  if (from > to) return undefined;
  return { attestations: kept, timestamp: Math.min(Math.max(now, from), to) };
}
