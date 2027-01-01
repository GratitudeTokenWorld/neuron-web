import './test-data-dir.js';
import { promises as fs } from 'fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceKind } from '../src/engine/content/presence.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import type { Heard } from './attendance.js';
import { PRESENCE_HISTORY_FILE } from './config.js';
import { clearPresenceHistory, DAYS_KEPT, loadPresenceHistory, presenceHistoryTick, savePresenceHistory, steadyOn, withSlot } from './presence-history.js';

/** Weeks of half hours, each with a write that waits for the disk, take half a minute: only the restart test writes. */
const disk = vi.hoisted(() => ({ on: false }));
vi.mock('./persist.js', async original => {
  const real = await original<typeof import('./persist.js')>();
  return { ...real, durableSaver: (...a: Parameters<typeof real.durableSaver>) => { const s = real.durableSaver(...a); return { ...s, save: () => (disk.on ? s.save() : Promise.resolve()) }; } };
});

const N = 'testnet', D = 20_000, DAY = STORAGE_EPOCH_MS, SLOT = DAY / 48;
type On = (day: number, slot: number) => boolean;
/** Devices by name, each on when its function says so; `p-2` is a second device of `p`. */
const deps = (devices: Record<string, On>, kind: Record<string, DeviceKind> = {}, sig = 'x') => ({
  personOf: (p: string) => p.split('-')[0],
  heardOn: (day: number) => new Map<string, Heard>(Object.entries(devices).flatMap(([p, on]) => {
    let slots = 0;
    for (let s = 0; s < 48; s++) if (on(day, s)) slots = withSlot(slots, s);
    return slots ? [[p, { n: 1, last: 47, slots, sig, ...(kind[p] ? { kind: kind[p] } : {}) }]] : [];
  })),
  random: () => 0.5,
});
/** Each half hour of these days, this relay up unless `down` says so. Returns what was logged. */
async function days(from: number, to: number, t: ReturnType<typeof deps>, down: On = () => false): Promise<string[]> {
  const said: string[] = [];
  for (let d = from; d < to; d++) for (let s = 0; s < 48; s++) if (!down(d, s)) { const l = await presenceHistoryTick(N, t, d * DAY + s * SLOT + 1); if (l) said.push(l); }
  return said;
}
beforeEach(() => { clearPresenceHistory(); });

describe('when devices are on', () => {
  it('is said once a day, by kind, with how long they were away; a second device is not a second person', async () => {
    const said = await days(D, D + 5, deps({ a: () => true, 'a-2': (_, s) => s < 24, b: (_, s) => s < 12 }, { a: 'server', 'a-2': 'phone', b: 'phone' }));
    expect(said).toHaveLength(4);
    expect(said.at(-1)).toMatch(/^\[Presence\] testnet: 3 device\(s\) of 2 people over 4\.0 day\(s\); /);
    expect(said.at(-1)).toContain('phone 25 % / 50 % / 50 % (2), server 100 % / 100 % / 100 % (1)');
    expect(said.at(-1)).toContain('12.0 h in the middle, 18.0 h for one in ten');
  });

  it('steady is who was on for six tenths of a whole week, by people; before a week, and after a week mostly down, it says nothing', async () => {
    const all = deps({ a: () => true, 'a-2': (_, s) => s < 30, b: (_, s) => s < 29, c: (_, s) => s < 27, late: d => d > D, 'gone-1': d => d < D + 8 }), who = ['a', 'a-2', 'b', 'c', 'late', 'gone-1'], of = () => who.filter(p => steadyOn(N)!.has(p));
    await days(D, D + 4, all);
    expect(steadyOn(N)).toBeUndefined();
    await days(D + 4, D + 8, all);
    expect([of(), steadyOn(N)!.people]).toEqual([['a', 'a-2', 'b', 'gone-1'], 3]);
    await days(D + 8, D + 12, all);
    expect(of()).toEqual(['a', 'a-2', 'b', 'late']);
    await days(D + 12, D + 20, all, (_, s) => s > 10);
    expect(steadyOn(N)).toBeUndefined();
    expect(steadyOn('mainnet')).toBeUndefined();
  });

  it('a half hour in which this relay was away counts for nobody, and one word that came late is no absence', async () => {
    const down: On = (d, s) => d === D + 1 && s >= 10 && s < 40;
    const said = await days(D, D + 3, deps({ a: (d, s) => !down(d, s) && s % 7 !== 3 }, { a: 'computer' }), down);
    expect(said.at(-1)).toContain('computer 100 % / 100 % / 100 % (1)');
    expect(said.at(-1)).toContain('over 1.3 day(s)');
  });

  it('one that stops counts as away until it is forgotten; one that never offered space is not in it', async () => {
    expect(await days(D, D + 3, deps({ a: () => true }, {}, ''))).toEqual([]);
    clearPresenceHistory();
    const said = await days(D, D + 2 * DAYS_KEPT, deps({ a: () => true, b: d => d < D + 5 }));
    expect(said[19]).toContain('2 device(s) of 2 people');
    expect(said[19]).toContain('unknown 25 % / 100 % / 100 % (2)');
    expect(said.at(-1)).toContain('1 device(s) of 1 person');
  });

  // The first half hour is not counted (was this relay up before it?), so two days have 95.
  it('replays ten copies and fifty pieces once there are so many people', async () => {
    const some = (n: number, on: On) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, on]));
    const ten = await days(D, D + 3, deps(some(12, (_, s) => s < 36)));
    expect(ten.at(-1)).toContain('10 copies: too few on in 25.26 % of the half hours, nothing repaired');
    expect(ten.at(-1)).not.toContain('pieces');
    clearPresenceHistory();
    const all = Object.fromEntries(Array.from({ length: 50 }, (_, i): [string, On] => [`p${i}`, (_, s) => i < 9 || s < 24]));
    expect((await days(D, D + 3, deps(all))).at(-1)).toContain('50 pieces: too few on in 50.53 % of the half hours');
  });

  it('outlives a restart; the file has five weeks and no more', async () => {
    const t = deps({ a: () => true, b: (_, s) => s < 24 });
    await days(D, D + 50, t);
    disk.on = true;
    await savePresenceHistory();
    disk.on = false;
    const [[, through, up, devices]] = JSON.parse(await fs.readFile(PRESENCE_HISTORY_FILE, 'utf8')) as [[string, number, unknown[], Array<[string, string, unknown, number, number[]]>]];
    expect([through, up.length <= DAYS_KEPT + 1, devices.map(d => d[4].length)]).toEqual([D + 48, true, [DAYS_KEPT, DAYS_KEPT]]);
    clearPresenceHistory();
    await loadPresenceHistory();
    const said = await days(D + 50, D + 51, t);
    expect(said[0]).toContain('2 device(s) of 2 people over 35.0 day(s)');
  });
});
