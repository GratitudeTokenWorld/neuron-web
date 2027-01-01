/** TEST FIXTURE — a person's device in memory: a real ledger, a network that keeps what it is given, and the parts of a device that Node lacks. */
import { vi } from 'vitest';
import type { NeuronNode } from '../network/node';
import { testLedger } from '../ledger/test-ledger';
import type { KV } from './device-seal';

export function memoryStore(): KV & { all: Map<string, string> } {
  const all = new Map<string, string>();
  return { all, getItem: k => all.get(k) ?? null, setItem: (k, v) => { all.set(k, v); }, removeItem: k => { all.delete(k); } };
}

/** What the relays keep, shared by the devices of one test. */
export const testRelays = () => ({ blobs: new Map<string, Record<string, unknown>>(), records: new Map<string, Record<string, unknown>>() });

export function testNode(relays = testRelays()) {
  const ledger = testLedger(), localKeys = new Map<string, unknown>(), calls: string[] = [];
  let running = true;
  const node = {
    ledger, localKeys,
    net: {
      get running() { return running; },
      saveAccount: vi.fn((r: Record<string, unknown>) => { relays.records.set(String(r.pub), r); }),
      loadAccount: async (pub: string) => relays.records.get(pub) ?? null,
      saveKeyBlob: vi.fn(async (pub: string, blob: Record<string, unknown>) => { relays.blobs.set(pub, blob); }),
      loadKeyBlob: async (pub: string) => relays.blobs.get(pub) ?? null,
      findKeyBlobByUsername: async (name: string, pub?: string) => [...relays.blobs.values()].find(b => b.username === name && (!pub || b.pub === pub)) ?? null,
      clearAll: vi.fn(async (_operator?: unknown) => false),
    },
    store: { isStarted: () => running, clearAllContent: async () => { calls.push('files'); } },
    storage: { resetState: () => { calls.push('storage'); }, forgetFiller: async () => { calls.push('filler'); }, reclaimLapsedLeases: async () => {}, pruneForeignFileIndex: async () => {} },
    start: async () => { running = true; }, stop: async () => { running = false; },
    addLocalKey: (pub: string, k: unknown) => { localKeys.set(pub, k); },
    submitBlock: vi.fn(async (b: Parameters<typeof ledger.addBlock>[0]) => ledger.addBlock(b)),
    publishLocalData: async () => {}, sweepWithdrawnContent: async () => {}, getKnownRelays: () => [],
    resolveAccount: async (id: string) => {
      const r = [...relays.records.values()].find(x => x.username === id || x.pub === id);
      return r ? String(r.pub) : ledger.resolveToPublicKey(id);
    },
    revokeSub: vi.fn(async () => ({ block: { cutIndex: 3 } })),
  };
  return Object.assign(node as unknown as NeuronNode, { kept: relays, calls, fake: node });
}
