import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { signStorageMsg } from '../storage-signing';
import { receiptPayload, type ReadReceipt, type SignedReceipt } from '../../engine/content/read-receipts';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { settlementPeriodMs } from '../../engine/content/storage-settlement';
import { ReadEconomy, type EconomyDeps } from './economy';

/**
 * The read economy under attack: settlement starvation by throwaway reader
 * keys, cross-account spending, and receipts for providers that are not ours.
 */

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

interface Acct { keys: KeyPair; pub: string }
async function acct(): Promise<Acct> {
  const keys = await appKeyPair();
  return { keys, pub: engineAccountId(keys.priv) };
}

let A: Acct, B: Acct, outsider: Acct;
let honest: Acct[];
let throwaway: Acct[];
beforeAll(async () => {
  [A, B, outsider] = await Promise.all([acct(), acct(), acct()]);
  honest = await Promise.all(Array.from({ length: 6 }, acct));
  throwaway = await Promise.all(Array.from({ length: 256 }, acct));
}, 60_000);

const MiB = 1024 * 1024;
const receipt = (reader: Acct, provider: string, o: Partial<ReadReceipt> = {}): SignedReceipt => {
  const r: ReadReceipt = {
    reader: reader.pub, provider, counter: 1, bytesTotal: 30 * MiB, readsTotal: 1, lastLatencyMs: 10, ts: 1, ...o,
  };
  return { receipt: r, signature: signStorageMsg(receiptPayload(r), reader.keys) };
};

function economy(opts: {
  local?: Acct[];
  registered?: Acct[];
  cap?: number;
  createStorageSettle?: EconomyDeps['ledger']['createStorageSettle'];
} = {}): { e: ReadEconomy; settle: ReturnType<typeof vi.fn> } {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const local = opts.local ?? [A];
  const settle = vi.fn(opts.createStorageSettle ?? (async () => ({ block: { amount: 1n } })));
  const deps = {
    localKeys: new Map(local.map(a => [a.pub, a.keys])),
    ledger: {
      storageProviders: new Map((opts.registered ?? []).map(a => [a.pub, { pub: a.pub, capacityGB: 1, lastSettledPeriod: -1 }])),
      providerLedger: { settledFor: () => new Map(), liveness: { record: () => {} } },
      getAccountChain: () => [],
      createStorageSettle: settle,
    },
    store: { sendReadReceipt: async () => undefined },
    providerBySmokeAddr: () => undefined,
    pendingCapPerProvider: opts.cap,
  } as unknown as EconomyDeps;
  return { e: new ReadEconomy(deps), settle };
}

/** Pin the clock at the last slot of a period, so every account's settlement slot has come round. */
function atEndOfPeriod(): void {
  const periodMs = settlementPeriodMs(STORAGE_EPOCH_MS);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1_000 * periodMs + periodMs - 1);
}

describe('ReadEconomy — settlement starvation', () => {
  it('256 throwaway reader keys arriving first do not push an honest receipt out of settlement', () => {
    const { e } = economy();
    for (const t of throwaway) e.acceptReadReceipt(receipt(t, A.pub, { bytesTotal: 1 }));
    const real = receipt(honest[0]!, A.pub, { bytesTotal: 50 * MiB });
    e.acceptReadReceipt(real);
    const chosen = e.settlementReceipts(A.pub);
    expect(chosen).toHaveLength(256);
    // Ordered by credit, not arrival: the honest receipt leads.
    expect(chosen[0]).toBe(real);
  });

  it('zero-credit receipts are never offered for settlement', () => {
    const { e } = economy();
    for (const t of throwaway.slice(0, 10)) e.acceptReadReceipt(receipt(t, A.pub, { bytesTotal: 0 }));
    expect(e.pendingCount(A.pub)).toBe(10);
    expect(e.settlementReceipts(A.pub)).toEqual([]);
  });

  it('a full bucket admits a newcomer only by evicting a receipt worth less — fresh keys buy nothing', () => {
    const { e } = economy({ cap: 4 });
    for (const t of throwaway.slice(0, 4)) e.acceptReadReceipt(receipt(t, A.pub, { bytesTotal: 0 }));
    const real = receipt(honest[0]!, A.pub, { bytesTotal: 5 * MiB });
    e.acceptReadReceipt(real);
    expect(e.pendingCount(A.pub)).toBe(4);
    // Any number of further zero-value (or equal-value) keys is refused.
    for (const t of throwaway.slice(4, 40)) e.acceptReadReceipt(receipt(t, A.pub, { bytesTotal: 0 }));
    expect(e.pendingCount(A.pub)).toBe(4);
    expect(e.settlementReceipts(A.pub)).toEqual([real]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('receipts already pending for this provider'));
  });

  it('a reader already held supersedes its own entry even when the bucket is full', () => {
    const { e } = economy({ cap: 2 });
    e.acceptReadReceipt(receipt(throwaway[0]!, A.pub, { bytesTotal: 0 }));
    e.acceptReadReceipt(receipt(honest[0]!, A.pub, { bytesTotal: 1 * MiB }));
    const newer = receipt(honest[0]!, A.pub, { counter: 2, bytesTotal: 2 * MiB });
    e.acceptReadReceipt(newer);
    expect(e.pendingCount(A.pub)).toBe(2);
    expect(e.settlementReceipts(A.pub)).toEqual([newer]);
  });

  it('a forged receipt cannot evict anything from a full bucket', () => {
    const { e } = economy({ cap: 1 });
    const real = receipt(honest[0]!, A.pub, { bytesTotal: 1 * MiB });
    e.acceptReadReceipt(real);
    // Huge claim, but signed by someone other than the named reader.
    const forged = receipt(honest[1]!, A.pub, { bytesTotal: 900 * MiB });
    e.acceptReadReceipt({ ...forged, signature: receipt(outsider, A.pub, { reader: honest[1]!.pub, bytesTotal: 900 * MiB }).signature });
    expect(e.settlementReceipts(A.pub)).toEqual([real]);
  });
});

describe('ReadEconomy — receipts are held per local provider', () => {
  it('refuses a receipt naming a provider that is not an account on this node', () => {
    const { e } = economy({ local: [A] });
    const r = receipt(honest[0]!, outsider.pub);
    expect(e.acceptReadReceipt(r)).toBeUndefined();
    expect(e.settlementReceipts(outsider.pub)).toEqual([]);
    expect(e.settlementReceipts(A.pub)).toEqual([]);
    expect(e.pendingCount(outsider.pub)).toBe(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('is not an account on this node'));
  });

  it('settling provider A spends only A\'s receipts and leaves B\'s pending', async () => {
    // B is local but not registered, so only A is due this tick.
    const { e, settle } = economy({ local: [A, B], registered: [A] });
    const forA = honest.slice(0, 3).map(h => receipt(h, A.pub));
    const forB = honest.slice(3, 6).map(h => receipt(h, B.pub));
    for (const r of [...forA, ...forB]) e.acceptReadReceipt(r);

    atEndOfPeriod();
    await e.settleIfDue();

    expect(settle).toHaveBeenCalledTimes(1);
    const [pub, , envelopes] = settle.mock.calls[0]!;
    expect(pub).toBe(A.pub);
    expect(new Set(envelopes as SignedReceipt[])).toEqual(new Set(forA));   // none of B's
    expect(e.settlementReceipts(A.pub)).toEqual([]);
    expect(new Set(e.settlementReceipts(B.pub))).toEqual(new Set(forB));
  });

  it('a receipt arriving while the settle block is being made survives the settlement', async () => {
    let late: SignedReceipt | undefined;
    const { e } = economy({
      registered: [A],
      createStorageSettle: async () => {
        late = receipt(honest[0]!, A.pub, { counter: 2, bytesTotal: 40 * MiB });
        e.acceptReadReceipt(late);
        return { block: { amount: 1n } } as never;
      },
    });
    for (const h of honest.slice(0, 3)) e.acceptReadReceipt(receipt(h, A.pub));
    atEndOfPeriod();
    await e.settleIfDue();
    expect(e.settlementReceipts(A.pub)).toEqual([late]);
  });

  it('a refused settlement keeps every receipt', async () => {
    const { e } = economy({ registered: [A], createStorageSettle: async () => ({ error: 'nope' }) as never });
    for (const h of honest.slice(0, 3)) e.acceptReadReceipt(receipt(h, A.pub));
    atEndOfPeriod();
    await e.settleIfDue();
    expect(e.settlementReceipts(A.pub)).toHaveLength(3);
  });

  it('a settlement a server\'s gate refuses for now is not made, and keeps every receipt for the next tick', async () => {
    const { e, settle } = economy({ local: [A, B], registered: [A, B] });
    const asked: string[] = [];
    (e as unknown as { deps: EconomyDeps }).deps.ownWriteGate = () => ({
      run: async <T>(pub: string, write: () => Promise<T>) => { asked.push(pub); return pub === A.pub ? undefined : write(); },
      relayHeadIndex: async () => undefined,
    });
    for (const h of honest.slice(0, 3)) e.acceptReadReceipt(receipt(h, A.pub));
    for (const h of honest.slice(3, 6)) e.acceptReadReceipt(receipt(h, B.pub));
    atEndOfPeriod();
    await e.settleIfDue();
    expect(asked).toEqual([A.pub, B.pub]);       // A's refusal does not stop B's settlement
    expect(settle.mock.calls.map(c => c[0])).toEqual([B.pub]);
    expect(e.settlementReceipts(A.pub)).toHaveLength(3);
  });

  it('sweep drops the bucket of an account no longer on this node', () => {
    const { e } = economy({ local: [A] });
    e.acceptReadReceipt(receipt(honest[0]!, A.pub));
    expect(e.pendingCount(A.pub)).toBe(1);
    (e as unknown as { deps: EconomyDeps }).deps.localKeys.delete(A.pub);
    e.sweep(Date.now());
    expect(e.pendingCount(A.pub)).toBe(0);
  });
});

describe('ReadEconomy.creditServingPeer — attribution is per read', () => {
  it('two concurrent reads each credit the peer that served THAT read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const P1 = honest[0]!, P2 = honest[1]!;
    const sent: Array<{ peer: string; provider: string }> = [];
    const deps = {
      localKeys: new Map([[A.pub, A.keys]]),
      ledger: { providerLedger: { liveness: { record: () => {} } } },
      store: {
        sendReadReceipt: async (peer: string, env: SignedReceipt) => {
          sent.push({ peer, provider: env.receipt.provider });
          return undefined;
        },
      },
      providerBySmokeAddr: (addr: string) => (addr === 'addr-1' ? P1.pub : addr === 'addr-2' ? P2.pub : undefined),
    } as unknown as EconomyDeps;
    const e = new ReadEconomy(deps);
    await Promise.all([
      e.creditServingPeer('cid-1', 1000, 5, 'addr-1'),
      e.creditServingPeer('cid-2', 1000, 5, 'addr-2'),
    ]);
    expect(sent).toHaveLength(2);
    expect(sent).toContainEqual({ peer: 'addr-1', provider: P1.pub });
    expect(sent).toContainEqual({ peer: 'addr-2', provider: P2.pub });
  });

  it('a device its main revoked is credited nothing for a new read', async () => {
    const send = vi.fn(async () => undefined);
    const P1 = honest[0]!, revoked = honest[1]!;
    const e = new ReadEconomy({
      localKeys: new Map([[A.pub, A.keys]]),
      ledger: { providerLedger: { liveness: { record: () => {} } } },
      store: { sendReadReceipt: send },
      providerBySmokeAddr: (addr: string) => (addr === 'addr-1' ? P1.pub : revoked.pub),
      isCut: (pub: string) => pub === revoked.pub,
    } as unknown as EconomyDeps);
    await e.creditServingPeer('cid-1', 1000, 5, 'addr-1');
    await e.creditServingPeer('cid-2', 1000, 5, 'addr-2');
    expect(send.mock.calls.map(c => (c as unknown as [string, SignedReceipt])[1].receipt.provider)).toEqual([P1.pub]);
  });

  it('a local read (no server) credits nobody', async () => {
    const send = vi.fn();
    const e = new ReadEconomy({
      localKeys: new Map([[A.pub, A.keys]]),
      ledger: { providerLedger: { liveness: { record: () => {} } } },
      store: { sendReadReceipt: send },
      providerBySmokeAddr: () => honest[0]!.pub,
    } as unknown as EconomyDeps);
    await e.creditServingPeer('cid', 1000, 5, undefined);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('ReadEconomy.keepReceiptsIn — a server keeps receipts over a restart', () => {
  /** The program's key-value store, counting writes. */
  const memoryKv = () => {
    const m = new Map<string, string>();
    let writes = 0;
    return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => { writes++; m.set(k, v); }, writes: () => writes, m };
  };
  const KEY = 'storage_node_receipts_testnet';
  const stored = (kv: ReturnType<typeof memoryKv>) => JSON.parse(kv.get(KEY) ?? '[]') as SignedReceipt[];
  const flushTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  it('receipts accepted before a restart are read back, verified, and settle as before', () => {
    const kv = memoryKv();
    const { e } = economy();
    const keep = e.keepReceiptsIn(kv, KEY);
    const rs = honest.slice(0, 3).map(h => receipt(h, A.pub));
    for (const r of rs) e.acceptReadReceipt(r);
    keep.stop();
    const { e: after } = economy();
    after.keepReceiptsIn(kv, KEY);
    expect(after.pendingCount(A.pub)).toBe(3);
    expect(new Set(after.settlementReceipts(A.pub).map(r => r.signature))).toEqual(new Set(rs.map(r => r.signature)));
  });

  it('batched: many receipts within the flush interval are one write, and a flush with nothing new writes nothing', () => {
    flushTimers();
    const kv = memoryKv();
    const { e } = economy();
    const keep = e.keepReceiptsIn(kv, KEY, 60_000);
    for (const h of honest) e.acceptReadReceipt(receipt(h, A.pub));
    expect(kv.writes()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(kv.writes()).toBe(1);
    expect(stored(kv)).toHaveLength(honest.length);
    keep.flush();
    expect(kv.writes()).toBe(1);
  });

  it('read back re-verified: an altered receipt, one for a provider not on this node, and one already settled are dropped, and the copy is rewritten', () => {
    const kv = memoryKv();
    const good = receipt(honest[0]!, A.pub);
    const altered = { ...receipt(honest[1]!, A.pub) };
    altered.receipt = { ...altered.receipt, bytesTotal: altered.receipt.bytesTotal * 10 };
    const foreign = receipt(honest[2]!, outsider.pub);
    const settledAlready = receipt(honest[3]!, A.pub);
    kv.set(KEY, JSON.stringify([good, altered, foreign, settledAlready]));
    const { e } = economy();
    const baselines = new Map([[honest[3]!.pub, settledAlready.receipt.bytesTotal]]);
    (e as unknown as { deps: EconomyDeps }).deps.ledger.providerLedger.settledFor = () => baselines;
    e.keepReceiptsIn(kv, KEY);
    expect(e.settlementReceipts(A.pub).map(r => r.signature)).toEqual([good.signature]);
    expect(e.pendingCount(A.pub)).toBe(1);
    expect(stored(kv).map(r => r.signature)).toEqual([good.signature]);
  });

  it('what a settlement spent leaves the copy at the next write', async () => {
    const kv = memoryKv();
    const { e } = economy({ registered: [A] });
    const keep = e.keepReceiptsIn(kv, KEY);
    for (const h of honest.slice(0, 3)) e.acceptReadReceipt(receipt(h, A.pub));
    keep.flush();
    expect(stored(kv)).toHaveLength(3);
    atEndOfPeriod();
    await e.settleIfDue();
    keep.flush();
    expect(stored(kv)).toEqual([]);
  });

  it('what a sweep dropped leaves the copy at the next write', () => {
    const kv = memoryKv();
    const { e } = economy({ local: [A] });
    const keep = e.keepReceiptsIn(kv, KEY);
    e.acceptReadReceipt(receipt(honest[0]!, A.pub));
    keep.flush();
    (e as unknown as { deps: EconomyDeps }).deps.localKeys.delete(A.pub);
    e.sweep(Date.now());
    keep.flush();
    expect(stored(kv)).toEqual([]);
  });

  it('something unreadable under the key stops the caller instead of starting empty over it (S61)', () => {
    for (const bad of ['not json', '{"a":1}']) {
      const kv = memoryKv();
      kv.set(KEY, bad);
      expect(() => economy().e.keepReceiptsIn(kv, KEY)).toThrow(`the read receipts under ${KEY} are unreadable`);
      expect(kv.get(KEY)).toBe(bad);
    }
  });

  it('only the signed fields are written or read back: a reader cannot choose what fills the disk', () => {
    const kv = memoryKv();
    const { e } = economy();
    const keep = e.keepReceiptsIn(kv, KEY);
    const pad = 'x'.repeat(4_000);
    const r = receipt(honest[0]!, A.pub);
    e.acceptReadReceipt({ ...r, pad, receipt: { ...r.receipt, pad } });
    keep.flush();
    expect(kv.get(KEY)).not.toContain(pad);
    expect(stored(kv).map(x => x.signature)).toEqual([r.signature]);
    // A copy written with padding (a hand edit, an older build) comes back without it.
    const old = memoryKv();
    old.set(KEY, JSON.stringify([{ ...r, pad, receipt: { ...r.receipt, pad } }]));
    const { e: after } = economy();
    after.keepReceiptsIn(old, KEY);
    expect(JSON.stringify(after.settlementReceipts(A.pub))).not.toContain(pad);
    expect(after.pendingCount(A.pub)).toBe(1);
  });

  it('a set kept changing every minute is written no more than the day\'s budget allows', () => {
    flushTimers();
    const kv = memoryKv();
    const { e } = economy();
    const bytesPerDay = 1024 * 1024;
    e.keepReceiptsIn(kv, KEY, 60_000, bytesPerDay);
    for (const h of honest) e.acceptReadReceipt(receipt(h, A.pub));
    vi.advanceTimersByTime(60_000);
    expect(kv.writes()).toBe(1);
    const restMs = kv.get(KEY)!.length * 86_400_000 / bytesPerDay;
    expect(restMs).toBeGreaterThan(3 * 60_000);
    const minutes = 30;
    for (let i = 0; i < minutes; i++) {
      e.acceptReadReceipt(receipt(honest[0]!, A.pub, { counter: i + 2, bytesTotal: 30 * MiB + i + 1 }));
      vi.advanceTimersByTime(60_000);
    }
    expect(kv.writes() - 1).toBeLessThanOrEqual(Math.ceil(minutes * 60_000 / restMs));
    expect(kv.writes()).toBeGreaterThan(1);
    expect(stored(kv).find(x => x.receipt.reader === honest[0]!.pub)!.receipt.counter).toBeGreaterThan(1);
  });

  it('without keepReceiptsIn (the browser) a receipt sets no timer and is written nowhere', () => {
    flushTimers();
    const { e } = economy();
    e.acceptReadReceipt(receipt(honest[0]!, A.pub));
    expect(vi.getTimerCount()).toBe(0);
    expect(e.pendingCount(A.pub)).toBe(1);
  });
});
