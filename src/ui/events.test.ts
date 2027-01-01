import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// An API made of one plain emitter, pre-loaded (in beforeEach) with a listener of somebody else, which must survive the UI.
const fake = vi.hoisted(() => {
  type H = (d: unknown) => void;
  const listeners = new Map<string, H[]>();
  const api = {
    on(e: string, h: H) { listeners.set(e, [...(listeners.get(e) ?? []), h]); return () => { const l = listeners.get(e)!; const i = l.indexOf(h); if (i >= 0) l.splice(i, 1); }; },
    getBlock: () => ({ type: 'send' }),
    republish: async () => {}, lookupStorageProviders: async () => 0,
  };
  return {
    api, listeners, emit: (e: string, d: unknown = {}) => { for (const h of [...(listeners.get(e) ?? [])]) h(d); },
    logs: [] as Array<[string, string]>,
    refreshes: { storage: 0, relays: 0, node: 0, tab: 0 },
    appState: { isRecovering: false, pendingGenerationReset: false },
  };
});
vi.mock('./state', () => ({ api: fake.api, appState: fake.appState }));
vi.mock('./devices', () => ({ noticeDevices: () => {} }));
vi.mock('./log', () => ({ addLog: (m: string, l: string) => { fake.logs.push([m, l]); } }));
vi.mock('./names', () => ({ resolveNamePlain: (p: string) => `name(${p})` }));
vi.mock('./storage-tab', () => ({ refreshStorage: () => { fake.refreshes.storage++; } }));
vi.mock('./node-tab', () => ({ refreshNode: () => { fake.refreshes.node++; }, refreshRelays: () => { fake.refreshes.relays++; } }));
vi.mock('./tabs', () => ({ refreshTab: () => { fake.refreshes.tab++; }, activeTab: () => 'chain' }));
vi.mock('./explorer', () => ({ refreshExplorer: () => {} }));
vi.mock('./transfer-view', () => ({ refreshTransfer: () => {} }));
vi.mock('./reset', () => ({ wipeLocalDeviceState: async () => {} }));
vi.mock('../core/reload-monitor', () => ({ writeReloadLog: () => {} }));

import { API_EVENTS } from '../api/events.js';
import { unwireNodeEvents, wireNodeEvents } from './events.js';

const counts = () => Object.fromEntries([...fake.listeners].map(([k, l]) => [k, l.length]).filter(([, n]) => n));

const others = () => {};
let docListeners: string[] = [];
let baseline: Record<string, number>;

beforeEach(() => {
  fake.listeners.clear();
  fake.api.on('storage:cached', others);
  docListeners = [];
  vi.stubGlobal('document', {
    addEventListener: (e: string) => { docListeners.push(e); },
    getElementById: () => ({ classList: { contains: () => true } }),
    visibilityState: 'visible',
  });
  fake.logs = []; fake.refreshes = { storage: 0, relays: 0, node: 0, tab: 0 };
  baseline = counts();
});
afterEach(() => { unwireNodeEvents(); vi.unstubAllGlobals(); });

describe('wireNodeEvents / unwireNodeEvents', () => {
  it('unwire removes every UI listener and nothing else', () => {
    wireNodeEvents();
    expect(Object.keys(counts()).length).toBeGreaterThan(10);
    unwireNodeEvents();
    expect(counts()).toEqual(baseline);
    expect(fake.listeners.get('storage:cached')).toEqual([others]);
  });

  it('three Stop/Start cycles leave exactly one copy of each handler (no accumulation)', () => {
    wireNodeEvents();
    const once = counts();
    for (let i = 0; i < 3; i++) { unwireNodeEvents(); wireNodeEvents(); expect(counts()).toEqual(once); }
  });

  it('a second wire without an unwire adds nothing', () => {
    wireNodeEvents();
    const once = counts();
    wireNodeEvents();
    expect(counts()).toEqual(once);
  });

  it('an unwire with nothing wired is a no-op — it does not strip those of others', () => {
    unwireNodeEvents();
    expect(counts()).toEqual(baseline);
  });

  it('the visibilitychange listener is added once for the page, not once per Start', () => {
    wireNodeEvents(); unwireNodeEvents(); wireNodeEvents();
    expect(docListeners.filter(e => e === 'visibilitychange').length).toBeLessThanOrEqual(1);
  });

  it('after a Stop/Start an event is handled exactly once', () => {
    wireNodeEvents(); unwireNodeEvents(); wireNodeEvents();
    fake.emit('storage:cached', { pub: 'p', cid: 'c' });
    expect(fake.logs).toEqual([['Cached c for name(p)', 'info']]);
    expect(fake.refreshes.storage).toBe(1);
  });

  it('the relay table keeps refreshing after a Stop/Start (its listener is re-added)', () => {
    wireNodeEvents(); unwireNodeEvents(); wireNodeEvents();
    fake.emit('relays:updated');
    expect(fake.refreshes.relays).toBe(1);
  });

  it('every event it listens for is one the API has', () => {
    wireNodeEvents();
    expect(Object.keys(counts()).filter(e => !(API_EVENTS as readonly string[]).includes(e))).toEqual([]);
  });

  it('after unwire, events reach no UI handler', () => {
    wireNodeEvents(); unwireNodeEvents();
    fake.emit('storage:cached', { pub: 'p', cid: 'c' });
    fake.emit('storage:providers-updated');
    fake.emit('relays:updated');
    expect(fake.logs).toEqual([]);
    expect(fake.refreshes).toEqual({ storage: 0, relays: 0, node: 0, tab: 0 });
  });
});

describe('event → log text', () => {
  beforeEach(() => { wireNodeEvents(); });

  it("an NFT inbox signal carries no amount and is not reported as 'incoming 0 UNIT'", () => {
    fake.emit('inbox:signal', { from: 's', amount: 0 });
    fake.emit('inbox:signal', { from: 's', amount: 2000 });
    expect(fake.logs.map(l => l[0])).toEqual(['Inbox: incoming transfer from name(s)', 'Inbox: incoming 2 UNIT from name(s)']);
  });

  it('an empty resync is not logged', () => {
    fake.emit('resync', { newAccounts: 0, newBlocks: 0 });
    fake.emit('resync', { newAccounts: 1, newBlocks: 2 });
    expect(fake.logs.map(l => l[0])).toEqual(['Resync: +1 accounts, +2 blocks']);
  });

  it('a storage block confirmation refreshes the Storage tab immediately; other blocks do not', () => {
    fake.emit('block:confirmed', { type: 'send', accountId: 'a' });
    expect(fake.refreshes.storage).toBe(0);
    fake.emit('block:confirmed', { type: 'storage-register', accountId: 'a' });
    expect(fake.refreshes.storage).toBe(1);
  });
});
