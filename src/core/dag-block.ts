/**
 * LEGACY block shape (`AccountBlock`), still imported by the app layer for its
 * types and the UNIT formatters. The engine's `Block` (src/engine/core/block.ts)
 * is what the ledger validates; nothing here is consensus.
 */
export type AccountBlockType =
  | 'open' | 'send' | 'receive' | 'deploy' | 'call'
  | 'storage-register' | 'storage-deregister'
  | 'update';

export const UNIT_DECIMALS = 3;
export const UNIT_FACTOR = 1000;
export const VERIFICATION_MINT_AMOUNT = 1_000_000 * UNIT_FACTOR;

/** Bytes in one gigabyte */
export const GB_BYTES = 1_073_741_824;

export function formatUNIT(milliUnits: number | bigint): string {
  // Engine blocks carry bigint amounts; coerce so the same formatter works for both.
  if (typeof milliUnits === 'bigint') milliUnits = Number(milliUnits);
  if (!Number.isFinite(milliUnits)) return '—';   // never render an unmeasured value as a number
  const sign = milliUnits < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(milliUnits));
  // Fixed 'en-US' grouping: the decimal point is always '.', so a locale that
  // groups with '.' made 1234.567 read as "1.234.567".
  const whole = Math.floor(abs / UNIT_FACTOR).toLocaleString('en-US');
  const frac = abs % UNIT_FACTOR;
  if (frac === 0) return `${sign}${whole}`;
  const fracStr = frac.toString().padStart(UNIT_DECIMALS, '0').replace(/0+$/, '');
  return `${sign}${whole}.${fracStr}`;
}

export function parseUNIT(input: string): number {
  const parts = input.trim().split('.');
  const whole = parseInt(parts[0] || '0', 10) || 0;
  let frac = 0;
  if (parts[1]) {
    const fracStr = parts[1].slice(0, UNIT_DECIMALS).padEnd(UNIT_DECIMALS, '0');
    frac = parseInt(fracStr, 10) || 0;
  }
  return whole * UNIT_FACTOR + frac;
}

/**
 * A relay node's endorsement of an account's faceMapHash.
 * Relay signs the faceMapHash after independently verifying the face descriptor.
 * sig is JSON.stringify({ d: faceMapHash, s: base64_ecdsa_sig }) — same envelope as signData().
 */
export interface RelayCredential {
  relayPub: string;  // base64(JSON(JWK)) of the relay's ECDSA P-256 signing key
  sig: string;       // signData envelope: JSON.stringify({ d: faceMapHash, s: base64sig })
}

export interface AccountBlock {
  hash: string;
  accountPub: string;
  index: number;
  type: AccountBlockType;
  previousHash: string;
  balance: number;
  timestamp: number;
  signature: string;

  // send fields
  recipient?: string;
  amount?: number;

  // receive fields
  sendBlockHash?: string;
  sendFrom?: string;
  receiveAmount?: number;

  // verify fields
  faceMapHash?: string;

  // contract + storage fields (JSON-encoded payload)
  contractData?: string;

  /** Content CID (SHA-256) of content referenced or produced by this block (posts, NFT media). */
  contentCid?: string;

  /** update block: JSON { newFaceMapHash?, newLinkedAnchor, newPQPub?, newPQKemPub? } */
  updateData?: string;

  /** ML-DSA-65 signature (base64) for quantum-safe hybrid verification. Present on new accounts. */
  pqSignature?: string;

  /**
   * Relay endorsements for open blocks: each relay's ECDSA signature over
   * faceMapHash. Not checked here; the engine's attester quorum
   * (`REQUIRED_ATTESTERS`, ARCHITECTURE.md §10.2) is the enforced rule.
   */
  relayCredentials?: RelayCredential[];
}

/** Fast hex encoding - avoids Array.from + map allocation on every block hash. */
export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    hex += (b >> 4).toString(16) + (b & 0xf).toString(16);
  }
  return hex;
}
