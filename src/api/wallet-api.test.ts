/** Accounts from start to end as a wallet app uses them: real keys, seals and ledger; the camera, the relays' judgement and the device's own store are stand-ins. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  shares: new Map<string, string>(), failures: 0,
  tickets: { eph: {}, baseOf: new Map([['r1', 'https://one'], ['r2', 'https://two']]) } as object,
  stored: 2, secret: null as Uint8Array | null, combined: true,
}));
vi.mock('../core/pin-crypto', async original => ({
  ...(await original<typeof import('../core/pin-crypto')>()),
  checkPinLockout: async () => ({ locked: false, remainingMs: 0 }),
  recordPinFailure: async () => ({ failedAttempts: ++fake.failures, lockedUntil: 0 }), recordPinSuccess: async () => {},
  cacheRecoveryShare: async (pub: string, hex: string) => { fake.shares.set(pub, hex); },
  getCachedRecoveryShare: async (pub: string) => { const h = fake.shares.get(pub); return h ? Uint8Array.from(h.match(/../g)!, x => parseInt(x, 16)) : null; },
}));
vi.mock('../network/judge-client', () => ({ requestTickets: async () => fake.tickets, requestRecoveryTickets: async () => fake.tickets }));
vi.mock('../network/recovery-share', () => ({
  storeRecoveryShare: async (_b: unknown, _p: string, _n: string, secret: Uint8Array) => { fake.secret = secret; return { stored: fake.stored, mode: 'shamir' }; },
  refreshShareRedundancy: async () => ({ refreshed: false, custodians: 2, reason: '' }),
  combineReleasedShares: async () => fake.combined ? { ok: true, secret: fake.secret } : { ok: false, reason: 'one missing' },
}));
vi.mock('../network/node', () => ({ NeuronNode: class {} }));
vi.mock('../app/attesters', () => ({ attesterHttpBases: () => ['https://one', 'https://two'] }));

import { attestAt } from '../engine/core/test-identity.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { resetAttemptMemory } from '../app/signup-attempt.js';
import { memoryStore, testNode, testRelays } from '../app/test-device.js';
import { cancelled, type CameraRun, type Person } from '../app/person.js';
import type { NeuronChainAPI } from './neuronchain-api.js';
import { WalletAPI } from './wallet-api.js';

vi.mock('./neuronchain-api', () => ({ NeuronChainAPI: class { network = 'testnet'; } as unknown as typeof NeuronChainAPI }));

const faceOf = (seed: number) => { const v = Array.from({ length: 128 }, (_, i) => Math.sin(seed * 97 + i * (seed + 3))), n = Math.hypot(...v); return v.map(x => x / n); };
const mapOf = (seed: number) => ({ canonical: faceOf(seed), quantized: [], hash: `hash-${seed}`, samples: 5, createdAt: 0 });

let accountOf: () => string;
/** A person with a face and the PINs they will type, in order. */
function person(face: number, pins: (string | null)[], over: Partial<CameraRun> = {}) {
  const seen = { cameras: 0, closed: 0 };
  const run: CameraRun = {
    unlessClosed: p => p,
    judged: async () => { const pub = accountOf(), nullifier = `human-${face}`; return { faceMap: mapOf(face), nullifier, attestations: attestAt(pub, deriveCommitment(nullifier, pub)) }; },
    recovery: async () => ({ faceMap: mapOf(face), shares: [] }), rebind: async () => ({ faceMap: mapOf(face) }), local: async () => ({ faceMap: mapOf(face) }),
    close: () => { seen.closed++; }, ...over,
  };
  const next = () => pins.shift() ?? null;
  const p: Person = {
    camera: async () => { seen.cameras++; return run; }, newPin: async () => next(), progress: () => {},
    pin: async check => { for (let pin = next(); pin; pin = next()) if (await check(pin) === 'ok') return pin; return null; },
  };
  return Object.assign(p, { seen });
}

function device(relays = testRelays()) {
  const node = testNode(relays), store = memoryStore(), log: string[] = [];
  return Object.assign(new WalletAPI(node, { store, log: t => { log.push(t); } }), { node, store, log });
}

beforeEach(async () => {
  Object.assign(fake, { failures: 0, stored: 2, combined: true, tickets: { eph: {}, baseOf: new Map([['r1', 'https://one'], ['r2', 'https://two']]) } });
  fake.shares.clear();
  resetAttemptMemory();
  // The relays attest the key of the attempt; read it from where the attempt keeps it.
  const { beginAttempt } = await import('../app/signup-attempt.js'), { engineAccountId } = await import('../ledger/key-bridge.js');
  let pub = '';
  accountOf = () => pub;
  const orig = beginAttempt;
  current = async store => { pub = engineAccountId((await orig('testnet', () => false, store)).keys.priv); };
});
let current: (store: ReturnType<typeof memoryStore>) => Promise<void>;

async function signedUp(relays = testRelays()) {
  const d = device(relays);
  await current(d.store);
  const me = await d.signUp('Ana', person(1, ['4821']));
  return { d, me, relays };
}

describe('signing up', () => {
  it('gives an open account, kept here and at the relays; nobody who lists it sees a key', async () => {
    const { d, me, relays } = await signedUp();
    expect(me.username).toBe('ana');
    expect(d.listAccounts()).toEqual([{ pub: me.pub, username: 'ana', createdAt: expect.any(Number), isDevice: false }]);
    expect(d.node.ledger.getAccountHead(me.pub)?.type).toBe('open');
    expect(relays.records.get(me.pub)?.linkedAnchor).toBe(relays.blobs.get(me.pub)?.linkedAnchor);
    const priv = (d.node.localKeys.get(me.pub) as { priv: string }).priv;
    for (const text of [JSON.stringify([...relays.blobs, ...relays.records]), d.log.join('\n'), JSON.stringify(d.listAccounts())]) expect(text).not.toContain(priv.slice(0, 24));
    expect(await d.pinState(me.pub)).toEqual({ is: 'open' });
  });

  it('gives up without an account when the PIN is, and a second try needs no second face check', async () => {
    const d = device();
    await current(d.store);
    const p = person(1, [null, '4821']);
    await expect(d.signUp('ana', p)).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(d.listAccounts()).toEqual([]);
    expect((await d.signUp('ana', p)).pub).toBe(accountOf());
    expect(p.seen.cameras).toBe(1);
  });

  it('does not make an account nobody could recover', async () => {
    const d = device();
    await current(d.store);
    fake.stored = 1;
    await expect(d.signUp('ana', person(1, ['4821']))).rejects.toMatchObject({ code: 'NOT_ENOUGH_RELAYS' });
    expect(d.listAccounts()).toEqual([]);
    expect(d.node.kept.blobs.size).toBe(0);
  });

  it('leaves nothing behind when the account cannot be kept on this device', async () => {
    const d = device();
    await current(d.store);
    const set = d.store.setItem;
    d.store.setItem = (k, v) => { if (k === 'neuronchain_wallet') throw new Error('disk full'); set(k, v); };
    await expect(d.signUp('ana', person(1, ['4821']))).rejects.toThrow('disk full');
    expect(d.listAccounts()).toEqual([]);
    expect(d.node.localKeys.size).toBe(0);
    expect(d.node.ledger.getAccountHead(accountOf())).toBeNull();
    expect(d.node.fake.submitBlock).not.toHaveBeenCalled();
  });

  it('a name that is taken or not one is refused before the camera', async () => {
    const { d } = await signedUp(), p = person(2, []);
    await expect(d.signUp('ana', p)).rejects.toMatchObject({ code: 'NAME_TAKEN' });
    await expect(d.signUp('a b', p)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(p.seen.cameras).toBe(0);
  });

  it('a camera closed or a check failed ends it, with the camera off', async () => {
    const d = device();
    await current(d.store);
    const shut = person(1, [], { judged: async () => { throw cancelled(); } });
    await expect(d.signUp('ana', shut)).rejects.toMatchObject({ code: 'USER_REJECTED' });
    const failed = person(1, [], { judged: async () => ({ failure: { kind: 'static' } }) });
    await expect(d.signUp('ana', failed)).rejects.toMatchObject({ code: 'FACE_CHECK_FAILED', failure: { kind: 'static' } });
    expect([shut.seen.closed, failed.seen.closed]).toEqual([1, 1]);
  });
});

describe('an account back on a new device', () => {
  it('with face and PIN; a wrong PIN is told before the camera opens', async () => {
    const { me, relays } = await signedUp(), d = device(relays), p = person(1, ['0000', '4821']);
    fake.shares.clear();
    expect(await d.recover('ana', p)).toBe(me.pub);
    expect(fake.failures).toBe(1);
    expect(p.seen.cameras).toBe(1);
    expect(d.listAccounts().map(a => a.username)).toEqual(['ana']);
    expect(await d.pinState(me.pub)).toEqual({ is: 'open' });
  });

  it('without the relays\' whole share nothing opens', async () => {
    const { relays } = await signedUp(), d = device(relays);
    fake.shares.clear(); fake.combined = false;
    await expect(d.recover('ana', person(1, ['4821']))).rejects.toMatchObject({ code: 'NOT_ENOUGH_RELAYS' });
    expect(d.listAccounts()).toEqual([]);
  });

  it('with the share still on the device it is this device that compares, and another face stays out', async () => {
    const { relays } = await signedUp(), d = device(relays);
    await expect(d.recover('ana', person(2, ['4821']))).rejects.toMatchObject({ code: 'FACE_CHECK_FAILED' });
    expect(d.listAccounts()).toEqual([]);
  });

  it('sealed keys that are not the ones of the account\'s record are refused, before a PIN is typed into them', async () => {
    const { me, relays } = await signedUp(), d = device(relays), p = person(1, ['4821']);
    relays.blobs.set(me.pub, { ...relays.blobs.get(me.pub)!, faceMapHash: 'other' });
    await expect(d.recover('ana', p)).rejects.toMatchObject({ code: 'NOT_PERMITTED' });
    expect(p.seen.cameras).toBe(0);
  });

  it('by its backup key, which must be of that name', async () => {
    const { me, relays } = await signedUp(), d = device(relays);
    await expect(d.importBackupKey('ana', 'nonsense')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(d.importBackupKey('bea', me.backupKey)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await d.importBackupKey('ana', me.backupKey)).toBe(me.pub);
    expect(await d.pinState(me.pub)).toEqual({ is: 'needed' });
  });
});

describe('what needs the PIN', () => {
  it('asks for it, whichever app calls', async () => {
    const { d, me } = await signedUp(), p = person(1, ['1111']);
    d.lock();
    const calls = [() => d.exportBackupKey(me.pub), () => d.changePin(me.pub, p), () => d.changeFace(me.pub, p), () => d.addDevice(me.pub, 'home'), () => d.approveServer(me.pub, 'x'), () => d.revokeDevice(me.pub, 'x')];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ code: 'PIN_REQUIRED' });
    expect(p.seen.cameras).toBe(0);
    await d.unlock(me.pub, '4821');
    expect(await d.exportBackupKey(me.pub)).toBe(me.backupKey);
  });

  it('a new PIN: the old one no longer opens the account, here or on a new device', async () => {
    const { d, me, relays } = await signedUp();
    await d.changePin(me.pub, person(1, ['2222']));
    d.lock();
    await expect(d.unlock(me.pub, '4821')).rejects.toMatchObject({ code: 'WRONG_PIN' });
    await d.unlock(me.pub, '2222');
    expect(relays.records.get(me.pub)?.linkedAnchor).toBe(relays.blobs.get(me.pub)?.linkedAnchor);
    await expect(device(relays).recover('ana', person(1, ['4821']))).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(await device(relays).recover('ana', person(1, ['2222']))).toBe(me.pub);
  });

  it('a new face: the old one no longer opens it with this device\'s share', async () => {
    const { d, me, relays } = await signedUp();
    await d.changeFace(me.pub, person(3, []));
    await expect(device(relays).recover('ana', person(1, ['4821']))).rejects.toMatchObject({ code: 'FACE_CHECK_FAILED' });
    expect(await device(relays).recover('ana', person(3, ['4821']))).toBe(me.pub);
  });

  it('a face the relays did not accept changes nothing', async () => {
    const { d, me, relays } = await signedUp(), before = relays.blobs.get(me.pub);
    await expect(d.changeFace(me.pub, person(3, [], { rebind: async () => ({ failure: { kind: 'identity' } }) }))).rejects.toMatchObject({ code: 'FACE_CHECK_FAILED' });
    expect(relays.blobs.get(me.pub)).toBe(before);
  });

  it('a device without the account\'s share cannot change either, and asks no relay for it', async () => {
    const { d, me } = await signedUp(), p = person(1, ['2222']);
    fake.shares.clear();
    await expect(d.changePin(me.pub, p)).rejects.toMatchObject({ code: 'NOT_PERMITTED' });
    await expect(d.changeFace(me.pub, p)).rejects.toMatchObject({ code: 'NOT_PERMITTED' });
    expect(p.seen.cameras).toBe(0);
  });
});

describe('devices', () => {
  it('a device is an account of its own under the person\'s, and has none itself', async () => {
    const { d, me } = await signedUp();
    await expect(d.addDevice(me.pub, 'Home PC')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const home = await d.addDevice(me.pub, 'home');
    expect(home.username).toBe('home.ana');
    expect(d.listAccounts().find(a => a.pub === home.pub)).toMatchObject({ username: 'home.ana', isDevice: true });
    expect(d.node.ledger.subAccountsOf(me.pub).map(s => s.label)).toEqual(['home']);
    await d.unlock(home.pub, '4821');
    await expect(d.addDevice(home.pub, 'x')).rejects.toMatchObject({ code: 'NOT_PERMITTED' });
    expect(await d.revokeDevice(me.pub, home.pub)).toEqual({ cutAt: 3 });
  });

  it('a request that is not one, is said to be', () => {
    expect(() => device().readServerRequest('hello')).toThrow(/not a server request/);
  });
});

describe('leaving', () => {
  it('an account taken off the device is gone after a restart', async () => {
    const { d, me } = await signedUp();
    await d.removeAccount(me.pub);
    const again = new WalletAPI(testNode(d.node.kept), { store: d.store });
    await again.load();
    expect(again.listAccounts()).toEqual([]);
    await expect(d.removeAccount(me.pub)).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
  });

  it('a wipe leaves no account, key, PIN or unfinished sign-up', async () => {
    const { d, me } = await signedUp();
    await d.wipe();
    expect(d.listAccounts()).toEqual([]);
    expect(d.node.localKeys.size).toBe(0);
    expect(d.node.calls).toEqual(['storage', 'files', 'filler']);
    expect([...d.store.all.keys()].filter(k => /wallet|signup/.test(k))).toEqual([]);
    await expect(d.pinState(me.pub)).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
  });

  it('a restart publishes the same first block again, never a new one', async () => {
    const { d, me } = await signedUp(), node = testNode(d.node.kept), again = new WalletAPI(node, { store: d.store });
    vi.useFakeTimers();
    try { await again.start(); await again.stop(); } finally { vi.useRealTimers(); }
    expect(node.ledger.getAccountHead(me.pub)?.hash).toBe(d.node.ledger.getAccountHead(me.pub)?.hash);
  });
});
