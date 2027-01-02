import './test-data-dir.js';
import { promises as fs, existsSync, readFileSync } from 'fs';
import { Readable } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PERSONHOOD_JUDGED, PERSONHOOD_SPOTCHECK } from '../src/engine/core/attestation.js';
import { payloadFor } from '../src/engine/content/file-index.js';
import { signKeyBlob } from '../src/engine/core/key-blob-sig.js';
import { generateKeyPair, sign, type KeyPair } from '../src/engine/core/keys.js';
import { syntheticDescriptor } from '../src/core/test-face.js';
import { attestFace } from './attest.js';
import { archiveAccountRecord, saveAccounts, setAccountOpenGate } from './accounts.js';
import { ACCOUNTS_FILE, FACE_DB_FILE, FILES_FILE, KEYBLOBS_FILE, RECOVERY_SHARES_FILE, USERNAMES_FILE } from './config.js';
import { faceDB, faceForAccount, findMatchingFace, provisionalBindings, saveFaceDB, setFaceDB } from './face.js';
import { rebindFace } from './face-rebind.js';
import { pendingFaceUses } from './face-slots.js';
import { archiveFileRecord, saveFiles } from './files.js';
import { clearKeyBlobs } from './keyblobs.js';
import { ipBlobLog, ipVerifyLog } from './rate-limit.js';
import { recoverySharePayload, shareContext } from '../src/core/judge-protocol.js';
import { seal } from '../src/core/sealed-box.js';
import { hexToBytes } from '../src/engine/core/hash.js';
import { recoveryShareStore } from './recovery.js';
import { sealOffer } from './seal-key.js';
import { handleKeyBlobPost, handleRecoveryShareStatus, handleRecoveryShareStore } from './routes-identity.js';
import { usernameRegistry } from './usernames.js';

/** What a relay has said yes to is on its disk; what it could not write, it has not said yes to. */
const attester = generateKeyPair(), face = syntheticDescriptor('owner'), other = syntheticDescriptor('somebody else');
const onDisk = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '');
/** Writing this file fails until the returned function is called. */
function full(file: string): () => void {
  const real = fs.rename.bind(fs);
  const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => { if (to === file) throw new Error('ENOSPC'); await real(from, to); });
  return () => spy.mockRestore();
}
let n = 0;
const attest = (k: KeyPair, username = '', descriptor = face, type = PERSONHOOD_JUDGED, network: 'testnet' | 'mainnet' = 'mainnet') =>
  attestFace({ descriptor, accountId: k.pub, username, network, ip: `198.51.100.${++n % 250}`, type, typeVersion: 1 }, attester);
async function call(handler: (req: never, res: never) => unknown, body?: unknown, url = '/'): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), { socket: { remoteAddress: '203.0.113.9' }, headers: { 'x-network': 'testnet' }, url });
  let status = 0, out = '';
  await handler(req as never, { writeHead: (s: number) => { status = s; }, end: (b = '') => { out = b; } } as never);
  return { status, body: JSON.parse(out) as Record<string, unknown> };
}

beforeEach(() => {
  for (const m of ['log', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  setFaceDB([]); clearKeyBlobs();
  for (const m of [usernameRegistry, pendingFaceUses, ipVerifyLog, ipBlobLog, recoveryShareStore]) m.clear();
});
afterEach(() => { vi.restoreAllMocks(); });

describe('an attestation', () => {
  it('leaves once the face and the name are on disk', async () => {
    const k = generateKeyPair();
    expect((await attest(k, 'alice')).ok).toBe(true);
    expect(onDisk(FACE_DB_FILE)).toContain(k.pub);
    expect(onDisk(USERNAMES_FILE)).toContain(k.pub);
  });

  it.each([['the face', FACE_DB_FILE], ['the name', USERNAMES_FILE]])('is refused when %s cannot be written, and this person may try again with a new key, as judge or checker', async (_, file) => {
    for (const type of [PERSONHOOD_JUDGED, PERSONHOOD_SPOTCHECK]) {
      const again = full(file), failed = generateKeyPair(), k = generateKeyPair();
      expect(await attest(failed, 'alice', face, type)).toMatchObject({ ok: false, status: 503, refusal: 'storage' });
      expect([faceDB().length, usernameRegistry.size, pendingFaceUses.size]).toEqual([0, 0, 0]);
      again();
      // One account a face on mainnet: a slot left behind would refuse this.
      expect((await attest(k, 'alice', face, type)).ok).toBe(true);
      expect([onDisk(FACE_DB_FILE).includes(failed.pub), onDisk(USERNAMES_FILE).includes(failed.pub)]).toEqual([false, false]);
      setFaceDB([]); usernameRegistry.clear(); pendingFaceUses.clear();
    }
  });

  it('that fails takes nothing from before: not the face, its other account, nor the name of the same person', async () => {
    const first = generateKeyPair(), second = generateKeyPair();
    await attest(first, 'alice', face, PERSONHOOD_JUDGED, 'testnet');
    const again = full(FACE_DB_FILE);
    expect((await attest(second, 'alice', face, PERSONHOOD_JUDGED, 'testnet')).ok).toBe(false);
    expect((await attest(first, 'alice', face, PERSONHOOD_JUDGED, 'testnet')).ok).toBe(false);
    again();
    expect(Object.keys(faceDB()[0]!.bound!)).toEqual([first.pub]);
    expect(faceForAccount('testnet', first.pub)).toBe(faceDB()[0]);
    expect(faceForAccount('testnet', second.pub)).toBeUndefined();
    expect(usernameRegistry.get('testnet:alice')!.accountId).toBe(first.pub);
    await saveFaceDB();
    expect(onDisk(FACE_DB_FILE)).toContain(first.pub);
    expect(onDisk(FACE_DB_FILE)).not.toContain(second.pub);
  });

  it('that fails at the checker leaves the slot the judge gave provisional, so that it can be given back', async () => {
    const k = generateKeyPair();
    expect((await attest(k)).ok).toBe(true);
    const again = full(FACE_DB_FILE);
    expect((await attest(k, '', face, PERSONHOOD_SPOTCHECK)).ok).toBe(false);
    again();
    expect(faceDB()[0]!.meta![k.pub]!.role).toBe('judge');
    expect(provisionalBindings().map(([key]) => key)).toEqual([k.pub]);
  });

  it('asked for twice at once is written once, and a failure leaves nothing of either', async () => {
    const k = generateKeyPair(), again = full(FACE_DB_FILE);
    const two = await Promise.all([attest(k, 'zed'), attest(k, 'zed', face, PERSONHOOD_SPOTCHECK)]);
    expect(two.map(o => o.ok)).toEqual([false, false]);
    expect([faceDB().length, usernameRegistry.size]).toEqual([0, 0]);
    again();
    expect((await attest(k, 'zed')).ok).toBe(true);
  });

  it('of two people asking for one name at the same moment goes to one', async () => {
    const two = await Promise.all([attest(generateKeyPair(), 'alice'), attest(generateKeyPair(), 'alice', other)]);
    expect(two.map(o => (o.ok ? 'yes' : o.refusal))).toEqual(['yes', 'username']);
  });
});

it('a face added later is refused when it cannot be written, and is then not there', async () => {
  const k = generateKeyPair();
  await attest(k);
  const again = full(FACE_DB_FILE), rebind = () => rebindFace({ accountId: k.pub, network: 'mainnet', descriptor: face, role: 'test' });
  expect(await rebind()).toMatchObject({ ok: false, refusal: 'storage' });
  expect(faceDB()[0]!.recent).toBeUndefined();
  again();
  expect(await rebind()).toEqual({ ok: true });
  expect(onDisk(FACE_DB_FILE)).toContain('"recent"');
  expect(findMatchingFace(face, 'mainnet')).toBe(faceDB()[0]);
});

describe('a recovery share', () => {
  const k = generateKeyPair();
  const post = async (ts: number, share = 'ab'.repeat(32)) => {
    const sealed = await seal(sealOffer(attester).sealPub, shareContext('store', 'testnet', k.pub, 2, ts), hexToBytes(share));
    return call(handleRecoveryShareStore, { accountId: k.pub, sealed, ts, x: 2, sig: sign(recoverySharePayload(k.pub, 'testnet', 2, sealed, ts), k.priv) });
  };
  const status = async () => (await call((req, res) => handleRecoveryShareStatus(req, res, attester), undefined, `/recovery-share/status?accountId=${k.pub}&network=testnet`));
  beforeEach(() => { pendingFaceUses.set(`testnet:${k.pub}`, { nid: 'n1', username: '', at: Date.now(), network: 'testnet' }); });

  it('is on disk before the owner is told so', async () => {
    expect(await post(5)).toEqual({ status: 200, body: { ok: true } });
    expect(onDisk(RECOVERY_SHARES_FILE)).toContain('ab'.repeat(32));
  });

  it('that cannot be written is refused, and the one before it stands, here and in what the owner is told', async () => {
    await post(5);
    recoveryShareStore.get(`testnet:${k.pub}`)!.fails = 4;
    let again = full(RECOVERY_SHARES_FILE);
    expect((await post(6, 'cd'.repeat(32))).status).toBe(503);
    expect((await status()).status).toBe(503);          // it cannot vouch for what it holds
    again();
    expect((await status()).body).toMatchObject({ has: true, x: 2, ts: 5 });
    expect(recoveryShareStore.get(`testnet:${k.pub}`)).toMatchObject({ shareHex: 'ab'.repeat(32), fails: 4 });
    expect(onDisk(RECOVERY_SHARES_FILE)).not.toContain('cd'.repeat(32));
    recoveryShareStore.clear();
    again = full(RECOVERY_SHARES_FILE);
    expect((await post(7)).status).toBe(503);
    again();
    expect((await status()).body).toMatchObject({ has: false });
    expect((await post(7)).status).toBe(200);           // the same share again is no replay: it was never taken
  });
});

it('a key blob is on disk before its owner is told so, also when the same one is sent again after a failed write', async () => {
  const k = generateKeyPair(), now = Date.now();
  const blob = { pub: k.pub, username: 'alice', encryptedKeys: 'sealed-once', createdAt: now, updatedAt: now, pinVersion: 3 };
  const post = () => call(handleKeyBlobPost, { blob: { ...blob, sig: signKeyBlob(blob, 'testnet', k.priv) } });
  const again = full(KEYBLOBS_FILE);
  expect((await post()).status).toBe(503);
  expect((await post()).status).toBe(503);
  again();
  expect((await post()).status).toBe(200);
  expect(onDisk(KEYBLOBS_FILE)).toContain('sealed-once');
});

it('records that could not be written are written at the next save', async () => {
  const k = generateKeyPair(), row = { cid: 'c1', sizeBytes: 1, timestamp: Date.now(), uploaderPub: k.pub, signature: '' };
  const rec = { pub: k.pub, username: 'alice', createdAt: 1, faceMapHash: 'ab'.repeat(32), _sig: sign(`account:${k.pub}:alice:1:${'ab'.repeat(32)}`, k.priv) };
  setAccountOpenGate(() => true);
  expect([archiveAccountRecord(rec, 'testnet'), await archiveFileRecord({ ...row, signature: sign(payloadFor(row), k.priv) }, 'testnet')]).toEqual([true, true]);
  for (const [file, save] of [[ACCOUNTS_FILE, saveAccounts], [FILES_FILE, saveFiles]] as const) {
    const again = full(file);
    await expect(save()).rejects.toThrow('ENOSPC');
    again();
    await save();
    expect(onDisk(file)).toContain(k.pub);
  }
});
