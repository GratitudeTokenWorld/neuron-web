import { describe, it, expect } from 'vitest';
import { prunePlan, type ResolutionView } from './pruning.js';
import { anchorsAround, permanentCheckpoints, sourceDatedOut, SOURCE_DATE_SLACK_MS } from './stale-source.js';
import type { Block } from './block.js';

const YEAR = 365 * 24 * 3600 * 1000;
const T0 = Date.UTC(2026, 0, 1);
const CLOCK = { periodMs: YEAR, retentionPeriods: 10 };

/** Shape-only blocks: the rule reads type, index, timestamp, hash and sourceHash, nothing signed. */
function chainOf(spec: Array<[Block['type'], number, string?]>): Block[] {
  return spec.map(([type, years, sourceHash], index) => ({
    type, index, timestamp: T0 + Math.round(years * YEAR), hash: `h${index}`, ...(sourceHash ? { sourceHash } : {}),
  }) as unknown as Block);
}
const all: ResolutionView = { sendResolved: () => true, receiveReleased: () => true };

describe('prunePlan — which payments a holder may drop (DECISIONS → Pruning, D20)', () => {
  it('drops a payment once the latest permanent checkpoint is a whole retention after the first one that follows it', () => {
    const c = chainOf([
      ['open', 0], ['send', 0.2], ['receive', 0.3], ['update', 0.4], ['nft-mint', 0.5],
      ['checkpoint', 1.01], ['send', 1.5],
      ['checkpoint', 10.5], ['send', 10.6],
      ['checkpoint', 11.01], ['receive', 11.2],
    ]);
    const p = prunePlan(c, all, YEAR, 10);
    // Bracketed by the checkpoints at 1.01 and 11.01 (10.0 apart). The send at 1.5 is followed by 10.5: 0.51 apart.
    expect(p.drop).toEqual([2]);
    expect(p.dropSends).toEqual([1]);
    // open, update, nft-mint never; the checkpoints are each the first of their period.
    expect(p.permanentCheckpoints).toEqual([5, 7, 9]);
  });

  it('measures between cosigner-dated checkpoints: one millisecond short keeps the payment', () => {
    const short = chainOf([['open', 0], ['receive', 0.5], ['checkpoint', 1.2], ['update', 9], ['checkpoint', 11.2], ['send', 11.3]]);
    short[4] = { ...short[4]!, timestamp: short[4]!.timestamp - 1 };
    expect(prunePlan(short, all, YEAR, 10).drop).toEqual([]);
    const enough = chainOf([['open', 0], ['receive', 0.5], ['checkpoint', 1.2], ['update', 9], ['checkpoint', 11.2], ['send', 11.3]]);
    expect(prunePlan(enough, all, YEAR, 10).drop).toEqual([1]);
  });

  it('a payment\'s own timestamp buys nothing: back-dated 20 years, it is still dated by the checkpoints around it', () => {
    // Written after the year-20 checkpoint and claiming year 0: only a checkpoint AFTER it starts its clock.
    const c = chainOf([['open', 0], ['checkpoint', 20.1], ['receive', 0.1], ['send', 20.5], ['checkpoint', 21.2], ['send', 21.3]]);
    const p = prunePlan(c, all, YEAR, 10);
    expect(p.drop).toEqual([]);
    expect(p.dropSends).toEqual([]);
  });

  it('an unresolved send and an unreleased receive are held back, never dropped', () => {
    const c = chainOf([['open', 0], ['send', 0.2], ['receive', 0.3], ['checkpoint', 1.1], ['update', 9], ['checkpoint', 11.1], ['send', 11.2]]);
    const p = prunePlan(c, { sendResolved: () => false, receiveReleased: () => false }, YEAR, 10);
    expect(p.drop).toEqual([]);
    expect(p.dropSends).toEqual([]);
    expect(p.heldBack).toEqual([1, 2]);
  });

  it('a receive is kept while the chain repeats its source below the checkpoint that makes it old enough', () => {
    // r1 (index 1) and a repeat (index 3) of the same send: dropping r1 would let a pruned holder take the repeat for the first.
    const c = chainOf([
      ['open', 0], ['receive', 0.2, 'src'], ['checkpoint', 1.1], ['receive', 5, 'src'],
      ['checkpoint', 11.1], ['receive', 11.2, 'src'], ['checkpoint', 21.2], ['send', 21.3],
    ]);
    const released = (h: string) => h === 'h1';   // only the first ever credits
    const p = prunePlan(c, { sendResolved: () => true, receiveReleased: released }, YEAR, 10);
    expect(p.drop).toEqual([]);
    expect(p.heldBack).toEqual([1, 3]);   // index 5 is not old enough yet
    // Without the repeat inside the window the first goes; one ABOVE the closing checkpoint does not hold it.
    const d = chainOf([
      ['open', 0], ['receive', 0.2, 'src'], ['checkpoint', 1.1], ['update', 5],
      ['checkpoint', 11.1], ['receive', 11.2, 'src'], ['checkpoint', 21.2], ['send', 21.3],
    ]);
    expect(prunePlan(d, { sendResolved: () => true, receiveReleased: released }, YEAR, 10).drop).toEqual([1]);
  });

  it('keeps forever only the first checkpoint of each period; later ones go under the age rule', () => {
    const c = chainOf([
      ['open', 0], ['checkpoint', 1.1], ['checkpoint', 1.5], ['checkpoint', 1.9],
      ['checkpoint', 2.1], ['update', 12], ['checkpoint', 12.1], ['send', 12.2],
    ]);
    const p = prunePlan(c, all, YEAR, 10);
    expect(p.permanentCheckpoints).toEqual([1, 4, 6]);
    expect(p.drop).toEqual([2, 3]);
  });

  it('never drops the head, the latest checkpoint or its parent (a G2 anchor and anchorParent)', () => {
    const c = chainOf([['open', 0], ['receive', 0.1], ['checkpoint', 1], ['receive', 1.1], ['receive', 1.2], ['checkpoint', 11.5]]);
    const p = prunePlan(c, all, YEAR, 10);
    // index 4 is the latest checkpoint's parent, 5 the head and that checkpoint; 3 follows the year-1 checkpoint.
    expect(p.drop).toEqual([1]);
  });

  it('refuses to judge a chain that already has a gap', () => {
    const c = chainOf([['open', 0], ['receive', 0.1], ['checkpoint', 1], ['checkpoint', 11.5], ['send', 11.6]]);
    expect(prunePlan(c, all, YEAR, 10).drop).toEqual([1]);
    expect(prunePlan([c[0]!, c[2]!, c[3]!, c[4]!], all, YEAR, 10).drop).toEqual([]);
  });

  it('is a function of the chain and the view: the same on every holder', () => {
    const c = chainOf([['open', 0], ['send', 0.2], ['receive', 0.3], ['checkpoint', 0.9], ['checkpoint', 10.9], ['send', 11.0]]);
    expect(prunePlan(c, all, YEAR, 10)).toEqual(prunePlan([...c], all, YEAR, 10));
  });

  it('PROPERTY: whenever a credited receive is dropped, every later receive of its send is stale (random chains)', () => {
    let seed = 7;
    const rand = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 2 ** 32; };
    let dropped = 0;
    for (let run = 0; run < 300; run++) {
      // A chain over ~40 years: checkpoints at random instants, receives between them.
      const spec: Array<[Block['type'], number, string?]> = [['open', 0]];
      let t = 0;
      const n = 6 + Math.floor(rand() * 30);
      for (let i = 0; i < n; i++) {
        t += rand() * 3;
        spec.push(rand() < 0.45 ? ['checkpoint', t] : ['receive', t, `s${i}`]);
      }
      spec.push(['checkpoint', t + rand() * 12], ['send', t + 13]);
      const c = chainOf(spec);
      const permanent = permanentCheckpoints(c, YEAR);
      const plan = prunePlan(c, all, YEAR, 10);
      for (const i of plan.drop) {
        if (c[i]!.type !== 'receive') continue;
        dropped++;
        // The receive was CREDITED, so its send was not dated after the next permanent checkpoint (the acausal rule).
        const { after } = anchorsAround(permanent, i);
        const latestSendTs = after! + SOURCE_DATE_SLACK_MS;
        expect(sourceDatedOut(latestSendTs, anchorsAround(permanent, i), CLOCK)).toBeUndefined();
        expect(sourceDatedOut(latestSendTs + 1, anchorsAround(permanent, i), CLOCK)).toBe('acausal');
        // A second receive of that send appended at the head — the earliest place a pruned holder can meet one.
        expect(sourceDatedOut(latestSendTs, anchorsAround(permanent, c.length), CLOCK), `run ${run} index ${i}`).toBe('stale');
        // …and anywhere above the checkpoint that closed the window.
        for (let j = i + 1; j < c.length; j++) {
          const anchors = anchorsAround(permanent, j);
          if (anchors.before !== undefined && anchors.before - after! >= 10 * YEAR) {
            expect(sourceDatedOut(latestSendTs, anchors, CLOCK)).toBe('stale');
          }
        }
      }
    }
    expect(dropped).toBeGreaterThan(50);   // not vacuous
  });
});
