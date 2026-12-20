import { describe, it, expect } from 'vitest';
import { prunePlan, type ResolutionView } from './pruning.js';
import type { Block } from './block.js';

const YEAR = 365 * 24 * 3600 * 1000;
const T0 = Date.UTC(2026, 0, 1);

/** Shape-only blocks: the rule reads type, index, timestamp and hash, nothing signed. */
function chainOf(spec: Array<[Block['type'], number]>): Block[] {
  return spec.map(([type, years], index) => ({
    type, index, timestamp: T0 + Math.round(years * YEAR), hash: `h${index}`,
  }) as unknown as Block);
}
const all: ResolutionView = { sendResolved: () => true, receiveSettled: () => true };

describe('prunePlan — which payments a holder may drop (DECISIONS → Pruning, D20)', () => {
  it('drops resolved payments once a checkpoint ≥ 10 periods later covers them, and nothing else', () => {
    const c = chainOf([
      ['open', 0], ['send', 0.2], ['receive', 0.3], ['update', 0.4], ['nft-mint', 0.5],
      ['checkpoint', 1.01], ['send', 1.5],
      ['checkpoint', 10.5], ['send', 10.6],
      ['checkpoint', 11.01], ['receive', 11.2],
    ]);
    const p = prunePlan(c, all, YEAR, 10);
    // Period 0's payments go (checkpoint at period 10/11); period 1's need period 11: the cp at 11.01 covers them.
    expect(p.drop).toEqual([1, 2, 6]);
    // open, update, nft-mint never; the checkpoints are each the first of their period.
    expect(p.permanentCheckpoints).toEqual([5, 7, 9]);
  });

  it('counts whole periods of the account\'s own clock: period 9 is not enough, period 10 is', () => {
    const c = chainOf([['open', 0], ['send', 0.5], ['update', 9], ['checkpoint', 9.99], ['send', 10.45]]);
    expect(prunePlan(c, all, YEAR, 10).drop).toEqual([]);
    const d = chainOf([['open', 0], ['send', 0.5], ['update', 9], ['checkpoint', 10.01], ['send', 10.7]]);
    expect(prunePlan(d, all, YEAR, 10).drop).toEqual([1]);
  });

  it('a checkpoint BEFORE the payment never covers it, however late the payment is dated', () => {
    // A back-dated send after a checkpoint: index order, not time, decides coverage.
    const c = chainOf([['open', 0], ['checkpoint', 20.1], ['send', 0.1], ['send', 20.5]]);
    expect(prunePlan(c, all, YEAR, 10).drop).toEqual([]);
  });

  it('an unresolved payment is held back, never dropped (D21: wait until claimed, recalled or pooled)', () => {
    const c = chainOf([['open', 0], ['send', 0.2], ['receive', 0.3], ['update', 9], ['checkpoint', 11.1], ['send', 11.2]]);
    const view: ResolutionView = { sendResolved: () => false, receiveSettled: () => false };
    const p = prunePlan(c, view, YEAR, 10);
    expect(p.drop).toEqual([]);
    expect(p.heldBack).toEqual([1, 2]);
  });

  it('keeps forever only the first checkpoint of each period; later ones go under the payment rule', () => {
    const c = chainOf([
      ['open', 0], ['checkpoint', 1.1], ['checkpoint', 1.5], ['checkpoint', 1.9],
      ['update', 12], ['checkpoint', 12.1], ['send', 12.2],
    ]);
    const p = prunePlan(c, all, YEAR, 10);
    expect(p.permanentCheckpoints).toEqual([1, 5]);
    expect(p.drop).toEqual([2, 3]);
  });

  it('never drops the head, the latest checkpoint or its parent (a G2 anchor and anchorParent)', () => {
    const c = chainOf([['open', 0], ['send', 0.1], ['send', 0.2], ['checkpoint', 11.5]]);
    const p = prunePlan(c, all, YEAR, 10);
    // index 2 is the latest checkpoint's parent, 3 the head and that checkpoint.
    expect(p.drop).toEqual([1]);
  });

  it('refuses to judge a chain that already has a gap', () => {
    const c = chainOf([['open', 0], ['send', 0.1], ['checkpoint', 11.5], ['send', 11.6]]);
    expect(prunePlan([c[0]!, c[2]!, c[3]!], all, YEAR, 10).drop).toEqual([]);
  });

  it('is a function of the chain and the view: the same on every holder', () => {
    const c = chainOf([['open', 0], ['send', 0.2], ['receive', 0.3], ['checkpoint', 10.9], ['send', 11.0]]);
    const a = prunePlan(c, all, YEAR, 10);
    const b = prunePlan([...c], all, YEAR, 10);
    expect(a).toEqual(b);
  });
});
