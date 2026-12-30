/**
 * One account-creation attempt: the key every relay binds a face slot to, and
 * — while their window lasts — the attestations already earned for it.
 *
 * Relays bind a slot to the first account key they attest (F1, D0) and give a
 * checked one back never (relay/face-slots.ts), so an attempt that failed after
 * both relays attested (PIN, share store, publish) must retry with the SAME
 * key: a new key spends a second slot of FACE_MAX (testnet 3, mainnet 1).
 *
 * Custody: the key is sealed at rest exactly as an opened account's key is
 * (device-seal.ts), per network, and never leaves this device. The attested
 * stage (face map, attestations) stays in memory: the canonical descriptor is
 * a biometric, sealed at rest only inside the face + PIN + share blob.
 *
 * A key with an open is never reused: a second open for one key is equivocation.
 * The attempt ends when its account is in the wallet (endAttempt).
 */
import { generateAccountKeys } from '../core/account';
import type { KeyPair } from '../core/crypto';
import type { TypedAttestation } from '../engine/core/attestation';
import { openForDevice, sealForDevice, type KV } from './device-seal';

export const PENDING_SIGNUP_PREFIX = 'neuronchain_pending_signup:';

/**
 * Attestations are reused only with this much of their window left: the PIN
 * prompt and the share store still run before the open, and the share store
 * finds the human through the relay's pendingFaceUses entry, which lasts one
 * window from the attest (relay/face-slots.ts → FACE_USE_TTL_MS).
 */
export const ATTESTED_REUSE_MARGIN_MS = 2 * 60_000;

export interface AttestedStage<F> {
  /** The relays registered this name for this human at attest time; another name needs a new session. */
  username: string;
  faceMap: F;
  nullifier: string;
  attestations: TypedAttestation[];
  /** The relays that judged and checked this face: they hold its nid, so they take the share. */
  shareBases: string[];
}

export interface SignupAttempt<F = unknown> {
  network: string;
  keys: KeyPair;
  /** True when this attempt's key came from an earlier attempt (memory or a reload). */
  resumed: boolean;
  attested?: AttestedStage<F>;
}

let current: SignupAttempt | null = null;

function storageKey(network: string): string { return PENDING_SIGNUP_PREFIX + network; }

async function loadPending(network: string, store: KV): Promise<KeyPair | null> {
  const raw = store.getItem(storageKey(network));
  if (!raw) return null;
  try {
    const keys = JSON.parse(await openForDevice(raw, store)) as KeyPair;
    return typeof keys?.priv === 'string' && typeof keys?.pub === 'string' ? keys : null;
  } catch { return null; }   // another device key (storage copied) or corrupt: start afresh
}

/**
 * The attempt to run now: this page's, else the one sealed before a reload,
 * else a new key — sealed BEFORE any relay sees it, so no relay can bind a
 * key this device might lose. `isOpened` must say whether this device already
 * holds an open (or a wallet entry) for the key.
 */
export async function beginAttempt<F>(network: string, isOpened: (keys: KeyPair) => boolean, store: KV = localStorage): Promise<SignupAttempt<F>> {
  if (current && current.network === network && !isOpened(current.keys)) {
    current.resumed = true;
    return current as SignupAttempt<F>;
  }
  const saved = await loadPending(network, store);
  if (saved && !isOpened(saved)) {
    current = { network, keys: saved, resumed: true };
    return current as SignupAttempt<F>;
  }
  const keys = await generateAccountKeys();
  store.setItem(storageKey(network), await sealForDevice(JSON.stringify(keys), store));
  current = { network, keys, resumed: false };
  return current as SignupAttempt<F>;
}

/** The earned attestations, if a retry under `username` may skip the camera. */
export function reusableAttestation<F>(a: SignupAttempt<F>, username: string, now = Date.now()): AttestedStage<F> | undefined {
  const st = a.attested;
  if (!st || st.username !== username || st.attestations.length === 0) return undefined;
  // Opening late is the first attempt's case too: authorOpenIdentity clamps the open's timestamp into the window.
  const closes = Math.min(...st.attestations.map(x => x.expiresAt));
  return now + ATTESTED_REUSE_MARGIN_MS < closes ? st : undefined;
}

/** The attempt's account is in the wallet: nothing left to retry. */
export function endAttempt(network: string, store: KV = localStorage): void {
  if (current?.network === network) current = null;
  store.removeItem(storageKey(network));
}

/** A device wipe ends every network's attempt. */
export function clearAllAttempts(networks: readonly string[], store: KV = localStorage): void {
  current = null;
  for (const n of networks) store.removeItem(storageKey(n));
}

/** Tests only. */
export function resetAttemptMemory(): void { current = null; }
