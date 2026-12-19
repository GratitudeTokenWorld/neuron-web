import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A node made of plain emitters, each pre-loaded (in beforeEach) with an
// "internal" listener that stands for the node's own wiring and must survive the UI.
// (A local emitter: the app tsconfig has no Node types, so no node:events.)
const fake = vi.hoisted(() => {
  type H = (...a: unknown[]) => void;
  class Em {
    private m = new Map<string, H[]>();
    on(e: string, h: H) { this.m.set(e, [...(this.m.get(e) ?? []), h]); return this; }
    off(e: string, h: H) { const l = this.m.get(e) ?? []; const i = l.indexOf(h); if (i >= 0) l.splice(i, 1); return this; }
    emit(e: string, ...a: unknown[]) { for (const h of [...(this.m.get(e) ?? [])]) h(...a); return true; }
    removeAllListeners() { this.m.clear(); return this; }
    listeners(e: string) { return [...(this.m.get(e) ?? [])]; }
    listenerTotal() { let n = 0; for (const l of this.m.values()) n += l.length; return n; }
  }
  const node = Object.assign(new Em(), {
    net: new Em(), storage: new Em(), ledger: new Em(),
    broadcastLocalState: async () => {}, refreshStorageProviders: async () => {},
  });
  return {
    node,
    logs: [] as Array<[string, string]>,
    refreshes: { storage: 0, relays: 0, node: 0, tab: 0 },
    appState: { isRecovering: false, pendingGenerationReset: false },
  };
});
vi.mock('./state', () => ({ node: fake.node, appState: fake.appState }));
vi.mock('./log', () => ({ addLog: (m: string, l: string) => { fake.logs.push([m, l]); } }));
vi.mock('./names', () => ({ resolveNamePlain: (p: string) => `name(${p})` }));
vi.mock('./storage-tab', () => ({ refreshStorage: () => { fake.refreshes.storage++; } }));
vi.mock('./node-tab', () => ({ refreshNode: () => { fake.refreshes.node++; }, refreshRelays: () => { fake.refreshes.relays++; } }));
vi.mock('./tabs', () => ({ refreshTab: () => { fake.refreshes.tab++; }, activeTab: () => 'chain' }));
vi.mock('./contracts', () => ({ refreshContracts: () => {} }));
vi.mock('./explorer', () => ({ refreshExplorer: () => {} }));
vi.mock('./transfer-view', () => ({ refreshTransfer: () => {} }));
vi.mock('./reset', () => ({ wipeLocalDeviceState: async () => {} }));
vi.mock('../core/reload-monitor', () => ({ writeReloadLog: () => {} }));

import { unwireNodeEvents, wireNodeEvents } from './events.js';

type Em = typeof fake.node.net;
const emitters = (): Record<string, Em> =>
  ({ node: fake.node, net: fake.node.net, storage: fake.node.storage, ledger: fake.node.ledger });
const total = (em: Em) => em.listenerTotal();
const counts = () => Object.fromEntries(Object.entries(emitters()).map(([k, em]) => [k, total(em)]));

const internal = () => {};
let docListeners: string[] = [];
let baseline: Record<string, number>;

beforeEach(() => {
  for (const em of Object.values(emitters())) { em.removeAllListeners(); em.on('internal', internal); }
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
  it('unwire removes every UI listener on every emitter and nothing else', () => {
    wireNodeEvents();
    const wired = counts();
    for (const k of Object.keys(baseline)) expect(wired[k], k).toBeGreaterThan(baseline[k]!);
    unwireNodeEvents();
    expect(counts()).toEqual(baseline);
    for (const em of Object.values(emitters())) expect(em.listeners('internal')).toEqual([internal]);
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

  it('an unwire with nothing wired is a no-op — it does not strip the node’s own listeners', () => {
    unwireNodeEvents();
    expect(counts()).toEqual(baseline);
  });

  it('the visibilitychange listener is added once for the page, not once per Start', () => {
    wireNodeEvents(); unwireNodeEvents(); wireNodeEvents();
    expect(docListeners.filter(e => e === 'visibilitychange').length).toBeLessThanOrEqual(1);
  });

  it('after a Stop/Start an event is handled exactly once', () => {
    wireNodeEvents(); unwireNodeEvents(); wireNodeEvents();
    fake.node.emit('storage:settled', { pub: 'p', amount: 1500, readers: 1 });
    expect(fake.logs).toEqual([['Settled: +1.5 UNIT for name(p) (attested by 1 reader)', 'success']]);
    expect(fake.refreshes.storage).toBe(1);
  });

  it('the relay table keeps refreshing after a Stop/Start (the net listener is re-added)', () => {
    wireNodeEvents(); unwireNodeEvents(); wireNodeEvents();
    fake.node.net.emit('relays:updated');
    expect(fake.refreshes.relays).toBe(1);
  });

  it('nothing listens for block:conflict — no emitter raises it (node.ts), so a handler there is dead code', () => {
    wireNodeEvents();
    for (const [k, em] of Object.entries(emitters())) expect(em.listeners('block:conflict'), k).toEqual([]);
  });

  it('after unwire, events reach no UI handler', () => {
    wireNodeEvents(); unwireNodeEvents();
    fake.node.emit('storage:settled', { pub: 'p', amount: 1, readers: 2 });
    fake.node.storage.emit('storage:providers-updated');
    fake.node.net.emit('relays:updated');
    expect(fake.logs).toEqual([]);
    expect(fake.refreshes).toEqual({ storage: 0, relays: 0, node: 0, tab: 0 });
  });
});

describe('event → log text', () => {
  beforeEach(() => { wireNodeEvents(); });

  it("an NFT inbox signal carries no amount and is not reported as 'incoming 0 UNIT'", () => {
    fake.node.emit('inbox:signal', { sender: 's', amount: 0 });
    fake.node.emit('inbox:signal', { sender: 's', amount: 2000 });
    expect(fake.logs.map(l => l[0])).toEqual(['Inbox: incoming transfer from name(s)', 'Inbox: incoming 2 UNIT from name(s)']);
  });

  it('pluralises the settlement reader count', () => {
    fake.node.emit('storage:settled', { pub: 'p', amount: 1000, readers: 3 });
    expect(fake.logs[0]![0]).toContain('attested by 3 readers');
  });

  it('an empty resync is not logged', () => {
    fake.node.emit('resync', { newAccounts: 0, newBlocks: 0 });
    fake.node.emit('resync', { newAccounts: 1, newBlocks: 2 });
    expect(fake.logs.map(l => l[0])).toEqual(['Resync: +1 accounts, +2 blocks']);
  });

  it('a storage block confirmation refreshes the Storage tab immediately; other blocks do not', () => {
    fake.node.emit('block:confirmed', { type: 'send', accountId: 'a' });
    expect(fake.refreshes.storage).toBe(0);
    fake.node.emit('block:confirmed', { type: 'storage-register', accountId: 'a' });
    expect(fake.refreshes.storage).toBe(1);
  });
});
