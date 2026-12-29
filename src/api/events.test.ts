import { describe, it, expect } from 'vitest';
import { API_EVENTS, INTERNAL_EVENTS, ApiEventSource } from './events';
import { EventEmitter } from '../core/events';
import type { NeuronNode } from '../network/node';

const sources = import.meta.glob(['../network/**/*.ts', '../ledger/**/*.ts', '!**/*.test.ts'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

describe('the events of the API', () => {
  it('every event raised inside is passed on, or listed with the reason why not; none is promised that nothing raises', () => {
    const raised = new Set(Object.values(sources).flatMap(s => [
      ...[...s.matchAll(/\bemit\(\s*'([a-z]+:?[a-z-]*)'/g)].map(m => m[1]!), ...[...s.matchAll(/\['(storage:[a-z-]+)', \{/g)].map(m => m[1]!), ...[...s.matchAll(/for \(const ev of \[(.*)\]\)/g)].flatMap(m => [...m[1]!.matchAll(/'([^']+)'/g)].map(x => x[1]!)),
    ]));
    expect(raised.size).toBeGreaterThan(30);
    const known = [...API_EVENTS, ...Object.keys(INTERNAL_EVENTS)];
    expect([...raised].filter(e => !known.includes(e))).toEqual([]);
    expect(known.filter(e => !raised.has(e))).toEqual([]);
  });

  it('gives the one payload it declares, once, until the listener is taken off', () => {
    const net = new EventEmitter(), storage = new EventEmitter(), node = Object.assign(new EventEmitter(), { net, storage });
    const events = new ApiEventSource(node as unknown as NeuronNode), got: unknown[] = [];
    const stop = [
      events.on('account:synced', d => got.push(d)), events.on('inbox:signal', d => got.push(d)),
      events.on('storage:staging', d => got.push(d)), events.on('peer:connected', d => got.push(d)), events.on('relays:updated', d => got.push(d)),
    ];
    node.emit('account:synced', { pub: 'p', username: 'maria', faceMapHash: 'not for apps' });
    node.emit('inbox:signal', { sender: 's', amount: undefined, signature: 'x' });
    storage.emit('storage:staging', { cid: 'c', live: 3 });
    node.emit('peer:connected', 'id');
    net.emit('relays:updated');
    expect(got).toEqual([{ pub: 'p', username: 'maria' }, { from: 's', amount: 0 }, { cid: 'c', copies: 3 }, { peerId: 'id' }, {}]);
    for (const s of stop) s();
    node.emit('peer:connected', 'id');
    expect(got).toHaveLength(5);
  });

  it('refuses a name that does not exist instead of never calling', () => {
    const e = new EventEmitter(), events = new ApiEventSource(Object.assign(e, { net: e, storage: e }) as unknown as NeuronNode);
    expect(() => events.on('block:conflict' as never, () => {})).toThrow('There is no event');
  });
});
