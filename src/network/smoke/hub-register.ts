/**
 * Proof of address ownership on the relay's `/smoke-hub` (relay/smoke-hub.ts).
 * A hub address is a P-256 public key the client mints per connection; the hub
 * sends each socket a fresh nonce, and the register is that nonce signed by
 * the address's key. So holding an address takes its private key, and a
 * captured register is worthless on any other socket (another nonce). One
 * builder for signer and verifier (SCREENING.md §3).
 */

import { sign, verify } from '../../engine/core/keys';

export function hubRegisterPayload(nonce: string): string {
  return `smoke-hub-register:${nonce}`;
}

export function signHubRegister(nonce: string, priv: string): string {
  return sign(hubRegisterPayload(nonce), priv);
}

/** True iff `signature` is `address`'s own key signing this socket's `nonce`. */
export function verifyHubRegister(address: string, nonce: string, signature: string): boolean {
  return nonce.length > 0 && verify(signature, hubRegisterPayload(nonce), address);
}
