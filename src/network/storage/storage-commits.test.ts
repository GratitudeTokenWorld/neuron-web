import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { useKeyValueStore } from '../kv';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { dayOf } from '../../engine/content/checker-draw';
import { dayFee } from '../../engine/content/escrow';
import { OTHERS_REFILL_DAYS, storageLockOf } from '../../engine/core/storage-lock';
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

vi.mock('../../engine/core/storage-lock', async real => { const m = await real<typeof import('../../engine/core/storage-lock')>(); return { ...m, storageLockOf: vi.fn(m.storageLockOf) }; });

const P = storageChargePeriodMs();
const memory = () => { const kept = new Map<string, string>(); return { get: (k: string) => kept.get(k) ?? null, set: (k: string, v: string) => { kept.set(k, v); } }; };
beforeEach(() => useKeyValueStore(memory()));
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
  return { ledger, keys, app, record, commits };
}

describe('StorageCommits', () => {
  it('commits the record once, then not again while it is unchanged', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { ledger, keys, commits } = await setup([{ cid: 'a', sizeBytes: 20 * GB_BYTES, timestamp: 1 }]);
    const first = await commits.commitIfChanged(keys.pub);
    expect(first.block?.type).toBe('storage-commit');
    expect(first.block?.storedBytes).toBe(20 * GB_BYTES);
    expect(first.block?.storage?.publishRoot).toBe(publishCommitment([{ cid: 'a', sizeBytes: 20 * GB_BYTES, timestamp: 1 }]).publishRoot);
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

describe('what others keep changes by itself: a file goes back to copies', () => {
  const DAY = STORAGE_EPOCH_MS, file = (cid: string, gb: number) => ({ cid, sizeBytes: gb * GB_BYTES, timestamp: 1 });
  /** One account on two devices, each with a memory of its own; the first wrote the last commit. */
  async function two(start: number) {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ledger, keys, app, record } = await setup([file('a', start)]), reach = { relays: true };
    const device = () => {
      const kept = memory(), commits = new StorageCommits({ ledger, localKeys: new Map([[keys.pub, app]]), filesOf: () => record, caughtUp: async () => reach.relays }, 1_000);
      return { commits, pass: async (n = 1) => { useKeyValueStore(kept); for (let i = 0; i < n; i++) { await commits.settle(keys.pub); await vi.advanceTimersByTimeAsync(1_500); } } };
    };
    const a = device(), b = device(), stated = () => latestCommit(ledger.getAccountChain(keys.pub))!.storedBytes! / GB_BYTES;
    await a.pass(0);
    await a.commits.commitIfChanged(keys.pub);
    return { ledger, keys, record, reach, a, b, stated, blocks: () => ledger.getAccountChain(keys.pub).length };
  }

  it('the device that wrote the last commit writes the next; the other only when that one has not for two weeks, each after days of its own', async () => {
    const w = await two(20), from = Date.now(), n = w.blocks();
    w.record[0] = file('a', 40);
    await w.b.pass(3);
    expect([w.blocks(), w.stated()]).toEqual([n, 20]);
    await w.a.pass();
    expect([w.blocks(), w.stated()]).toEqual([n + 1, 40]);
    await w.a.pass(3); await w.b.pass(3);
    expect(w.blocks()).toBe(n + 1);

    w.record[0] = file('a', 60);                                            // the first is gone for good
    const began = Date.now();
    while (w.stated() === 40 && Date.now() - from < 60 * DAY) { await w.b.pass(); vi.setSystemTime(Date.now() + DAY / 4); }
    expect(w.stated()).toBe(60);
    expect((Date.now() - began) / DAY).toBeGreaterThan(OTHERS_REFILL_DAYS);
    expect((Date.now() - began) / DAY).toBeLessThan(OTHERS_REFILL_DAYS + 6);
  });

  it('a commit that was refused, or lost with the app, is written later; without a relay nothing is', async () => {
    const w = await two(20), n = w.blocks(), make = vi.spyOn(w.ledger, 'createStorageCommit').mockResolvedValue({ error: 'not enough UNIT' } as never);
    w.record[0] = file('a', 40);
    await w.a.pass(5);
    expect(make).toHaveBeenCalledTimes(1);                                  // not every half minute
    make.mockRestore();
    w.reach.relays = false;
    vi.setSystemTime(Date.now() + DAY / 24);
    await w.a.pass(2);
    expect(w.blocks()).toBe(n);
    w.reach.relays = true;
    vi.setSystemTime(Date.now() + DAY / 24);
    await w.a.pass();
    expect(w.stated()).toBe(40);

    // A file published on the second device, which closes before its commit.
    w.record.push(file('b', 5));
    await w.b.pass(0);
    w.b.commits.schedule(w.keys.pub);
    w.b.commits.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(w.stated()).toBe(40);
    await w.b.pass();
    expect(w.stated()).toBe(45);
  });

  it('less is stated at once when it ends the fee, else when the lock is refilled; never with files missing, or by another device', async () => {
    const w = await two(40), n = w.blocks();
    w.record[0] = file('a', 20);
    await w.a.pass(2); await w.b.pass(2);
    expect(w.blocks()).toBe(n);
    w.record[0] = file('a', 9);
    await w.b.pass(2);
    expect(w.blocks()).toBe(n);
    const [only] = w.record.splice(0);
    await w.a.pass(2);
    expect(w.blocks()).toBe(n);                                             // a record that was not read is no deletion
    w.record.push(only!);
    await w.a.pass();
    expect([w.blocks(), w.stated()]).toEqual([n + 1, 9]);
  });

  it('with the lock about to be refilled the smaller sum goes first', async () => {
    const w = await two(40);
    const n = w.blocks(), low = vi.mocked(storageLockOf);
    w.record[0] = file('a', 20);
    const lock = (days: number) => ({ lock: { day: dayOf(Date.now()), bytes: 50 * GB_BYTES, locked: BigInt(days) * dayFee(50 * GB_BYTES) }, stored: 40 * GB_BYTES });
    low.mockImplementation(() => lock(60) as never);
    await w.a.pass(2);
    expect(w.blocks()).toBe(n);
    low.mockImplementation(() => lock(30) as never);
    await w.a.pass();
    expect(w.stated()).toBe(20);
    low.mockReset();
  });
});
