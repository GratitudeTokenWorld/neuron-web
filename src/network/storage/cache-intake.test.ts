import { describe, it, expect, vi } from 'vitest';
import { generateKeyPair } from '../../core/crypto';
import { confirmCustody, type CustodyDeps } from './cache-intake';
import type { ClaimSet } from './claims';

/** Every CID held for `owner`; `noteLease` given = a server's space keeper behind the store. */
async function custody(noteLease?: (file: string, cids: readonly string[]) => Promise<string[]>, running = true) {
  const sent: unknown[] = [];
  const claims: ClaimSet = { claims: [{ uploaderPub: 'owner', publishedAt: 1 }] } as ClaimSet;
  const deps: CustodyDeps = {
    ledger: { storageProviders: new Map() } as never,
    net: { running },
    sendReceipt: (_to, r) => sent.push(r),
    store: {
      getClaims: async () => claims, saveCacheGroup: async () => {}, storageUsedBytes: async () => 0,
      getSmokeHostname: async () => 'me', ...(noteLease ? { noteLease } : {}),
    },
  };
  const keys = await generateKeyPair();
  const why = await confirmCustody(deps, ['root', 'chunk'], 'owner', { pub: 'provider', keys }, 0, 'owner-addr');
  return { why, sent };
}

describe('confirmCustody — a server counts the lease before the receipt claims it', () => {
  it('leases the whole file, then sends the receipt', async () => {
    const lease = vi.fn(async () => []);
    const { why, sent } = await custody(lease);
    expect(lease.mock.calls).toEqual([['root', ['root', 'chunk']]]);
    expect([why, sent.length]).toEqual([undefined, 1]);
  });

  it('no receipt when the disk lacks a CID the claims say is held', async () => {
    const { why, sent } = await custody(async () => ['chunk']);
    expect(why).toMatch(/1\/2 CID\(s\) claimed but not on this node's disk/);
    expect(sent).toEqual([]);
  });

  it('a lease the disk cannot answer for now (gone while running) sends no receipt', async () => {
    const lease = vi.fn(async () => { throw new Error('the disk is not there'); });
    let sent: unknown[] = [];
    await expect(custody(lease).then(r => { sent = r.sent; })).rejects.toThrow(/disk is not there/);
    expect(sent).toEqual([]);
  });

  it('the bytes are held for the owner whether or not a receipt can go out now: leased with the network down', async () => {
    const lease = vi.fn(async () => []);
    const { why, sent } = await custody(lease, false);
    expect([lease.mock.calls.length, sent.length]).toEqual([1, 0]);
    expect(why).toMatch(/network is not running/);
  });

  it('a store with no space keeper (the browser) sends the receipt as before', async () => {
    const { why, sent } = await custody();
    expect([why, sent.length]).toEqual([undefined, 1]);
  });
});
