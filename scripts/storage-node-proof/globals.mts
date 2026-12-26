/** Imported first by server.mts: smoke reads these while it loads. */
import { setSctpSettings } from 'node-datachannel';
import { RTCPeerConnection as NativePeer } from 'node-datachannel/polyfill';
import { PORTS, SERVER_PORT } from './forward.mts';
import { installRtcGlobals } from '../../src/storage-node/rtc-adapter';

type Base = Parameters<typeof installRtcGlobals>[0];
installRtcGlobals(NativePeer as unknown as Base, process.env.BIND
  ? { bindAddress: process.env.BIND, portRangeBegin: SERVER_PORT, portRangeEnd: SERVER_PORT + PORTS - 1 } : {});
// SCTP='{"initialCongestionWindow":64}': the library's sending settings.
if (process.env.SCTP) setSctpSettings(JSON.parse(process.env.SCTP));
if (process.env.KEEP_ENDED) {
  // What happens without the adapter's "ended means disconnected" rule.
  const plain = Object.getOwnPropertyDescriptor(NativePeer.prototype, 'iceConnectionState')!;
  Object.defineProperty(globalThis.RTCPeerConnection.prototype, 'iceConnectionState', plain);
}
// libp2p 3 needs Node 22; this one call is all it misses on Node 20.
(Promise as unknown as { withResolvers?: unknown }).withResolvers ??= () => {
  let resolve; let reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
