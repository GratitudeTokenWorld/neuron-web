import { describe, it, expect } from 'vitest';
import { generateKeyPair, sign } from './keys.js';
import { AccountAccumulator } from './accumulator.js';
import {
  createBlock, createOpenBlock, computeContentHash, verifyBlock, GENESIS_PREV,
  type Block, type BlockContent, type BlockType,
} from './block.js';
import {
  encodeBlock, decodeBlock, encodedFieldsOf, BlockCodecError, BLOCK_CODEC_VERSION, MAX_BLOCK_BYTES,
  MAX_CODEC_RECEIPTS, MAX_CODEC_ATTESTATIONS, MAX_MAP_ENTRIES,
  encodeBlockMessage, decodeBlockMessage, encodeBlockPair, decodeBlockPair,
  bytesToBase64, base64ToBytes, blockToBase64, blockFromBase64,
} from './block-codec.js';
import { MAX_RECEIPTS_PER_SETTLEMENT } from '../content/read-receipts.js';
import { MAX_OPEN_ATTESTATIONS } from './open-identity.js';
import { attestAt } from './test-identity.js';
import { deriveCommitment } from './identity.js';
import { hashHex, utf8ToBytes } from './hash.js';

// ── Generated blocks (property-style: a seeded PRNG, every type, optional fields on and off) ──

function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STRINGS = ['', 'alice', 'Ünïcödé ☃', 'emoji 🚀👩‍👩‍👧', '﻿bom-led', 'x'.repeat(300), 'nul\u0000inside', '日本語'];
const NUMBERS = [0, 1, 127, 128, 16_383, 16_384, 2 ** 31, 2 ** 32 + 5, Number.MAX_SAFE_INTEGER, 0.5, 12.75, -3, 1e-9, 1.5e300, -(2 ** 60)];
const BIGINTS = [0n, 1n, 127n, 128n, 12_500n, 1_000_000_000n, 2n ** 64n + 3n, (1n << 128n) - 1n];

function gen(seed: number) {
  const r = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const maybe = <T>(v: T): T | undefined => (r() < 0.5 ? v : undefined);
  const h32 = () => hashHex(utf8ToBytes(`h${r()}`));
  return { r, pick, maybe, h32 };
}

const OWNER = generateKeyPair();
const OTHER = generateKeyPair();

/** An open block plus a block of `type` extending it, every optional field coin-flipped. */
function blockOf(type: BlockType, seed: number): Block {
  const { r, pick, maybe, h32 } = gen(seed);
  const acc = new AccountAccumulator();
  const ts = 1_766_000_000_000 + Math.floor(r() * 1e9);
  const commitment = deriveCommitment(`n${seed}`, OWNER.pub);
  const open = createOpenBlock({
    accountId: OWNER.pub, identityCommitment: commitment,
    attestations: attestAt(OWNER.pub, commitment, ts), timestamp: ts,
  }, OWNER.priv, acc);
  if (type === 'open') return open;
  const linked = type === 'sub-open' ? {} : {   // a genesis carries no storage state
    storedBytes: maybe(pick([0, 1, 1_000_000_007, Number.MAX_SAFE_INTEGER])),
    storageCharge: maybe(pick(BIGINTS)),
  };
  const map = () => {
    const m: Record<string, string> = {};
    const n = Math.floor(r() * 5);
    for (let i = 0; i < n; i++) m[pick(STRINGS) + i] = pick(STRINGS);
    return m;
  };
  const receipt = () => {
    const reader = pick([OWNER, OTHER]);
    const rc = {
      reader: reader.pub, provider: OTHER.pub, counter: Math.floor(r() * 1e6), bytesTotal: pick(NUMBERS),
      readsTotal: Math.floor(r() * 1e4), lastLatencyMs: pick(NUMBERS), ts: ts + Math.floor(r() * 1e6),
    };
    return { receipt: rc, signature: sign(`r${r()}`, reader.priv) };
  };
  const fields: Partial<BlockContent> = (() => {
    switch (type) {
      case 'send': return { recipient: OTHER.pub, amount: pick(BIGINTS), recipientName: maybe(pick(STRINGS)) };
      case 'receive': return { sourceHash: h32(), amount: pick(BIGINTS), senderPub: maybe(OTHER.pub), senderName: maybe(pick(STRINGS)) };
      case 'update': return { updates: map() };
      case 'nft-mint': return { tokenId: h32(), contentRef: pick(STRINGS), nftMeta: maybe(map()) };
      case 'nft-send': return { tokenId: h32(), recipient: OTHER.pub, recipientName: maybe(pick(STRINGS)) };
      case 'nft-receive': return { tokenId: h32(), sourceHash: h32(), senderPub: OTHER.pub, senderName: maybe(pick(STRINGS)) };
      case 'nft-burn': return { tokenId: h32() };
      case 'recall': return { sourceHash: h32(), amount: pick(BIGINTS), outcome: maybe(h32()) };
      case 'sub-open': return { parent: OTHER.pub, label: pick(STRINGS), delegation: h32() + h32() };
      case 'sub-revoke': return { recipient: OTHER.pub, sourceHash: h32(), cutIndex: pick([0, 1, 1_000_000_007]), amount: pick(BIGINTS), outcome: maybe(h32()) };
      case 'storage-register': return { storage: { capacityGB: pick([0.5, 1, 100, 2.25]), deviceId: maybe(pick(STRINGS)), deviceClass: maybe('phone'), declaredConcurrency: maybe(pick(NUMBERS)) } };
      case 'storage-deregister': return { storage: { capacityGB: pick([1, 100]) } };
      case 'storage-settle': {
        const n = pick([0, 1, 3, 16]);
        return { storage: { periodIndex: Math.floor(r() * 1e5), receipts: Array.from({ length: n }, receipt), serviceRoot: maybe(h32()) }, amount: pick(BIGINTS) };
      }
      case 'storage-commit': return { storage: { publishRoot: h32(), fileCount: Math.floor(r() * 1e3) }, storedBytes: Math.floor(r() * 1e12) };
      // The codec carries the record as opaque bytes; its own strictness is checkpoint.test.ts's.
      case 'checkpoint': return { checkpoint: h32() + (r() < 0.5 ? h32() : '') };
    }
  })();
  return createBlock({
    accountId: OWNER.pub, index: 1, type, previousHash: open.hash, shard: open.shard,
    timestamp: ts + 1, balance: pick(BIGINTS), ...linked, ...fields,
  }, OWNER.priv, acc);
}

const TYPES: BlockType[] = [
  'open', 'send', 'receive', 'update', 'nft-mint', 'nft-send', 'nft-receive', 'nft-burn',
  'storage-register', 'storage-deregister', 'storage-settle', 'storage-commit', 'checkpoint',
  'recall', 'sub-open', 'sub-revoke',
];
const SEEDS = Array.from({ length: 24 }, (_, i) => i + 1);

/** Drop undefined-valued keys at every depth: the codec (like canonicalJson) has no notion of them. */
function defined<T>(v: T): T {
  if (Array.isArray(v)) return v.map(defined) as T;
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, defined(x)])) as T;
  }
  return v;
}

const codecError = (f: () => unknown) => expect(f).toThrow(BlockCodecError);

describe('block codec — round trip', () => {
  it.each(TYPES)('%s: decode(encode(b)) deep-equals b, keeps its hash, and re-encodes to the same bytes', (type) => {
    for (const seed of SEEDS) {
      const b = blockOf(type, seed);
      const bytes = encodeBlock(b);
      const d = decodeBlock(bytes);
      expect(d).toStrictEqual(defined(b));
      expect(computeContentHash(d)).toBe(b.hash);
      expect(verifyBlock(d)).toBe(true);
      expect(encodeBlock(d)).toEqual(bytes);
      expect(bytes[0]).toBe(BLOCK_CODEC_VERSION);
    }
  });

  it('absent and zero are different blocks (storageCharge 0n vs none hash differently, and both survive)', () => {
    const base = blockOf('send', 1);
    for (const storageCharge of [undefined, 0n]) {
      const { hash: _h, ...rest } = base;
      void _h;
      const content = { ...rest, storageCharge } as BlockContent;
      const b = { ...base, storageCharge, hash: computeContentHash(content) };
      expect(decodeBlock(encodeBlock(b)).storageCharge).toBe(storageCharge);
    }
    const a = computeContentHash({ ...base, storageCharge: undefined });
    const z = computeContentHash({ ...base, storageCharge: 0n });
    expect(a).not.toBe(z);
  });

  it('a send is a few hundred bytes, a tenth of its canonical JSON', () => {
    const send = blockOf('send', 3);
    expect(encodeBlock(send).length).toBeLessThan(300);
  });

  it('createBlock refuses what it could not encode, leaving the accumulator as it was', () => {
    const acc = new AccountAccumulator();
    const open = createOpenBlock({
      accountId: OWNER.pub, identityCommitment: GENESIS_PREV, attestations: [], timestamp: 1,
    }, OWNER.priv, acc);
    const before = acc.rootHex();
    const bad: BlockContent[] = [
      { accountId: OWNER.pub, index: 1, type: 'send', previousHash: open.hash, shard: 0, timestamp: 2, balance: 1n, recipient: 'bob', amount: 1n },
      { accountId: OWNER.pub, index: 1, type: 'update', previousHash: open.hash, shard: 0, timestamp: 2, balance: 1n, updates: {}, recipient: OTHER.pub },
      { accountId: OWNER.pub, index: 1, type: 'send', previousHash: open.hash, shard: 0, timestamp: 2, balance: -1n, recipient: OTHER.pub, amount: 1n },
    ];
    for (const c of bad) codecError(() => createBlock(c, OWNER.priv, acc));
    expect(acc.rootHex()).toBe(before);
    expect(acc.size).toBe(1);
  });
});

describe('block codec — the encoding carries exactly the signed fields', () => {
  // An independent oracle: which keys move computeContentHash for each type.
  const CANDIDATES: Record<string, unknown> = {
    identityCommitment: hashHex(utf8ToBytes('c')), attestations: [],
    recipient: OTHER.pub, sourceHash: hashHex(utf8ToBytes('s')), amount: 5n, updates: { a: 'b' },
    tokenId: hashHex(utf8ToBytes('t')), contentRef: 'cid', nftMeta: { k: 'v' }, recipientName: 'n',
    senderPub: OTHER.pub, senderName: 'm', storage: { capacityGB: 1 }, storedBytes: 7, storageCharge: 3n,
    checkpoint: 'ab'.repeat(40), outcome: 'cd'.repeat(40), cutIndex: 4,
    parent: OTHER.pub, label: 'home', delegation: 'ef'.repeat(64),
  };

  it.each(TYPES)('%s: a field is encoded iff the hash covers it', (type) => {
    const b = blockOf(type, 5);
    const bare = Object.fromEntries(Object.entries(b).filter(([k]) => !(k in CANDIDATES))) as unknown as Block;
    const hashed = Object.keys(CANDIDATES).filter(k => computeContentHash({ ...bare, [k]: CANDIDATES[k] } as BlockContent) !== computeContentHash(bare));
    expect([...encodedFieldsOf(type)].sort()).toEqual(hashed.sort());
    // An unhashed field cannot ride along: a relay could otherwise restate it in transit.
    for (const k of Object.keys(CANDIDATES).filter(k => !hashed.includes(k))) {
      codecError(() => encodeBlock({ ...bare, [k]: CANDIDATES[k] } as Block));
    }
  });
});

describe('block codec — the encoder refuses what it could not reproduce', () => {
  const send = blockOf('send', 7);
  const cases: [string, Record<string, unknown>][] = [
    ['uppercase hex', { recipient: send.recipient!.toUpperCase() }],
    ['short key', { recipient: send.recipient!.slice(2) }],
    ['negative bigint', { amount: -1n }],
    ['number for bigint', { amount: 5 }],
    ['bigint ≥ 2^128', { balance: 1n << 128n }],
    ['-0 index', { index: -0 }],
    ['fractional index', { index: 1.5 }],
    ['unsafe timestamp', { timestamp: 2 ** 53 }],
    ['null field', { recipientName: null }],
    ['lone surrogate', { recipientName: 'a\uD800b' }],
    ['unknown type', { type: 'mint' }],
    ['unknown field', { foo: 1 }],
  ];
  it.each(cases)('%s', (_, patch) => codecError(() => encodeBlock({ ...send, ...patch } as unknown as Block)));

  it('refuses NaN / Infinity / -0 in a number field, a __proto__ map key, oversize lists', () => {
    const reg = blockOf('storage-register', 2);
    for (const capacityGB of [NaN, Infinity, -0]) codecError(() => encodeBlock({ ...reg, storage: { capacityGB } }));
    const upd = blockOf('update', 2);
    const proto = JSON.parse('{"__proto__":"x"}') as Record<string, string>;
    codecError(() => encodeBlock({ ...upd, updates: proto }));
    codecError(() => encodeBlock({ ...upd, updates: Object.fromEntries(Array.from({ length: MAX_MAP_ENTRIES + 1 }, (_, i) => [`k${i}`, 'v'])) }));
    const open = blockOf('open', 2);
    codecError(() => encodeBlock({ ...open, attestations: Array(MAX_CODEC_ATTESTATIONS + 1).fill(open.attestations![0]) }));
    const settle = blockOf('storage-settle', 9);
    const env = { receipt: { reader: OTHER.pub, provider: OTHER.pub, counter: 1, bytesTotal: 1, readsTotal: 1, lastLatencyMs: 1, ts: 1 }, signature: sign('x', OTHER.priv) };
    codecError(() => encodeBlock({ ...settle, storage: { ...settle.storage, receipts: Array(MAX_CODEC_RECEIPTS + 1).fill(env) } }));
    codecError(() => encodeBlock({ ...settle, storage: { ...settle.storage, receipts: [{ ...env, extra: 1 }] } } as unknown as Block));
    codecError(() => encodeBlock({ ...settle, storage: { ...settle.storage, receipts: [{ ...env, receipt: { ...env.receipt, counter: '1' } }] } } as unknown as Block));
  });

  it('caps agree with the validators', () => {
    expect(MAX_CODEC_RECEIPTS).toBe(MAX_RECEIPTS_PER_SETTLEMENT);
    expect(MAX_CODEC_ATTESTATIONS).toBe(MAX_OPEN_ATTESTATIONS);
  });
});

describe('block codec — the decoder is a trust boundary', () => {
  const send = encodeBlock(blockOf('send', 11));

  it('refuses unknown versions and types, a mask beyond the type, trailing bytes and every truncation', () => {
    codecError(() => decodeBlock(Uint8Array.of(2, ...send.subarray(1))));
    codecError(() => decodeBlock(Uint8Array.of(0, ...send.subarray(1))));
    codecError(() => decodeBlock(Uint8Array.of(1, 12, ...send.subarray(2))));
    codecError(() => decodeBlock(Uint8Array.of(1, 255, ...send.subarray(2))));
    // send has 5 optional fields: bit 5 is unknown.
    codecError(() => decodeBlock(Uint8Array.of(1, 1, send[2]! | 0x20, ...send.subarray(3))));
    codecError(() => decodeBlock(Uint8Array.of(...send, 0)));
    for (let n = 0; n < send.length; n++) codecError(() => decodeBlock(send.subarray(0, n)));
    codecError(() => decodeBlock(new Uint8Array(MAX_BLOCK_BYTES + 1)));
  });

  /** A hand-built open-like header up to the first varint, so varint rules can be probed in isolation. */
  const header = (indexBytes: number[]) => Uint8Array.of(1, 7, 1, ...new Uint8Array(33), ...indexBytes);

  it('refuses non-minimal and overlong varints and indexes past 2^53', () => {
    const tail = [...new Uint8Array(32), 0, 0, 0, ...new Uint8Array(32), ...new Uint8Array(32 + 32 + 64)];
    const ok = Uint8Array.of(...header([5]), ...tail);
    expect(decodeBlock(ok).index).toBe(5);
    codecError(() => decodeBlock(Uint8Array.of(...header([0x85, 0x00]), ...tail)));         // 5, padded
    codecError(() => decodeBlock(Uint8Array.of(...header([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]), ...tail)));
    codecError(() => decodeBlock(Uint8Array.of(...header([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x10]), ...tail))); // 2^53
  });

  it('refuses non-canonical numbers, invalid UTF-8, unsorted or duplicate map keys and __proto__', () => {
    // A storage-register carrying capacityGB as a float64 of an integer (1.0): the integer form is the only one.
    const reg = blockOf('storage-register', 3);
    const regBytes = encodeBlock({ ...reg, storage: { capacityGB: 0.5 } });
    const i = indexOfSeq(regBytes, [1, ...f64(0.5)]);
    expect(i).toBeGreaterThan(0);
    for (const v of [1, -0, NaN, Infinity]) {
      const patched = Uint8Array.from(regBytes);
      patched.set(f64(v), i + 1);
      codecError(() => decodeBlock(patched));
    }
    const upd = blockOf('update', 4);
    const one = encodeBlock({ ...upd, updates: { a: 'é' } });
    const at = indexOfSeq(one, [1, 0x61, 2, 0xc3, 0xa9]);
    const badUtf8 = Uint8Array.from(one); badUtf8[at + 3] = 0xc3; badUtf8[at + 4] = 0x28;
    codecError(() => decodeBlock(badUtf8));
    const two = encodeBlock({ ...upd, updates: { a: '1', b: '2' } });
    const j = indexOfSeq(two, [2, 1, 0x61, 1, 0x31, 1, 0x62, 1, 0x32]);
    const swapped = Uint8Array.from(two); swapped.set([2, 1, 0x62, 1, 0x32, 1, 0x61, 1, 0x31], j);
    codecError(() => decodeBlock(swapped));
    const dup = Uint8Array.from(two); dup.set([2, 1, 0x61, 1, 0x32, 1, 0x61, 1, 0x31], j);
    codecError(() => decodeBlock(dup));
    const nine = encodeBlock({ ...upd, updates: { abcdefghi: '1' } });
    const k = indexOfSeq(nine, [1, 9, ...utf8ToBytes('abcdefghi')]);
    const proto = Uint8Array.from(nine); proto.set(utf8ToBytes('__proto__'), k + 2);
    codecError(() => decodeBlock(proto));
  });

  it('fuzz: a flipped bit is refused or yields a different, invalid block — never a throw of another kind', () => {
    const r = prng(42);
    let decoded = 0;
    for (const type of TYPES) {
      const b = blockOf(type, 13);
      const bytes = encodeBlock(b);
      for (let n = 0; n < 200; n++) {
        const m = Uint8Array.from(bytes);
        const pos = Math.floor(r() * m.length);
        m[pos]! ^= 1 << Math.floor(r() * 8);
        let d: Block;
        try { d = decodeBlock(m); } catch (e) { expect(e).toBeInstanceOf(BlockCodecError); continue; }
        decoded++;
        expect(encodeBlock(d)).toEqual(m);  // canonical: what decodes is exactly what re-encodes
        expect(verifyBlock(d)).toBe(false); // and it is not the signed block
      }
      // Random garbage and truncated-then-extended input.
      for (let n = 0; n < 100; n++) {
        const junk = Uint8Array.from({ length: Math.floor(r() * 400) }, () => Math.floor(r() * 256));
        try { decodeBlock(junk); } catch (e) { expect(e).toBeInstanceOf(BlockCodecError); }
      }
    }
    expect(decoded).toBeGreaterThan(0); // the canonical/invalid branch was exercised
  });
});

describe('frames and base64', () => {
  const a = encodeBlock(blockOf('send', 21));
  const b = encodeBlock(blockOf('send', 22));

  it('a gossip message carries the generation and the block bytes', () => {
    for (const g of [0, 1, 5, 300, 2 ** 40]) {
      const m = decodeBlockMessage(encodeBlockMessage(g, a));
      expect(m.generation).toBe(g);
      expect(m.block).toEqual(a);
    }
    codecError(() => decodeBlockMessage(new Uint8Array(0)));
  });

  it('a conflict pair round-trips and refuses trailing or missing bytes', () => {
    const p = encodeBlockPair(a, b);
    expect(decodeBlockPair(p)).toEqual({ a, b });
    codecError(() => decodeBlockPair(Uint8Array.of(...p, 0)));
    codecError(() => decodeBlockPair(p.subarray(0, p.length - 1)));
  });

  it('base64 matches the platform for every length and is strict', () => {
    for (let n = 0; n < 40; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
      const s = bytesToBase64(bytes);
      expect(s).toBe(btoa(String.fromCharCode(...bytes)));
      expect(base64ToBytes(s)).toEqual(bytes);
    }
    for (const bad of ['A', 'AB=C', 'A===', 'AB==AB==', '****', 'AR==', 'AAB=', 'é===']) codecError(() => base64ToBytes(bad));
    const blk = blockOf('nft-mint', 3);
    expect(blockFromBase64(blockToBase64(blk))).toStrictEqual(defined(blk));
  });
});

function f64(v: number): number[] {
  const d = new DataView(new ArrayBuffer(8));
  d.setFloat64(0, v);
  return [...new Uint8Array(d.buffer)];
}

function indexOfSeq(hay: Uint8Array, needle: number[]): number {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}
