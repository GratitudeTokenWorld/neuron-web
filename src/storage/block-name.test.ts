import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CID } from 'multiformats/cid';
import { base58btc } from 'multiformats/bases/base58';
import { create } from 'multiformats/hashes/digest';
import { computeCID } from '../network/smoke/cid.js';
import { MemoryBackend } from '../engine/content/backend.js';
import { blockNameOfHex, hexOfBlockName } from './block-name.js';
import { FileSystemBackend } from './fs-backend.js';
import { PackBackend } from './pack-backend.js';
import { TieredBackend, type RemoteStore } from './tiered-backend.js';

const shaHex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const HELLO = 'bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq';   // the bytes of "hello"

describe('block names', () => {
  it("turns the app's own names into the SHA-256 of the bytes, and back", async () => {
    expect(hexOfBlockName(HELLO)).toBe(shaHex(new TextEncoder().encode('hello')));
    for (let i = 0; i < 50; i++) {
      const x = randomBytes(i * 7), name = await computeCID(x);
      expect(hexOfBlockName(name)).toBe(shaHex(x));
      expect(blockNameOfHex(shaHex(x))).toBe(name);
    }
    for (const hex of ['0'.repeat(64), 'f'.repeat(64)]) expect(hexOfBlockName(blockNameOfHex(hex))).toBe(hex);
  });

  it('refuses every other name', () => {
    const cid = CID.parse(HELLO), digest = cid.multihash.digest;
    const other: Record<string, unknown> = {
      'CIDv0': CID.createV0(cid.multihash as Parameters<typeof CID.createV0>[0]).toString(),
      'dag-pb': CID.createV1(0x70, cid.multihash).toString(),
      'another hash of 32 bytes': CID.createV1(0x55, create(0x1b, digest)).toString(),
      'a short digest': CID.createV1(0x55, create(0x12, digest.slice(0, 20))).toString(),
      'base58': cid.toString(base58btc),
      'upper case': HELLO.toUpperCase(),
      // 36 bytes fill 57.6 characters: the last one has 2 spare bits, and `r` differs from `q` only there.
      'spare bits set': `${HELLO.slice(0, -1)}r`,
      'padded': `${HELLO}=`, 'padded a lot': HELLO + '='.repeat(1000),
      'cut': HELLO.slice(0, -1), 'longer': `${HELLO}a`, 'space': ` ${HELLO}`,
      'hex': shaHex(digest), 'path': '../../etc/passwd', 'empty': '', 'undefined': undefined, 'number': 7,
    };
    for (const [what, name] of Object.entries(other)) expect(() => hexOfBlockName(name as string), what).toThrow(/not a block name/);
    for (const hex of [HELLO, 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), `${'a'.repeat(64)}\n`, 'g'.repeat(64), '', undefined, 7]) {
      expect(() => blockNameOfHex(hex as string), String(hex)).toThrow(/not a block's hash/);
    }
  });

  it('a block stored under its translated name passes the hash check of TieredBackend, up and down; under the CID it does not', async () => {
    const held = new Map<string, Uint8Array>();
    const account: RemoteStore = {
      read: async c => held.get(c), write: async (c, b) => { held.set(c, b.slice()); },
      remove: async c => { held.delete(c); }, entries: async () => [...held].map(([cid, b]) => ({ cid, size: b.length })),
    };
    const x = new Uint8Array(randomBytes(5000)), name = await computeCID(x), hex = hexOfBlockName(name);
    const t = await TieredBackend.open(new MemoryBackend(), account, { localBytes: 1e6 });
    await expect(t.put(name, x)).rejects.toThrow(/not that block/);
    expect(await t.put(hex, x)).toBe(5000);
    expect(await t.get(hex)).toEqual(x);                   // the local copy, checked
    await t.idle();
    const fresh = await TieredBackend.open(new MemoryBackend(), account, { localBytes: 1e6 });
    expect(await fresh.get(hex)).toEqual(x);               // downloaded, checked
    expect((await fresh.list()).map(blockNameOfHex)).toEqual([name]);
    await fresh.idle();
  });

  it('every disk backend takes the translated name', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'neuron-name-'));
    const pack = await PackBackend.open(join(root, 'pack'), { durable: false });
    try {
      const x = new Uint8Array(randomBytes(100)), hex = hexOfBlockName(await computeCID(x));
      for (const b of [new FileSystemBackend(join(root, 'files')), pack]) {
        expect(await b.put(hex, x)).toBe(100);
        expect(await b.get(hex)).toEqual(x);
        expect(await b.list()).toEqual([hex]);
      }
    } finally { await pack.close(); await fs.rm(root, { recursive: true, force: true }); }
  });
});
