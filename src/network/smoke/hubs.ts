/**
 * WebRTC signalling hubs for smoke's Network: GossipSub (the libp2p node's
 * pubsub, one topic per target peer) or, without libp2p, the relay's
 * `/smoke-hub` WebSocket (relay/smoke-hub.ts).
 */

import { iceServers } from './ice';
import { generateKeyPair } from '../../engine/core/keys';
import { signHubRegister } from './hub-register';

export interface GossipSubAdapter {
  peerId: string;
  networkId: string;
  publish(topic: string, data: Uint8Array): void | Promise<void>;
  subscribe(topic: string): void;
  addEventListener(event: 'message', handler: EventListener): void;
  removeEventListener(event: 'message', handler: EventListener): void;
}

export function webrtcSignalTopic(networkId: string, targetPeerId: string): string {
  return `neuronchain/${networkId}/ws/${targetPeerId}`;
}

const enc2 = new TextEncoder();
const dec2 = new TextDecoder();

export class GossipSubHub {
  #adapter: GossipSubAdapter;
  #myTopic: string;
  #msgListener: EventListener | null = null;
  /** Sender → the tail of its in-order delivery chain (removed when drained). */
  readonly #chains = new Map<string, Promise<unknown>>();

  constructor(adapter: GossipSubAdapter) {
    this.#adapter = adapter;
    this.#myTopic = webrtcSignalTopic(adapter.networkId, adapter.peerId);
    try { adapter.subscribe(this.#myTopic); } catch { /* ignore */ }
  }

  async configuration(): Promise<RTCConfiguration> {
    return { iceServers: await iceServers() };
  }

  async address(): Promise<string> { return this.#adapter.peerId; }

  /** Senders with signals still being handed on. */
  get pendingSenders(): number { return this.#chains.size; }

  send(message: { to: string; data: unknown }): void {
    const topic = webrtcSignalTopic(this.#adapter.networkId, message.to);
    const payload = enc2.encode(JSON.stringify({ from: this.#adapter.peerId, to: message.to, data: message.data }));
    try {
      const r = this.#adapter.publish(topic, payload);
      if (r instanceof Promise) r.catch(() => {});
    } catch { /* ignore */ }
  }

  receive(callback: (message: { to: string; from: string; data: unknown }) => unknown): void {
    const myTopic = this.#myTopic;
    const myPeerId = this.#adapter.peerId;
    // One sender's signals are handed on in order, each after the last has
    // settled. smoke applies a candidate at once but a description only after
    // an async setRemoteDescription, so a burst — what the relay delivers
    // since D8 — lost every candidate to "remote description was null", and
    // the dial timed out. The entry goes when its chain drains.
    const chains = this.#chains;
    const deliver = (msg: { to: string; from: string; data: unknown }) => {
      const prev = chains.get(msg.from) ?? Promise.resolve();
      const next = prev.then(() => callback(msg)).catch(() => { /* smoke's own error; the dial retries */ });
      chains.set(msg.from, next);
      void next.then(() => { if (chains.get(msg.from) === next) chains.delete(msg.from); });
    };
    this.#msgListener = ((evt: Event) => {
      const detail = (evt as CustomEvent<{ topic: string; data: Uint8Array; from?: { toString(): string } }>).detail;
      if (detail.topic !== myTopic) return;
      try {
        const parsed = JSON.parse(dec2.decode(detail.data)) as { from: string; to: string; data: unknown };
        // `from` is where the answer goes: it must be the publisher gossipsub
        // authenticated (StrictSign), or anyone subscribed to this topic could
        // answer an offer in the provider's name.
        if (parsed.to === myPeerId && detail.from !== undefined && parsed.from === detail.from.toString()) deliver(parsed);
      } catch { /* ignore malformed */ }
    }) as EventListener;
    this.#adapter.addEventListener('message', this.#msgListener);
  }

  dispose(): void {
    if (this.#msgListener) {
      this.#adapter.removeEventListener('message', this.#msgListener);
      this.#msgListener = null;
    }
  }
}

/**
 * WebSocket fallback when no libp2p node is available. The address is a key
 * minted per connection, proven by signing the hub's challenge (hub-register.ts).
 */
export class RelayHub {
  #ws: WebSocket;
  #myAddress: string;
  #handler: ((msg: { to: string; from: string; data: unknown }) => void) | null = null;
  #ready: Promise<void>;

  constructor(wsUrl: string) {
    const key = generateKeyPair();
    this.#myAddress = key.pub;
    this.#ws = new WebSocket(wsUrl);
    let registered = false;
    this.#ready = new Promise<void>((resolve, reject) => {
      this.#ws.onerror = () => reject(new Error(`SmokeHub WS error: ${wsUrl}`));
      this.#ws.onmessage = (e: MessageEvent) => {
        try {
          const msg = JSON.parse(e.data as string) as { type?: unknown; nonce?: unknown; to: string; from: string; data: unknown };
          if (registered) { this.#handler?.(msg); return; }
          if (msg.type !== 'challenge' || typeof msg.nonce !== 'string') return;
          this.#ws.send(JSON.stringify({ type: 'register', address: key.pub, signature: signHubRegister(msg.nonce, key.priv) }));
          registered = true;
          resolve();
        } catch { /* ignore malformed */ }
      };
    });
  }

  async configuration(): Promise<RTCConfiguration> {
    return { iceServers: await iceServers() };
  }

  async address(): Promise<string> {
    await this.#ready;
    return this.#myAddress;
  }

  send(message: { to: string; data: unknown }): void {
    if (this.#ws.readyState === WebSocket.OPEN) {
      this.#ws.send(JSON.stringify({ from: this.#myAddress, ...message }));
    }
  }

  receive(callback: (message: { to: string; from: string; data: unknown }) => void): void {
    this.#handler = callback;
  }

  dispose(): void {
    this.#ws.close();
  }
}
