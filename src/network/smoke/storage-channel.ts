/**
 * Storage messages (cache/delete/replace requests, custody receipts) ride the
 * smoke signalling channel to the one peer they name (DECISIONS.md D8): the
 * per-peer topic `neuronchain/{network}/ws/{peerId}` through the relays, or
 * the relay's /smoke-hub without libp2p. Only the addressee subscribes.
 *
 * Not a WebRTC dial: a request that needs one fails whenever the dial does,
 * and a dial that once failed stays failed (smoke keeps the dead
 * RTCPeerConnection), so requests sent over HTTP-over-WebRTC went missing
 * where the gossip they replaced had arrived. Nothing here is trusted: the
 * StorageManager handlers check every signature.
 */

/** The signal `data.type` that marks a storage message (smoke ignores unknown types). */
export const STORAGE_SIGNAL = 'neuron-storage';

/**
 * Largest storage message accepted. DERIVED: a cache request is at most
 * MAX_REQUEST_CIDS CIDs plus the owner's open block (a few KiB of
 * attestations) and its fallback addresses; 64 KiB leaves room and bounds what
 * a stranger can make this node parse.
 */
export const MAX_STORAGE_MSG_BYTES = 64 * 1024;

export type StorageMessageHandler = (kind: string, msg: unknown) => void;

interface HubMessage { to: string; from: string; data: unknown }

/** The smoke Hub shape (configuration/address/send/receive/dispose). */
export interface SignalHub {
  configuration(): Promise<RTCConfiguration>;
  address(): Promise<string>;
  send(message: { to: string; data: unknown }): void;
  receive(callback: (message: HubMessage) => unknown): void;
  dispose(): void;
}

/** The signal for `{ kind, msg }`, or null when it is past the cap. */
export function storageSignal(kind: string, msg: unknown): { type: string; kind: string; msg: unknown } | null {
  const data = { type: STORAGE_SIGNAL, kind, msg };
  return JSON.stringify(data).length <= MAX_STORAGE_MSG_BYTES ? data : null;
}

/** `data` as a storage message, if it is one well-formed and within the cap. */
export function parseStorageSignal(data: unknown): { kind: string; msg: object } | null {
  const d = data as { type?: unknown; kind?: unknown; msg?: unknown } | null;
  if (!d || typeof d !== 'object' || d.type !== STORAGE_SIGNAL) return null;
  if (typeof d.kind !== 'string' || d.kind.length > 32 || !d.msg || typeof d.msg !== 'object') return null;
  if (JSON.stringify(d).length > MAX_STORAGE_MSG_BYTES) return null;
  return { kind: d.kind, msg: d.msg };
}

/**
 * `hub` with storage messages split off before smoke sees them: each goes to
 * `handler()` (none set: dropped); everything else reaches smoke unchanged.
 */
export function withStorageChannel(hub: SignalHub, handler: () => StorageMessageHandler | undefined): SignalHub {
  return {
    configuration: () => hub.configuration(),
    address: () => hub.address(),
    send: (m) => hub.send(m),
    dispose: () => hub.dispose(),
    receive(callback) {
      hub.receive((message) => {
        const data = message.data as { type?: unknown } | null;
        if (data && typeof data === 'object' && data.type === STORAGE_SIGNAL) {
          const parsed = parseStorageSignal(data);
          if (parsed) handler()?.(parsed.kind, parsed.msg);
          return undefined;
        }
        return callback(message);
      });
    },
  };
}
