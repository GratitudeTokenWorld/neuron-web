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
  /** Peers gossip knows subscribe to `topic`; absent = signals are never held for one. */
  subscribers?(topic: string): number;
  addEventListener(event: 'message' | 'subscription-change', handler: EventListener): void;
  removeEventListener(event: 'message' | 'subscription-change', handler: EventListener): void;
}

export function webrtcSignalTopic(networkId: string, targetPeerId: string): string {
  return `neuronchain/${networkId}/ws/${targetPeerId}`;
}

const enc2 = new TextEncoder();
const dec2 = new TextDecoder();

/**
 * How long a sender's later signals wait for a missing earlier one before
 * they are handed on without it. Gossip does not keep one sender's order: the
 * relay validates messages concurrently and IHAVE/IWANT recovery returns them
 * in any order, so a candidate overtook its description (MEASURED in T9 traces,
 * 2026-12-20: both arrived in the same millisecond, ~1 s after sending). A gap
 * a gossip heartbeat (1 s) cannot fill is a lost signal; this bounds the stall
 * it causes well inside smoke's 4 s dial window. ASSUMED, not tuned.
 */
export const SIGNAL_GAP_MS = 1_500;

/** Senders whose order is tracked (LRU — the remover; an evicted one restarts at seq 0). */
export const MAX_ORDERED_SENDERS = 1_024;

/** Signals held back across all senders; past it, arrivals are handed on as they come. */
export const MAX_HELD_SIGNALS = 256;

/**
 * How long a target's first signals wait for gossip to learn that a peer (the
 * relay) subscribes to its topic. Published before that they reach nobody:
 * 30/50 first dials of a fresh Chromium page (research/2026-12-26/storage-node-browser-proof.md);
 * the relay's subscriptions arrived 0-52 ms after the connection (MEASURED there).
 * Well inside smoke's 4 s dial window, so a target nobody serves still fails at 4 s. ASSUMED.
 * Storage messages (storage-channel.ts, up to 64 KB each) go through send() too, so they wait as well.
 */
export const SUBSCRIBER_WAIT_MS = 1_000;

/** Targets whose signals may wait at once; past it, signals to a new target are published at once. */
export const MAX_WAITING_TARGETS = 64;

/** Signals one target may hold; reaching it publishes them all. */
export const MAX_WAITING_SIGNALS = 64;

/** Bytes waiting across all targets: the signal counts alone allow 64 × 64 × 64 KB of storage messages. */
export const MAX_WAITING_BYTES = 1 << 20;

type Signal = { to: string; from: string; data: unknown };
type Envelope = Signal & { sid?: unknown; seq?: unknown };

/** One sender's place in its own sequence: the next seq due, and what arrived early. */
interface SenderOrder { sid: string; next: number; held: Map<number, Signal>; timer?: ReturnType<typeof setTimeout> }

export class GossipSubHub {
  #adapter: GossipSubAdapter;
  #myTopic: string;
  #msgListener: EventListener | null = null;
  /** Sender → the tail of its in-order delivery chain (removed when drained). */
  readonly #chains = new Map<string, Promise<unknown>>();
  /** This hub's incarnation: a receiver restarts its count for a new one. */
  readonly #sid = Math.random().toString(36).slice(2, 10);
  /** Target → the next seq to stamp (LRU like #order; an evicted target restarts at 0 and is handed on as it arrives). */
  readonly #sendSeq = new Map<string, number>();
  /** Sender → its ordering state (LRU, MAX_ORDERED_SENDERS). */
  readonly #order = new Map<string, SenderOrder>();
  #held = 0;
  /** Target → signals waiting for its topic to have a subscriber, in send order (removed on release). */
  readonly #waiting = new Map<string, { topic: string; payloads: Uint8Array[]; timer: ReturnType<typeof setTimeout> }>();
  #subListener: EventListener | null = null;
  #waitingBytes = 0;

  constructor(adapter: GossipSubAdapter, private readonly gapMs = SIGNAL_GAP_MS, private readonly waitMs = SUBSCRIBER_WAIT_MS) {
    this.#adapter = adapter;
    this.#myTopic = webrtcSignalTopic(adapter.networkId, adapter.peerId);
    try { adapter.subscribe(this.#myTopic); } catch { /* ignore */ }
    if (adapter.subscribers) {
      this.#subListener = () => {
        for (const [to, w] of this.#waiting) if (this.#subscribers(w.topic) > 0) this.#release(to);
      };
      adapter.addEventListener('subscription-change', this.#subListener);
    }
  }

  /** Targets with signals waiting for a subscriber. */
  get waitingTargets(): number { return this.#waiting.size; }

  #subscribers(topic: string): number {
    try { return this.#adapter.subscribers?.(topic) ?? 1; } catch { return 1; }
  }

  #publish(topic: string, payload: Uint8Array): void {
    try {
      const r = this.#adapter.publish(topic, payload);
      if (r instanceof Promise) r.catch(() => {});
    } catch { /* ignore */ }
  }

  /** Publish everything waiting for `to`, in order. */
  #release(to: string): void {
    const w = this.#waiting.get(to);
    if (!w) return;
    clearTimeout(w.timer);
    this.#waiting.delete(to);
    for (const p of w.payloads) { this.#waitingBytes -= p.byteLength; this.#publish(w.topic, p); }
  }

  async configuration(): Promise<RTCConfiguration> {
    return { iceServers: await iceServers() };
  }

  async address(): Promise<string> { return this.#adapter.peerId; }

  /** Senders with signals still being handed on. */
  get pendingSenders(): number { return this.#chains.size; }

  /** Signals held back waiting for an earlier one. */
  get heldSignals(): number { return this.#held; }

  send(message: { to: string; data: unknown }): void {
    const topic = webrtcSignalTopic(this.#adapter.networkId, message.to);
    const seq = this.#sendSeq.get(message.to) ?? 0;
    this.#sendSeq.delete(message.to);
    this.#sendSeq.set(message.to, seq + 1);
    if (this.#sendSeq.size > MAX_ORDERED_SENDERS) this.#sendSeq.delete(this.#sendSeq.keys().next().value as string);
    const payload = enc2.encode(JSON.stringify({ from: this.#adapter.peerId, to: message.to, sid: this.#sid, seq, data: message.data }));
    // Behind an earlier waiting signal, or nobody known to forward the topic yet: wait (SUBSCRIBER_WAIT_MS).
    const w = this.#waiting.get(message.to);
    if (w) {
      w.payloads.push(payload);
      this.#waitingBytes += payload.byteLength;
      if (w.payloads.length >= MAX_WAITING_SIGNALS || this.#waitingBytes > MAX_WAITING_BYTES) this.#release(message.to);
      return;
    }
    if (this.#subListener && this.#waiting.size < MAX_WAITING_TARGETS
      && this.#waitingBytes + payload.byteLength <= MAX_WAITING_BYTES && this.#subscribers(topic) === 0) {
      const to = message.to;
      this.#waitingBytes += payload.byteLength;
      this.#waiting.set(to, { topic, payloads: [payload], timer: setTimeout(() => this.#release(to), this.waitMs) });
      return;
    }
    this.#publish(topic, payload);
  }

  receive(callback: (message: Signal) => unknown): void {
    const myTopic = this.#myTopic;
    const myPeerId = this.#adapter.peerId;
    // Handed on in the SENDER's order (sid/seq), each after the last settled.
    // smoke applies a candidate at once but a description only after an async
    // setRemoteDescription, and gossip reorders on the way: a candidate handed
    // on before its description fails "remote description was null", and with
    // both sides' candidates lost the RTCPeerConnection never connects — which
    // smoke then keeps (SmokeStore.dial). The chain entry goes when it drains.
    const chains = this.#chains;
    const settle = (msg: Signal) => {
      const prev = chains.get(msg.from) ?? Promise.resolve();
      const next = prev.then(() => callback(msg)).catch(() => { /* smoke's own error; the dial retries */ });
      chains.set(msg.from, next);
      void next.then(() => { if (chains.get(msg.from) === next) chains.delete(msg.from); });
    };
    this.#msgListener = ((evt: Event) => {
      const detail = (evt as CustomEvent<{ topic: string; data: Uint8Array; from?: { toString(): string } }>).detail;
      if (detail.topic !== myTopic) return;
      try {
        const parsed = JSON.parse(dec2.decode(detail.data)) as Envelope;
        // `from` is where the answer goes: it must be the publisher gossipsub
        // authenticated (StrictSign), or anyone subscribed to this topic could
        // answer an offer in the provider's name.
        if (parsed.to !== myPeerId || detail.from === undefined || parsed.from !== detail.from.toString()) return;
        const { sid, seq, ...msg } = parsed;
        if (typeof sid !== 'string' || sid.length > 16 || !Number.isSafeInteger(seq) || (seq as number) < 0) { settle(msg); return; }
        this.#ordered(msg, sid, seq as number, settle);
      } catch { /* ignore malformed */ }
    }) as EventListener;
    this.#adapter.addEventListener('message', this.#msgListener);
  }

  /** Hand `msg` on once every earlier seq from its sender has been, or the gap expired. */
  #ordered(msg: Signal, sid: string, seq: number, settle: (m: Signal) => void): void {
    let o = this.#order.get(msg.from);
    if (o && o.sid !== sid) { this.#flush(o, settle); o = undefined; }   // the sender restarted
    if (!o) o = { sid, next: 0, held: new Map() };
    this.#order.delete(msg.from);
    this.#order.set(msg.from, o);
    if (this.#order.size > MAX_ORDERED_SENDERS) {
      const [oldest, state] = this.#order.entries().next().value as [string, SenderOrder];
      this.#flush(state, settle);
      this.#order.delete(oldest);
    }
    // Late (its gap already given up on) or the hold is full: as it comes.
    if (seq < o.next || (seq > o.next && this.#held >= MAX_HELD_SIGNALS)) { settle(msg); return; }
    if (seq > o.next) {
      if (!o.held.has(seq)) { o.held.set(seq, msg); this.#held++; }
      const state = o;
      state.timer ??= setTimeout(() => {
        state.timer = undefined;
        console.warn(`[SmokeHub] signal ${state.next} from ${msg.from.slice(0, 12)}… never arrived — `
          + `handing on ${state.held.size} later one(s) without it`);
        this.#flush(state, settle);
      }, this.gapMs);
      return;
    }
    settle(msg);
    o.next = seq + 1;
    for (let m = o.held.get(o.next); m; m = o.held.get(o.next)) {
      o.held.delete(o.next); this.#held--;
      settle(m);
      o.next++;
    }
    if (o.held.size === 0 && o.timer) { clearTimeout(o.timer); o.timer = undefined; }
  }

  /** Hand on everything `o` holds, in seq order, and move past it. */
  #flush(o: SenderOrder, settle: (m: Signal) => void): void {
    if (o.timer) { clearTimeout(o.timer); o.timer = undefined; }
    for (const seq of [...o.held.keys()].sort((a, b) => a - b)) {
      settle(o.held.get(seq)!);
      o.next = seq + 1;
    }
    this.#held -= o.held.size;
    o.held.clear();
  }

  dispose(): void {
    if (this.#msgListener) {
      this.#adapter.removeEventListener('message', this.#msgListener);
      this.#msgListener = null;
    }
    if (this.#subListener) {
      this.#adapter.removeEventListener('subscription-change', this.#subListener);
      this.#subListener = null;
    }
    for (const w of this.#waiting.values()) clearTimeout(w.timer);
    this.#waiting.clear();
    this.#waitingBytes = 0;
    for (const o of this.#order.values()) if (o.timer) clearTimeout(o.timer);
    this.#order.clear();
    this.#held = 0;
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
