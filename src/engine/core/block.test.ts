import { describe, it, expect } from 'vitest';
import { generateKeyPair } from './keys.js';
import { AccountAccumulator } from './accumulator.js';
import { createOpenBlock, createBlock, verifyBlock, MINT_AMOUNT, GENESIS_PREV } from './block.js';
import { deriveCommitment } from './identity.js';
import { attestAt } from './test-identity.js';

function openAccount() {
  const account = generateKeyPair();
  const attester = generateKeyPair();
  const nullifier = account.pub.slice(0, 16);
  const commitment = deriveCommitment(nullifier, account.pub);
  const attestations = attestAt(account.pub, commitment, 1000);
  const acc = new AccountAccumulator();
  const open = createOpenBlock(
    { accountId: account.pub, identityCommitment: commitment, attestations, timestamp: 1000 },
    account.priv,
    acc,
  );
  return { account, acc, open };
}

describe('block', () => {
  it('builds a verifiable open block with the free mint and genesis parent', () => {
    const { open } = openAccount();
    expect(verifyBlock(open)).toBe(true);
    expect(open.balance).toBe(MINT_AMOUNT);
    expect(open.previousHash).toBe(GENESIS_PREV);
    expect(open.index).toBe(0);
    expect(open.type).toBe('open');
  });

  it('a signer that throws leaves the accumulator untouched, so the next block still chains', () => {
    // An app JWK passed where the engine's hex key belongs threw AFTER the
    // append, and every later block carried a root peers refuse.
    const { account, acc, open } = openAccount();
    const next = (priv: string) => createBlock({
      accountId: account.pub, index: 1, type: 'send', previousHash: open.hash, shard: open.shard,
      timestamp: 1001, balance: open.balance - 1n, recipient: '02' + 'cc'.repeat(32), amount: 1n,
    }, priv, acc);
    const before = acc.rootHex();
    expect(() => next('eyJub3QiOiJoZXgifQ==')).toThrow();
    expect(acc.size).toBe(1);
    expect(acc.rootHex()).toBe(before);
    const ok = next(account.priv);
    expect(verifyBlock(ok)).toBe(true);
    expect(ok.accumulatorRoot).toBe(acc.rootHex());
  });

  it('fails verification when content is tampered', () => {
    const { open } = openAccount();
    expect(verifyBlock({ ...open, balance: open.balance + 1n })).toBe(false);
  });

  it('fails verification when the signature is replaced', () => {
    const { open } = openAccount();
    expect(verifyBlock({ ...open, signature: '00'.repeat(64) })).toBe(false);
  });

  it('appends a send block that chains from the previous block', () => {
    const { account, acc, open } = openAccount();
    const send = createBlock(
      {
        accountId: account.pub,
        index: 1,
        type: 'send',
        previousHash: open.hash,
        shard: open.shard,
        timestamp: 1001,
        balance: open.balance - 100n,
        recipient: '02' + 'cc'.repeat(32),
        amount: 100n,
      },
      account.priv,
      acc,
    );
    expect(verifyBlock(send)).toBe(true);
    expect(send.previousHash).toBe(open.hash);
    expect(send.accumulatorRoot).not.toBe(open.accumulatorRoot);
  });
});
