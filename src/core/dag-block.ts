import { signData, verifySignature, pqSign, pqVerify, KeyPair } from './crypto';

/**
 * Block types in the block-lattice:
 *
 * Core ledger:
 * - open:              First block - FaceID verified, mints 1,000,000 UNIT
 * - send:              Transfer UNIT to another account (deducts from sender)
 * - receive:           Accept UNIT from a confirmed send block (credits recipient)
 * - deploy:            Deploy a smart contract
 * - call:              Call a smart contract method
 *
 * Decentralised storage ledger:
 * - storage-register:    Register as a storage provider (capacityGB > 0) or adjust capacity
 * - storage-deregister:  Leave the storage ledger entirely
 *
 * (storage-heartbeat and storage-reward were deleted 2026-09-22/23; the engine's
 * storage-settle replaces payment and observed service replaces liveness.)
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

  /**
   * Content CID (SHA-256) of content referenced or produced by this block.
   * Can be used by social app posts, NFT media, etc.
   */
  contentCid?: string;

  /** update block: JSON { newFaceMapHash?, newLinkedAnchor, newPQPub?, newPQKemPub? } */
  updateData?: string;

  /** ML-DSA-65 signature (base64) for quantum-safe hybrid verification. Present on new accounts. */
  pqSignature?: string;

  /**
   * Relay endorsements for open blocks. Each entry is a relay node's ECDSA signature
   * over faceMapHash, proving the relay independently verified the face descriptor.
   * Mainnet requires ≥3 valid credentials; testnet accepts 0 (backward compatibility).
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
  /** Offered capacity in gigabytes. Set to 0 to deregister. */
  capacityGB: number;
  /** Stable device ID of the registering machine - storage is per-device, not per-account */
  deviceId?: string;
}

// ── Block hashing ─────────────────────────────────────────────────────────────

export async function hashAccountBlock(block: Omit<AccountBlock, 'hash' | 'signature' | 'pqSignature'>): Promise<string> {
  // JSON.stringify([...]) avoids collision between fields that contain ':'
  // relayCredentials are NOT included in the hash — they are external attestations
  // on the block, not block content. The hash commits to faceMapHash (what relays endorse).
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

  // Hybrid quantum-safe signature: add ML-DSA-65 signature alongside ECDSA
  if (keys.pqPriv) {
    block.pqSignature = pqSign(hash, keys.pqPriv);
  }

  return block;
}

/**
 * Verify block signature(s).
 * Always checks ECDSA. If pqPub is provided AND pqSignature is present, the PQ signature
 * must be valid. A missing pqSignature is accepted (accounts recovered from a classic backup
 * key lack pqPriv and cannot produce a PQ signature).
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
