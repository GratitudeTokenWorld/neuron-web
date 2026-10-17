/**
 * Request parsing shared by every route: the bounded JSON body reader and the
 * request-body shapes. Untrusted: every field is validated before use, so most
 * are `unknown` and narrowed where the handler checks them.
 */

import type { IncomingMessage } from 'http';
import type { TrajectoryProof } from '../src/core/recovery-challenge.js';

/** Bodies past this are refused (and the rest dropped unread). */
export const MAX_JSON_BODY = 65536;

export async function readJsonBody(req: Pick<IncomingMessage, 'on'>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      if (body.length > MAX_JSON_BODY) return;   // already refused — stop buffering
      body += chunk;
      if (body.length > MAX_JSON_BODY) {
        // The guard above drops the rest unread (rejecting alone kept buffering it).
        reject(new Error('Request too large'));
      }
    });
    req.on('end', () => {
      let parsed: unknown;
      try { parsed = JSON.parse(body); } catch { reject(new Error('Invalid JSON')); return; }
      // Every caller destructures the body: `null` (valid JSON) threw there and
      // surfaced as a 500. A non-object is a client error, so refuse it here, once.
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new Error('JSON body must be an object')); return;
      }
      resolve(parsed);
    });
    req.on('error', reject);
  });
}

/** `?network=` → the two networks a relay serves; anything else is testnet. */
export function networkParam(q: URLSearchParams) {
  return q.get('network') === 'mainnet' ? 'mainnet' : 'testnet';
}

/** `x-network:` header → the same rule, for the JSON-POST endpoints. */
export function networkHeader(req: Pick<IncomingMessage, 'headers'>) {
  return req.headers['x-network'] === 'mainnet' ? 'mainnet' : 'testnet';
}

export interface ShareStoreRequest {
  accountId?: unknown; share?: unknown; ts?: unknown; sig?: unknown; descriptor?: unknown;
  x?: number;   // integer-checked before it is compared
}
export interface ShareReleaseRequest {
  accountId?: unknown; challengeId?: unknown; ephPub?: unknown;
  proof: TrajectoryProof;   // unchecked until verifyTrajectory passes (it handles absence too)
}
export interface KeyBlobPostRequest { blob?: Record<string, unknown> | null }
export interface FaceVerifyRequest {
  descriptor?: unknown; faceMapHash?: unknown; accountId?: unknown; challengeId?: unknown;
  username?: unknown; nullifier?: unknown;
}
