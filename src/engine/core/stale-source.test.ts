import { describe, it, expect } from 'vitest';
import {
  anchorsAround, firstPermanentAfter, isPermanentCheckpoint, permanentCheckpoints, retentionMs, sourceDatedOut,
  SOURCE_DATE_SLACK_MS,
} from './stale-source.js';
import type { Block } from './block.js';

const YEAR = 365 * 24 * 3600 * 1000;
const T0 = Date.UTC(2026, 0, 1);
const CLOCK = { periodMs: YEAR, retentionPeriods: 10 };
const H = retentionMs(CLOCK);
const blocks = (spec: Array<[Block['type'], number, number?]>): Block[] =>
  spec.map(([type, years, index], i) => ({ type, index: index ?? i, timestamp: T0 + Math.round(years * YEAR), hash: `h${i}` }) as unknown as Block);

describe('stale-source — dating a receive against its send on cosigner-dated anchors', () => {
  it('permanent = the first checkpoint of each period of the chain\'s own clock', () => {
    const c = blocks([['open', 0], ['checkpoint', 0.5], ['checkpoint', 0.9], ['send', 1], ['checkpoint', 1.2], ['checkpoint', 3.999], ['checkpoint', 4]]);
    expect(permanentCheckpoints(c, YEAR).map(p => p.index)).toEqual([1, 4, 5, 6]);
    expect(isPermanentCheckpoint(T0 + 1.9 * YEAR, T0, { index: 4, timestamp: T0 + 1.2 * YEAR }, YEAR)).toBe(false);
    expect(isPermanentCheckpoint(T0 + 2 * YEAR, T0, { index: 4, timestamp: T0 + 1.2 * YEAR }, YEAR)).toBe(true);
  });

  it('a pruned chain reads the same anchors: dropping payments and superseded checkpoints moves none', () => {
    const full = blocks([
      ['open', 0], ['receive', 0.1], ['checkpoint', 0.5], ['checkpoint', 0.9], ['send', 1], ['checkpoint', 1.2], ['receive', 1.3],
      ['checkpoint', 12], ['receive', 12.1],
    ]);
    const pruned = full.filter(b => ![1, 3, 4].includes(b.index));
    expect(permanentCheckpoints(pruned, YEAR)).toEqual(permanentCheckpoints(full, YEAR));
    for (const i of [6, 8, 9]) {
      expect(anchorsAround(permanentCheckpoints(pruned, YEAR), i)).toEqual(anchorsAround(permanentCheckpoints(full, YEAR), i));
    }
  });

  it('anchors: the latest permanent checkpoint below an index and the first above it', () => {
    const p = [{ index: 3, timestamp: 30 }, { index: 7, timestamp: 70 }, { index: 9, timestamp: 90 }];
    expect(anchorsAround(p, 1)).toEqual({ before: undefined, after: 30 });
    expect(anchorsAround(p, 5)).toEqual({ before: 30, after: 70 });
    expect(anchorsAround(p, 7)).toEqual({ before: 30, after: 90 });   // a checkpoint is never its own anchor
    expect(anchorsAround(p, 10)).toEqual({ before: 90, after: undefined });
    expect([0, 3, 4, 9, 10].map(i => firstPermanentAfter(p, i))).toEqual([0, 1, 1, 3, 3]);
  });

  it('STALE at exactly a retention less the slack; ACAUSAL when the next checkpoint predates the send by more than the slack', () => {
    const s = T0 + 5 * YEAR;
    expect(sourceDatedOut(s, {}, CLOCK)).toBeUndefined();                                   // no checkpoint: nothing to date by
    expect(sourceDatedOut(s, { before: s + H - SOURCE_DATE_SLACK_MS - 1 }, CLOCK)).toBeUndefined();
    expect(sourceDatedOut(s, { before: s + H - SOURCE_DATE_SLACK_MS }, CLOCK)).toBe('stale');
    expect(sourceDatedOut(s, { after: s - SOURCE_DATE_SLACK_MS }, CLOCK)).toBeUndefined();
    expect(sourceDatedOut(s, { after: s - SOURCE_DATE_SLACK_MS - 1 }, CLOCK)).toBe('acausal');
    // An honest receive: its send admitted at most 5 min early, the checkpoint dated by its cosigners afterwards.
    expect(sourceDatedOut(s, { before: s - YEAR, after: s - 5 * 60_000 }, CLOCK)).toBeUndefined();
  });
});
