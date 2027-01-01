import { describe, expect, it } from 'vitest';
import { merkleProof, merkleRoot } from './accumulator.js';
import { createAttestation, PERSONHOOD_JUDGED, PERSONHOOD_JUDGED_VERSION, PERSONHOOD_SPOTCHECK, PERSONHOOD_SPOTCHECK_VERSION } from './attestation.js';
import type { BlockContent } from './block.js';
import { bytesToHex, hash, utf8ToBytes } from './hash.js';
import { generateKeyPair } from './keys.js';
import { countFromHeads, headValid, inLog, judgeOf, LogTree, signHead } from './open-log.js';
import { testIdentityPolicy } from './test-identity.js';

const leaf = (i: number) => hash(utf8ToBytes(`open-${i}`));

describe('the log of judged opens', () => {
  it('has the roots and paths of the reference tree, at every size and for every earlier size', () => {
    const t = new LogTree(), all: Uint8Array[] = [];
    expect(t.root()).toEqual(merkleRoot([]));
    for (let n = 1; n <= 70; n++) {
      expect(t.append(leaf(n - 1))).toBe(n - 1);
      all.push(leaf(n - 1));
      expect(bytesToHex(t.root())).toBe(bytesToHex(merkleRoot(all)));
    }
    for (const size of [1, 2, 3, 7, 8, 33, 64, 69]) {
      const then = all.slice(0, size);
      expect(bytesToHex(t.root(size))).toBe(bytesToHex(merkleRoot(then)));
      for (let i = 0; i < size; i++) expect(t.prove(i, size).map(bytesToHex)).toEqual(merkleProof(then, i).map(bytesToHex));
    }
    for (const bad of [() => t.root(71), () => t.root(-1), () => t.prove(70), () => t.prove(5, 5), () => t.prove(0, 71), () => t.prove(0.5)]) expect(bad).toThrow(RangeError);
  });

  it('a head that is not of the shape it signs is no head, and nothing throws', () => {
    const key = generateKeyPair(), t = new LogTree(), trusted = new Set([key.pub]);
    t.append(leaf(0)); t.append(leaf(1));
    const h = signHead('testnet', 5, 2, t.root(), key);
    expect([headValid(h, 'testnet', trusted), inLog(h, leaf(1), 1, t.prove(1)), countFromHeads([h], 'testnet', trusted, 5)]).toEqual([true, true, 2]);
    for (const bad of [null, {}, { ...h, size: 3 }, { ...h, size: -1 }, { ...h, size: '2' }, { ...h, period: 6 }, { ...h, root: 'x' }, { ...h, root: undefined }, { ...h, sig: 'zz' }, { ...h, sig: undefined }, { ...h, network: 'mainnet' }]) expect(headValid(bad as never, 'testnet', trusted)).toBe(false);
    expect(headValid(h, 'testnet', new Set())).toBe(false);
  });

  it('an open with two judges stands in one log, the same for everybody; a judge nobody trusts has none', () => {
    const [a, b, c] = [generateKeyPair(), generateKeyPair(), generateKeyPair()].sort((x, y) => (x.pub < y.pub ? -1 : 1)), stranger = generateKeyPair(), policy = testIdentityPolicy('testnet', [a!, b!, c!]);
    const by = (k: typeof a, judged: boolean) => createAttestation({ network: 'testnet', accountId: a!.pub }, { type: judged ? PERSONHOOD_JUDGED : PERSONHOOD_SPOTCHECK, typeVersion: judged ? PERSONHOOD_JUDGED_VERSION : PERSONHOOD_SPOTCHECK_VERSION, claimHash: 'aa'.repeat(32), issuedAt: 1_000, expiresAt: 2_000 }, k!);
    const open = (...attestations: Array<ReturnType<typeof by>>) => ({ type: 'open', accountId: a!.pub, identityCommitment: 'aa'.repeat(32), timestamp: 1_500, attestations }) as unknown as BlockContent;
    expect(judgeOf(open(by(c, true), by(b, true), by(a, false)), policy)).toBe(b!.pub);
    expect(judgeOf(open(by(b, true), by(a, false), by(c, true)), policy)).toBe(b!.pub);
    expect(judgeOf(open(by(stranger, true), by(a, false)), policy)).toBeUndefined();
    expect(judgeOf({ ...open(by(b, true)), timestamp: 3_000 }, policy)).toBeUndefined();
    expect(judgeOf({ ...open(by(b, true)), type: 'send' } as BlockContent, policy)).toBeUndefined();
  });
});
