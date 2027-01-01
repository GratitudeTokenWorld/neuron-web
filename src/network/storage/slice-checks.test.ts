import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { slicesOf, sliceLength, SLICES_MAX } from '../../engine/content/slices';
import { PeerRefusal } from '../smoke-store';
import { askedSlice, askOf, localShelfWord, parseShelfQuestion, sliceAsk, wordBytes } from '../smoke/shelf';
import { judgeSlices, rightAtMost, type DrawnPart, type SliceSaid } from './slice-checks';

const part = Uint8Array.from({ length: 60_007 }, (_, i) => (i * 31 + (i >> 7)) & 255), made = slicesOf(part, Array.from({ length: SLICES_MAX }, (_, i) => i)), bytes = sliceLength(part.length);
const p: DrawnPart = { index: 0, tag: 'list0', cid: 'part', bytes, nameOf: n => `s${n}` }, ask = askOf('me', '0'.repeat(32));
/** What a holder says that has these bytes as its slice. */
const says = async (number: number, has: Uint8Array): Promise<SliceSaid> => ({
  pub: `h${number}`, number,
  word: wordBytes(await localShelfWord({ size: async () => has.length, read: async (_, a = 0, b = has.length) => has.slice(a, b) }, ask, sliceAsk({ cid: `s${number}`, number, tag: p.tag }))),
});
const all = (n: number) => Promise.all(Array.from({ length: n }, (_, i) => says(i + 5, made[i + 5]!)));
const other = (n: number) => made[n]!.map(x => x ^ 0x5a);

/** `here`: the part as this device has it. `gives`: what a holder sends when it is asked for its slice whole. */
async function judge(said: SliceSaid[], here: Uint8Array | null, gives: (n: number) => Uint8Array | 'gone' | 'silent' = n => made[n]!, fetches = 20) {
  const lost: string[] = [], doubted: string[] = [], asked: string[] = [];
  let seed = 7;
  await judgeSlices({
    store: {
      localRange: async (_, a, b) => here && here.slice(a, b), getBlock: async () => here,
      fetchBlockFromProvider: async addr => { asked.push(addr); const g = gives(Number(addr.slice(1))); if (g === 'gone') throw new PeerRefusal(); if (g === 'silent') throw new Error('timeout'); return g; },
      verifyBlockIntegrity: async (cid, b) => String(b) === String(cid === 'part' ? part : made[Number(cid.slice(1))]!),
    },
    addrOf: pub => pub, mayFetch: () => fetches-- > 0, lose: pub => { lost.push(pub); }, doubt: pub => { doubted.push(pub); }, random: () => (seed = (seed * 48271) % 2147483647) / 2147483647,
  }, ask, p, said);
  return { lost: lost.sort(), doubted: doubted.sort(), asked: asked.sort() };
}
const nothing = { lost: [], doubted: [], asked: [] };

describe('the hourly question about slices', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('honest holders are believed, with a copy of the part here and without, and nothing is fetched', async () => {
    const said = await all(40);
    expect(await judge(said, part)).toEqual(nothing);
    expect(await judge(said, null)).toEqual(nothing);
  });

  it('with the part here one wrong answer is known at once, even of a single holder', async () => {
    expect(await judge([await says(33, other(33))], part)).toEqual({ ...nothing, lost: ['h33'] });
    expect(await judge([await says(33, made[34]!)], part)).toEqual({ ...nothing, lost: ['h33'] });   // somebody else's slice
    expect(await judge([await says(33, made[33]!.slice(0, -1))], part)).toEqual({ ...nothing, lost: ['h33'] });
  });

  it('a damaged copy here judges nobody: they are held against each other, and who is wrong is asked for its slice', async () => {
    const damaged = part.map(x => x ^ 1), said = [...await all(30), await says(60, other(60))];
    expect(await judge(said, damaged, n => (n === 60 ? other(60) : made[n]!))).toEqual({ lost: ['h60'], doubted: [], asked: ['h60'] });
  });

  it('without the part: who seems wrong and has the right slice is not blamed, and the others are looked at', async () => {
    const said = [...await all(30), { ...await says(60, made[60]!), word: new Uint8Array(8).fill(9) }];
    const r = await judge(said, null);
    expect([r.lost, r.asked, r.doubted.length]).toEqual([[], ['h60'], 30]);
    // One that says it has none, or nothing.
    expect(await judge(said, null, n => (n === 60 ? 'gone' : made[n]!))).toEqual({ lost: ['h60'], doubted: [], asked: ['h60'] });
    expect(await judge(said, null, n => (n === 60 ? 'silent' : made[n]!))).toEqual({ lost: [], doubted: ['h60'], asked: ['h60'] });
    // No fetch left in this sweep: a later one.
    expect(await judge(said, null, undefined, 0)).toEqual({ lost: [], doubted: ['h60'], asked: [] });
  });

  it('with ten or fewer there is nothing to compare: one is asked for its slice', async () => {
    const r = await judge([...await all(9), await says(60, other(60))], null);
    expect([r.lost, r.doubted, r.asked.length]).toEqual([[], [], 1]);
  });

  it('who looks after another\'s file: how many can be right at most, also when too many lie to tell who', async () => {
    const words = async (good: number, bad: number) => new Map([...await all(good), ...await Promise.all(Array.from({ length: bad }, (_, i) => says(69 - i, other(69 - i))))].map(s => [s.number, s.word]));
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647, count = async (good: number, bad: number) => { const r = rightAtMost(await words(good, bad), [5], random); return [r.atMost, r.wrong.length]; };
    expect(await count(40, 0)).toEqual([40, 0]);
    expect(await count(35, 6)).toEqual([35, 6]);
    const [most] = await count(20, 20);
    expect(most).toBeGreaterThanOrEqual(20);
    expect(most).toBeLessThan(25);
    expect(await count(6, 3)).toEqual([9, 0]);
  });

  it('a question names a slice by name, number and part, and nothing else with a dot', () => {
    const q = (b: string) => parseShelfQuestion(JSON.stringify({ owner: 'me', to: 'addr', ts: 1, nonce: '0'.repeat(32), blocks: [b], sig: 's' }));
    const s = { cid: 'bafk1', number: 69, tag: 'list12' };
    expect(askedSlice(sliceAsk(s))).toEqual(s);
    expect(q(sliceAsk(s))).not.toBeNull();
    for (const bad of ['bafk1.70.a', 'bafk1.5', 'bafk1.5.a.b', 'bafk1.5.a|b', '.5.a', 'bafk1.-1.a', `bafk1.5.${'a'.repeat(25)}`]) expect(q(bad)).toBeNull();
  });
});
