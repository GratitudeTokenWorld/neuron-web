import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { generateKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { answerProviderProof, MAX_PROVEN, ProvenProviders, PROOF_RETRY_MS, PROOF_TTL_MS } from './provider-proof';

let honest: { pub: string; keys: KeyPair };
let impostor: { pub: string; keys: KeyPair };
beforeAll(async () => {
  const mk = async () => { const keys = await generateKeyPair(); return { keys, pub: engineAccountId(keys.priv) }; };
  honest = await mk(); impostor = await mk();
});
afterEach(() => vi.restoreAllMocks());

const answerOf = (who: { pub: string; keys: KeyPair }, addr: string) =>
  (nonce: string) => answerProviderProof(nonce, addr, new Map([[who.pub, who.keys]]), () => true);

function reader(ask: (addr: string, nonce: string) => Promise<unknown>, isProvider = (_: string) => true) {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  let t = 1_000;
  const spy = vi.fn(ask);
  return { proven: new ProvenProviders({ ask: spy, isProvider, isClaimed: a => a !== 'cache-peer', now: () => t }), spy, tick: (ms: number) => { t += ms; } };
}

describe('provider proof (S35)', () => {
  it('the device at the address proves its own account, and is asked once a day', async () => {
    const { proven, spy, tick } = reader(async (_a, n) => answerOf(honest, 'h')(n));
    expect(await Promise.all([proven.at('h'), proven.at('h')])).toEqual([honest.pub, honest.pub]);
    expect(await proven.at('h')).toBe(honest.pub);
    expect(spy).toHaveBeenCalledTimes(1);
    tick(PROOF_TTL_MS);
    await proven.at('h');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('an impostor cannot pass on the honest provider\'s answer: the address is in the signed bytes', async () => {
    const { proven } = reader(async (_a, n) => answerOf(honest, 'h')(n));
    expect(await proven.at('impostor-addr')).toBeUndefined();
  });

  it('naming someone else\'s account, or replaying an old answer, proves nothing', async () => {
    const stolen = reader(async (_a, n) => answerOf(impostor, 'h')(n)!.map(p => ({ ...p, pub: honest.pub })));
    expect(await stolen.proven.at('h')).toBeUndefined();
    const old = answerOf(honest, 'h')('0'.repeat(32));
    expect(await reader(async () => old).proven.at('h')).toBeUndefined();
  });

  it('an account that is not a registered provider is never credited, even with a valid proof', async () => {
    expect(await reader(async (_a, n) => answerOf(honest, 'h')(n), () => false).proven.at('h')).toBeUndefined();
  });

  it('no answer, or garbage, credits nobody and is asked again only after a minute', async () => {
    for (const bad of [undefined, 'x', [null], [{}], { pub: 1 }]) {
      const { proven, spy, tick } = reader(async () => bad);
      expect(await proven.at('h')).toBeUndefined();
      await proven.at('h');
      expect(spy).toHaveBeenCalledTimes(1);
      tick(PROOF_RETRY_MS);
      await proven.at('h');
      expect(spy).toHaveBeenCalledTimes(2);
    }
    expect(await reader(async () => { throw new Error('gone'); }).proven.at('h')).toBeUndefined();
  });

  it('a peer no provider names is a reader\'s cache: it is not asked', async () => {
    const { proven, spy } = reader(async () => undefined);
    expect(await proven.at('cache-peer')).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it('remembers a bounded number of addresses', async () => {
    const { proven } = reader(async () => undefined);
    for (let i = 0; i < MAX_PROVEN + 5; i++) await proven.at(`a${i}`);
    expect(proven.size()).toBe(MAX_PROVEN);
  });

  it('a device signs only a well-formed nonce, and only for its provider accounts', () => {
    const keys = new Map([[honest.pub, honest.keys], [impostor.pub, impostor.keys]]);
    expect(answerProviderProof('storage-receipt|x', 'h', keys, () => true)).toBeUndefined();
    expect(answerProviderProof('0'.repeat(32), undefined, keys, () => true)).toBeUndefined();
    expect(answerProviderProof('0'.repeat(32), 'h', keys, p => p === honest.pub)!.map(p => p.pub)).toEqual([honest.pub]);
  });
});
