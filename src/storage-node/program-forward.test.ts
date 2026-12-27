import { describe, expect, it } from 'vitest';
import { generateKeyPair, type KeyPair } from '../engine/core/keys.js';
import { createBlock, createOpenBlock, type Block } from '../engine/core/block.js';
import { blockToBase64 } from '../engine/core/block-codec.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { attestAt, testIdentityPolicy, TEST_ATTESTERS } from '../engine/core/test-identity.js';
import { createSubOpenBlock } from '../engine/core/sub-accounts.js';
import { cosignSubCut, subCutToHex } from '../engine/core/sub-cut.js';
import { checkpointPolicyFrom } from '../engine/core/checkpoint.js';
import { MINT } from '../ledger/engine/types.js';
import {
  FORWARD_CHECK_MS, FORWARD_INTERVAL_MS, MIN_FORWARD_MILLI, forwardFigures, forwardPlan, keepForwarding, revokeServed, type ForwardResult,
} from './program-forward';

const T0 = Date.now() - 30 * 24 * 3600_000;
interface Chain { keys: KeyPair; acc: AccountAccumulator; blocks: Block[] }
const head = (c: Chain) => c.blocks[c.blocks.length - 1]!;
function main(): Chain {
  const keys = generateKeyPair(), acc = new AccountAccumulator();
  const c = deriveCommitment(`nid-${keys.pub.slice(0, 10)}`, keys.pub);
  return { keys, acc, blocks: [createOpenBlock({ accountId: keys.pub, identityCommitment: c, attestations: attestAt(keys.pub, c, T0), timestamp: T0, balance: MINT }, keys.priv, acc)] };
}
function device(of: Chain): Chain {
  const keys = generateKeyPair(), acc = new AccountAccumulator();
  return { keys, acc, blocks: [createSubOpenBlock({ network: 'testnet', child: keys, parent: of.keys, label: 'box', timestamp: T0 + 1000 }, acc)] };
}
function append(c: Chain, fields: Partial<Block> & { type: Block['type']; balance: bigint }, at = head(c).timestamp + 1000): Block {
  const h = head(c);
  const b = createBlock({ accountId: c.keys.pub, index: h.index + 1, previousHash: h.hash, shard: h.shard, timestamp: at, ...fields } as Parameters<typeof createBlock>[0], c.keys.priv, c.acc);
  c.blocks.push(b);
  return b;
}
const sendTo = (c: Chain, to: string, amount: bigint, at?: number) =>
  append(c, { type: 'send', recipient: to, amount, balance: head(c).balance - amount }, at);
const revoke = (m: Chain, d: Chain, signers: readonly KeyPair[] = TEST_ATTESTERS) => {
  const cut = head(d), at = head(m).timestamp + 1000;
  const statement = { network: 'testnet', main: m.keys.pub, sub: d.keys.pub, cutIndex: cut.index, cutHash: cut.hash };
  const outcome = subCutToHex({ statement, cosigs: signers.map(a => cosignSubCut(statement, a, at)) });
  return append(m, { type: 'sub-revoke', outcome, recipient: d.keys.pub, sourceHash: cut.hash, cutIndex: cut.index, amount: cut.balance, balance: head(m).balance + cut.balance }, at);
};
const policy = checkpointPolicyFrom(testIdentityPolicy('testnet'));

describe('what a server forwards, decided from its own chain', () => {
  it('everything it can spend, to the main in its genesis; nothing for a main account', () => {
    const m = main(), d = device(m);
    expect(forwardPlan(d.blocks, 5_000n, Date.now())).toEqual({ amount: 5_000n, to: m.keys.pub });
    expect(forwardPlan(m.blocks, 5_000n, Date.now())).toEqual({ wait: 'not a device of an account' });
    expect(forwardPlan([], 5_000n, Date.now())).toEqual({ wait: 'not a device of an account' });
  });

  it('dust stays: below the minimum nothing is sent', () => {
    const d = device(main());
    expect(forwardPlan(d.blocks, MIN_FORWARD_MILLI - 1n, Date.now())).toHaveProperty('wait');
    expect(forwardPlan(d.blocks, MIN_FORWARD_MILLI, Date.now())).toHaveProperty('amount', MIN_FORWARD_MILLI);
  });

  it('at most one forward a day, by the chain: a restart reads the same answer; a send to anyone else is no forward', () => {
    const m = main(), d = device(m);
    const sent = sendTo(d, m.keys.pub, 0n);
    expect(forwardPlan(d.blocks, 5_000n, sent.timestamp + FORWARD_INTERVAL_MS - 1)).toEqual({ wait: 'forwarded less than a day ago' });
    expect(forwardPlan(d.blocks, 5_000n, sent.timestamp + FORWARD_INTERVAL_MS)).toHaveProperty('amount', 5_000n);
    const other = device(main());
    sendTo(other, generateKeyPair().pub, 0n);
    expect(forwardPlan(other.blocks, 5_000n, head(other).timestamp + 1)).toHaveProperty('amount');
  });

  it('status: the last forward, or none yet', () => {
    const m = main(), d = device(m);
    expect(forwardFigures(d.blocks)).toBe('none yet');
    const b = sendTo(d, m.keys.pub, 0n);
    expect(forwardFigures(d.blocks)).toEqual({ amount: '0', at: new Date(b.timestamp).toISOString(), hash: b.hash });
  });
});

describe('a revoke a relay served', () => {
  it('counts only when the device\'s own main signed it and the referees cut it', () => {
    const m = main(), d = device(m);
    const r = blockToBase64(revoke(m, d));
    expect(revokeServed([[], [r]], d.keys.pub, m.keys.pub, policy)).toBe(true);
    expect(revokeServed([['not a block', r]], d.keys.pub, m.keys.pub, policy)).toBe(true);
    // Another main revoking it, or the same main revoking another device.
    const stranger = main();
    expect(revokeServed([[blockToBase64(revoke(stranger, d))]], d.keys.pub, m.keys.pub, policy)).toBe(false);
    expect(revokeServed([[r]], device(m).keys.pub, m.keys.pub, policy)).toBe(false);
    // The main's signature with a cut nobody designated signed.
    const m2 = main(), d2 = device(m2);
    expect(revokeServed([[blockToBase64(revoke(m2, d2, [generateKeyPair(), generateKeyPair()]))]], d2.keys.pub, m2.keys.pub, policy)).toBe(false);
    // A block altered after signing.
    const m3 = main(), d3 = device(m3);
    const altered = { ...revoke(m3, d3), balance: 1n };
    expect(revokeServed([[blockToBase64(altered)]], d3.keys.pub, m3.keys.pub, policy)).toBe(false);
    expect(revokeServed([], d.keys.pub, m.keys.pub, policy)).toBe(false);
  });
});

describe('keeping on forwarding', () => {
  const run = async (results: Array<ForwardResult | Error>) => {
    const log: string[] = [], slept: number[] = [];
    let i = 0;
    await keepForwarding({
      forward: async () => { const r = results[i++]; if (r instanceof Error) throw r; return r ?? { wait: 'nothing' }; },
      log: (m) => { log.push(m); },
      sleep: async (ms) => { slept.push(ms); },
      stopped: () => i >= results.length,
    });
    return { log, slept, tries: i };
  };

  it('says what it sent, says an error once until it changes, and looks every hour', async () => {
    const r = await run([
      { wait: 'x' }, { sent: { amount: 1_000n, hash: 'ab'.repeat(32) } }, { error: 'down' }, { error: 'down' }, new Error('boom'), { wait: 'y' },
    ]);
    expect(r.log).toEqual(['forwarded 1000 milli-UNIT to the account (block abababababab…)', 'not forwarded: down', expect.stringMatching(/^not forwarded: boom/)]);
    expect(r.slept.every(ms => ms === FORWARD_CHECK_MS)).toBe(true);
  });

  it('a revoked device stops for good', async () => {
    const r = await run([{ revoked: true }, { sent: { amount: 1n, hash: 'cd'.repeat(32) } }]);
    expect(r.tries).toBe(1);
    expect(r.log).toEqual(['this device was revoked by its account: it forwards nothing more']);
  });
});
