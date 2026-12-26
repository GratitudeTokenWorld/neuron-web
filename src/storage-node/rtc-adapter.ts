/**
 * Makes node-datachannel's `RTCPeerConnection` usable by @sinclair/smoke, which
 * reads browser globals. The class is passed in, so nothing here loads native
 * code. Measured: docs/research/2026-12-26/storage-node-browser-proof.md.
 */

type PeerConnectionClass = new (config?: RTCConfiguration) => RTCPeerConnection;

/** libdatachannel settings a server's operator may need; browsers have no equivalent. */
export interface ServerRtcOptions {
  /** Listen on this address only. */
  bindAddress?: string;
  /** UDP ports to use, so a firewall can open just these. */
  portRangeBegin?: number;
  portRangeEnd?: number;
}

const ENDED = new Set(['failed', 'closed']);

/**
 * How long a connection may take to open. Well past smoke's 4 s dial; ICE itself gives up sooner, but a
 * peer whose offer was lost leaves one that never starts (MEASURED: still there after 45 s).
 */
export const OPEN_WITHIN_MS = 30_000;

/**
 * `Base` as smoke expects a browser's to behave:
 *  - `negotiationneeded` fires once, after the first channel is created. The
 *    library negotiates by itself and never says so, so smoke never sent its offer.
 *  - `setLocalDescription()` does nothing: the description already exists.
 *  - An ended connection reports ICE `disconnected`. smoke forgets a peer on
 *    that state only, and here a peer that hangs up goes straight to `closed`:
 *    every past visitor would stay in memory. So does one not open in time.
 */
export function adaptPeerConnection(Base: PeerConnectionClass, options: ServerRtcOptions = {}): PeerConnectionClass {
  return class extends Base {
    #announced = false;
    #timer: ReturnType<typeof setTimeout> | undefined;
    #late = false;

    constructor(config: RTCConfiguration = {}) {
      super({ ...config, ...options });
      this.addEventListener('connectionstatechange', () => {
        if (this.connectionState === 'connected' || this.#ended) clearTimeout(this.#timer);
        if (this.#ended) this.dispatchEvent(new Event('iceconnectionstatechange'));
      });
    }

    get #ended(): boolean { return this.#late || ENDED.has(this.connectionState); }

    /** From the first sign of a peer, not from construction: smoke keeps an idle pair for itself. */
    #expectOpen(): void {
      this.#timer ??= setTimeout(() => {
        if (this.connectionState === 'connected' || this.#ended) return;
        this.#late = true;
        this.dispatchEvent(new Event('iceconnectionstatechange'));
      }, OPEN_WITHIN_MS);
    }

    override get iceConnectionState(): RTCIceConnectionState {
      return this.#ended ? 'disconnected' : super.iceConnectionState;
    }

    override createDataChannel(label: string, init?: RTCDataChannelInit): RTCDataChannel {
      this.#expectOpen();
      const channel = super.createDataChannel(label, init);
      if (!this.#announced) {
        this.#announced = true;
        // After the caller has attached its listeners, as in a browser.
        queueMicrotask(() => this.dispatchEvent(new Event('negotiationneeded')));
      }
      return channel;
    }

    override setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
      this.#expectOpen();
      return super.setRemoteDescription(description);
    }

    override addIceCandidate(candidate?: RTCIceCandidateInit | null): Promise<void> {
      this.#expectOpen();
      return super.addIceCandidate(candidate);
    }

    override close(): void {
      clearTimeout(this.#timer);
      super.close();
    }

    override async setLocalDescription(): Promise<void> { /* the library has set it */ }
  };
}

/**
 * Set the globals smoke reads. Call before smoke is first IMPORTED: it reads
 * `navigator` while loading, which Node has only from version 21.
 */
export function installRtcGlobals(Base: PeerConnectionClass, options: ServerRtcOptions = {}): void {
  const g = globalThis as { RTCPeerConnection?: unknown; navigator?: unknown };
  g.RTCPeerConnection = adaptPeerConnection(Base, options);
  g.navigator ??= { userAgent: 'node' };
}
