import { offerChange } from './program-config.js';
import { message } from './program-process.js';

export type Outcome = { ok: true } | { ok: false; error: string };

export interface OfferDeps {
  /** The capacity the own chain declares now. */
  declared(): number | undefined;
  /** Writes the register block and waits a while for the relays to hold it (ServerNode.registerProvider). */
  register(offerGB: number): Promise<Outcome>;
  /** The own chain's last register block. */
  registerBlock(): { hash: string } | undefined;
  /** One round: does the publish quorum of the relays hold block `hash`? */
  onQuorum(hash: string): Promise<boolean>;
  /** Gossips the block again: written while the relays were down, it may never have left. */
  resend(hash: string): void;
  /** Whether the relays are known to hold the register block: false while not, true once they do. */
  onRelays(held: boolean): void;
  log(m: string): void;
  sleep(ms: number): Promise<void>;
  stopped(): boolean;
}

export const FIRST_RETRY_MS = 15_000;
export const MAX_RETRY_MS = 15 * 60_000;

/**
 * Keeps `offerGB` registered: a first register, or a revision when it changed, then asks until the publish quorum
 * holds that block. A block written but not yet on the quorum is on this chain only, so the loop does not end there:
 * it sends the block again and asks again, backing off, until the relays hold it or the program stops.
 */
export async function keepOffer(offerGB: number, d: OfferDeps): Promise<void> {
  let wrote = false, wait = FIRST_RETRY_MS;
  while (!d.stopped()) {
    const change = offerChange(d.declared(), offerGB);
    if (change) {
      const r = await d.register(offerGB).catch((e: unknown) => ({ ok: false as const, error: message(e) }));
      if (r.ok) {
        d.onRelays(true);
        d.log(`${change === 'register' ? 'registered' : 'offer changed: registered again'} with ${offerGB} GB; the relays hold it`);
        return;
      }
      if (d.stopped()) return;
      wrote = !offerChange(d.declared(), offerGB);
      d.log(wrote ? `registered with ${offerGB} GB on this chain, but not held by the relays yet (${r.error}); asking again in ${wait / 1000} s`
        : `not registered yet (${r.error}); trying again in ${wait / 1000} s`);
      if (wrote) d.onRelays(false);
    } else {
      const b = d.registerBlock();
      if (b && await d.onQuorum(b.hash).catch(() => false)) {
        d.onRelays(true);
        if (wrote) d.log(`the relays now hold the register block (${offerGB} GB)`);
        return;
      }
      if (d.stopped()) return;
      if (b) d.resend(b.hash);
      d.onRelays(false);
      d.log(`the register block (${offerGB} GB) is not held by the relays yet: sent again, asking again in ${wait / 1000} s`);
      wrote = true;
    }
    await d.sleep(wait);
    wait = Math.min(wait * 2, MAX_RETRY_MS);
  }
}
