import { describe, it, expect, vi, afterEach } from 'vitest';
import { StorageCommits, commitUpToDate, latestCommit } from './storage-commits';
import { testLedger } from '../../ledger/test-ledger';
import { generateKeyPair as engineKeyPair } from '../../engine/core/keys';
import { deriveCommitment } from '../../engine/core/identity';
import { attestAt } from '../../engine/core/test-identity';
import { engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { generateKeyPair as appKeyPair } from '../../core/crypto';
import { publishCommitment } from '../../engine/content/publish-commitment';
import { FREE_TIER_BYTES, GB_BYTES } from '../../engine/content/storage-price';
import { storageChargePeriodMs } from '../../engine/content/storage-charge';

/**
 * The owner side of D2: the device that changed the record commits it, once
 * per session, only when the chain does not already say so; and custody
 * follows coverage — a lapsed account repairs only its free prefix.
 */

const P = storageChargePeriodMs();
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

type Gate = NonNullable<ConstructorParameters<typeof StorageCommits>[0]['ownWriteGate']>;
async function setup(files: Array<{ cid: string; sizeBytes: number; timestamp: number }>, ownWriteGate?: Gate) {
  const ledger = testLedger();
  const app = await appKeyPair();
  const keys = engineKeysFromAppPrivate(app.priv);
  const nid = `nid-${keys.pub.slice(0, 8)}`;
  await ledger.openAccount(keys.pub, keys, { nullifier: nid, attestations: attestAt(keys.pub, deriveCommitment(nid, keys.pub)) });
  const record = [...files];
  const commits = new StorageCommits({
    ledger, localKeys: new Map([[keys.pub, app]]), filesOf: () => record, ownWriteGate,
  }, 1_000, 20_000);
  return { ledger, keys, record, commits };
}

describe('StorageCommits', () => {
  it('commits the record once, then not again while it is unchanged', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { ledger, keys, commits } = await setup([{ cid: 'a', sizeBytes: 2 * GB_BYTES, timestamp: 1 }]);
    const first = await commits.commitIfChanged(keys.pub);
    expect(first.block?.type).toBe('storage-commit');
    expect(first.block?.storedBytes).toBe(2 * GB_BYTES);
    expect(first.block?.storage?.publishRoot).toBe(publishCommitment([{ cid: 'a', sizeBytes: 2 * GB_BYTES, timestamp: 1 }]).publishRoot);
    expect((await commits.commitIfChanged(keys.pub)).skipped).toBe('the chain already declares this record');
    expect(ledger.getAccountChain(keys.pub)).toHaveLength(2);
  });

  it('an account that never stored anything writes no commit', async () => {
    const { ledger, keys, commits } = await setup([]);
    expect((await commits.commitIfChanged(keys.pub)).skipped).toBeDefined();
    expect(ledger.getAccountChain(keys.pub)).toHaveLength(1);
  });

  it('a delete down to nothing is committed (or the account would be charged for it for ever)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { keys, record, commits } = await setup([{ cid: 'a', sizeBytes: 50 * GB_BYTES, timestamp: 1 }]);
    await commits.commitIfChanged(keys.pub);
    record.length = 0;
    const del = await commits.commitIfChanged(keys.pub);
    expect(del.block?.storedBytes).toBe(0);
    expect(del.block?.storage?.fileCount).toBe(0);
  });

  it('a session of uploads is one block', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { ledger, keys, record, commits } = await setup([]);
    for (let i = 0; i < 5; i++) {
      record.push({ cid: `f${i}`, sizeBytes: 100, timestamp: i });
      commits.schedule(keys.pub);
      await vi.advanceTimersByTimeAsync(200);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    const chain = ledger.getAccountChain(keys.pub);
    expect(chain.filter(b => b.type === 'storage-commit')).toHaveLength(1);
    expect(latestCommit(chain)?.storage?.fileCount).toBe(5);
  });

  it('a commit a server\'s gate refuses for now is tried again later, never lost, and not after stop()', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let asked = 0;
    const gate = { run: async () => { asked++; return undefined; }, relayHeadIndex: async () => undefined };
    const { ledger, keys, record, commits } = await setup([], () => gate);
    record.push({ cid: 'a', sizeBytes: 100, timestamp: 1 });
    expect(await commits.commitIfChanged(keys.pub)).toEqual({ skipped: 'waiting for the relays', waiting: true });
    asked = 0;
    commits.schedule(keys.pub);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked).toBe(1);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(asked).toBe(1);                        // not a spin: once per retry interval
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked).toBe(2);
    commits.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toBe(2);
    expect(ledger.getAccountChain(keys.pub).filter(b => b.type === 'storage-commit')).toHaveLength(0);
  });

  it('a commit under way when stop() runs arms no retry', async () => {
    vi.useFakeTimers();
    let asked = 0, answer!: (v: undefined) => void;
    const gate = { run: () => { asked++; return new Promise<undefined>(r => { answer = r; }); }, relayHeadIndex: async () => undefined };
    const { keys, record, commits } = await setup([], () => gate);
    record.push({ cid: 'a', sizeBytes: 100, timestamp: 1 });
    commits.schedule(keys.pub);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked).toBe(1);
    commits.stop();
    answer(undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toBe(1);
  });

  it('a retried commit is written once the gate lets it', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let allow = false;
    const gate = { run: async <T>(_p: string, w: () => Promise<T>) => allow ? w() : undefined, relayHeadIndex: async () => undefined };
    const { ledger, keys, record, commits } = await setup([], () => gate);
    record.push({ cid: 'a', sizeBytes: 100, timestamp: 1 });
    commits.schedule(keys.pub);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ledger.getAccountChain(keys.pub)).toHaveLength(1);
    allow = true;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ledger.getAccountChain(keys.pub).filter(b => b.type === 'storage-commit')).toHaveLength(1);
  });

  it('commitUpToDate compares the root and the total, not just the total', () => {
    const c = publishCommitment([{ cid: 'a', sizeBytes: 10, timestamp: 1 }]);
    const swapped = publishCommitment([{ cid: 'b', sizeBytes: 10, timestamp: 1 }]);
    const chain = [{ type: 'storage-commit', storedBytes: 10, storage: { publishRoot: c.publishRoot } }] as never;
    expect(commitUpToDate(chain, c)).toBe(true);
    expect(commitUpToDate(chain, swapped)).toBe(false);
  });

  it('custody follows coverage: lapsed, only the free prefix (oldest first) is repaired', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const files = [
      { cid: 'old-small', sizeBytes: 5 * GB_BYTES, timestamp: 1 },
      { cid: 'big', sizeBytes: 200 * GB_BYTES, timestamp: 2 },
      { cid: 'new-small', sizeBytes: 1, timestamp: 3 },
    ];
    const { ledger, keys, commits } = await setup(files);
    // Spend the grant down to what pays for ~a period of 20.5 GB over the tier.
    ledger.registerAccount({ username: 'x', pub: keys.pub });
    const other = engineKeyPair();
    await ledger.openAccount(other.pub, other, { nullifier: 'nid-o', attestations: attestAt(other.pub, deriveCommitment('nid-o', other.pub)) });
    ledger.registerAccount({ username: 'o', pub: other.pub });
    expect((await ledger.createSend(keys.pub, other.pub, ledger.getAccountBalance(keys.pub) - 200_000, keys)).error).toBeUndefined();
    await commits.commitIfChanged(keys.pub);
    const now = Date.now();
    for (const f of files) expect(commits.isCovered(keys.pub, f.cid, now)).toBe(true);
    const later = now + 2 * P;
    expect(ledger.storageStatus(keys.pub, later)!.lapsed).toBe(true);
    expect(files.map(f => commits.isCovered(keys.pub, f.cid, later))).toEqual([true, false, false]);
    // An account not held here: unknown coverage, never a reason to stop repair.
    expect(commits.isCovered('someone-else', 'big', later)).toBe(true);
    expect(FREE_TIER_BYTES).toBe(10 * GB_BYTES);
  });
});
