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
