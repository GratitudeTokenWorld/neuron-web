/**
 * The hourly question for a file in slices (docs/research/2027-01-01/pieces.md §4, §10 step 6). Its holders have different bytes, so their answers are not compared one with another: each must fit what ten others say
 * (engine/content/slices.ts → sliceWord), or what this device works out itself from the part it has.
 *
 * With a copy of the part here, shown to be right, a wrong answer is known as one. Without it nobody is blamed on the sums alone: whoever seems wrong is asked for the slice itself, which bears its own name. If one of them has
 * the right one, the sums were made to look so by others, and they say nothing about anybody.
 */
import { SLICES_NEEDED, sliceLength, sliceWord, wordFrom, wordsSay } from '../../engine/content/slices';
import { PeerRefusal, type SmokeStore } from '../smoke-store';
import { hex, sliceAsk, sliceRange } from '../smoke/shelf';
import { SLICE_LIST_PARTS, type SlicedPart } from '../smoke/slice-list';

/** One part of a file, the `index`-th, asked about in one sweep. `tag`: a name for it that is the same for all its slices. `bytes`: of each slice. */
export interface ListedPart { index: number; tag: string; bytes: number; nameOf: (number: number) => string }
/** With the name of the part itself, which its owner knows. */
export interface DrawnPart extends ListedPart { cid: string }
export const partOfRow = (list: string, index: number, row: SlicedPart): ListedPart =>
  ({ index, tag: `${list.slice(-12)}${index % SLICE_LIST_PARTS}`, bytes: sliceLength(row.size), nameOf: number => row.slices[number]!.cid });
export const askAbout = (p: ListedPart, number: number): string => sliceAsk({ cid: p.nameOf(number), number, tag: p.tag });
export interface SliceSaid { pub: string; number: number; word: Uint8Array }

export interface SliceJudgeDeps {
  store: Pick<SmokeStore, 'localRange' | 'getBlock' | 'fetchBlockFromProvider' | 'verifyBlockIntegrity'>;
  addrOf: (pub: string) => string;
  /** One more slice may be fetched in this sweep. */
  mayFetch: () => boolean;
  lose: (pub: string, why: string) => void;
  /** It is to be asked for its slice in a later sweep (data-checks.ts). */
  doubt: (pub: string) => void;
  random: () => number;
}

/** The words of the part's own ten slices, from the part as it is here; undefined: it is not. */
export async function ownWords(store: Pick<SmokeStore, 'localRange'>, ask: string, p: DrawnPart): Promise<Uint8Array[] | undefined> {
  const [start, end] = sliceRange(ask, p.tag, p.bytes), out: Uint8Array[] = [];
  for (let n = 0; n < SLICES_NEEDED; n++) {
    const got = await store.localRange(p.cid, n * p.bytes + start, n * p.bytes + end).catch(() => null);
    if (!got) return undefined;
    const bytes = new Uint8Array(end - start);          // the last ones of a short part are filled up with zeros
    bytes.set(got);
    out.push(sliceWord(ask, p.tag, n, p.bytes, bytes));
  }
  return out;
}

/** Returns who has the right one as this device's own copy of the part shows; undefined: it has none to hold them against. */
export async function judgeSlices(deps: SliceJudgeDeps, ask: string, p: DrawnPart, said: readonly SliceSaid[]): Promise<string[] | undefined> {
  const { store, random } = deps;
  if (said.length === 0) return undefined;
  const own = await ownWords(store, ask, p);
  if (own) {
    const wrong = said.filter(s => hex(s.word) !== hex(wordFrom(own, s.number)));
    const right = said.filter(s => !wrong.includes(s)).map(s => s.pub);
    if (wrong.length === 0) return right;
    const whole = await store.getBlock(p.cid).catch(() => null);
    if (whole && await store.verifyBlockIntegrity(p.cid, whole)) { for (const s of wrong) deps.lose(s.pub, 'what it has is not its slice'); return right; }
    // This device's copy is the damaged one: they are held against each other.
  }
  const say = wordsSay(new Map(said.map(s => [s.number, s.word])), [], random);
  if ('all' in say && say.all === 'fit') return undefined;
  // Too few to tell, or too many that do not fit: one after the other is asked for the slice itself.
  const open = said.filter(s => !('wrong' in say) || say.wrong.includes(s.number)).map(s => ({ s, r: random() })).sort((a, b) => a.r - b.r).map(x => x.s);
  if ('all' in say && said.length <= SLICES_NEEDED) open.length = Math.min(1, open.length);
  while (open.length > 0) {
    if (!deps.mayFetch()) { for (const s of open) deps.doubt(s.pub); return undefined; }
    const s = open.shift()!, is = await fetchSlice(store, deps.addrOf(s.pub), p.nameOf(s.number));
    if (is === 'gone') deps.lose(s.pub, 'it says it does not have it');
    else if (is === 'wrong') deps.lose(s.pub, 'it sent wrong bytes');
    else if (is === 'silent') deps.doubt(s.pub);
    else if ('wrong' in say) {
      for (const o of said) if (o !== s) deps.doubt(o.pub);
      return undefined;
    }
  }
  return undefined;
}

/**
 * For who looks after the file of an absent owner (watch.ts, stand-in.ts): whose slice of one part is wrong as far as the sums show, and how many can be right at most. Nobody is blamed here, so nothing is fetched: a wrong count has a needless
 * look taken. `proven`: the asker's own number.
 */
export function rightAtMost(words: ReadonlyMap<number, Uint8Array>, proven: readonly number[], random: () => number): { wrong: number[]; atMost: number } {
  const say = wordsSay(words, proven, random);
  if ('wrong' in say) return { wrong: say.wrong, atMost: words.size - say.wrong.length };
  // Up to ten always fit, and count as they say. Of more that do not fit, fewer are right than would have shown who is (slices.ts -> wordsSay).
  return { wrong: [], atMost: say.all === 'fit' || words.size <= SLICES_NEEDED ? words.size : Math.ceil((words.size + SLICES_NEEDED) / 2) - 1 };
}

export async function fetchSlice(store: Pick<SmokeStore, 'fetchBlockFromProvider' | 'verifyBlockIntegrity'>, addr: string, cid: string): Promise<'right' | 'wrong' | 'gone' | 'silent'> {
  try { return await store.verifyBlockIntegrity(cid, await store.fetchBlockFromProvider(addr, cid, 60_000)) ? 'right' : 'wrong'; } catch (e) { return e instanceof PeerRefusal ? 'gone' : 'silent'; }
}
