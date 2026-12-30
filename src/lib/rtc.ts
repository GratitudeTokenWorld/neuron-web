/** WebRTC for Node. Imported before everything else: smoke reads these globals as it loads (storage-node/rtc-adapter.ts). */
import { cleanup } from 'node-datachannel';
import { RTCPeerConnection } from 'node-datachannel/polyfill';
import { installRtcGlobals } from '../storage-node/rtc-adapter';

installRtcGlobals(RTCPeerConnection as unknown as Parameters<typeof installRtcGlobals>[0]);

/** Ends its threads, which otherwise keep the process running. */
export const releaseRtc = (): void => { try { cleanup(); } catch { /* ending anyway */ } };
