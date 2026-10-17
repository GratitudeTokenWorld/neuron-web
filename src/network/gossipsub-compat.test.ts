import { describe, it, expect } from 'vitest';
import { GossipSub } from '@chainsafe/libp2p-gossipsub';
import { applyGossipsubCompat } from './gossipsub-compat';

describe('gossipsub compat shims', () => {
  it('wrap addPeer/onIncomingStream exactly once however often applied', () => {
    const proto = GossipSub.prototype as unknown as Record<string, unknown>;
    applyGossipsubCompat();
    const addPeer = proto.addPeer;
    const onIncoming = proto.onIncomingStream;
    applyGossipsubCompat();
    applyGossipsubCompat();
    expect(proto.addPeer).toBe(addPeer);
    expect(proto.onIncomingStream).toBe(onIncoming);
  });

  it('a second copy of the module does not wrap again', async () => {
    const proto = GossipSub.prototype as unknown as Record<string, unknown>;
    applyGossipsubCompat();
    const addPeer = proto.addPeer;
    // A distinct module instance (as HMR or a duplicate chunk would load).
    const spec = './gossipsub-compat?second-copy';
    const copy = await import(/* @vite-ignore */ spec) as typeof import('./gossipsub-compat');
    copy.applyGossipsubCompat();
    expect(proto.addPeer).toBe(addPeer);
  });
});
