import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, promises as fs, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pause } from './program-account';
import { PAUSED_FILE, watchPause, type SaidPause } from './program-pause';

let dir: string, now: number, pause: Pause, said: SaidPause[], logs: string[];
let stops: Array<() => void> = [];
const OPEN: Pause = { paused: false, reasons: [] };
const of = (...counters: ('downloadBytes' | 'reads' | 'writes' | 'disk')[]): Pause => ({
  paused: true, reasons: counters.map(c => c === 'disk' ? { why: 'disk' } : { why: 'budget', counter: c, resetsAt: '2027-01-01T00:00:00.000Z' }),
});
beforeEach(async () => {
  dir = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'program-pause-'));
  now = 1_000_000; pause = OPEN; said = []; logs = [];
});
afterEach(async () => { for (const s of stops.splice(0)) s(); await fs.rm(dir, { recursive: true, force: true }); });

const watch = () => { const stop = watchPause({ pause: () => pause, say: p => said.push(p), dir, log: m => logs.push(m), now: () => now, everyMs: 5 }); stops.push(stop); return stop; };
const tick = async () => { const n = said.length; while (said.length < n + 2) await new Promise(r => setTimeout(r, 2)); return said.at(-1); };

describe('the pause as the beacons say it', () => {
  it('a used-up download or read limit is said with its start; a full disk or a used-up write limit never is', async () => {
    watch();
    expect(said).toEqual([undefined]);   // at once, not at the first tick
    for (const p of [of('disk'), of('writes'), of('writes', 'disk')]) { pause = p; expect(await tick()).toBe('full'); }
    expect(existsSync(join(dir, PAUSED_FILE))).toBe(false);
    for (const p of [of('downloadBytes'), of('reads', 'disk')]) { pause = p; expect(await tick()).toBe(now); }
    const since = now;
    now += 50_000;
    expect(await tick()).toBe(since);    // the start stands while it lasts
    pause = of('disk');
    expect(await tick()).toBe('full');
    pause = OPEN;
    expect(await tick()).toBeUndefined();
    expect(logs.filter(l => /taking in nothing new: yes: .*download limit/.test(l))).toHaveLength(1);   // once per change, not per tick
    expect(logs.at(-1)).toBe('taking in nothing new: no');
  });

  it('a restart keeps the start, or a node restarting often would never be replaced; a new pause has its own', async () => {
    pause = of('reads');
    watch()();
    const since = now;
    now += 3_600_000;
    watch()();
    expect(said).toEqual([since, since]);
    pause = OPEN;
    watch()();
    now += 1;
    pause = of('reads');
    watch()();
    expect(said.slice(2)).toEqual([undefined, now]);
  });

  it('a start after now (the clock was ahead) or a file that cannot be read starts at now', () => {
    pause = of('reads');
    for (const text of ['{"since":2000000}', 'x', 'null', '{"since":-1}']) {
      writeFileSync(join(dir, PAUSED_FILE), text);
      watch()();
      expect(said.at(-1), text).toBe(now);
    }
  });
});
