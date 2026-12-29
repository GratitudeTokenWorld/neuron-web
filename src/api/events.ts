/** What the API tells an app, under names that stay: each event with its one payload, taken from the part of the node that raises it. */
import { EventEmitter } from '../core/events';
import type { Block } from '../engine/core/block';
import type { NeuronNode } from '../network/node';

type None = Record<string, never>;

export interface ApiEvents {
  /** The node runs. */
  'node:started': None;
  /** The node was stopped. */
  'node:stopped': None;
  /** A connection to a relay or another device opened. */
  'peer:connected': { peerId: string };
  /** A connection closed. */
  'peer:disconnected': { peerId: string };
  /** The list of known relays changed. */
  'relays:updated': None;
  /** The network was reset and all data on this device wiped; its registered keys are gone too. */
  'generation:reset': None;
  /** A reset was offered and refused: not signed by those who may, or not newer. */
  'generation:refused': { generation: number };
  /** A block joined a chain this device holds. */
  'block:added': Block;
  /** Accepted by this device; {@link ApiEvents."block:final"} is stronger. */
  'block:confirmed': Block;
  /** A committee of the network has agreed on it. */
  'block:final': { hash: string };
  /** A committee decided against it. */
  'block:rejected': { hash: string };
  /** Something new is known of an account. */
  'account:synced': { pub: string; username?: string };
  /** It signed two blocks for one place in its chain: frozen for good. */
  'account:equivocated': { pub: string };
  /** Blocks or accounts arrived that were missed while away. */
  'resync': { newAccounts: number; newBlocks: number };
  /** Something is on its way to an account registered here. `amount` is 0 for an NFT. */
  'inbox:signal': { from: string; amount: number };
  /** A payment was taken in. */
  'auto:received': { from: string; to: string; amount: number };
  /** An NFT was taken in. */
  'nft:received': { from: string; to: string; tokenId: string };
  /** The list of an account's own files changed. */
  'file:index-updated': None;
  /** A file given out has too few proven copies so far: keep this device on. */
  'storage:staging': { cid: string; copies: number };
  /** It has enough: this device may be switched off. */
  'storage:handoff-complete': { cid: string; copies: number };
  /** Its copies no longer need this device's own. */
  'storage:publisher-released': { cid: string; copies: number };
  /** An account offers storage, or changed how much. */
  'storage:registered': { pub: string; capacityGB: number };
  /** An account stopped offering storage. */
  'storage:deregistered': { pub: string };
  /** The known providers, or the copies of a file, changed. */
  'storage:providers-updated': None;
  /** This device took a file to keep for its owner. */
  'storage:cached': { pub: string; cid: string };
  /** This device, as a holder, changed a file for its new version. */
  'storage:replaced': { pub: string; oldCid: string; newCid: string };
  /** This device, as a holder, dropped files their owner removed. */
  'storage:deleted': { ownerPub: string; cids: string[] };
}

const none = (): None => ({});
const as = <T>() => (d: unknown): T => d as T;
const copies = (d: unknown) => { const { cid, live } = d as { cid: string; live: number }; return { cid, copies: live }; };

type Source = 'node' | 'net' | 'storage';
type Rows = { [E in keyof ApiEvents]: [from: readonly Source[], payload: (d: unknown) => ApiEvents[E]] };

/** Where each is raised: the node passes most of them on from its parts, and one listed twice here would arrive twice. */
const EVENTS: Rows = {
  'node:started': [['node'], none],
  'node:stopped': [['node'], none],
  'peer:connected': [['node'], d => ({ peerId: String(d) })],
  'peer:disconnected': [['node'], d => ({ peerId: String(d) })],
  'relays:updated': [['net'], none],
  'generation:reset': [['node'], none],
  'generation:refused': [['net'], d => ({ generation: Number(d) })],
  'block:added': [['node'], as()],
  'block:confirmed': [['node'], as()],
  'block:final': [['node'], as()],
  'block:rejected': [['node'], d => ({ hash: (d as { hash: string }).hash })],
  'account:synced': [['node'], d => { const { pub, username } = d as { pub: string; username?: string }; return { pub: String(pub), ...(username ? { username: String(username) } : {}) }; }],
  'account:equivocated': [['node'], as()],
  'resync': [['node'], as()],
  'inbox:signal': [['node'], d => { const s = d as { sender: string; amount?: number }; return { from: s.sender, amount: Number(s.amount ?? 0) }; }],
  'auto:received': [['node'], as()],
  'nft:received': [['node'], as()],
  'file:index-updated': [['storage'], none],
  'storage:staging': [['storage'], copies],
  'storage:handoff-complete': [['storage'], copies],
  'storage:publisher-released': [['storage'], copies],
  'storage:registered': [['node'], as()],
  'storage:deregistered': [['node'], as()],
  'storage:providers-updated': [['node', 'storage'], none],
  'storage:cached': [['node'], as()],
  'storage:replaced': [['node'], as()],
  'storage:deleted': [['node'], as()],
};

export const API_EVENTS = Object.keys(EVENTS) as (keyof ApiEvents)[];

/** Raised inside and not passed on, with the reason; events.test.ts fails on one that is in neither list. */
export const INTERNAL_EVENTS: Readonly<Record<string, string>> = {
  'engineblock:received': 'a raw block before it is checked: block:added follows',
  'engineconflict:received': 'raw evidence: account:equivocated follows',
  'enginevote:received': 'a raw committee vote: block:final follows',
  'network:started': 'node:started', 'network:stopped': 'node:stopped',
  'relay:discovered': 'relays:updated', 'relay:addresses-ready': 'start-up step',
  'generation:changed': 'generation:reset',
  'account:created': 'account:synced', 'account:updated': 'the update block itself is block:added',
  'storage:committed': 'the block itself is block:added',
  'nft:minted': 'the block itself is block:added', 'nft:transferred': 'the block itself is block:added', 'nft:burned': 'the block itself is block:added',
  'validator:slashed': 'validators are not run by apps', 'validator:bonded': 'validators are not run by apps',
  'validating:started': 'validators are not run by apps', 'validating:stopped': 'validators are not run by apps', 'epoch:advanced': 'validators are not run by apps',
};

export class ApiEventSource {
  private readonly out = new EventEmitter();

  constructor(node: NeuronNode) {
    const parts: Record<Source, { on(event: string, handler: (d: unknown) => void): void }> = { node, net: node.net, storage: node.storage };
    for (const [event, [from, payload]] of Object.entries(EVENTS) as [string, [readonly Source[], (d: unknown) => unknown]][]) {
      for (const s of from) parts[s].on(event, d => this.out.emit(event, payload(d)));
    }
  }

  on<E extends keyof ApiEvents>(event: E, listener: (data: ApiEvents[E]) => void): () => void {
    if (!(event in EVENTS)) throw new TypeError(`There is no event "${String(event)}"`);
    const handler = (d: unknown) => listener(d as ApiEvents[E]);
    this.out.on(event, handler);
    return () => this.out.off(event, handler);
  }
}
