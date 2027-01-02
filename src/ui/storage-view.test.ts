import { describe, it, expect } from 'vitest';
import type { ContentRecord } from './content-library';
import {
  holdersCellHtml, librarySizeText, libraryRowHtml, myProviderStatsRowHtml, providerRowHtml,
  storageNetworkFigures, storageStatBarHtml, myStorageHtml, payHtml, leavingText, deviceSpaceText, type ProviderView,
} from './storage-view.js';
import { HOSTILE, callRecorder, handlersOf, hasInjectedMarkup, runHandler } from './test-html.js';

const provider = (over: Partial<ProviderView> = {}): ProviderView => ({
  pub: 'ab'.repeat(32), capacityGB: 10, lastActualStoredBytes: 0, avgLatencyMs: 42,
  spotCheckPassRate: 0.9, score: 0.85, ...over,
});
const row = (p: ProviderView, o: Partial<{ isMine: boolean; live: boolean; measuredPerf: boolean }> = {}) =>
  providerRowHtml(p, { isMine: false, live: true, measuredPerf: true, ...o });

describe('leavingText', () => {
  it('says a device can stop only when every relay said that nothing counts on it', () => {
    expect(leavingText(true, { people: 0, bytes: 0 })).toContain('You can stop now');
    for (const c of [undefined, null, { people: 1, bytes: 5 }, { people: 2, bytes: 0 }]) expect(leavingText(true, c)).not.toContain('can stop');
    expect(leavingText(true, { people: 1, bytes: 2048 })).toContain('Files of 1 person (2.0 KB) still count');
    expect(leavingText(false, { people: 0, bytes: 0 })).not.toContain('can stop now');
  });
});

describe('deviceSpaceText', () => {
  it('speaks only to who serves, of a full device first, and never of what the browser does not say', () => {
    const say = (kept: boolean | null, fullAtGB: number | null, serving = true) => deviceSpaceText({ kept, fullAtGB }, serving);
    expect(say(false, 3.25)).toEqual({ text: expect.stringContaining('it holds 3.3 GB'), ask: false });
    expect(say(false, null)).toEqual({ text: expect.stringContaining('may delete'), ask: true });
    for (const s of [say(true, null), say(null, null), say(false, 3, false)]) expect(s).toEqual({ text: '', ask: false });
  });
});

describe('providerRowHtml — rendering safety', () => {
  it('a DISCOVERED provider with a markup capacityGB cannot inject (String#toLocaleString returns the string)', () => {
    // Control: the pre-fix expression returned the payload verbatim.
    expect((HOSTILE.tag as unknown as number).toLocaleString()).toBe(HOSTILE.tag);
    const html = row(provider({ capacityGB: HOSTILE.tag, discovered: true }));
    expect(hasInjectedMarkup(html)).toBe(false);
    expect(html).toContain('&mdash;');
  });

  it('escapes the self-reported country code', () => {
    const html = row(provider({ countryCode: HOSTILE.tag }));
    expect(hasInjectedMarkup(html)).toBe(false);
    expect(row(provider({ countryCode: HOSTILE.attrBreak }))).not.toContain(HOSTILE.attrBreak);
  });

  it('ignores a non-string country code instead of throwing', () => {
    expect(() => row(provider({ countryCode: { x: 1 } }))).not.toThrow();
  });

  it('the copy button on the pub copies the pub and runs nothing, whatever the pub is', () => {
    const { calls, globals } = callRecorder('writeText');
    const html = row(provider({ pub: HOSTILE.jsBreak }));
    runHandler(handlersOf(html)[0]!, { navigator: { clipboard: { writeText: globals.writeText } } });
    expect(calls).toEqual([{ fn: 'writeText', args: [HOSTILE.jsBreak] }]);
  });

  it('non-numeric score / latency / pass rate render "—", never throw on .toFixed', () => {
    const html = row(provider({ score: 'high', avgLatencyMs: '<b>', spotCheckPassRate: NaN }));
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('NaN');
    expect(html).toContain('&mdash;');
  });
});

describe('providerRowHtml — the unmeasured is "—", never 0', () => {
  it('a discovered provider shows "—" for status and score, not 0.000', () => {
    const html = row(provider({ discovered: true, score: 0.5 }), { live: false, measuredPerf: false });
    expect(html).not.toContain('0.500');
    expect(html.match(/&mdash;/g)!.length).toBeGreaterThanOrEqual(4);   // status, latency, spot check, score
  });
  it('a held chain that lapsed is a KNOWN state ("lapsed"), not unknown', () => {
    expect(row(provider(), { live: false })).toContain('>lapsed</span>');
  });
  it('latency and spot check are "—" until this node has fetched from the provider', () => {
    const html = row(provider(), { measuredPerf: false });
    expect(html).not.toContain('42ms');
    expect(html).not.toContain('90%');
  });
  it('renders measured values when there are measurements', () => {
    const html = row(provider());
    expect(html).toContain('42ms');
    expect(html).toContain('90%');
    expect(html).toContain('0.850');
    expect(html).toContain('10 GB');
  });
  it('zero used bytes shows no "used" line rather than "0 B used"', () => {
    expect(row(provider())).not.toContain('used</div>');
    expect(row(provider({ lastActualStoredBytes: 2048 }))).toContain('2.0 KB used');
  });
});

describe('myProviderStatsRowHtml', () => {
  it('says the declared capacity earns nothing while empty', () => {
    expect(myProviderStatsRowHtml(provider())).toContain('empty — declared capacity earns nothing');
  });
  it("shows '-' for an unmeasured latency and '—' for a non-numeric score", () => {
    const html = myProviderStatsRowHtml(provider({ avgLatencyMs: 0, score: 'x' }));
    expect(html).toContain('<td>-</td>');
    expect(html).toContain('<strong>&mdash;</strong>');
  });
});

describe('storageNetworkFigures + storageStatBarHtml', () => {
  const known = (over: Parameters<typeof provider>[0] & { pub: string }) => ({ ...provider(over), live: over.pub !== 'c' });

  it('counts active by LEASE, sums capacity over all providers, and coerces garbage to 0', () => {
    const f = storageNetworkFigures([
      known({ pub: 'a', capacityGB: 4, lastActualStoredBytes: 1_073_741_824 }),
      known({ pub: 'b', capacityGB: '6' }),   // a string must not concatenate into "046"
      known({ pub: 'c', capacityGB: 100 }),
    ], null);
    expect(f.activeCount).toBe(2);
    expect(f.providerCount).toBe(3);
    expect(f.totalCapGB).toBe(104);
    expect(f.freeGB).toBe(103);
  });

  it('averages score only over providers whose chain we hold, and carries the sample size', () => {
    const f = storageNetworkFigures([
      known({ pub: 'a', score: 0.6 }),
      known({ pub: 'b', score: 0.2, discovered: true }),
    ], null);
    expect(f.sampleSize).toBe(1);
    expect(f.avgScore).toBeCloseTo(0.6);
    expect(storageStatBarHtml(f, { name: 'normal', tickMs: 0 })).toContain('Score (1 measured)');
  });

  it('with no measured provider, the score is "—" (none measured), never 0.000', () => {
    const f = storageNetworkFigures([known({ pub: 'a', discovered: true })], null);
    expect(f.avgScore).toBeUndefined();
    const html = storageStatBarHtml(f, { name: 'normal', tickMs: 0 });
    expect(html).toContain('Score (none measured)');
    expect(html).not.toContain('0.000');
  });

  it('the archived file count is "—" until an archive answers, and a real 0 stays 0', () => {
    const none = storageStatBarHtml(storageNetworkFigures([], null), { name: 'normal', tickMs: 0 });
    expect(none).toMatch(/Files \(archived\)[\s\S]*?>—</);
    const zero = storageStatBarHtml(storageNetworkFigures([], 0), { name: 'normal', tickMs: 0 });
    expect(zero).toMatch(/Files \(archived\)[\s\S]*?>0</);
  });

  it('free space never goes negative when more is stored than declared', () => {
    const f = storageNetworkFigures([known({ pub: 'a', capacityGB: 1, lastActualStoredBytes: 5 * 1_073_741_824 })], null);
    expect(f.freeGB).toBe(0);
  });

  it('shows the ⚠ timing chip only off the production profile', () => {
    const f = storageNetworkFigures([], null);
    expect(storageStatBarHtml(f, { name: 'normal', tickMs: 4 * 3_600_000 })).not.toContain('Timing');
    expect(storageStatBarHtml(f, { name: 'fast', tickMs: 120_000 })).toContain('fast (2m tick)');
  });
});

describe('content library rows', () => {
  const rec = (over: Partial<ContentRecord> = {}): ContentRecord => ({
    cid: 'bafy123', name: 'cat.png', contentType: 'image', mimeType: 'image/png',
    sizeBytes: 2048, timestamp: 0, ownerPub: 'pub', encrypted: false, ...over,
  });

  it('escapes the file name and content type', () => {
    const html = libraryRowHtml(rec({ name: HOSTILE.tag, contentType: HOSTILE.attrBreak }), { live: 1, ever: 1 });
    expect(hasInjectedMarkup(html)).toBe(false);
    expect(html).not.toContain(HOSTILE.attrBreak);
  });

  it('every action button calls its global with the exact CID and nothing else, even for a hostile CID', () => {
    const fns = ['fillRetrieveCid', 'distributeFromLibrary', 'openReplaceModal', 'removeFromLibraryAndRefresh'];
    for (const cid of [HOSTILE.jsBreak, HOSTILE.jsBreakDouble, HOSTILE.backslash, 'bafy123']) {
      const { calls, globals } = callRecorder(...fns, 'writeText');
      const html = libraryRowHtml(rec({ cid }), { live: 0, ever: 0 });
      for (const h of handlersOf(html)) runHandler(h, { ...globals, navigator: { clipboard: { writeText: globals.writeText } } });
      expect(calls.map(c => c.fn)).toEqual(['writeText', ...fns]);
      for (const c of calls) expect(c.args).toEqual([cid]);
    }
  });

  it('size text coerces and keeps its one-decimal MB format', () => {
    expect(librarySizeText(500)).toBe('500 B');
    expect(librarySizeText(1536)).toBe('1.5 KB');
    expect(librarySizeText(3 * 1024 * 1024)).toBe('3.0 MB');
    expect(librarySizeText('9')).toBe('—');
    expect(librarySizeText(-1)).toBe('—');
  });

  it('holders: live count first, the ever-count alongside, "Local only" when never placed', () => {
    expect(holdersCellHtml({ live: 0, ever: 0 })).toContain('Local only');
    expect(holdersCellHtml({ live: 3, ever: 3 })).toContain('3 live');
    expect(holdersCellHtml({ live: 3, ever: 3 })).not.toContain('ever');
    expect(holdersCellHtml({ live: 2, ever: 5 })).toContain('(5 ever)');
    const lost = holdersCellHtml({ live: 0, ever: 4 });
    expect(lost).toContain('0 live');
    expect(lost).toContain('(4 ever)');
  });
});

describe('payHtml — what was earned by keeping files', () => {
  it('shows what is ready and what is still coming, and never a zero nobody measured', () => {
    const html = payHtml('luci', { days: 12, soFar: 1500n, ready: 2_000n });
    expect(html).toContain('data-ready-milli="2000"');
    expect(html).toContain('data-so-far-milli="1500"');
    expect(html).toContain('12 day(s)');
    const none = payHtml('luci', null);
    expect(none).toContain('data-known="false"');
    expect(none).not.toMatch(/0 UNIT|data-ready|data-so-far/);
    expect(payHtml('luci', { days: 0, soFar: 0n, ready: 0n })).toContain('0 UNIT');
  });
  it('sends a device of an account to its main, and lets no name inject markup', () => {
    expect(payHtml('home.luci', { days: 1, soFar: 5n })).toContain('goes to your main account');
    expect(payHtml('home.luci', { days: 1, soFar: 5n, waiting: { amount: 1500n, until: Date.UTC(2029, 11, 30, 12) } })).toMatch(/1[.,]5 UNIT, for your main account: open it before .*2029/);
    expect(hasInjectedMarkup(payHtml(HOSTILE.tag, null))).toBe(false);
  });
});

describe('myStorageHtml — your storage (D2)', () => {
  const GiB = 1024 ** 3;
  const base = {
    username: 'alice', storedBytes: 11 * GiB, localStoredBytes: 11 * GiB, freeBytes: GiB, stillKeptBytes: GiB, chargeableBytes: 10 * GiB,
    milliPerGBPeriod: 10_000, periodMs: 30 * 24 * 3600_000, lockedMilli: 1234n, reservedBytes: 0,
    coveredUntil: Date.UTC(2100, 0, 1), lapsed: false, uncoveredFiles: 0,
  };

  it('says from when on less is free, and what keeps it; nothing once it is so', () => {
    const less = (from: number, freeBytes = 10 * GiB) => myStorageHtml({ ...base, freeBytes, lessFree: { from, bytes: GiB, offerGB: 12.5 } });
    expect(less(Date.UTC(2100, 0, 15))).toMatch(/From [^ ]*(2100|00)[^ ]* on only 1\.00 GB are free for you\. To keep what you have, offer 12\.5 GB/);
    expect(less(0)).toContain('From tomorrow on only 1.00 GB');
    expect(less(0, GiB)).not.toContain('only 1.00 GB');
    expect(myStorageHtml(base)).not.toContain('storage-less-free');
  });

  it('states free tier, rate and covered-until, with the raw figures for assertions', () => {
    const html = myStorageHtml(base);
    expect(html).toContain('10.00 GB × 10 UNIT per GB per 30 days = 100 UNIT per 30 days');
    expect(html).toContain('Paid until');
    expect(html).toContain('data-milli-per-period="100000"');
    expect(html).toContain('data-locked-milli="1234"');
    expect(html).toContain('data-lapsed="false"');
  });

  it('within the free tier: never charged, never a date', () => {
    const html = myStorageHtml({ ...base, storedBytes: GiB / 2, localStoredBytes: GiB / 2, chargeableBytes: 0, coveredUntil: null, lockedMilli: 0n });
    expect(html).toContain('never charged');
    expect(html).toContain('data-covered-until=""');
    expect(html).not.toContain('Paid until');
  });

  it('lapsed: says what is kept, what is not, and that nothing is owed', () => {
    const html = myStorageHtml({ ...base, lapsed: true, uncoveredFiles: 3 });
    expect(html).toContain('Lapsed since');
    expect(html).toContain('3 file(s) are no longer repaired');
    expect(html).toContain('Nothing is owed');
  });

  it('a record not yet committed is shown as pending, never as the charged figure', () => {
    expect(myStorageHtml({ ...base, localStoredBytes: 12 * GiB })).toContain('commit pending: 12.00 GB');
    const less = myStorageHtml({ ...base, localStoredBytes: 6 * GiB });
    expect(less).toContain('now 6.00 GB: counted from the next refill on');
    expect(less).not.toContain('commit pending');
  });

  it('escapes the username', () => {
    expect(hasInjectedMarkup(myStorageHtml({ ...base, username: HOSTILE.tag }))).toBe(false);
  });
});
