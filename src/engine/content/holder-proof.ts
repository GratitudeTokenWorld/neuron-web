/**
 * What makes two holders one copy, by PROOF — never by a public string anyone
 * may copy (SCREENING.md §1b; docs/research/2026-12-26/storage-node.md §5.2):
 *  - one human: a chain's genesis is an attested open, or a sub-account's,
 *    which its main key signed (`sub-accounts.ts`);
 *  - one backing: a key kept where the bytes are — a device's own storage —
 *    signed the provider's key, and the provider signed that it belongs to it.
 *    Both, or a stranger's group key could collect honest providers, and a
 *    provider could name a group it never had access to.
 */

import type { QuorumPolicy } from '../core/attestation.js';
import { verifyBlock, type Block } from '../core/block.js';
import { sign, verify, type KeyPair } from '../core/keys.js';
import { checkOpenBlock } from '../core/open-identity.js';
import { subOpenError } from '../core/sub-accounts.js';
import { presencePayload, type PresenceBeacon, type SignedPresence } from './presence.js';

/** Who a genesis belongs to: an attested human itself (no `parent`), or a device of `parent`. */
export interface GenesisOwner { parent?: string }

/** What a relay-served genesis proves, by the ledger's own rules; undefined when it proves nothing. */
export function genesisOwner(block: Block, network: string, policy: QuorumPolicy): GenesisOwner | undefined {
  try {
    if (!verifyBlock(block)) return undefined;
    if (block.type === 'open') return checkOpenBlock(block, policy) === undefined ? {} : undefined;
    return subOpenError(block, network) === undefined ? { parent: block.parent } : undefined;
  } catch { return undefined; }
}

/** Delegations followed before giving up. An honest device is one step from its main; `EngineLedger.rootOf` follows as many. */
export const MAX_DELEGATION_STEPS = 4;

/**
 * The attested human behind `pub`, or undefined while any genesis on the way
 * is not shown: a delegation is one free signature, so a device counts only
 * once its MAIN is seen to be attested.
 */
export function shownHuman(pub: string, genesisOf: (id: string) => GenesisOwner | undefined): string | undefined {
  let id = pub;
  for (let i = 0; i <= MAX_DELEGATION_STEPS; i++) {
    const g = genesisOf(id);
    if (!g) return undefined;
    if (g.parent === undefined) return id;
    id = g.parent;
  }
  return undefined;
}

/** Backing keys one provider may name: its device today, a shared bucket later (storage-node.md §5.3). */
export const MAX_BACKINGS = 4;

/** One backing key's signature over the provider's key. */
export interface Backing { group: string; sig: string }

const backingPayload = (network: string, provider: string) => `backing-v1|${network}|${provider}`;

export function signBacking(group: Pick<KeyPair, 'pub' | 'priv'>, network: string, provider: string): Backing {
  return { group: group.pub, sig: sign(backingPayload(network, provider), group.priv) };
}

/** What the PROVIDER signs beside its beacon: the v1 beacon itself and the backings it accepts. */
export function backingsPayload(network: string, beacon: PresenceBeacon, backings: readonly Backing[]): string {
  return ['presence-backings-v1', network, presencePayload(beacon), ...backings.flatMap(b => [b.group, b.sig])].join('|');
}

/**
 * The backings an envelope carries with the provider's own valid signature, or
 * [] — shape checked here, so nothing unsigned or oversized is kept. The group
 * keys' signatures are the reader's to check (`provenGroups`).
 */
export function signedBackings(env: SignedPresence, network: string): Backing[] {
  const raw: unknown = env.backings;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_BACKINGS) return [];
  if (typeof env.backingsSignature !== 'string' || env.backingsSignature.length > 512) return [];
  const out: Backing[] = [];
  for (const b of raw as Array<Partial<Backing> | null>) {
    if (typeof b?.group !== 'string' || !/^0[23][0-9a-f]{64}$/.test(b.group)) return [];
    if (typeof b.sig !== 'string' || !/^[0-9a-f]{128}$/.test(b.sig)) return [];
    out.push({ group: b.group, sig: b.sig });
  }
  return verify(env.backingsSignature, backingsPayload(network, env.beacon, out), env.beacon.pub) ? out : [];
}

/** The groups this envelope PROVES its provider belongs to; undefined when the provider signed no backings at all. */
export function provenGroups(env: SignedPresence, network: string): string[] | undefined {
  const signed = signedBackings(env, network);
  if (signed.length === 0) return undefined;
  return signed
    .filter(b => verify(b.sig, backingPayload(network, env.beacon.pub), b.group))
    .map(b => b.group);
}
