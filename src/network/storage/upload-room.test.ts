import { describe, expect, it } from 'vitest';
import { spaceNow, whyNoRoom, type Offer } from './upload-room';

const GB = 1024 ** 3;
/** One person for each fill, each with 100 GB. */
const people = (...fills: number[]): Offer[] => fills.map((f, i) => ({ person: `p${i}`, capacityBytes: 100 * GB, usedBytes: f * 100 * GB }));
const all = (n: number, fill: number) => people(...Array<number>(n).fill(fill));
const nobody = { stores: 0, keeps: 0 };

describe('is there room for new files', () => {
  it('goes by the person in the middle', () => {
    expect(spaceNow([])).toEqual({ state: 'unknown', people: 0 });
    expect(spaceNow(all(30, 0.79)).state).toBe('open');
    expect(spaceNow(all(30, 0.8)).state).toBe('short');
    expect(spaceNow(all(30, 0.9)).state).toBe('full');
    expect(spaceNow(people(1, 0.1)).state).toBe('open');                       // one full device of two stops nobody
    expect(spaceNow(people(1, 1, 0.1)).state).toBe('full');
  });

  it('neither a third who claim endless empty space nor a third who claim to be full change the answer', () => {
    const vast = Array.from({ length: 14 }, (_, i) => ({ person: `liar${i}`, capacityBytes: 1e6 * GB, usedBytes: 0 }));
    expect(spaceNow([...all(30, 0.95), ...vast]).state).toBe('full');
    expect(spaceNow([...all(30, 0.4), ...people(...Array<number>(14).fill(1)).map(o => ({ ...o, person: `x${o.person}` }))]).state).toBe('open');
  });

  it('many devices of one person are one voice', () => {
    const mine = Array.from({ length: 50 }, () => ({ person: 'one', capacityBytes: 100 * GB, usedBytes: 0 }));
    expect(spaceNow([...all(5, 0.95), ...mine])).toMatchObject({ state: 'full', people: 6 });
  });

  it('numbers that are none, and offers of nothing, do not count', () => {
    expect(spaceNow([{ person: 'a', capacityBytes: '9' as never, usedBytes: 0 }, { person: 'b', capacityBytes: NaN, usedBytes: 0 }, { person: 'c', capacityBytes: 0, usedBytes: 0 }])).toEqual({ state: 'unknown', people: 0 });
    expect(spaceNow([{ person: 'a', capacityBytes: GB, usedBytes: 99 * GB }])).toMatchObject({ middle: 1 });
    expect(spaceNow([{ person: 'a', capacityBytes: GB, usedBytes: NaN }])).toMatchObject({ middle: 0 });
  });

  it('while it is short: what is free, or as much as one keeps', () => {
    const o = all(30, 0.85);
    expect(whyNoRoom(o, 0.5 * GB, nobody)).toBeUndefined();
    expect(whyNoRoom(o, 0.5 * GB, { stores: 6 * GB, keeps: 0 })).toMatch(/offer space/);
    expect(whyNoRoom(o, 5 * GB, { stores: 40 * GB, keeps: 90 * GB })).toBeUndefined();
    expect(whyNoRoom(o, 5 * GB, { stores: 41 * GB, keeps: 90 * GB })).toMatch(/offer space/);
    expect(whyNoRoom(all(30, 0.5), 5 * GB, { stores: 500 * GB, keeps: 0 })).toBeUndefined();
  });

  it('when it is full nobody stores more; a file in place of one as large still may', () => {
    const o = all(30, 0.92);
    expect(whyNoRoom(o, 1, { stores: 0, keeps: 1e6 * GB })).toMatch(/no room/);
    expect(whyNoRoom(o, GB, { grows: 0, stores: 5 * GB, keeps: 0 })).toBeUndefined();
    expect(whyNoRoom(o, GB, { grows: 1, stores: 5 * GB, keeps: 0 })).toMatch(/no room/);
  });

  it('ten people must have room for the whole file on one device; of fewer than twenty, half', () => {
    const big = (n: number, of: number) => people(...Array.from({ length: of }, (_, i) => (i < n ? 0.1 : 0.7)));
    expect(whyNoRoom(big(10, 40), 50 * GB, nobody)).toBeUndefined();
    expect(whyNoRoom(big(9, 40), 50 * GB, nobody)).toMatch(/Too few/);
    expect(whyNoRoom(big(3, 6), 50 * GB, nobody)).toBeUndefined();
    expect(whyNoRoom(big(2, 6), 50 * GB, nobody)).toMatch(/Too few/);
    const split = big(0, 1).flatMap(() => [1, 2, 3].map(() => ({ person: 'one', capacityBytes: 20 * GB, usedBytes: 0 })));
    expect(whyNoRoom(split, 50 * GB, nobody)).toMatch(/Too few/);              // 60 GB free, but on three devices
  });

  it('while the relays take no more, nobody stores past what they list for them, whatever this device sees; what is free stays', () => {
    const o = all(30, 0.5), mine = { stores: 40 * GB, keeps: 1e6 * GB };
    expect(whyNoRoom(o, GB, { ...mine, may: 50 * GB })).toBeUndefined();
    expect(whyNoRoom(o, GB + 1, { ...mine, may: 50 * GB })).toMatch(/no room/);
    expect(whyNoRoom([], GB + 1, { ...mine, may: 50 * GB })).toMatch(/no room/);
    expect(whyNoRoom(o, GB, { grows: 0, ...mine, may: 0 })).toBeUndefined();
    expect(whyNoRoom(o, GB / 2, { stores: 0, keeps: 0, may: 10 * GB })).toBeUndefined();
  });

  it('where space is short, who gives none has less that is free, and is told how much', () => {
    const o = all(30, 0.85), mine = { stores: 0, keeps: 0, free: GB };
    expect(whyNoRoom(o, GB / 10, mine)).toBeUndefined();
    expect(whyNoRoom(o, GB / 5, mine)).toMatch(/keep 1 GB for you \(about 0\.1 GB of files\).*offer space/);
  });

  it('in slices fifty people need room for a slice, not ten for the file, and others keep half as much', () => {
    const o = people(...Array.from({ length: 200 }, (_, i) => (i < 50 ? 0.1 : 0.7)));          // 90 or 30 GB left
    expect(whyNoRoom(o, 500 * GB, nobody)).toMatch(/Too few/);
    expect(whyNoRoom(o, 500 * GB, { ...nobody, slices: true })).toBeUndefined();
    expect(whyNoRoom(o.slice(1), 500 * GB, { ...nobody, slices: true })).toMatch(/Too few/);
    const short = all(200, 0.85);
    expect(whyNoRoom(short, 1.9 * GB, { ...nobody, slices: true })).toBeUndefined();
    expect(whyNoRoom(short, 1.9 * GB, nobody)).toMatch(/offer space/);
  });

  it('with no device known nothing is refused: the file waits here', () => expect(whyNoRoom([], 5 * GB, nobody)).toBeUndefined());
});
