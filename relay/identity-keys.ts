/**
 * The relay's three persistent identities — the libp2p peer key (baked into
 * clients' bootstrap addrs), the face-verify signing key, and the engine
 * attester key. Each must survive every wipe and update; each is written 0o600.
 * Generated only when there is no file: an unreadable one stops the relay, never replaces its identity.
 */

import { randomBytes } from 'crypto';
import { generateKeyPair, privateKeyFromRaw } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { publicKeyFromPrivate as enginePublicKeyFromPrivate } from '../src/engine/core/keys.js';
import { bytesToHex } from '../src/engine/core/hash.js';
import { ATTESTER_KEY_FILE, PEER_ID_FILE, SIGNING_KEY_FILE } from './config.js';
import { readStored, writeDurably } from './persist.js';

export interface AttesterKey { priv: string; pub: string }

/** The attester's engine keypair (hex). Used to sign engine personhood attestations. */
export async function loadOrCreateAttesterKey(): Promise<AttesterKey> {
  const saved = await readStored(ATTESTER_KEY_FILE) as { priv: string } | null;
  if (saved) {
    const pub = enginePublicKeyFromPrivate(saved.priv);
    console.log('[Attester] Loaded existing attester key');
    return { priv: saved.priv, pub };
  }
  const priv = bytesToHex(randomBytes(32));
  const pub = enginePublicKeyFromPrivate(priv);
  await writeDurably(ATTESTER_KEY_FILE, JSON.stringify({ priv }), 0o600); // private key — owner-only
  console.log('[Attester] Generated new attester key');
  return { priv, pub };
}

export async function loadOrCreateSigningKey() {
  const saved = await readStored(SIGNING_KEY_FILE) as { private: import('crypto').webcrypto.JsonWebKey; public: import('crypto').webcrypto.JsonWebKey } | null;
  if (saved) {
    const privKey = await globalThis.crypto.subtle.importKey(
      'jwk', saved.private, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
    );
    const pubKeyStr = Buffer.from(JSON.stringify(saved.public)).toString('base64');
    console.log('[FaceVerify] Loaded existing signing key');
    return { privKey, pubKeyStr };
  } else {
    const pair = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
    );
    const privateJwk = await globalThis.crypto.subtle.exportKey('jwk', pair.privateKey);
    const publicJwk  = await globalThis.crypto.subtle.exportKey('jwk', pair.publicKey);
    await writeDurably(SIGNING_KEY_FILE, JSON.stringify({ private: privateJwk, public: publicJwk }), 0o600); // private key — owner-only
    console.log('[FaceVerify] Generated new signing key pair');
    return { privKey: pair.privateKey, pubKeyStr: Buffer.from(JSON.stringify(publicJwk)).toString('base64') };
  }
}

// ── Persistent peer ID ────────────────────────────────────────────────────────

export type RelayPrivateKey = ReturnType<typeof privateKeyFromRaw>;

export async function loadOrCreatePrivKey(): Promise<RelayPrivateKey> {
  const saved = await readStored(PEER_ID_FILE) as { raw: string } | null;
  if (saved) {
    return privateKeyFromRaw(Buffer.from(saved.raw, 'base64'));
  } else {
    const key = await generateKeyPair('Ed25519');
    await writeDurably(PEER_ID_FILE, JSON.stringify({
      raw: Buffer.from(key.raw).toString('base64'),
    }), 0o600); // private key — owner-only
    console.log(`[Relay] Generated new peer ID: ${peerIdFromPrivateKey(key).toString()}`);
    return key;
  }
}
