/**
 * gossipsub 14.x ↔ js-libp2p 3.x interop shims — REQUIRED ON EVERY NODE TYPE
 * (the relay carries the same fixes in relay/server.ts).
 *
 * gossipsub 14.1.2 predates libp2p 3.x's stream API and multiaddr internals.
 * Unpatched, streams silently never form: publishes reach 0 recipients and the
 * node cannot receive (measured 2026-08-09 on libp2p 3.3.3 and 3.1.7).
 *
 * Call applyGossipsubCompat() once, before createLibp2p() (idempotent). Remove
 * only when a two-node publish/subscribe smoke test passes without it.
 */
import { AbstractMessageStream } from '@libp2p/utils';
import { GossipSub } from '@chainsafe/libp2p-gossipsub';

// On the prototype, not in a module variable: a second copy of this module
// (HMR, a duplicate chunk) must not wrap addPeer/onIncomingStream again.
const APPLIED = Symbol.for('neuron.gossipsubCompatApplied');

export function applyGossipsubCompat(): void {
  const marker = GossipSub.prototype as unknown as Record<symbol, boolean>;
  if (marker[APPLIED]) return;
  marker[APPLIED] = true;

  // Fix A: AbstractMessageStream lacks the .sink/.source duplex it-pipe expects,
  // so gossipsub's outbound pipe() throws (swallowed) and no messages flow.
  Object.defineProperty(AbstractMessageStream.prototype, 'source', {
    get() { return this; },
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(AbstractMessageStream.prototype, 'sink', {
    get() {
      const self = this as unknown as { send(chunk: unknown): void };
      return async (source: AsyncIterable<unknown>) => {
        for await (const chunk of source) {
          self.send(chunk);
        }
      };
    },
    configurable: true,
    enumerable: false,
  });

  // Fix B: addPeer calls multiaddr.tuples() (for IP scoring), which libp2p 3.x
  // multiaddrs lack, so it throws before any stream forms. Add the peer
  // manually, without IP scoring.
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const proto = GossipSub.prototype as any;
  const origAddPeer = proto.addPeer;
  proto.addPeer = function (peerId: any, direction: any, addr: any) {
    try {
      return origAddPeer.call(this, peerId, direction, addr);
    } catch {
      const id = peerId.toString();
      if (!this.peers.has(id)) {
        this.peers.set(id, peerId);
        this.score?.addPeer(id);
        if (!this.outbound.has(id)) {
          this.outbound.set(id, direction === 'outbound');
        }
      }
    }
  };

  // Fix C: libp2p 3.x calls handler(stream, connection); gossipsub expects
  // handler({ stream, connection }). Without this no inbound streams form and
  // the node cannot RECEIVE.
  const origOnIncomingStream = proto.onIncomingStream;
  proto.onIncomingStream = function (streamOrObj: any, connection: any) {
    if (connection !== undefined && streamOrObj?.connection === undefined) {
      return origOnIncomingStream.call(this, { stream: streamOrObj, connection });
    }
    return origOnIncomingStream.call(this, streamOrObj);
  };
  /* eslint-enable @typescript-eslint/no-explicit-any */
}
