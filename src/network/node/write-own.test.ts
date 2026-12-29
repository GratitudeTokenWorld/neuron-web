import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NeuronNode } from '../node';

/**
 * Two devices with one key: a block on a head the other has already built on freezes the account for good
 * (ARCHITECTURE.md §13 S79). So what this device does not hold of its own chain comes first.
 */
const block = { hash: 'b' } as never;
let steps: string[], current: () => boolean, node: NeuronNode;
beforeEach(() => {
  vi.useFakeTimers();
  steps = [];
  node = Object.create(NeuronNode.prototype) as NeuronNode;
  Object.assign(node, {
    ownWriteGate: undefined,
    claims: { ownChainIsCurrent: async () => { steps.push('ask'); return current(); } },
    submitBlock: async () => { steps.push('submit'); return { success: true }; },
  });
});
afterEach(() => { vi.useRealTimers(); });

const write = async (before?: () => Promise<string | void>) => {
  const p = node.writeOwn('me', async () => { steps.push('make'); return { block }; }, before);
  await vi.runAllTimersAsync();
  return p;
};

describe('writing on the own chain', () => {
  it('nothing is made while another device\'s blocks are still on their way', async () => {
    let asked = 0;
    current = () => ++asked === 3;
    expect(await write()).toEqual({ block });
    expect(steps).toEqual(['ask', 'ask', 'ask', 'make', 'submit']);
  });

  it('a relay that states a longer chain and shows none cannot stop a person; a server does not write', async () => {
    current = () => false;
    expect((await write()).block).toBe(block);
    steps = [];
    Object.assign(node, { ownWriteGate: async () => true });
    expect((await write()).error).toMatch(/relays/);
    expect(steps).not.toContain('make');
  });

  it('what must come before it comes after the catching up, and can stop it', async () => {
    current = () => true;
    await write(async () => { steps.push('before'); });
    expect(steps).toEqual(['ask', 'before', 'make', 'submit']);
    steps = [];
    expect(await write(async () => 'not yet')).toEqual({ error: 'not yet' });
    expect(steps).toEqual(['ask']);
  });

  it('a block the network refuses is an error, not a success', async () => {
    current = () => true;
    Object.assign(node, { submitBlock: async () => ({ success: false, error: 'forked' }) });
    expect(await write()).toEqual({ error: 'forked' });
  });
});
