/**
 * While the network has too few people to draw checkers from, each relay checks a holder itself (relay/own-checks.ts). The holder asks "now?" every half hour,
 * for a relay has no way to it; at a moment only the relay knows it is given the relay's one number, and the clock runs.
 */

import { bytesToHex } from '@noble/hashes/utils';
import { dayOf } from '../../engine/content/checker-draw';
import { ownAskPayload } from '../../engine/content/day-check';
import type { SmokeStore } from '../smoke-store';
import { TIMED_LIMIT_MS } from '../smoke/timed';
import type { DayShelfKeeper } from './day-shelf';

/** One relay, by its address. Each resolves with what it said, or undefined. */
export interface OwnCheckTransport {
  relays(pub: string): Promise<readonly string[]>;
  /** The referee that answers there. */
  keyAt(relay: string): string | undefined;
  ask(relay: string, q: { holder: string; ts: number; sig: string }): Promise<unknown>;
  answer(relay: string, a: { holder: string; hash: string; sig: string }): Promise<unknown>;
  prove(relay: string, holder: string, token: string, proof: Uint8Array): Promise<unknown>;
}

export interface OwnCheckDeps {
  store: Pick<SmokeStore, 'isStarted' | 'localRange'>;
  shelf: Pick<DayShelfKeeper, 'signedOn' | 'walkForRelay'>;
  network: () => string;
  me: () => string | undefined;
  sign: (payload: string, me: string) => string;
  relays: OwnCheckTransport;
}

export class OwnCheck {
  private day = -1;
  /** Relays that are done with this device for the day. */
  private readonly over = new Set<string>();
  private running = false;
  constructor(private readonly deps: OwnCheckDeps) {}

  /** Returns how many relays it passed just now. */
  async round(now = Date.now()): Promise<number> {
    const { deps } = this, me = deps.me(), day = dayOf(now), t = deps.relays;
    if (this.running || !me || !deps.store.isStarted() || !deps.shelf.signedOn(day)) return 0;
    if (day !== this.day) { this.day = day; this.over.clear(); }
    this.running = true;
    let passed = 0;
    try {
      // One after the other: two walks at once would slow each other.
      for (const relay of await t.relays(me)) if (!this.over.has(relay) && await this.one(t, relay, me, day)) passed++;
    } finally { this.running = false; }
    return passed;
  }

  private async one(t: OwnCheckTransport, relay: string, me: string, day: number): Promise<boolean> {
    const { deps } = this, ts = Date.now(), key = t.keyAt(relay);
    if (key === undefined) return false;
    const said = await t.ask(relay, { holder: me, ts, sig: deps.sign(ownAskPayload(deps.network(), key, me, ts), me) }) as { over?: unknown; refused?: unknown; pi?: unknown; checker?: unknown } | undefined;
    if (said?.over === true) this.over.add(relay);
    if (typeof said?.pi !== 'string' || typeof said.checker !== 'string') return false;
    this.over.add(relay);   // it gives one number a day
    const from = Date.now(), walked = await deps.shelf.walkForRelay(day, said.checker, said.pi, (cid, a, b) => deps.store.localRange(cid, a, b), () => Date.now() - from > TIMED_LIMIT_MS);
    if (!walked) { console.warn(`[StorageManager] ${relay} asked for today's check and it could not be walked`); return false; }
    const took = Date.now() - from;
    const got = await t.answer(relay, { holder: me, hash: bytesToHex(walked.answer.subarray(0, 32)), sig: bytesToHex(walked.answer.subarray(32)) }) as { token?: unknown; refused?: unknown } | undefined;
    const end = typeof got?.token === 'string' ? await t.prove(relay, me, got.token, await walked.proof()) as { passed?: unknown; refused?: unknown } | undefined : got;
    const ok = (end as { passed?: unknown } | undefined)?.passed === true;
    console.log(`[StorageManager] Today's check by ${relay}: ${ok ? 'passed' : `not passed (${String((end as { refused?: unknown } | undefined)?.refused ?? 'no answer').slice(0, 80)})`}, walked in ${took} ms`);
    return ok;
  }
}
