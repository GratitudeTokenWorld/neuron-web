import { beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { SHELF_ROOTS, shelfPayload, type ShelfQuestion } from '../smoke/shelf';
import { signStorageMsg } from '../storage-signing';
import { mayAskShelf, SHELF_CLOCK_MS } from './shelf-gate';

let alice: KeyPair, pub: string, mallory: KeyPair;
beforeAll(async () => { alice = await generateKeyPair(); pub = engineAccountId(alice.priv); mallory = await generateKeyPair(); });

const ask = (o: Partial<ShelfQuestion> = {}, keys = alice): ShelfQuestion => {
  const q = { owner: pub, to: 'me', ts: 1_000_000_000, nonce: 'ab'.repeat(16), blocks: ['f1', 'p1'], ...o };
  return { ...q, sig: signStorageMsg(shelfPayload(q), keys) };
};
const here = (owner = pub, address: string | undefined = 'me') => ({
  address, now: 1_000_000_000,
  claims: async (cid: string) => cid === 'f1' ? { claims: [{ uploaderPub: owner, publishedAt: 1 }] } : null,
});

describe('who gets a shelf answered', () => {
  it('the owner of a file here, for this address, now', async () => {
    expect(await mayAskShelf(ask(), here())).toBe('key');
    expect(await mayAskShelf(ask(), { ...here(), claims: async () => ({ claims: [{ uploaderPub: pub, publishedAt: 1, attested: true }] }) })).toBe('human');
  });

  it('nobody else', async () => {
    expect(await mayAskShelf(ask({}, mallory), here())).toBeUndefined();                      // signed by another key
    expect(await mayAskShelf({ ...ask(), blocks: ['f1', 'p2'] }, here())).toBeUndefined();    // not what was signed
    expect(await mayAskShelf(ask(), here('someone-else'))).toBeUndefined();                   // no file of theirs here
    expect(await mayAskShelf(ask({ to: 'another' }), here())).toBeUndefined();                // passed on by the holder it was meant for
    expect(await mayAskShelf(ask(), { ...here(), address: undefined })).toBeUndefined();
    for (const off of [-1, 1]) expect(await mayAskShelf(ask({ ts: 1_000_000_000 + off * (SHELF_CLOCK_MS + 1) }), here())).toBeUndefined();
  });

  it('looks up only the first few names, and a store that fails is no yes', async () => {
    expect(await mayAskShelf(ask({ blocks: [...Array(SHELF_ROOTS).fill('x'), 'f1'] }), here())).toBeUndefined();
    expect(await mayAskShelf(ask(), { ...here(), claims: async () => { throw new Error('disk'); } })).toBeUndefined();
  });
});
