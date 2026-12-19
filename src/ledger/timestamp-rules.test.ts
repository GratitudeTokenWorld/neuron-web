import { describe, it, expect, afterEach, vi } from 'vitest';
import { EngineLedger } from './engine-ledger.js';
import { generateKeyPair } from '../engine/core/keys.js';
import { createAttestation } from '../engine/core/attestation.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createBlock } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';

/**
 * T1 at consensus (DECISIONS.md 2026-12-19 → D1): `timestamp ≥ parent.timestamp`
 * in addBlock, and honest authors write `max(now, head)` so a clock stepping
 * backwards never produces a block peers refuse (CLAUDE.md: never refuse
 * honest jitter mid-chain).
 */

const attester = generateKeyPair();
afterEach(() => { vi.useRealTimers(); });

async function open(ledger: EngineLedger, name: string) {
  const keys = generateKeyPair();
  const nullifier = `nid-${name}`;
  await ledger.openAccount(keys.pub, keys, {
    nullifier,
    attestations: [createAttestation('personhood', deriveCommitment(nullifier, keys.pub), attester)],
  });
  ledger.registerAccount({ username: name, pub: keys.pub });
  return keys;
}

/** Copy every chain `from` holds into a fresh ledger, as a stranger would receive it. */
function replayInto(from: EngineLedger, pubs: string[]): Array<{ success: boolean; error?: string }> {
  const stranger = new EngineLedger('testnet');
  return pubs.flatMap(p => from.getAccountChain(p).map(b => stranger.addBlock(b)));
}

describe('T1 in addBlock', () => {
  it('refuses a validly signed block dated before its parent', async () => {
    const author = new EngineLedger('testnet');
    const alice = await open(author, 'alice');
    const opened = author.getAccountHead(alice.pub)!;
    // Self-consistent in every other respect: hash, signature, linkage, balance, accumulator.
    const acc = new AccountAccumulator();
    acc.append(opened.hash);
    const backdated = createBlock({
      accountId: alice.pub, index: 1, type: 'update', previousHash: opened.hash, shard: opened.shard,
      timestamp: opened.timestamp - 1, balance: opened.balance, updates: { bio: 'x' },
    }, alice.priv, acc);
    const peer = new EngineLedger('testnet');
    expect(peer.addBlock(opened).success).toBe(true);
    expect(peer.addBlock(backdated)).toEqual({ success: false, error: 'timestamp before parent' });
  });

  it('an author whose clock steps back still writes a chain every peer accepts', async () => {
    const t0 = Date.now();
    vi.useFakeTimers({ now: t0, toFake: ['Date'] });
    const author = new EngineLedger('testnet');
    const alice = await open(author, 'alice');
    const bob = await open(author, 'bob');
    vi.setSystemTime(t0 + 60_000);
    expect((await author.createSend(alice.pub, bob.pub, 1, alice)).error).toBeUndefined();
    vi.setSystemTime(t0 - 3_600_000);   // NTP correction: an hour back
    expect((await author.createUpdate(alice.pub, { bio: 'after the step' }, alice)).error).toBeUndefined();
    expect((await author.createSend(alice.pub, bob.pub, 1, alice)).error).toBeUndefined();
    const chain = author.getAccountChain(alice.pub);
    expect(chain.map(b => b.timestamp)).toEqual([t0, t0 + 60_000, t0 + 60_000, t0 + 60_000]);
    expect(replayInto(author, [alice.pub, bob.pub]).every(r => r.success)).toBe(true);
  });
});
