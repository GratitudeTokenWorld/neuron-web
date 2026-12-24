import { bytesToHex, type Hex } from './hash.js';
import type { Block, BlockType, StoragePayload, ReadReceiptWire } from './block.js';
import type { TypedAttestation } from './attestation.js';

/**
 * Binary block encoding (chain retention step 1, DECISIONS.md 2026-12-19): the
 * form a block is STORED and SENT in — IndexedDB, the relay archive, gossip,
 * archive answers. It is NOT what is hashed or signed: the hash stays over
 * `canonicalContent`'s JSON (block.ts), so consensus is unchanged.
 *
 * Exact and canonical: `decodeBlock(encodeBlock(b))` deep-equals `b` and keeps
 * its hash, and one block has exactly ONE encoding — the decoder accepts only
 * the bytes the encoder would write. The encoder refuses anything it could not
 * reproduce (a field the hash does not cover, a non-lowercase hex key, a lone
 * surrogate, -0 …) rather than write lossy bytes; `createBlock` encodes first,
 * so such a block is never signed. Layout: ARCHITECTURE.md §4.1 → *Binary encoding*.
 *
 *   u8 version | u8 type | uv present-fields mask
 *   accountId 33 | index uv | previousHash 32 | shard uv | timestamp uv | balance ubig
 *   the type's fields, in TYPE_FIELDS order, each only if its mask bit is set
 *   accumulatorRoot 32 | hash 32 | signature 64
 *
 * uv = unsigned LEB128, minimal, ≤ 2⁵³−1; ubig = unsigned LEB128 bigint < 2¹²⁸;
 * num = uv(2n) for a safe non-negative integer n, else uv(1) + float64 BE.
 */

export const BLOCK_CODEC_VERSION = 1;
/** Whole-block cap: a 256-receipt settle is ~45 KB, an update with a PQ key ~4 KB. */
export const MAX_BLOCK_BYTES = 256 * 1024;
/** open-identity.ts MAX_OPEN_ATTESTATIONS — checkOpenBlock refuses more. */
export const MAX_CODEC_ATTESTATIONS = 8;
/** read-receipts.ts MAX_RECEIPTS_PER_SETTLEMENT — ProviderLedger.validate refuses more. */
export const MAX_CODEC_RECEIPTS = 256;
/** Map entries (updates, nftMeta). */
export const MAX_MAP_ENTRIES = 64;
const MAX_UBIG = (1n << 128n) - 1n;

export class BlockCodecError extends Error {
  constructor(message: string) {
    super(`block codec: ${message}`);
    this.name = 'BlockCodecError';
  }
}

// ── Schema ──────────────────────────────────────────────────────────────────

/** Tag = position. Append only: a tag's meaning never changes within a version. */
const TYPES: readonly BlockType[] = [
  'open', 'send', 'receive', 'update', 'nft-mint', 'nft-send', 'nft-receive', 'nft-burn',
  'storage-register', 'storage-deregister', 'storage-settle', 'storage-commit',
  'checkpoint', 'recall', 'sub-open', 'sub-revoke',
];
const TYPE_TAG = new Map(TYPES.map((t, i) => [t, i]));

type Kind = 'pub' | 'h32' | 'sig' | 'uint' | 'num' | 'ubig' | 'str' | 'map' | 'storage' | 'atts' | 'receipts' | 'blob';
type FieldSpec = readonly [name: string, kind: Kind];

/** Every linked block signs these (block.ts canonicalContent); an open does not. */
const LINKED: readonly FieldSpec[] = [['storedBytes', 'uint'], ['storageCharge', 'ubig']];

/**
 * Per type, exactly the fields `canonicalContent` hashes beyond the common
 * header — the codec carries nothing unsigned (block-codec.test.ts checks
 * every field moves the hash). The mask is a uvarint: one byte up to 7 fields
 * (every type today has ≤ 6), so a later type may have more without a new version.
 */
const TYPE_FIELDS: Readonly<Record<BlockType, readonly FieldSpec[]>> = {
  open: [['identityCommitment', 'h32'], ['attestations', 'atts']],
  send: [['recipient', 'pub'], ['amount', 'ubig'], ['recipientName', 'str'], ...LINKED],
  receive: [['sourceHash', 'h32'], ['amount', 'ubig'], ['senderPub', 'pub'], ['senderName', 'str'], ...LINKED],
  update: [['updates', 'map'], ...LINKED],
  'nft-mint': [['tokenId', 'h32'], ['contentRef', 'str'], ['nftMeta', 'map'], ...LINKED],
  'nft-send': [['tokenId', 'h32'], ['recipient', 'pub'], ['recipientName', 'str'], ...LINKED],
  'nft-receive': [['tokenId', 'h32'], ['sourceHash', 'h32'], ['senderPub', 'pub'], ['senderName', 'str'], ...LINKED],
  'nft-burn': [['tokenId', 'h32'], ...LINKED],
  'storage-register': [['storage', 'storage'], ...LINKED],
  'storage-deregister': [['storage', 'storage'], ...LINKED],
  'storage-settle': [['storage', 'storage'], ['amount', 'ubig'], ...LINKED],
  'storage-commit': [['storage', 'storage'], ...LINKED],
  // The k-cosigned record (checkpoint.ts), carried as its exact bytes: what the
  // cosigners signed. The block rule decodes it strictly (block-rules.ts).
  checkpoint: [['checkpoint', 'blob'], ...LINKED],
  // D21: the sender's recall of its own send, carrying the referees' record as its exact bytes (send-outcome.ts).
  recall: [['sourceHash', 'h32'], ['amount', 'ubig'], ['outcome', 'blob'], ...LINKED],
  // Sub-accounts (sub-accounts.ts): a genesis like an open — no linked fields.
  'sub-open': [['parent', 'pub'], ['label', 'str'], ['delegation', 'sig']],
  // … and its revocation carries the referees' record of the cut (sub-cut.ts).
  'sub-revoke': [['recipient', 'pub'], ['sourceHash', 'h32'], ['cutIndex', 'uint'], ['amount', 'ubig'], ['outcome', 'blob'], ...LINKED],
};

/** A cosigned record's bytes. A checkpoint at its own caps (1,024 pending receives, 64 pooled, 8 cosigners) is ≤ ~7.4 KB; a longer one cannot be encoded, so it is never signed. */
export const MAX_BLOB_BYTES = 8192;

const HEADER_KEYS = ['accountId', 'index', 'type', 'previousHash', 'shard', 'timestamp', 'balance'] as const;
const ENVELOPE_KEYS = ['accumulatorRoot', 'hash', 'signature'] as const;

/** StoragePayload, bit = position (a register uses bits 0–1, a settle 2–4, a commit 5–6: one mask byte). */
const STORAGE_FIELDS: readonly FieldSpec[] = [
  ['capacityGB', 'num'], ['deviceId', 'str'], ['periodIndex', 'num'], ['receipts', 'receipts'],
  ['serviceRoot', 'h32'], ['publishRoot', 'h32'], ['fileCount', 'num'], ['deviceClass', 'str'],
  ['declaredConcurrency', 'num'],
];
const RECEIPT_KEYS = ['reader', 'provider', 'counter', 'bytesTotal', 'readsTotal', 'lastLatencyMs', 'ts'] as const;
const ATTESTATION_KEYS = ['attesterPub', 'type', 'typeVersion', 'claimHash', 'issuedAt', 'expiresAt', 'sig'] as const;

const WIDTH = { pub: 33, h32: 32, sig: 64 } as const;

// ── Writer ──────────────────────────────────────────────────────────────────

const utf8 = new TextEncoder();
// fatal: invalid UTF-8 is refused, not replaced; ignoreBOM: a leading U+FEFF is data.
const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** In u-mode only an UNPAIRED surrogate matches: UTF-8 cannot carry one, so it would not round-trip. */
const LONE_SURROGATE = /\p{Cs}/u;

export function fail(message: string): never {
  throw new BlockCodecError(message);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** Own keys whose value is not `undefined` (canonicalJson drops those) must all be in `allowed`. */
function checkKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, where: string) {
  for (const k of Object.keys(obj)) {
    if (obj[k] !== undefined && !allowed.has(k)) fail(`${where}: field '${k}' is not part of the encoding`);
  }
}

export class Writer {
  buf = new Uint8Array(512);
  pos = 0;

  ensure(n: number) {
    if (this.pos + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.pos + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }

  u8(v: number) {
    this.ensure(1);
    this.buf[this.pos++] = v;
  }

  uv(v: unknown, what: string) {
    if (!Number.isSafeInteger(v) || (v as number) < 0 || Object.is(v, -0)) fail(`${what} must be a safe non-negative integer`);
    let n = v as number;
    this.ensure(8);
    while (n >= 0x80) {
      this.buf[this.pos++] = (n % 0x80) | 0x80;
      n = Math.floor(n / 0x80);
    }
    this.buf[this.pos++] = n;
  }

  ubig(v: unknown, what: string) {
    if (typeof v !== 'bigint' || v < 0n || v > MAX_UBIG) fail(`${what} must be a bigint in [0, 2^128)`);
    let n = v;
    this.ensure(19);
    while (n >= 0x80n) {
      this.buf[this.pos++] = Number(n & 0x7fn) | 0x80;
      n >>= 7n;
    }
    this.buf[this.pos++] = Number(n);
  }

  num(v: unknown, what: string) {
    if (typeof v !== 'number' || !Number.isFinite(v) || Object.is(v, -0)) fail(`${what} must be a finite number other than -0`);
    if (Number.isSafeInteger(v) && v >= 0) {
      // 2v can pass 2^53 but stays exact (even); written via bigint.
      this.ubig(BigInt(v) * 2n, what);
      return;
    }
    this.u8(1);
    this.ensure(8);
    new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).setFloat64(0, v);
    this.pos += 8;
  }

  hex(v: unknown, width: number, what: string) {
    if (typeof v !== 'string' || v.length !== width * 2) fail(`${what} must be ${width} bytes of hex`);
    this.ensure(width);
    for (let i = 0; i < width; i++) {
      const hi = nibble(v.charCodeAt(2 * i));
      const lo = nibble(v.charCodeAt(2 * i + 1));
      if (hi < 0 || lo < 0) fail(`${what} must be lowercase hex`);
      this.buf[this.pos++] = (hi << 4) | lo;
    }
  }

  str(v: unknown, what: string) {
    if (typeof v !== 'string') fail(`${what} must be a string`);
    if (LONE_SURROGATE.test(v)) fail(`${what} holds an unpaired surrogate`);
    const bytes = utf8.encode(v);
    this.uv(bytes.length, what);
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  bytes(p: Uint8Array) {
    this.ensure(p.length);
    this.buf.set(p, this.pos);
    this.pos += p.length;
  }

  done(): Uint8Array {
    if (this.pos > MAX_BLOCK_BYTES) fail(`encoded block is ${this.pos} bytes, over ${MAX_BLOCK_BYTES}`);
    return this.buf.slice(0, this.pos);
  }
}

/** Lowercase hex digit → value, else −1 (uppercase is refused: it would decode to a different string). */
function nibble(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

// ── Reader ──────────────────────────────────────────────────────────────────

export class Reader {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}

  need(n: number, what: string) {
    if (this.pos + n > this.buf.length) fail(`truncated in ${what}`);
  }

  u8(what: string): number {
    this.need(1, what);
    return this.buf[this.pos++]!;
  }

  /** Minimal LEB128 ≤ `max`: a padded or overlong varint is a second encoding of one value. */
  private leb(what: string, maxBytes: number): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < maxBytes; i++) {
      const b = this.u8(what);
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        if (b === 0 && i > 0) fail(`${what}: non-minimal varint`);
        return result;
      }
      shift += 7n;
    }
    fail(`${what}: varint too long`);
  }

  uv(what: string): number {
    const v = this.leb(what, 8);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${what}: beyond 2^53-1`);
    return Number(v);
  }

  ubig(what: string): bigint {
    const v = this.leb(what, 19);
    if (v > MAX_UBIG) fail(`${what}: beyond 2^128-1`);
    return v;
  }

  num(what: string): number {
    const tag = this.leb(what, 8);
    if (tag === 1n) {
      this.need(8, what);
      const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).getFloat64(0);
      this.pos += 8;
      // Only what the integer form cannot say: anything else is a second encoding.
      if (!Number.isFinite(v) || Object.is(v, -0) || (Number.isSafeInteger(v) && v >= 0)) fail(`${what}: non-canonical number`);
      return v;
    }
    if (tag % 2n !== 0n) fail(`${what}: unknown number form`);
    const n = tag / 2n;
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${what}: beyond 2^53-1`);
    return Number(n);
  }

  hex(width: number, what: string): Hex {
    this.need(width, what);
    const out = bytesToHex(this.buf.subarray(this.pos, this.pos + width));
    this.pos += width;
    return out;
  }

  str(what: string): string {
    const len = this.uv(what);
    this.need(len, what);
    let s: string;
    try {
      s = utf8Strict.decode(this.buf.subarray(this.pos, this.pos + len));
    } catch {
      fail(`${what}: invalid UTF-8`);
    }
    this.pos += len;
    return s;
  }
}

// ── Field codecs ────────────────────────────────────────────────────────────

function writeMap(w: Writer, v: unknown, what: string) {
  if (!isPlainObject(v)) fail(`${what} must be a plain object`);
  // canonicalJson drops undefined values; key order is UTF-16 code-unit order, as its sort().
  const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
  if (keys.length > MAX_MAP_ENTRIES) fail(`${what}: more than ${MAX_MAP_ENTRIES} entries`);
  w.uv(keys.length, what);
  for (const k of keys) {
    // canonicalJson assigns keys onto a fresh object, where a '__proto__' string
    // value is silently dropped — an entry the hash would not cover.
    if (k === '__proto__') fail(`${what}: '__proto__' key`);
    w.str(k, `${what} key`);
    w.str(v[k], `${what}.${k}`);
  }
}

function readMap(r: Reader, what: string): Record<string, string> {
  const n = r.uv(what);
  if (n > MAX_MAP_ENTRIES) fail(`${what}: more than ${MAX_MAP_ENTRIES} entries`);
  const entries: [string, string][] = [];
  let prev: string | undefined;
  for (let i = 0; i < n; i++) {
    const k = r.str(`${what} key`);
    if (k === '__proto__') fail(`${what}: '__proto__' key`);
    if (prev !== undefined && !(prev < k)) fail(`${what}: keys not strictly ascending`);
    prev = k;
    entries.push([k, r.str(`${what}.${k}`)]);
  }
  return Object.fromEntries(entries);
}

function writeAttestations(w: Writer, v: unknown) {
  if (!Array.isArray(v)) fail('attestations must be an array');
  if (v.length > MAX_CODEC_ATTESTATIONS) fail(`more than ${MAX_CODEC_ATTESTATIONS} attestations`);
  w.uv(v.length, 'attestations');
  const allowed = new Set<string>(ATTESTATION_KEYS);
  for (const a of v as unknown[]) {
    if (!isPlainObject(a)) fail('attestation must be a plain object');
    checkKeys(a, allowed, 'attestation');
    w.hex(a.attesterPub, WIDTH.pub, 'attestation.attesterPub');
    w.str(a.type, 'attestation.type');
    w.num(a.typeVersion, 'attestation.typeVersion');
    w.hex(a.claimHash, WIDTH.h32, 'attestation.claimHash');
    w.uv(a.issuedAt, 'attestation.issuedAt');
    w.uv(a.expiresAt, 'attestation.expiresAt');
    w.hex(a.sig, WIDTH.sig, 'attestation.sig');
  }
}

function readAttestations(r: Reader): TypedAttestation[] {
  const n = r.uv('attestations');
  if (n > MAX_CODEC_ATTESTATIONS) fail(`more than ${MAX_CODEC_ATTESTATIONS} attestations`);
  const out: TypedAttestation[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      attesterPub: r.hex(WIDTH.pub, 'attestation.attesterPub'),
      type: r.str('attestation.type'),
      typeVersion: r.num('attestation.typeVersion'),
      claimHash: r.hex(WIDTH.h32, 'attestation.claimHash'),
      issuedAt: r.uv('attestation.issuedAt'),
      expiresAt: r.uv('attestation.expiresAt'),
      sig: r.hex(WIDTH.sig, 'attestation.sig'),
    });
  }
  return out;
}

function writeReceipts(w: Writer, v: unknown) {
  if (!Array.isArray(v)) fail('storage.receipts must be an array');
  if (v.length > MAX_CODEC_RECEIPTS) fail(`more than ${MAX_CODEC_RECEIPTS} receipts`);
  w.uv(v.length, 'storage.receipts');
  const envKeys = new Set(['receipt', 'signature']);
  const rKeys = new Set<string>(RECEIPT_KEYS);
  for (const env of v as unknown[]) {
    if (!isPlainObject(env) || !isPlainObject(env.receipt)) fail('receipt envelope must be { receipt, signature }');
    checkKeys(env, envKeys, 'receipt envelope');
    const rc = env.receipt;
    checkKeys(rc, rKeys, 'receipt');
    w.hex(rc.reader, WIDTH.pub, 'receipt.reader');
    w.hex(rc.provider, WIDTH.pub, 'receipt.provider');
    w.num(rc.counter, 'receipt.counter');
    w.num(rc.bytesTotal, 'receipt.bytesTotal');
    w.num(rc.readsTotal, 'receipt.readsTotal');
    w.num(rc.lastLatencyMs, 'receipt.lastLatencyMs');
    w.num(rc.ts, 'receipt.ts');
    w.hex(env.signature, WIDTH.sig, 'receipt.signature');
  }
}

function readReceipts(r: Reader): { receipt: ReadReceiptWire; signature: string }[] {
  const n = r.uv('storage.receipts');
  if (n > MAX_CODEC_RECEIPTS) fail(`more than ${MAX_CODEC_RECEIPTS} receipts`);
  const out: { receipt: ReadReceiptWire; signature: string }[] = [];
  for (let i = 0; i < n; i++) {
    const receipt: ReadReceiptWire = {
      reader: r.hex(WIDTH.pub, 'receipt.reader'),
      provider: r.hex(WIDTH.pub, 'receipt.provider'),
      counter: r.num('receipt.counter'),
      bytesTotal: r.num('receipt.bytesTotal'),
      readsTotal: r.num('receipt.readsTotal'),
      lastLatencyMs: r.num('receipt.lastLatencyMs'),
      ts: r.num('receipt.ts'),
    };
    out.push({ receipt, signature: r.hex(WIDTH.sig, 'receipt.signature') });
  }
  return out;
}

function writeStorage(w: Writer, v: unknown) {
  if (!isPlainObject(v)) fail('storage must be a plain object');
  checkKeys(v, new Set(STORAGE_FIELDS.map(f => f[0])), 'storage');
  let mask = 0;
  STORAGE_FIELDS.forEach(([name], i) => { if (v[name] !== undefined) mask |= 1 << i; });
  w.uv(mask, 'storage mask');
  for (const [name, kind] of STORAGE_FIELDS) {
    const x = v[name];
    if (x === undefined) continue;
    writeValue(w, kind, x, `storage.${name}`);
  }
}

function readStorage(r: Reader): StoragePayload {
  const mask = r.uv('storage mask');
  if (mask >= 1 << STORAGE_FIELDS.length) fail('storage mask names an unknown field');
  const out: Record<string, unknown> = {};
  STORAGE_FIELDS.forEach(([name, kind], i) => {
    if (!(mask & (1 << i))) return;
    out[name] = readValue(r, kind, `storage.${name}`);
  });
  return out as StoragePayload;
}

function writeValue(w: Writer, kind: Kind, v: unknown, what: string) {
  switch (kind) {
    case 'pub': case 'h32': case 'sig': return w.hex(v, WIDTH[kind], what);
    case 'uint': return w.uv(v, what);
    case 'num': return w.num(v, what);
    case 'ubig': return w.ubig(v, what);
    case 'str': return w.str(v, what);
    case 'map': return writeMap(w, v, what);
    case 'storage': return writeStorage(w, v);
    case 'atts': return writeAttestations(w, v);
    case 'receipts': return writeReceipts(w, v);
    case 'blob': return writeBlob(w, v, what);
  }
}

/** Bytes carried as lowercase hex in the block object (canonicalContent hashes the hex). */
function writeBlob(w: Writer, v: unknown, what: string) {
  if (typeof v !== 'string' || v.length % 2 !== 0 || v.length === 0) fail(`${what} must be non-empty hex`);
  const n = v.length / 2;
  if (n > MAX_BLOB_BYTES) fail(`${what}: ${n} bytes, over ${MAX_BLOB_BYTES}`);
  w.uv(n, what);
  w.hex(v, n, what);
}

function readValue(r: Reader, kind: Kind, what: string): unknown {
  switch (kind) {
    case 'pub': case 'h32': case 'sig': return r.hex(WIDTH[kind], what);
    case 'uint': return r.uv(what);
    case 'num': return r.num(what);
    case 'ubig': return r.ubig(what);
    case 'str': return r.str(what);
    case 'map': return readMap(r, what);
    case 'storage': return readStorage(r);
    case 'atts': return readAttestations(r);
    case 'receipts': return readReceipts(r);
    case 'blob': {
      const n = r.uv(what);
      if (n === 0 || n > MAX_BLOB_BYTES) fail(`${what}: ${n} bytes`);
      return r.hex(n, what);
    }
  }
}

/**
 * A receipt envelope reduced to exactly what a settle block encodes, or null
 * if it cannot be encoded. Receipts arrive from peers, and anything the
 * signature does not cover (`receiptPayload`'s seven fields) may be dropped
 * without touching its validity — while one extra key or a string counter
 * would make the provider's own settle unencodable, every period.
 */
export function receiptEnvelopeForBlock(env: unknown): { receipt: ReadReceiptWire; signature: string } | null {
  if (!isPlainObject(env) || !isPlainObject(env.receipt)) return null;
  const rc = env.receipt;
  const out = {
    receipt: Object.fromEntries(RECEIPT_KEYS.map(k => [k, rc[k]])) as unknown as ReadReceiptWire,
    signature: env.signature as string,
  };
  try { writeReceipts(new Writer(), [out]); } catch { return null; }
  return out;
}

// ── Block ───────────────────────────────────────────────────────────────────

const ALLOWED_KEYS = new Map(TYPES.map(t => [t, new Set<string>([
  ...HEADER_KEYS, ...ENVELOPE_KEYS, ...TYPE_FIELDS[t].map(f => f[0]),
])]));

/** The fields a block of `type` carries beyond header and envelope (tests, sims). */
export function encodedFieldsOf(type: BlockType): readonly string[] {
  return TYPE_FIELDS[type].map(f => f[0]);
}

/** Serialize a block. Throws {@link BlockCodecError} for anything it could not reproduce exactly. */
export function encodeBlock(block: Block): Uint8Array {
  if (!isPlainObject(block)) fail('block must be a plain object');
  const b = block as unknown as Record<string, unknown>;
  const tag = TYPE_TAG.get(b.type as BlockType);
  if (tag === undefined) fail(`unknown block type '${String(b.type)}'`);
  const type = TYPES[tag]!;
  checkKeys(b, ALLOWED_KEYS.get(type)!, type);
  const fields = TYPE_FIELDS[type];
  let mask = 0;
  fields.forEach(([name], i) => { if (b[name] !== undefined) mask |= 1 << i; });

  const w = new Writer();
  w.u8(BLOCK_CODEC_VERSION);
  w.u8(tag);
  w.uv(mask, 'mask');
  w.hex(b.accountId, WIDTH.pub, 'accountId');
  w.uv(b.index, 'index');
  w.hex(b.previousHash, WIDTH.h32, 'previousHash');
  w.uv(b.shard, 'shard');
  w.uv(b.timestamp, 'timestamp');
  w.ubig(b.balance, 'balance');
  for (const [name, kind] of fields) {
    if (b[name] !== undefined) writeValue(w, kind, b[name], name);
  }
  w.hex(b.accumulatorRoot, WIDTH.h32, 'accumulatorRoot');
  w.hex(b.hash, WIDTH.h32, 'hash');
  w.hex(b.signature, WIDTH.sig, 'signature');
  return w.done();
}

/**
 * Parse one block — a TRUST BOUNDARY: every byte is attacker-written. Refuses
 * an unknown version or type, a mask naming a field the type lacks, truncation,
 * trailing bytes, non-minimal varints, oversize counts and invalid UTF-8.
 * Proves only the SHAPE: the caller still runs `verifyBlock`.
 */
export function decodeBlock(bytes: Uint8Array): Block {
  if (!(bytes instanceof Uint8Array)) fail('input must be bytes');
  if (bytes.length > MAX_BLOCK_BYTES) fail(`${bytes.length} bytes, over ${MAX_BLOCK_BYTES}`);
  const r = new Reader(bytes);
  const version = r.u8('version');
  if (version !== BLOCK_CODEC_VERSION) fail(`unknown version ${version}`);
  const tag = r.u8('type');
  const type = TYPES[tag];
  if (type === undefined) fail(`unknown type tag ${tag}`);
  const fields = TYPE_FIELDS[type];
  const mask = r.uv('mask');
  if (mask >= 2 ** fields.length) fail(`mask names a field ${type} does not have`);

  const out: Record<string, unknown> = {
    accountId: r.hex(WIDTH.pub, 'accountId'),
    index: r.uv('index'),
    type,
    previousHash: r.hex(WIDTH.h32, 'previousHash'),
    shard: r.uv('shard'),
    timestamp: r.uv('timestamp'),
    balance: r.ubig('balance'),
  };
  fields.forEach(([name, kind], i) => {
    if (mask & (1 << i)) out[name] = readValue(r, kind, name);
  });
  out.accumulatorRoot = r.hex(WIDTH.h32, 'accumulatorRoot');
  out.hash = r.hex(WIDTH.h32, 'hash');
  out.signature = r.hex(WIDTH.sig, 'signature');
  if (r.pos !== bytes.length) fail(`${bytes.length - r.pos} trailing byte(s)`);
  return out as unknown as Block;
}

/** True if `block` encodes (and therefore can be stored and sent). */
export function isEncodable(block: Block): boolean {
  try { encodeBlock(block); return true; } catch { return false; }
}

// ── Frames: blocks on the wire ──────────────────────────────────────────────

function readPart(r: Reader, what: string): Uint8Array {
  const len = r.uv(what);
  if (len > MAX_BLOCK_BYTES) fail(`${what}: ${len} bytes, over ${MAX_BLOCK_BYTES}`);
  r.need(len, what);
  const part = r.buf.subarray(r.pos, r.pos + len);
  r.pos += len;
  return part;
}

/**
 * The engine-blocks gossip message: `uv generation | block`. The generation
 * stamps which reset epoch the sender is in (a receiver drops older ones).
 */
export function encodeBlockMessage(generation: number, block: Uint8Array): Uint8Array {
  const w = new Writer();
  w.uv(generation, 'generation');
  w.bytes(block);
  return w.buf.slice(0, w.pos);
}

/** Parse an engine-blocks gossip message; the block bytes still go through {@link decodeBlock}. */
export function decodeBlockMessage(bytes: Uint8Array): { generation: number; block: Uint8Array } {
  const r = new Reader(bytes);
  const generation = r.uv('generation');
  return { generation, block: bytes.subarray(r.pos) };
}

/** Two blocks in one message (conflict evidence): `uv len | a | uv len | b`. */
export function encodeBlockPair(a: Uint8Array, b: Uint8Array): Uint8Array {
  const w = new Writer();
  for (const p of [a, b]) {
    w.uv(p.length, 'pair part');
    w.bytes(p);
  }
  return w.buf.slice(0, w.pos);
}

export function decodeBlockPair(bytes: Uint8Array): { a: Uint8Array; b: Uint8Array } {
  const r = new Reader(bytes);
  const a = readPart(r, 'pair.a');
  const b = readPart(r, 'pair.b');
  if (r.pos !== bytes.length) fail('pair: trailing bytes');
  return { a, b };
}

// ── base64 (JSON transports: archive answers, storage requests) ─────────────

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX = new Int16Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64_INDEX[B64.charCodeAt(i)] = i;

/** Standard alphabet, padded (RFC 4648 §4). */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64[n >> 18]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + B64[n & 63]!;
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i]! << 16;
    out += B64[n >> 18]! + B64[(n >> 12) & 63]! + '==';
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += B64[n >> 18]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + '=';
  }
  return out;
}

/** Strict: refuses bad length, characters, misplaced padding and non-zero pad bits (one string per byte string). */
export function base64ToBytes(s: string): Uint8Array {
  if (typeof s !== 'string' || s.length % 4 !== 0) fail('base64: length not a multiple of 4');
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((s.length / 4) * 3 - pad);
  const val = (i: number) => {
    const c = s.charCodeAt(i);
    const v = c < 128 ? B64_INDEX[c]! : -1;
    if (v < 0) fail('base64: invalid character');
    return v;
  };
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    const last = i + 4 === s.length;
    const a = val(i), b = val(i + 1);
    const c = last && pad === 2 ? 0 : val(i + 2);
    const d = last && pad >= 1 ? 0 : val(i + 3);
    if (last && pad === 2 && (b & 15) !== 0) fail('base64: non-zero pad bits');
    if (last && pad === 1 && (c & 3) !== 0) fail('base64: non-zero pad bits');
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    out[o++] = n >> 16;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

/** A block as one base64 string — how JSON transports carry it. */
export function blockToBase64(block: Block): string {
  return bytesToBase64(encodeBlock(block));
}

export function blockFromBase64(s: string): Block {
  return decodeBlock(base64ToBytes(s));
}
