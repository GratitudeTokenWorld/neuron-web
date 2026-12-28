/**
 * Holders that go by different lists of a file (engine/content/holder-list.ts) bring each other up to date: the newer one the
 * owner signed counts. One the owner has since replaced would otherwise call stand-ins for a file that has its ten copies.
 *
 * A list is good from anybody, since its owner signed it. Handing one over is not: it is signed for, by a device the older
 * list names, and done once an hour a file and device, or anyone could keep a holder busy asking the relays for addresses.
 */

import type { SmokeStore } from '../smoke-store';
import { listExpired, parseHolderList, type HolderList } from '../../engine/content/holder-list';
import { verifyStorageMsg } from '../storage-signing';
import { claimOf } from './claims';
import { SHELF_CLOCK_MS } from './shelf-gate';
import { listIsSigned, lookAgainMs, type StandIn } from './stand-in';

/** Lists handed over, remembered; the oldest goes. */
const MAX_HANDED = 5_000;

export interface ListExchangeDeps {
  store: Pick<SmokeStore, 'isStarted' | 'getClaims' | 'recordList'>;
  network: () => string;
  /** The provider account served from this device. */
  me: () => string | undefined;
  /** Signed as `me`. */
  sign: (payload: string, me: string) => string;
  addrOf: (pub: string) => string | undefined;
  findAddresses: (pubs: string[]) => Promise<unknown>;
  send: (to: string, msg: unknown) => void;
  standIn: Pick<StandIn, 'wants' | 'heard'>;
  /** A list for this file is now held here. */
  kept: (cid: string) => void;
}

const showPayload = (network: string, l: HolderList, from: string, to: string, ts: number): string =>
  `show-list-v1|${network}|${l.signature}|${from}|${to}|${ts}`;

export class ListExchange {
  /** `cid device` → when it was last handed a list. */
  private readonly handed = new Map<string, number>();

  constructor(private readonly deps: ListExchangeDeps) {}

  clear(): void { this.handed.clear(); }

  /** Show a holder that refuses to answer the list this device goes by: one of the two has missed a newer one. */
  show(to: string, list: HolderList, now = Date.now()): void {
    const from = this.deps.me();
    if (from) this.deps.send(to, { ...list, from, to, ts: now, showSig: this.deps.sign(showPayload(this.deps.network(), list, from, to, now), from) });
  }

  /** The asker goes by an older list than the one here, which names it (shelf-gate.ts), or the older one does. */
  async handOver(to: string, list: HolderList, now = Date.now()): Promise<void> {
    if (!this.mayHand(to, list, now)) return;
    this.handed.delete(`${list.cid} ${to}`);
    this.handed.set(`${list.cid} ${to}`, now);
    for (const [k, at] of this.handed) {
      if (this.handed.size <= MAX_HANDED && now - at < lookAgainMs()) break;
      this.handed.delete(k);
    }
    if (!this.deps.addrOf(to)) await this.deps.findAddresses([to]);
    this.deps.send(to, list);
  }
  private mayHand(to: string, list: HolderList, now: number): boolean {
    return now - (this.handed.get(`${list.cid} ${to}`) ?? -Infinity) >= lookAgainMs();
  }

  /** A list off the wire, from the owner or another holder: kept if it is the newest for a file held here. */
  async heard(raw: unknown, now = Date.now()): Promise<void> {
    const { deps } = this, list = parseHolderList(raw);
    if (!list || !deps.store.isStarted() || listExpired(list, now) || list.timestamp > now + SHELF_CLOCK_MS) return;
    const mine = claimOf(await deps.store.getClaims(list.cid), list.owner), here = mine?.list;
    if (here && here.timestamp > list.timestamp) {
      const from = this.shownBy(raw, list, here, now);
      if (from && listIsSigned(list, deps.network())) await this.handOver(from, here, now);
      return;
    }
    if (!deps.standIn.wants(list) && (!mine || here?.timestamp === list.timestamp)) return;
    if (!listIsSigned(list, deps.network())) return;
    deps.standIn.heard(list);
    if (mine && await deps.store.recordList(list)) deps.kept(list.cid);
  }

  /** Who shows this older list, when it is named in it and has signed for showing it here, now. */
  private shownBy(raw: unknown, list: HolderList, here: HolderList, now: number): string | undefined {
    const { from, to, ts, showSig } = raw as Record<string, unknown>;
    if (typeof from !== 'string' || typeof to !== 'string' || typeof ts !== 'number' || typeof showSig !== 'string' || showSig.length > 512) return undefined;
    if (to !== this.deps.me() || Math.abs(now - ts) > SHELF_CLOCK_MS || !this.mayHand(from, here, now)) return undefined;
    if (!list.holders.includes(from) && !list.standIns.includes(from)) return undefined;
    return verifyStorageMsg(showSig, showPayload(this.deps.network(), list, from, to, ts), from) ? from : undefined;
  }
}
