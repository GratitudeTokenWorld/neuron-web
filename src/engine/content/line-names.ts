/**
 * What a line's `filesRoot` is made of (day-pay.ts; docs/research/2026-12-29/check-to-payment.md §2): the blocks a holder keeps for an owner, under names
 * only the two of them can make. A relay tells anybody whose file a block is, so a block's own name would tell a checker or a referee which files they are.
 */

import { p256 } from '@noble/curves/p256';
import { bytesToHex, hashHex, hexToBytes, utf8ToBytes, type Hex } from '../core/hash.js';
import { filesTree, type ShelfBlock } from './shelf-root.js';

/** One block of a file, as both sides know it. `pieces`: the root over its pieces. */
export interface PieceBlock { cid: string; size: number; pieces: Hex }

/** The same from either side. Throws on a key that is none. */
export function pairSecret(network: string, mine: { pub: Hex; priv: Hex }, other: Hex): Hex {
  const shared = bytesToHex(p256.getSharedSecret(hexToBytes(mine.priv), hexToBytes(other), true));
  return hashHex(utf8ToBytes(`line-names-v1|${network}|${[mine.pub, other].sort().join('|')}|${shared}`));
}

export const blockName = (secret: Hex, cid: string): Hex => hashHex(utf8ToBytes(`block-name-v1|${secret}|${cid}`));

/** Each block once: two files of the same bytes share theirs. */
export function namedBlocks(secret: Hex, files: ReadonlyArray<readonly PieceBlock[]>): ShelfBlock[] {
  const out = new Map<string, ShelfBlock>();
  for (const f of files) for (const b of f) if (!out.has(b.cid)) out.set(b.cid, { ...b, name: blockName(secret, b.cid) });
  return [...out.values()];
}

export function lineOf(secret: Hex, files: ReadonlyArray<readonly PieceBlock[]>): { filesRoot: Hex; bytes: number } {
  const { hash, sum } = filesTree(namedBlocks(secret, files)).root;
  return { filesRoot: hash, bytes: sum };
}

/** Hex characters of a {@link fileWord}. */
export const FILE_WORD = 16;
/** One file as one side has it: equal on both when they have the same blocks with the same bytes. Secret, so it tells nobody else anything. */
export const fileWord = (secret: Hex, blocks: readonly PieceBlock[]): string =>
  hashHex(utf8ToBytes(`file-word-v1|${secret}|${blocks.map(b => `${b.cid},${b.size},${b.pieces}`).sort().join('|')}`)).slice(0, FILE_WORD);
