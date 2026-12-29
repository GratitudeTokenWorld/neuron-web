import { describe, expect, it } from 'vitest';
import { generateKeyPair } from '../core/keys.js';
import { blockName, FILE_WORD, fileWord, lineOf, namedBlocks, pairSecret, type PieceBlock } from './line-names.js';

const owner = generateKeyPair(), holder = generateKeyPair(), stranger = generateKeyPair();
const block = (cid: string, size = 1000, pieces = 'aa'.repeat(32)): PieceBlock => ({ cid, size, pieces });
const f = [block('one'), block('two', 500)], g = [block('three', 70)];

describe('the names of blocks on a line', () => {
  const ours = pairSecret('testnet', owner, holder.pub);

  it('are the same from both sides and nobody else\'s, on this network only', () => {
    expect(pairSecret('testnet', holder, owner.pub)).toBe(ours);
    for (const other of [pairSecret('mainnet', owner, holder.pub), pairSecret('testnet', stranger, owner.pub), pairSecret('testnet', stranger, holder.pub)]) {
      expect(blockName(other, 'one')).not.toBe(blockName(ours, 'one'));
    }
    expect(() => pairSecret('testnet', owner, '02' + 'ff'.repeat(32))).toThrow();
  });

  it('make one root in whatever order the files come, with a shared block counted once', () => {
    expect(lineOf(ours, [f, g])).toEqual(lineOf(ours, [g, [...f].reverse()]));
    expect(lineOf(ours, [f, g]).bytes).toBe(1570);
    expect(lineOf(ours, [f, [...g, f[0]!]])).toEqual(lineOf(ours, [f, g]));
    expect(namedBlocks(ours, [f, f])).toHaveLength(2);
    expect(JSON.stringify(namedBlocks(ours, [f]).map(b => b.name))).not.toContain('one');
  });

  it('change with any byte, size or block, and so does the word for a file', () => {
    const word = fileWord(ours, f), root = lineOf(ours, [f]).filesRoot;
    expect(word).toMatch(new RegExp(`^[0-9a-f]{${FILE_WORD}}$`));
    expect(fileWord(ours, [...f].reverse())).toBe(word);
    expect(fileWord(pairSecret('testnet', owner, stranger.pub), f)).not.toBe(word);
    for (const bent of [[f[0]!], [block('one', 1000, 'ab'.repeat(32)), f[1]!], [block('one', 999), f[1]!], [block('uno'), f[1]!]]) {
      expect(fileWord(ours, bent)).not.toBe(word);
      expect(lineOf(ours, [bent]).filesRoot).not.toBe(root);
    }
  });
});
