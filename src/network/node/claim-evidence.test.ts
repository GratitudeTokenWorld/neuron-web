import { describe, it, expect } from 'vitest';
import type { Block } from '../../engine/core/block';
import { generateKeyPair, sign } from '../../engine/core/keys';
import { outcomeAnswerPayload, type OutcomeAnswer } from '../../engine/core/send-outcome';
import { ClaimEvidence, CLAIM_EVIDENCE_BATCH, CLAIM_EVIDENCE_RETRY_MAX_MS, CLAIM_EVIDENCE_RETRY_MS } from './claim-evidence';

/**
 * The holder's S42 sweep: one `/outcome` round trip per waiting send per
 * referee, answers verified before they count, a receive the referees lack is
 * re-gossiped, and a refusing referee is backed off rather than asked forever.
 */

const referees = [generateKeyPair(), generateKeyPair()];
const policy = { cosigners: new Set(referees.map(r => r.pub)), k: 2 };
const SEND = 'ab'.repeat(32);
const receive = { hash: 'cd'.repeat(32), type: 'receive' } as Block;

function answer(kind: OutcomeAnswer['kind'], signer = referees[0]!, sendHash = SEND): OutcomeAnswer {
  const a = { network: 'testnet', sendHash, kind, at: 1, signer: signer.pub };
  return { ...a, sig: sign(outcomeAnswerPayload(a), signer.priv) };
}

function harness(answersByBase: Record<string, unknown>, waiting = [{ receive, sendHash: SEND }]) {
  const calls: string[] = [];
  const noted: unknown[][] = [];
  let shown = false;
  const ce = new ClaimEvidence({
    ledger: {
      network: 'testnet',
      checkpointPolicy: policy as never,
      receivesAwaitingClaimEvidence: (limit = 16, skip?: (h: string) => boolean) =>
        (shown ? [] : waiting.filter(w => !skip?.(w.sendHash)).slice(0, limit)),
      noteClaimEvidence: (_h: string, answers: readonly unknown[]) => {
        noted.push([...answers]);
        const ok = new Set((answers as OutcomeAnswer[]).filter(a => a.kind === 'claim').map(a => a.signer)).size >= policy.k;
        if (ok) shown = true;
        return ok;
      },
    },
    bases: () => Object.keys(answersByBase),
    markShown: async (h) => { calls.push(`mark:${h.slice(0, 4)}`); },
    republish: (b) => { calls.push(`republish:${b.hash.slice(0, 4)}`); },
    fetchFn: (async (url: string) => {
      calls.push(`get:${new URL(url).host}`);
      const base = Object.keys(answersByBase).find(b => url.startsWith(b))!;
      return { ok: true, json: async () => answersByBase[base] } as Response;
    }) as typeof fetch,
  });
  return { ce, calls, noted };
}

describe('ClaimEvidence.sweep (S42)', () => {
  it('k signed claims: one request per referee, the evidence is noted and remembered beside the receive', async () => {
    const { ce, calls } = harness({ 'http://a': answer('claim', referees[0]), 'http://b': answer('claim', referees[1]) });
    expect(await ce.sweep(1000)).toEqual({ asked: 1, shown: 1 });
    expect(calls.sort()).toEqual(['get:a', 'get:b', 'mark:cdcd']);
    expect(await ce.sweep(2000)).toEqual({ asked: 0, shown: 0 });   // nothing waits any more
    expect(ce.tracked).toBe(0);
  });

  it('a referee that has not archived the receive is shown it; the send is retried with backoff, not every sweep', async () => {
    const { ce, calls } = harness({ 'http://a': answer('claim', referees[0]), 'http://b': answer('none', referees[1]) });
    expect(await ce.sweep(1000)).toEqual({ asked: 1, shown: 0 });
    expect(calls).toContain('republish:cdcd');
    expect(await ce.sweep(1000 + CLAIM_EVIDENCE_RETRY_MS - 1)).toEqual({ asked: 0, shown: 0 });
    expect(await ce.sweep(1000 + CLAIM_EVIDENCE_RETRY_MS)).toEqual({ asked: 1, shown: 0 });
    expect(await ce.sweep(1000 + 2 * CLAIM_EVIDENCE_RETRY_MS)).toEqual({ asked: 0, shown: 0 });   // doubled
  });

  it('unsigned, mis-signed and foreign answers never reach the ledger; a recalled send is not re-gossiped', async () => {
    const stranger = generateKeyPair();
    const edited = { ...answer('recall', referees[1]), kind: 'claim' };
    const { ce, calls, noted } = harness({
      'http://a': answer('claim', stranger), 'http://b': edited, 'http://c': answer('claim', referees[0], 'ef'.repeat(32)),
      'http://d': answer('recall', referees[0]),
    });
    expect(await ce.sweep(1000)).toEqual({ asked: 1, shown: 0 });
    expect(noted[0]!.map(a => (a as OutcomeAnswer).kind)).toEqual(['recall']);
    expect(calls.some(c => c.startsWith('republish'))).toBe(false);
  });

  it('a sweep asks a batch; refused sends never starve the ones behind them; a send that stopped waiting is forgotten', async () => {
    const many = Array.from({ length: CLAIM_EVIDENCE_BATCH + 5 }, (_, i) => ({
      receive: { hash: i.toString(16).padStart(64, '0'), type: 'receive' } as Block, sendHash: (i + 100).toString(16).padStart(64, '0'),
    }));
    const { ce, noted } = harness({ 'http://a': null }, many);
    expect((await ce.sweep(1000)).asked).toBe(CLAIM_EVIDENCE_BATCH);
    expect(ce.tracked).toBe(CLAIM_EVIDENCE_BATCH);
    // The first batch is backed off: the next sweep reaches the five behind it instead of re-asking.
    expect((await ce.sweep(1001)).asked).toBe(5);
    expect(noted).toHaveLength(CLAIM_EVIDENCE_BATCH + 5);
    many.length = 0;                       // every one released or voided meanwhile
    await ce.sweep(1001 + 2 * CLAIM_EVIDENCE_RETRY_MAX_MS + CLAIM_EVIDENCE_RETRY_MS);
    expect(ce.tracked).toBe(0);
  });
});
