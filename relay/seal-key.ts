/**
 * The key people seal their recovery share to on its way here (sealed-box.ts), signed by this relay's attester key. It
 * lives in memory only and is replaced every day: once forgotten, nobody who recorded the line can ask this relay, or
 * whoever takes it, to open what was sent. A share on its way while the key changes opens with the one before.
 */
import { newSealKeys, open, type SealKeys } from '../src/core/sealed-box.js';
import { signSealOffer, type SealOffer } from '../src/core/judge-protocol.js';
import type { AttesterKey } from './identity-keys.js';

export const SEAL_KEY_MS = 86_400_000;
/** How long the former key still opens: a client that asked for it seals at once. */
const KEEP_MS = 600_000;

let current: { keys: SealKeys; since: number } | undefined, former: { keys: SealKeys; until: number } | undefined;
let offer: SealOffer | undefined;

function keysNow(now: number): SealKeys {
  if (former && now >= former.until) former = undefined;
  if (!current || now - current.since >= SEAL_KEY_MS) {
    former = current && { keys: current.keys, until: now + KEEP_MS };
    current = { keys: newSealKeys(), since: now };
  }
  return current.keys;
}

/** Signed once per key, however often it is asked. */
export function sealOffer(attester: AttesterKey, now = Date.now()): SealOffer {
  const { pub } = keysNow(now);
  return offer?.sealPub === pub && offer.attesterPub === attester.pub ? offer : offer = signSealOffer(pub, attester);
}

export async function openSealed(context: string, sealed: unknown, now = Date.now()): Promise<Uint8Array | null> {
  return await open(keysNow(now), context, sealed) ?? (former ? open(former.keys, context, sealed) : null);
}

/** Every ten minutes (server.ts): a key nobody asks for is forgotten too. */
export const sealKeyTick = (now = Date.now()): void => { if (current) keysNow(now); };
