import { describe, it, expect } from 'vitest';
import { generateKeyPair, sign } from '../../engine/core/keys';
import { checkpointPolicyFrom } from '../../engine/core/checkpoint';
import { cosignOutcome, outcomeAnswerPayload, OUTCOME_RECALL } from '../../engine/core/send-outcome';
import { TEST_ATTESTERS, testIdentityPolicy } from '../../engine/core/test-identity';
import type { Block } from '../../engine/core/block';
import { recallSend, refereesVoided } from './recall';

const policy = checkpointPolicyFrom(testIdentityPolicy('testnet'));
const SEND = 'ab'.repeat(32);
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('client recall — cosignatures gathered from every referee, verified before any block', () => {
  it('k distinct cosignatures → createRecall; one refusal names the claim', async () => {
    const now = 1_800_000_000_000;
    const statement = { network: 'testnet', sendHash: SEND, kind: OUTCOME_RECALL } as const;
    const calls: unknown[] = [];
    const ledger = {
      network: 'testnet', checkpointPolicy: policy,
      createRecall: (_p: string, h: string, _k: unknown, o: { cosigs: unknown[] }) => { calls.push([h, o.cosigs.length]); return { block: { hash: 'x' } as Block }; },
    } as unknown as Parameters<typeof recallSend>[0];
    const both = (base: string) => json(200, { cosig: cosignOutcome(statement, base === 'a' ? TEST_ATTESTERS[0]! : TEST_ATTESTERS[1]!, now) });
    const keys = generateKeyPair();
    const ok = await recallSend(ledger, ['a', 'b'], keys.pub, { hash: SEND, timestamp: 0 } as Block, keys, now,
      (async (url: string) => both(String(url).startsWith('a') ? 'a' : 'b')) as unknown as typeof fetch);
    expect(ok.block).toBeDefined();
    expect(calls).toEqual([[SEND, 2]]);
    const refused = await recallSend(ledger, ['a', 'b'], keys.pub, { hash: SEND, timestamp: 0 } as Block, keys, now,
      (async (url: string) => String(url).startsWith('a') ? both('a') : json(409, { error: 'send already claimed', kind: 'claim' })) as unknown as typeof fetch);
    expect(refused).toMatchObject({ claimed: true, error: 'the recipient already claimed it' });
    expect(calls.length).toBe(1);   // no block written on 1 of 2
  });

  it('refereesVoided believes only a designated, valid signature', async () => {
    const a = { network: 'testnet', sendHash: SEND, kind: 'recall', at: 1, signer: TEST_ATTESTERS[0]!.pub } as const;
    const forged = { ...a, sig: sign(outcomeAnswerPayload(a), generateKeyPair().priv) };
    const good = { ...a, sig: sign(outcomeAnswerPayload(a), TEST_ATTESTERS[0]!.priv) };
    const ask = (body: unknown) => (async () => json(200, body)) as unknown as typeof fetch;
    expect(await refereesVoided(['a'], 'testnet', SEND, policy, ask(forged))).toBe(false);
    expect(await refereesVoided(['a'], 'testnet', SEND, policy, ask({ ...good, kind: 'claim', sig: sign(outcomeAnswerPayload({ ...a, kind: 'claim' }), TEST_ATTESTERS[0]!.priv) }))).toBe(false);
    expect(await refereesVoided(['a'], 'testnet', SEND, policy, ask(good))).toBe(true);
  });
});
