/**
 * The relay's three persistent identities — the libp2p peer key (baked into
 * clients' bootstrap addrs), the face-verify signing key, and the engine
 * attester key. Each must survive every wipe; each is written 0o600.
 */

import { promises as fs } from 'fs';
import { randomBytes } from 'crypto';
import { generateKeyPair, privateKeyFromRaw } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { publicKeyFromPrivate as enginePublicKeyFromPrivate } from '../src/engine/core/keys.js';
import { bytesToHex } from '../src/engine/core/hash.js';
import { ATTESTER_KEY_FILE, PEER_ID_FILE, SIGNING_KEY_FILE } from './config.js';
import { atomicWrite } from './persist.js';

export interface AttesterKey { priv: string; pub: string }

/** The attester's engine keypair (hex). Used to sign engine personhood attestations. */
export async function loadOrCreateAttesterKey(): Promise<AttesterKey> {
  try {
    const saved = JSON.parse(await fs.readFile(ATTESTER_KEY_FILE, 'utf8'));
    if (saved.priv) {
      console.log('[Attester] Loaded existing attester key');
      return { priv: saved.priv, pub: enginePublicKeyFromPrivate(saved.priv) };
    }
  } catch { /* generate below */ }
  const priv = bytesToHex(randomBytes(32));
  const pub = enginePublicKeyFromPrivate(priv);
  await atomicWrite(ATTESTER_KEY_FILE, JSON.stringify({ priv }), 0o600); // private key — owner-only
  console.log('[Attester] Generated new attester key');
  return { priv, pub };
}

export async function loadOrCreateSigningKey() {
  try {
    const saved = JSON.parse(await fs.readFile(SIGNING_KEY_FILE, 'utf8'));
    const privKey = await globalThis.crypto.subtle.importKey(
      'jwk', saved.private, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
    );
    const pubKeyStr = Buffer.from(JSON.stringify(saved.public)).toString('base64');
    console.log('[FaceVerify] Loaded existing signing key');
    return { privKey, pubKeyStr };
  } catch {
    const pair = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
    );
    const privateJwk = await globalThis.crypto.subtle.exportKey('jwk', pair.privateKey);
    const publicJwk  = await globalThis.crypto.subtle.exportKey('jwk', pair.publicKey);
    await atomicWrite(SIGNING_KEY_FILE, JSON.stringify({ private: privateJwk, public: publicJwk }), 0o600); // private key — owner-only
    console.log('[FaceVerify] Generated new signing key pair');
    return { privKey: pair.privateKey, pubKeyStr: Buffer.from(JSON.stringify(publicJwk)).toString('base64') };
  }
}

// ── Persistent peer ID ────────────────────────────────────────────────────────

export type RelayPrivateKey = ReturnType<typeof privateKeyFromRaw>;

export async function loadOrCreatePrivKey(): Promise<RelayPrivateKey> {
  try {
    const saved = JSON.parse(await fs.readFile(PEER_ID_FILE, 'utf8'));
    return privateKeyFromRaw(Buffer.from(saved.raw, 'base64'));
  } catch {
    const key = await generateKeyPair('Ed25519');
    await atomicWrite(PEER_ID_FILE, JSON.stringify({
      raw: Buffer.from(key.raw).toString('base64'),
    }), 0o600); // private key — owner-only
    console.log(`[Relay] Generated new peer ID: ${peerIdFromPrivateKey(key).toString()}`);
    return key;
  }
}

export type SigningKey = Awaited<ReturnType<typeof loadOrCreateSigningKey>>;
