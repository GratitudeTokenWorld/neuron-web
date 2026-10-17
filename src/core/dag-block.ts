import { signData, verifySignature, pqSign, pqVerify, KeyPair } from './crypto';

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
  const whole = Math.floor(milliUnits / UNIT_FACTOR);
  const frac = milliUnits % UNIT_FACTOR;
  if (frac === 0) return whole.toLocaleString();
  const fracStr = frac.toString().padStart(UNIT_DECIMALS, '0').replace(/0+$/, '');
  return `${whole.toLocaleString()}.${fracStr}`;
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

export type ConfirmationStatus = 'pending' | 'voting' | 'confirmed' | 'rejected';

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

export interface ConfirmedBlock extends AccountBlock {
  status: ConfirmationStatus;
  confirmedAt?: number;
  totalApproveStake: number;
  totalRejectStake: number;
}

// ── Storage ledger payloads ───────────────────────────────────────────────────

/** Payload for storage-register block */
export interface StorageRegisterData {
  type: 'storage-register';
  /** Offered capacity in gigabytes; must be > 0 (leaving is a storage-deregister block). */
  capacityGB: number;
  /** Stable device ID of the registering machine - storage is per-device, not per-account */
  deviceId?: string;
}

// ── Block hashing ─────────────────────────────────────────────────────────────

export async function hashAccountBlock(block: Omit<AccountBlock, 'hash' | 'signature' | 'pqSignature'>): Promise<string> {
  // JSON array encoding avoids collisions between fields containing ':'.
  // relayCredentials are excluded: they are attestations ON the block, over faceMapHash.
  const data = JSON.stringify([
    block.accountPub,
    block.index,
    block.type,
    block.previousHash,
    block.balance,
    block.timestamp,
    block.recipient ?? null,
    block.amount ?? null,
    block.sendBlockHash ?? null,
    block.sendFrom ?? null,
    block.receiveAmount ?? null,
    block.faceMapHash ?? null,
    block.contractData ?? null,
    block.contentCid ?? null,
    block.updateData ?? null,
  ]);

  const encoded = new TextEncoder().encode(data);
  const hashBuffer = await crypto.subtle.digest('SHA-256', encoded);
  return bytesToHex(new Uint8Array(hashBuffer));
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

export async function createAccountBlock(
  params: {
    accountPub: string;
    index: number;
    type: AccountBlockType;
    previousHash: string;
    balance: number;
    recipient?: string;
    amount?: number;
    sendBlockHash?: string;
    sendFrom?: string;
    receiveAmount?: number;
    faceMapHash?: string;
    contractData?: string;
    contentCid?: string;
    updateData?: string;
    relayCredentials?: RelayCredential[];
  },
  keys: KeyPair,
): Promise<AccountBlock> {
  const timestamp = Date.now();
  const hashInput = { ...params, timestamp };
  const hash = await hashAccountBlock(hashInput);
  const signature = await signData(hash, keys);

  const block: AccountBlock = { ...params, timestamp, hash, signature };

  // Hybrid: ML-DSA-65 alongside ECDSA.
  if (keys.pqPriv) {
    block.pqSignature = pqSign(hash, keys.pqPriv);
  }

  return block;
}

/**
 * Always checks ECDSA; the PQ signature must verify when both pqPub and it are
 * present. A missing pqSignature is accepted: classic-backup recoveries lack pqPriv.
 */
export async function verifyBlockSignature(block: AccountBlock, pqPub?: string): Promise<boolean> {
  const result = await verifySignature(block.signature, block.accountPub);
  if (result !== block.hash) return false;

  if (pqPub && block.pqSignature) {
    if (!pqVerify(block.hash, block.pqSignature, pqPub)) return false;
  }

  return true;
}

export function validateBlockStructure(
  block: AccountBlock,
  parent: AccountBlock | null,
): { valid: boolean; error?: string } {
  if (!Number.isSafeInteger(block.balance) || block.balance < 0) {
    return { valid: false, error: 'Balance out of safe integer range' };
  }

  if (block.type === 'open') {
    if (parent !== null) return { valid: false, error: 'Open block cannot have a parent' };
    if (block.index !== 0) return { valid: false, error: 'Open block must be index 0' };
    if (!block.faceMapHash) return { valid: false, error: 'Open block requires faceMapHash' };
    if (block.balance !== VERIFICATION_MINT_AMOUNT) return { valid: false, error: `Open block must mint ${VERIFICATION_MINT_AMOUNT} UNIT` };
    if (block.previousHash !== '0'.repeat(64)) return { valid: false, error: 'Open block previousHash must be zero' };
    return { valid: true };
  }

  if (!parent) return { valid: false, error: 'Non-open block requires a parent' };
  if (block.previousHash !== parent.hash) return { valid: false, error: 'previousHash mismatch' };
  if (block.index !== parent.index + 1) return { valid: false, error: 'Index must be parent + 1' };

  switch (block.type) {
    case 'send': {
      if (!block.recipient) return { valid: false, error: 'Send block needs recipient' };
      if (!block.amount || block.amount <= 0) return { valid: false, error: 'Send amount must be positive' };
      if (!Number.isSafeInteger(block.amount)) return { valid: false, error: 'Send amount out of safe integer range' };
      if (parent.balance < block.amount) return { valid: false, error: 'Insufficient balance' };
      if (block.balance !== parent.balance - block.amount) return { valid: false, error: 'Balance mismatch after send' };
      return { valid: true };
    }
    case 'receive': {
      if (!block.sendBlockHash) return { valid: false, error: 'Receive block needs sendBlockHash' };
      if (!block.receiveAmount || block.receiveAmount <= 0) return { valid: false, error: 'Receive amount must be positive' };
      if (!Number.isSafeInteger(block.receiveAmount)) return { valid: false, error: 'Receive amount out of safe integer range' };
      const newBalance = parent.balance + block.receiveAmount;
      if (!Number.isSafeInteger(newBalance)) return { valid: false, error: 'Resulting balance would overflow safe integer range' };
      if (block.balance !== newBalance) return { valid: false, error: 'Balance mismatch after receive' };
      return { valid: true };
    }
    case 'deploy': {
      if (!block.contractData) return { valid: false, error: 'Deploy block needs contractData' };
      if (block.balance !== parent.balance) return { valid: false, error: 'Balance unchanged after deploy' };
      return { valid: true };
    }
    case 'call': {
      if (!block.contractData) return { valid: false, error: 'Call block needs contractData' };
      if (block.balance !== parent.balance) return { valid: false, error: 'Balance unchanged after call' };
      return { valid: true };
    }
    case 'storage-register': {
      if (!block.contractData) return { valid: false, error: 'storage-register block needs contractData' };
      try {
        const data = JSON.parse(block.contractData) as StorageRegisterData;
        if (typeof data.capacityGB !== 'number' || data.capacityGB <= 0) {
          return { valid: false, error: 'capacityGB must be a positive number' };
        }
      } catch {
        return { valid: false, error: 'storage-register contractData is not valid JSON' };
      }
      if (block.balance !== parent.balance) return { valid: false, error: 'Balance unchanged for storage-register' };
      return { valid: true };
    }
    case 'storage-deregister': {
      if (block.balance !== parent.balance) return { valid: false, error: 'Balance unchanged for storage-deregister' };
      return { valid: true };
    }
    case 'update': {
      if (!block.updateData) return { valid: false, error: 'Update block needs updateData' };
      try {
        const data = JSON.parse(block.updateData) as Record<string, unknown>;
        if (!data.newLinkedAnchor || typeof data.newLinkedAnchor !== 'string') {
          return { valid: false, error: 'Update block requires newLinkedAnchor' };
        }
      } catch {
        return { valid: false, error: 'Update block updateData is not valid JSON' };
      }
      if (block.balance !== parent.balance) return { valid: false, error: 'Balance unchanged after update' };
      return { valid: true };
    }
    default:
      return { valid: false, error: 'Unknown block type' };
  }
}
