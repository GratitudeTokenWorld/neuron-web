import { Reader, Writer, fail, BlockCodecError } from './block-codec.js';
import { sign } from './keys.js';
import { bytesToHex, hexToBytes, type Hex } from './hash.js';
import { MAX_ATTESTATION_TTL_MS } from './attestation.js';
import {
  cosignMessage, quorumError, readCosigs, refereeQuorumError, writeCosigs, type CheckpointPolicy, type Cosignature,
} from './checkpoint.js';
import type { BlockContent } from './block.js';

/**
 * D25 (DECISIONS 2026-12-24; ARCHITECTURE §10.7): where a main may cut its sub.
 *
 * The cut is on the main's chain and what it must not reach under (the sub's
 * checkpoints, payments already claimed) is on others, so no chain alone can
 * check it, and "refuse once you have seen that checkpoint" would make two
 * nodes disagree by arrival order. The checkpoint cosigners referee it, like a
 * recall (send-outcome.ts): a `sub-revoke` carries k of their signatures over
 * the cut, each given only at or above every sub checkpoint that referee signed
 * and every payment of the sub it saw claimed, and after it that referee
 * counts nothing past the cut (relay/sub-cuts.ts). With 2k > n a cut and a
 * checkpoint it contradicts share an honest signer, so both never exist; the
 * block's validity reads the record alone.
 *
 *   statement = u8 version (1) | str network | main 33 | sub 33 | uv cutIndex | cutHash 32
 *   record    = statement | cosignatures, as every cosigned record
 *   signed    = str "neuron-sub-cut-v1" | uv len | statement | uv issuedAt | uv expiresAt | signer 33
 */
export const SUB_CUT_VERSION = 1;
const DOMAIN = 'neuron-sub-cut-v1';
const MAX_NETWORK_BYTES = 32;

export interface SubCutStatement { network: string; main: Hex; sub: Hex; cutIndex: number; cutHash: Hex }
export interface SubCutRecord { statement: SubCutStatement; cosigs: Cosignature[] }

function writeStatement(w: Writer, s: SubCutStatement): void {
  w.u8(SUB_CUT_VERSION);
  if (typeof s.network !== 'string' || new TextEncoder().encode(s.network).length > MAX_NETWORK_BYTES) fail('sub-cut.network must be a short string');
  w.str(s.network, 'sub-cut.network');
  w.hex(s.main, 33, 'sub-cut.main');
  w.hex(s.sub, 33, 'sub-cut.sub');
  w.uv(s.cutIndex, 'sub-cut.cutIndex');
  w.hex(s.cutHash, 32, 'sub-cut.cutHash');
}

export function encodeSubCutStatement(s: SubCutStatement): Uint8Array {
  const w = new Writer();
  writeStatement(w, s);
  return w.done();
}

export function subCutToHex(c: SubCutRecord): Hex {
  const w = new Writer();
  writeStatement(w, c.statement);
  writeCosigs(w, c.cosigs, 'sub-cut');
  return bytesToHex(w.done());
}

/** Strict: exactly what {@link subCutToHex} writes (the record is hashed into the block). */
export function subCutFromHex(hex: unknown): SubCutRecord {
  if (typeof hex !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(hex)) throw new BlockCodecError('sub-cut must be lowercase hex');
  const bytes = hexToBytes(hex);
  const r = new Reader(bytes);
  const v = r.u8('sub-cut.version');
  if (v !== SUB_CUT_VERSION) fail(`unknown sub-cut version ${v}`);
  const network = r.str('sub-cut.network');
  if (new TextEncoder().encode(network).length > MAX_NETWORK_BYTES) fail('sub-cut.network too long');
  const statement: SubCutStatement = {
    network, main: r.hex(33, 'sub-cut.main'), sub: r.hex(33, 'sub-cut.sub'),
    cutIndex: r.uv('sub-cut.cutIndex'), cutHash: r.hex(32, 'sub-cut.cutHash'),
  };
  const cosigs = readCosigs(r, 'sub-cut');
  if (r.pos !== bytes.length) fail(`sub-cut: ${bytes.length - r.pos} trailing byte(s)`);
  return { statement, cosigs };
}

export function cosignSubCut(s: SubCutStatement, signer: { pub: Hex; priv: Hex }, issuedAt: number, expiresAt = issuedAt + MAX_ATTESTATION_TTL_MS): Cosignature {
  const msg = cosignMessage(encodeSubCutStatement(s), issuedAt, expiresAt, signer.pub, DOMAIN);
  return { signer: signer.pub, issuedAt, expiresAt, sig: sign(msg, signer.priv) };
}

/** k distinct referees over this cut, in window at `at`, under a policy whose k makes a cut and a checkpoint exclusive. */
export function subCutQuorumError(c: SubCutRecord, at: number, policy: CheckpointPolicy): string | undefined {
  const ref = refereeQuorumError(policy);
  if (ref) return ref;
  const stmt = encodeSubCutStatement(c.statement);
  return quorumError(c.cosigs, at, policy, cs => cosignMessage(stmt, cs.issuedAt, cs.expiresAt, cs.signer, DOMAIN), 'sub-revoke');
}

/** Does a `sub-revoke` carry k referees' signatures over exactly the cut it makes? Static: the block and the policy alone. */
export function subCutBlockError(block: BlockContent, policy: CheckpointPolicy): string | undefined {
  let c: SubCutRecord;
  try { c = subCutFromHex(block.outcome); } catch (e) { return `sub-revoke: ${(e as Error).message}`; }
  const s = c.statement;
  if (s.network !== policy.network) return 'sub-revoke cut is for another network';
  if (s.main !== block.accountId || s.sub !== block.recipient || s.cutIndex !== block.cutIndex || s.cutHash !== block.sourceHash) {
    return 'sub-revoke cut is not the one its referees signed';
  }
  return subCutQuorumError(c, block.timestamp, policy);
}

/** The signed message a main sends a referee to ask for a cut (relay/sub-cuts.ts). */
export function subCutRequestPayload(s: SubCutStatement, ts: number): string {
  return ['neuron-sub-cut-request-v1', s.network, s.main, s.sub, s.cutIndex, s.cutHash, ts].join('\n');
}
