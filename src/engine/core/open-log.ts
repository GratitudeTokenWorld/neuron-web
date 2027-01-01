/**
 * Counting humans without anybody reading the whole network (D29, docs/research/2026-12-21/D29-counting-humans.md): each attester keeps an append-only log of the opens it
 * JUDGED, and signs its size and root once a day. The sum of the sizes is the number of attested accounts; 140 bytes an attester, however many people there are. An open is
 * shown in a log by some 30 hashes, and an attester that leaves one out has signed the proof against itself, in the open.
 *
 * It counts accounts that pass the open rule, not faces: what one person with two accounts does to that rule, it does to the count (§13 S6). An account that signed two
 * opens, each judged by another attester, stands in two logs.
 */
import { bytesToHex, concatBytes, hash, hexToBytes, utf8ToBytes, type Hex } from './hash.js';
import { sign, verify, type KeyPair } from './keys.js';
import { verifyMerkleProof } from './accumulator.js';
import { countsUnder, PERSONHOOD_JUDGED, type QuorumPolicy } from './attestation.js';
import type { BlockContent } from './block.js';

const LEAF = Uint8Array.of(0), NODE = Uint8Array.of(1), EMPTY = hash(new Uint8Array(0));

/** RFC 6962 as accumulator.ts has it, for a log that grows for years: appending and the root take log n steps, and the root of any earlier size can be made again. */
export class LogTree {
  /** `levels[h][i]`: the root over the leaves from i·2^h on, whole subtrees only. Twice the leaves in all. */
  readonly #levels: Uint8Array[][] = [[]];

  get size(): number { return this.#levels[0]!.length; }

  append(leaf: Uint8Array): number {
    const at = this.size;
    this.#levels[0]!.push(hash(LEAF, leaf));
    for (let h = 0; this.#levels[h]!.length % 2 === 0; h++) {
      const l = this.#levels[h]!;
      (this.#levels[h + 1] ??= []).push(hash(NODE, l[l.length - 2]!, l[l.length - 1]!));
    }
    return at;
  }

  root(size = this.size): Uint8Array {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.size) throw new RangeError(`size ${size} of ${this.size}`);
    return size === 0 ? EMPTY : this.#over(0, size);
  }

  /** The audit path of leaf `index` in the log as it was at `size`. */
  prove(index: number, size = this.size): Uint8Array[] {
    if (!Number.isSafeInteger(index) || index < 0 || index >= size || size > this.size) throw new RangeError(`leaf ${index} of ${size}`);
    const path: Uint8Array[] = [];
    for (let from = 0, n = size; n > 1;) {
      const k = half(n);
      if (index < from + k) { path.push(this.#over(from + k, n - k)); n = k; } else { path.push(this.#over(from, k)); from += k; n -= k; }
    }
    return path.reverse();
  }

  /** Over `n` leaves from `from` on, which is a multiple of the largest power of two in n. */
  #over(from: number, n: number): Uint8Array {
    const h = Math.log2(n);
    if (Number.isInteger(h)) return this.#levels[h]![from / n]!;
    const k = half(n);
    return hash(NODE, this.#over(from, k), this.#over(from + k, n - k));
  }
}
/** The largest power of two under n. */
const half = (n: number): number => 2 ** Math.ceil(Math.log2(n) - 1);

/** What an attester signs of its log: how long it was when `period` (a day) began. */
export interface LogHead { network: string; attester: Hex; period: number; size: number; root: Hex; sig: Hex }

const HEAD_DOMAIN = 'neuron-open-log-v1';
function uvarint(n: number): Uint8Array {
  const out: number[] = [];
  let v = n;
  do { const b = v % 128; v = Math.floor(v / 128); out.push(v > 0 ? b | 0x80 : b); } while (v > 0);
  return Uint8Array.from(out);
}
function headMessage(h: Omit<LogHead, 'sig'>): Uint8Array {
  const net = utf8ToBytes(h.network);
  return concatBytes(utf8ToBytes(HEAD_DOMAIN), uvarint(net.length), net, hexToBytes(h.attester), uvarint(h.period), uvarint(h.size), hexToBytes(h.root));
}
/** What a client would fetch: the signed fields and the signature. */
export const headBytes = (h: LogHead): number => headMessage(h).length - HEAD_DOMAIN.length + 64;

export function signHead(network: string, period: number, size: number, root: Uint8Array, key: KeyPair): LogHead {
  const h = { network, attester: key.pub, period, size, root: bytesToHex(root) };
  return { ...h, sig: sign(headMessage(h), key.priv) };
}

const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0, HASH = /^[0-9a-f]{64}$/, SIG = /^[0-9a-f]{128}$/;
export function headValid(h: LogHead, network: string, trusted: ReadonlySet<Hex>): boolean {
  if (!h || h.network !== network || !trusted.has(h.attester) || !isCount(h.size) || !isCount(h.period)) return false;
  if (typeof h.root !== 'string' || !HASH.test(h.root) || typeof h.sig !== 'string' || !SIG.test(h.sig)) return false;
  return verify(h.sig, headMessage(h), h.attester);
}

/** Is `openHash` leaf `index` of the log this head commits to? The head's signature is checked first: a path does not bind the size. */
export const inLog = (h: LogHead, openHash: Uint8Array, index: number, proof: Uint8Array[]): boolean => verifyMerkleProof(hexToBytes(h.root), openHash, index, h.size, proof);

/** One valid head of every trusted attester, added up; undefined while one is missing, for that is not zero. */
export function countFromHeads(heads: readonly LogHead[], network: string, trusted: ReadonlySet<Hex>, period: number): number | undefined {
  const seen = new Map<Hex, number>();
  for (const h of heads) {
    if (h.period !== period || !headValid(h, network, trusted) || seen.has(h.attester)) return undefined;
    seen.set(h.attester, h.size);
  }
  return seen.size === trusted.size ? [...seen.values()].reduce((a, b) => a + b, 0) : undefined;
}

/** Two heads by one attester for one (period, size) with different roots: self-incriminating, like a forked chain. */
export function headsEquivocate(a: LogHead, b: LogHead, network: string, trusted: ReadonlySet<Hex>): boolean {
  return headValid(a, network, trusted) && headValid(b, network, trusted)
    && a.attester === b.attester && a.period === b.period && a.size === b.size && a.root !== b.root;
}

/**
 * In whose log an open stands. The open rule asks for one judge at least, and an open may bring two: then it is the one with the lowest key, or it would be counted twice.
 * The caller has checked the open (`checkOpenBlock`).
 */
export function judgeOf(open: BlockContent, policy: QuorumPolicy): Hex | undefined {
  const subject = { accountId: open.accountId, claimHash: open.identityCommitment ?? '', at: open.timestamp };
  const judges = (open.attestations ?? []).filter(a => a.type === PERSONHOOD_JUDGED && countsUnder(a, subject, policy)).map(a => a.attesterPub);
  return open.type === 'open' && judges.length > 0 ? judges.reduce((a, b) => (b < a ? b : a)) : undefined;
}
