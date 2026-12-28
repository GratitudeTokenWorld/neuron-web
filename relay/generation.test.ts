import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import {
  getGeneration, getOperators, handleResetMessage, performNetworkWipe, recordOperator,
} from './generation.js';
import { OPERATOR_COUNT } from './config.js';
import { faceDB, setFaceDB } from './face.js';
import { FACE_USE_TTL_MS, pendingFaceUses, releaseStaleFaceUses } from './face-slots.js';
import { usernameRegistry } from './usernames.js';
import { accountStore } from './accounts.js';
import { fileStore } from './files.js';
import { holderListStore } from './holder-lists.js';
import { keyBlobStore } from './keyblobs.js';
import { recoveryShareStore } from './recovery.js';
import { engineBlockStore } from './engine-blocks.js';
import { FACE_MODEL } from '../src/core/face/sface.js';

function seedEverything() {
  accountStore.set('testnet:a', { pub: 'a' });
  fileStore.set('testnet:c:a', { cid: 'c', sizeBytes: 1, timestamp: 1, uploaderPub: 'a', signature: 's', network: 'testnet' });
  holderListStore.set('testnet:c:a', { network: 'testnet', list: { cid: 'c', owner: 'a', timestamp: 1, holders: ['h'], standIns: [], parts: '', signature: 's' } });
  keyBlobStore.set('testnet:a', { pub: 'a', network: 'testnet' });
  recoveryShareStore.set('testnet:a', { accountId: 'a', nid: 'n', network: 'testnet', shareHex: '00', ts: 1, fails: 0, lockedUntil: 0 });
  engineBlockStore.set('h', { hash: 'h', accountId: 'a', index: 0, shard: 0, network: 'testnet', block: new Uint8Array(0) });
  usernameRegistry.set('alice', { accountId: 'a', nid: 'n' });
  pendingFaceUses.set('a', { nid: 'n', username: 'alice', at: 0, network: 'testnet' });
  setFaceDB([{ model: FACE_MODEL, descriptor: new Array(128).fill(0.1), count: 2, network: 'testnet', nid: 'n' }]);
}

describe('performNetworkWipe', () => {
  it('clears every account-derived store, testnet faces included', () => {
    seedEverything();
    recordOperator('op-1');
    performNetworkWipe(getGeneration() + 5, 'test');
    for (const store of [accountStore, fileStore, holderListStore, keyBlobStore, recoveryShareStore, engineBlockStore, usernameRegistry, pendingFaceUses]) {
      expect(store.size).toBe(0);
    }
    expect(faceDB()).toEqual([]);
    expect(getOperators()).toEqual([]);
  });

  it('adopts the new generation', () => {
    const g = getGeneration() + 3;
    performNetworkWipe(g, 'test');
    expect(getGeneration()).toBe(g);
  });
});

describe('recordOperator', () => {
  beforeEach(() => { performNetworkWipe(getGeneration() + 1, 'test'); });

  it('elects the first OPERATOR_COUNT distinct accounts, in order, and no more', () => {
    for (let i = 0; i < OPERATOR_COUNT + 2; i++) { recordOperator(`acct-${i}`); recordOperator(`acct-${i}`); }
    expect(getOperators()).toEqual(Array.from({ length: OPERATOR_COUNT }, (_, i) => `acct-${i}`));
  });
});

describe('handleResetMessage — wipe ONLY on an operator-signed testnet reset', () => {
  const op = generateKeyPair();
  beforeEach(() => {
    performNetworkWipe(getGeneration() + 1, 'test');
    recordOperator(op.pub);
  });
  const reset = (signer: { priv: string }, operatorPub: string, generation: number, resetAt = 42) =>
    ({ operatorPub, generation, resetAt, signature: sign(`reset:${generation}:${resetAt}`, signer.priv) });

  it('wipes on a valid operator signature', () => {
    seedEverything();
    const g = getGeneration() + 1;
    handleResetMessage('testnet', reset(op, op.pub, g));
    expect(getGeneration()).toBe(g);
    expect(accountStore.size).toBe(0);
  });

  it('ignores a non-operator, a forged signature, a tampered generation, mainnet, and a missing resetAt', () => {
    seedEverything();
    const g0 = getGeneration();
    const stranger = generateKeyPair();
    handleResetMessage('testnet', reset(stranger, stranger.pub, g0 + 1));          // signs as itself
    handleResetMessage('testnet', reset(stranger, op.pub, g0 + 1));                // claims to be the operator
    handleResetMessage('testnet', { ...reset(op, op.pub, g0 + 1), generation: g0 + 9 }); // replayed with a new generation
    handleResetMessage('mainnet', reset(op, op.pub, g0 + 1));                      // reset is testnet-only
    handleResetMessage('testnet', { ...reset(op, op.pub, g0 + 1), resetAt: '42' });
    expect(getGeneration()).toBe(g0);
    expect(accountStore.size).toBe(1);
  });
});

describe('releaseStaleFaceUses — an abandoned attempt gives back its name, never its slot (F1, D0)', () => {
  beforeEach(() => { performNetworkWipe(getGeneration() + 1, 'test'); });

  it('after the TTL, gives back the name — but only a name THIS attempt still holds — and keeps every slot', () => {
    setFaceDB([
      { model: FACE_MODEL, descriptor: new Array(128).fill(0), count: 2, network: 'testnet', nid: 'n1' },
      { model: FACE_MODEL, descriptor: new Array(128).fill(0), count: 1, network: 'testnet', nid: 'n2' },
    ]);
    pendingFaceUses.set('acct-1', { nid: 'n1', username: 'alice', at: 0, network: 'testnet' });
    pendingFaceUses.set('acct-2', { nid: 'n2', username: 'bob', at: 0, network: 'testnet' });
    pendingFaceUses.set('acct-3', { nid: 'n2', username: '', at: FACE_USE_TTL_MS, network: 'testnet' }); // still fresh
    usernameRegistry.set('alice', { accountId: 'acct-1', nid: 'n1' });
    usernameRegistry.set('bob', { accountId: 'acct-other', nid: 'n2' });   // re-claimed by another account since

    releaseStaleFaceUses(FACE_USE_TTL_MS);

    expect([...pendingFaceUses.keys()]).toEqual(['acct-3']);
    expect(faceDB().map(e => e.count)).toEqual([2, 1]);
    expect(usernameRegistry.has('alice')).toBe(false);
    expect(usernameRegistry.get('bob')).toEqual({ accountId: 'acct-other', nid: 'n2' });
  });

  it('a testnet wipe keeps the humans of another network (descriptor + nid), slots zeroed', () => {
    const face = { model: FACE_MODEL, descriptor: new Array(128).fill(0), count: 1, nid: 'n1', bound: { k: 0 } };
    setFaceDB([{ ...face, network: 'testnet' }, { ...face, network: 'mainnet' }]);
    performNetworkWipe(getGeneration() + 1, 'test');
    expect(faceDB()).toHaveLength(1);
    expect(faceDB()[0]).toMatchObject({ network: 'mainnet', count: 0, bound: {}, nid: 'n1' });
  });
});
