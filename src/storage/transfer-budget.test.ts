import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetExceededError, TransferBudget, budgetLimitsFromEnv, type BudgetLimits } from './transfer-budget.js';

// Hundreds of durable writes: about 5 ms each on a Linux disk.
vi.setConfig({ testTimeout: 60_000 });

const LIMITS: BudgetLimits = { period: 'day', downloadBytes: 1000, reads: 200, writes: 50 };
const NOON = Date.UTC(2026, 11, 26, 12);
const DAY = 86_400_000;

let dir: string, file: string, at: number;
beforeEach(async () => {
  dir = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'budget-'));
  file = join(dir, 'budget.json');
  at = NOON;
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

const open = (over: Partial<BudgetLimits> = {}) => TransferBudget.open(file, { ...LIMITS, ...over }, { now: () => at, blockBytes: 100, upkeep: { downloadBytes: 0, writes: 0 } });
const spend = async (b: TransferBudget, n: number) => (await b.reserve('read', n)).settle(n);

describe('TransferBudget — the limit is hard', () => {
  it('counts before the request: readers arriving together cannot pass it together', async () => {
    const b = await open();
    const all = await Promise.allSettled(Array.from({ length: 50 }, () => b.reserve('read', 100)));
    expect(all.filter(r => r.status === 'fulfilled')).toHaveLength(10);
    expect(b.state().downloadBytes).toEqual({ used: 1000, limit: 1000, blocked: true });
    expect(b.state().refused).toBe(40);
  });

  it('gives back only what is known not to have been sent', async () => {
    const b = await open();
    const r = await b.reserve('read', 100);
    r.settle(30);
    r.settle(0);                              // a second settle is ignored
    await b.reserve('read', 100);             // never settled: a broken transfer stays counted in full
    expect(b.state().downloadBytes.used).toBe(130);
    expect(b.state().reads.used).toBe(2);     // a request is never given back
  });

  it('limits requests too, and used-up reads do not stop writes', async () => {
    const b = await open({ reads: 3 });
    for (let i = 0; i < 3; i++) await spend(b, 0);
    await expect(b.reserve('read', 0)).rejects.toBeInstanceOf(BudgetExceededError);
    await b.reserve('write', 0);
    expect(b.state()).toMatchObject({ readsBlocked: true, reads: { blocked: true }, writes: { blocked: false, used: 1 } });
  });

  it('a root is read from what is kept once readers have used up the rest, and leaves room for a listing', async () => {
    const b = await TransferBudget.open(file, { period: 'day', downloadBytes: 1000, reads: 40, writes: 50 }, { now: () => at, blockBytes: 100, upkeep: { downloadBytes: 400, writes: 0 } });
    for (let i = 0; i < 6; i++) await spend(b, 100);
    await expect(b.reserve('read', 100)).rejects.toThrow(/downloadBytes/);
    expect(b.state().readsBlocked).toBe(true);
    await b.reserve('root', 100);
    await b.reserve('root', 100);
    await expect(b.reserve('root', 100)).rejects.toThrow(/downloadBytes/);
    await b.reserve('upkeep', 200);                                  // the other half: a restart still lists the account
    for (let i = 0; i < 30; i++) await b.reserve('read', 0);         // 38 of 40 with the eight above
    await expect(b.reserve('read', 0)).rejects.toThrow(/reads/);
    await b.reserve('root', 0);
    await b.reserve('root', 0);
    await expect(b.reserve('root', 0)).rejects.toThrow(/reads/);     // never past the limit itself
    expect(b.state().reads.used).toBe(40);
    await b.close();
  });

  it('says when it resets, and resets then', async () => {
    const b = await open();
    for (let i = 0; i < 10; i++) await spend(b, 100);
    const e = await b.reserve('read', 1).catch((x: unknown) => x) as BudgetExceededError;
    expect(e.resetsAt).toBe(Date.UTC(2026, 11, 27));
    expect(b.state().resetsAt).toBe(e.resetsAt);
    at = e.resetsAt - 1;
    await expect(b.reserve('read', 1)).rejects.toThrow(/limit reached/);
    at = e.resetsAt;
    await spend(b, 100);
    expect(b.state().downloadBytes.used).toBe(100);
  });

  it('a month ends with the calendar month, across a year', async () => {
    const b = await open({ period: 'month' });
    expect(b.state()).toMatchObject({ startedAt: Date.UTC(2026, 11, 1), resetsAt: Date.UTC(2027, 0, 1) });
  });

  it('an answer from the last period does not lower this one', async () => {
    const b = await open();
    const old = await b.reserve('read', 100);
    at += DAY;
    await spend(b, 50);
    old.settle(0);
    expect(b.state().downloadBytes.used).toBe(50);
  });
});

describe('TransferBudget — a restart does not reset it', () => {
  it('a clean stop keeps the exact count', async () => {
    const a = await open();
    await spend(a, 70);
    await a.close();
    await expect(a.reserve('read', 1)).rejects.toThrow(/closed/);
    const b = await open();
    expect(b.state()).toMatchObject({ downloadBytes: { used: 70 }, reads: { used: 1 }, uncertain: { downloadBytes: 0 } });
  });

  it('a crash never loses usage, over-counts by at most a step, and says how much is uncertain', async () => {
    let real = 0;
    for (let i = 0; i < 4; i++) {
      const b = await open();                 // the one before was never closed
      await spend(b, 20);
      real += 20;
      expect(b.state().downloadBytes.used).toBeGreaterThanOrEqual(real);
    }
    const s = (await open()).state();
    expect(s.downloadBytes.used).toBeGreaterThanOrEqual(real);
    expect(s.downloadBytes.used).toBeLessThanOrEqual(real + 4 * 100);
    expect(s.downloadBytes.used - s.uncertain.downloadBytes).toBeLessThanOrEqual(real);
  });

  it('crashing over and over cannot spend more than the limit', async () => {
    let spent = 0;
    for (let i = 0; i < 40; i++) {
      const b = await open();
      await spend(b, 100).then(() => { spent += 100; }, () => {});
    }
    expect(spent).toBeGreaterThan(0);
    expect(spent).toBeLessThanOrEqual(1000);
  });

  it('a clock set back does not open a fresh period', async () => {
    const a = await open();
    await spend(a, 100);
    await a.close();
    at -= 3 * DAY;
    const b = await open();
    expect(b.state().downloadBytes.used).toBe(100);
    expect(b.state().resetsAt).toBe(Date.UTC(2026, 11, 27));
  });

  it('a clock stepped forward into the next period and back does not hand out a second limit, across a restart too', async () => {
    const b = await open({ reads: 10 });
    for (let i = 0; i < 10; i++) await b.reserve('read', 0);
    at += 2 * DAY;                                   // the next day's period: a fresh count there
    await b.reserve('read', 0);
    at = NOON + 3_600_000;                           // the clock comes back to the first day
    await expect(b.reserve('read', 0)).rejects.toThrow(BudgetExceededError);
    expect(b.state().reads.blocked).toBe(true);
    await b.close();
    const again = await open({ reads: 10 });
    await expect(again.reserve('read', 0)).rejects.toThrow(BudgetExceededError);
    expect(again.state().reads.blocked).toBe(true);
    at = NOON + 2 * DAY;                             // back in the later period: its own count, which kept its read
    expect(again.state().reads).toMatchObject({ used: 1, blocked: false });
    await again.reserve('read', 0);
    await again.close();
  });

  it('a start in the next period remembers the one it left, for a clock that then comes back', async () => {
    const b = await open({ reads: 10 });
    for (let i = 0; i < 10; i++) await b.reserve('read', 0);
    await b.close();
    at += 2 * DAY;
    const later = await open({ reads: 10 });
    await later.reserve('read', 0);
    at = NOON;
    await expect(later.reserve('read', 0)).rejects.toThrow(BudgetExceededError);
    await later.close();
  });

  it('a clock behind its period charges the period before as well, so neither passes its limit', async () => {
    const b = await open({ reads: 10 });
    for (let i = 0; i < 4; i++) await b.reserve('read', 0);
    at += DAY;
    await b.reserve('read', 0);
    at = NOON;
    let granted = 0;
    for (let i = 0; i < 20; i++) { try { await b.reserve('read', 0); granted++; } catch { break; } }
    expect(granted).toBe(6);                         // 4 + 6 in the first day's period
    expect(b.state().reads.used).toBe(7);            // and the later period counted them too: over, never under
    await b.close();
  });

  it('stops on a file it cannot read, rather than starting from zero', async () => {
    for (const bad of ['', '{', '{"v":1}', '{"v":1,"period":"day","start":0,"counted":{},"claimed":{"downloadBytes":-1},"uncertain":{}}']) {
      await fs.writeFile(file, bad);
      await expect(open()).rejects.toThrow(/unreadable/);
      expect(await fs.readFile(file, 'utf8')).toBe(bad);
    }
  });

  it('refuses the request when the count cannot be written', async () => {
    const b = await open();
    await fs.rm(dir, { recursive: true, force: true });
    await expect(b.reserve('read', 1)).rejects.toThrow();
    expect(b.state().downloadBytes.used).toBe(0);
  });

  it('two processes on one file: the earlier one stops instead of spending the limit again', async () => {
    const a = await open();
    await spend(a, 100);                      // the file now claims 200 for it
    const b = await open();
    await spend(a, 100);                      // covered by what it had claimed
    await expect(spend(a, 100)).rejects.toThrow(/another process/);
    expect(b.state().downloadBytes.used).toBeGreaterThanOrEqual(200);
  });

  it('writes the file far less often than it counts', async () => {
    const b = await open({ downloadBytes: 'unlimited', reads: 'unlimited' });
    const first = (await fs.stat(file)).ino + (await fs.readFile(file, 'utf8'));
    await spend(b, 10);
    const second = await fs.readFile(file, 'utf8');
    expect(second).not.toBe(first);
    for (let i = 0; i < 500; i++) await spend(b, 10);
    expect(await fs.readFile(file, 'utf8')).toBe(second);
    expect(b.state().reads).toEqual({ used: 501, limit: 'unlimited', blocked: false });
  });
});

describe('no limit is a choice, never a default', () => {
  it('every limit must be given', async () => {
    for (const missing of ['downloadBytes', 'reads', 'writes', 'period'] as const) {
      await expect(open({ [missing]: undefined })).rejects.toThrow(new RegExp(missing));
    }
    await expect(open({ reads: NaN })).rejects.toThrow(/reads/);
    await expect(open({ downloadBytes: 50 })).rejects.toThrow(/below one block/);
    await expect(TransferBudget.open(file, undefined as never)).rejects.toThrow(/period/);
  });

  it('the environment names what is missing and reads sizes as they are billed', () => {
    const env = { S3_LIMIT_DOWNLOAD: '1.5TB', S3_LIMIT_READS: '1000000', S3_LIMIT_WRITES: 'unlimited' };
    expect(budgetLimitsFromEnv(env)).toEqual({ period: 'month', downloadBytes: 1.5e12, reads: 1e6, writes: 'unlimited' });
    for (const k of Object.keys(env)) expect(() => budgetLimitsFromEnv({ ...env, [k]: undefined })).toThrow(new RegExp(k));
    for (const bad of ['-1', '10 apples', '', '0x10', 'none']) expect(() => budgetLimitsFromEnv({ ...env, S3_LIMIT_DOWNLOAD: bad })).toThrow(/S3_LIMIT_DOWNLOAD/);
    expect(() => budgetLimitsFromEnv({ ...env, S3_LIMIT_READS: '5GB' })).toThrow(/S3_LIMIT_READS/);
    expect(() => budgetLimitsFromEnv({ ...env, S3_LIMIT_PERIOD: 'week' })).toThrow(/PERIOD/);
  });
});

describe('TransferBudget — what a review found', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('closing while requests are being counted leaves a file the next start can read', async () => {
    for (let i = 0; i < 25; i++) {
      const b = await open({ downloadBytes: 100_000 });
      const asked = Array.from({ length: 1 + i % 12 }, () => b.reserve('read', 900).then(() => 900, () => 0));
      await b.close();
      const sent = (await Promise.all(asked)).reduce((n, x) => n + x, 0);
      const c = await open({ downloadBytes: 100_000 });
      expect(c.state().downloadBytes.used).toBeGreaterThanOrEqual(sent);
      await c.close();
      await fs.rm(file);
    }
  });

  it('leaves no temporary files behind, its own or a killed process\'s', async () => {
    const real = fs.rename, spy = vi.spyOn(fs, 'rename').mockRejectedValue(new Error('disk full'));
    await expect(open()).rejects.toThrow('disk full');
    spy.mockImplementation(real);
    expect(await fs.readdir(dir)).toEqual([]);
    await fs.writeFile(`${file}.0123456789abcdef.tmp`, '{');
    await fs.writeFile(join(dir, 'budget.json.mine.tmp'), 'not ours');
    await open();
    expect((await fs.readdir(dir)).sort()).toEqual(['budget.json', 'budget.json.mine.tmp']);
  });

  it('flushes the directory after the rename and before the claim is used', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!, order: string[] = [], { open: openFile, rename } = fs;
    const b = await open();
    vi.spyOn(fs, 'rename').mockImplementation(async (...a) => { await rename(...a); order.push('rename'); });
    vi.spyOn(fs, 'open').mockImplementation((async (path: string, ...rest: never[]) => path !== dir ? openFile(path, ...rest)
      : { sync: async () => { order.push('directory'); }, close: async () => {} }) as never);
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    try { await b.reserve('read', 50); order.push('request'); } finally { Object.defineProperty(process, 'platform', platform); }
    expect(order).toEqual(['rename', 'directory', 'request']);
  });

  it('keeps a part of the limit for listing and deleting, which readers and uploads cannot use', async () => {
    const b = await TransferBudget.open(file, LIMITS, { now: () => at, blockBytes: 100, upkeep: { downloadBytes: 200, writes: 5 } });
    for (let i = 0; i < 8; i++) await spend(b, 100);
    await expect(b.reserve('read', 1)).rejects.toBeInstanceOf(BudgetExceededError);
    for (let i = 0; i < 45; i++) await b.reserve('write', 0);
    await expect(b.reserve('write', 0)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(b.state()).toMatchObject({ readsBlocked: true, downloadBytes: { limit: 1000, blocked: true }, writes: { limit: 50, blocked: true } });
    for (let i = 0; i < 5; i++) (await b.reserve('upkeep', 40)).settle(40);
    await expect(b.reserve('upkeep', 0)).rejects.toBeInstanceOf(BudgetExceededError);
  });
});
