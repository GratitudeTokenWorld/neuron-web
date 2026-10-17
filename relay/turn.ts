/**
 * Time-limited TURN credentials (coturn REST scheme): username =
 * <unix-expiry>:<name>, credential = base64(HMAC-SHA1(secret, username)).
 * Minted per request so the secret never leaves the box.
 */

import { promises as fs } from 'fs';
import { createHmac } from 'crypto';
import { TURN_PORT, TURN_SECRET_FILE, TURN_TTL_SECONDS } from './config.js';

/** The shared secret, or null when this relay runs no TURN. Read per request (the setup may add it live). */
export async function readTurnSecret(): Promise<string | null> {
  let secret = null;
  try { secret = (await fs.readFile(TURN_SECRET_FILE, 'utf8')).trim(); } catch { /* no TURN here */ }
  return secret || null;
}

export function mintTurnCredentials(secret: string, host: string, nowMs: number, port = TURN_PORT, ttlSeconds = TURN_TTL_SECONDS) {
  const expiry = Math.floor(nowMs / 1000) + ttlSeconds;
  const username = `${expiry}:neuron`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return {
    urls: [`turn:${host}:${port}?transport=udp`, `turn:${host}:${port}?transport=tcp`],
    username, credential, ttl: ttlSeconds,
  };
}
