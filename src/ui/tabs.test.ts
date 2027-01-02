import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const asked = vi.hoisted(() => ({ providers: 0, files: 0, pay: 0, leaving: 0, space: 0, drawn: 0 }));
vi.mock('./state', () => ({ api: { lookupStorageProviders: async () => { asked.providers++; }, resync: () => {} } }));
vi.mock('./storage-tab', () => ({
  refreshStorage: () => { asked.drawn++; }, refreshArchiveFileCount: async () => { asked.files++; },
  refreshStoragePay: async () => { asked.pay++; }, refreshDeviceSpace: async () => { asked.space++; }, refreshLeaving: async () => { asked.leaving++; },
}));
for (const m of ['./account-tab', './devices', './chain-tab', './explorer', './node-tab', './transfer-view']) vi.doMock(m, () => new Proxy({}, { get: (_, k) => (k === 'then' ? undefined : () => {}), has: () => true }));
const click: Array<() => void> = [];
const storageButton = { disabled: false, classList: { add() {}, remove() {} }, getAttribute: () => 'storage', addEventListener: (_: string, f: () => void) => { click.push(f); } };
vi.mock('./dom', () => ({ $: () => storageButton, $$: (q: string) => (q === '.tab-btn' ? [storageButton] : []) }));

describe('the Storage tab', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { querySelector: () => storageButton });
    vi.stubGlobal('localStorage', { setItem: () => {} });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('asks the relays when it is opened and every five minutes, not each time it is drawn (S89)', async () => {
    const { refreshTab, STORAGE_ASK_MS, wireTabs } = await import('./tabs.js');
    wireTabs();
    for (let i = 0; i < 100; i++) refreshTab();
    expect(asked).toEqual({ providers: 1, files: 1, pay: 1, leaving: 1, space: 1, drawn: 100 });
    click[0]!();
    expect(asked.pay).toBe(2);
    vi.advanceTimersByTime(STORAGE_ASK_MS - 1);
    refreshTab();
    expect(asked.pay).toBe(2);
    vi.advanceTimersByTime(1);
    refreshTab();
    expect(asked).toMatchObject({ providers: 3, files: 3, pay: 3, leaving: 3, space: 3 });
  });
});

it('a tab that needs the node cannot be clicked before the app has started: the click would be undone', async () => {
  const page = (await import('../../index.html?raw') as { default: string }).default;
  const buttons = page.match(/<button class="tab-btn[^>]*>/g)!;
  const closed = buttons.filter(b => / disabled/.test(b)).map(b => /data-tab="(\w+)"/.exec(b)![1]);
  expect(closed).toEqual(['account', 'transfer', 'storage']);   // as setNodeDependentTabs
});
