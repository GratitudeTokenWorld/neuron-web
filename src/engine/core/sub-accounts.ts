/**
 * Sub-accounts (device / domain keys) — many keys, one human. On chain since
 * 2026-12-20: a `sub-open` genesis carries the main key's delegation, a
 * `sub-revoke` on the main chain cuts a sub off and moves its funds
 * (`subOpenError`, `subRevokeError`; EngineLedger.rootOf collapses them).
 *
 * Every Sybil defence is priced in humans (CUSTODY-PROOFS.md → B6), so:
 * 1. `rootOf` collapses a key to its human; every cap, floor and weight counts
 *    the root, never the signing key.
 * 2. Depth is exactly one — else a compromised device mints an unbounded tree
 *    its human cannot enumerate.
 * Sub-accounts get their own keys, custody, routing reputation and calibration;
 * never personhood, an attestation budget, or a vote.
 */

import { createBlock, GENESIS_PREV, type Block, type BlockContent } from './block.js';
import { sign, verify, type KeyPair } from './keys.js';
import type { AccountAccumulator } from './accumulator.js';
import { DEFAULT_NUM_SHARDS, getShard } from './partition.js';
import { subCutBlockError } from './sub-cut.js';
import type { CheckpointPolicy } from './checkpoint.js';

export type SubAccountKind = 'device' | 'domain';

export interface Delegation {
  /** The human's root account. */
  parent: string;
  /** The delegated key. */
  child: string;
  kind: SubAccountKind;
  issuedAt: number;
  /** Optional expiry. A delegation with none lives until revoked. */
  expiresAt?: number;
}

/** Verifies that `parent` really signed this delegation. */
export type DelegationVerifier = (d: Delegation) => boolean;

/**
 * Registry of delegations, collapsing keys to humans. Bounded by delegations
 * issued (`revoke`/`sweep` remove); one parent per child keeps `rootOf` total.
 */
export class SubAccountRegistry {
  private readonly parentOf = new Map<string, Delegation>();
  private readonly childrenOf = new Map<string, Set<string>>();

  /** Record a delegation. Returns why it was refused, or null (no silent refusals — SCREENING.md §2). */
  register(d: Delegation, verify: DelegationVerifier, now: number = Date.now()): string | null {
    if (d.parent === d.child) return 'a key cannot delegate to itself';
    if (!verify(d)) return 'delegation is not signed by the parent';
    if (d.expiresAt !== undefined && d.expiresAt <= now) return 'delegation is already expired';

    if (this.parentOf.has(d.parent)) return 'a sub-account may not issue sub-accounts';

    const existing = this.parentOf.get(d.child);
    if (existing && existing.parent !== d.parent) {
      // An ambiguous root is a cap that can be counted twice.
      return 'child is already delegated to a different parent';
    }
    // Depth rule from the other end.
    if (this.childrenOf.get(d.child)?.size) return 'a parent may not become a sub-account';

    this.parentOf.set(d.child, d);
    let set = this.childrenOf.get(d.parent);
    if (!set) { set = new Set(); this.childrenOf.set(d.parent, set); }
    set.add(d.child);
    return null;
  }

  revoke(child: string): boolean {
    const d = this.parentOf.get(child);
    if (!d) return false;
    this.parentOf.delete(child);
    this.childrenOf.get(d.parent)?.delete(child);
    if (this.childrenOf.get(d.parent)?.size === 0) this.childrenOf.delete(d.parent);
    return true;
  }

  /** The human behind a key; the key itself when not (or no longer) delegated. */
  rootOf(id: string, now: number = Date.now()): string {
    const d = this.parentOf.get(id);
    if (!d) return id;
    if (d.expiresAt !== undefined && d.expiresAt <= now) return id;
    return d.parent;
  }

  isSubAccount(id: string, now: number = Date.now()): boolean {
    return this.rootOf(id, now) !== id;
  }

  children(parent: string): string[] {
    return [...(this.childrenOf.get(parent) ?? [])];
  }

  /**
   * Distinct HUMANS behind a set of keys. Every "N independent parties" threshold
   * must count this, not keys. ⚠ No caller yet: the distinct-reader floor counts
   * keys (ARCHITECTURE.md §13 S4).
   */
  distinctHumans(ids: Iterable<string>, now: number = Date.now()): number {
    const roots = new Set<string>();
    for (const id of ids) roots.add(this.rootOf(id, now));
    return roots.size;
  }

  /** Who owns the budget a key spends from — `rootOf`, named for payment code. */
  budgetOwner(id: string, now: number = Date.now()): string {
    return this.rootOf(id, now);
  }

  /** Consensus weight factor: 0 for a sub-account, or one human buys votes with hardware. */
  consensusWeightFactor(id: string, now: number = Date.now()): number {
    return this.isSubAccount(id, now) ? 0 : 1;
  }

  size(): number {
    return this.parentOf.size;
  }

  /** Drop expired delegations. Returns how many went. */
  sweep(now: number = Date.now()): number {
    let removed = 0;
    for (const [child, d] of [...this.parentOf]) {
      if (d.expiresAt !== undefined && d.expiresAt <= now) {
        this.revoke(child);
        removed++;
      }
    }
    return removed;
  }
}

/** What remains of a per-human budget after all its keys' spending; a sub-account has no allowance of its own. */
export function remainingBudget(args: {
  perHumanBudget: number;
  spentByRoot: number;
}): number {
  return Math.max(0, args.perHumanBudget - args.spentByRoot);
}

/**
 * Sub-account names are parent-scoped and domain-shaped, in SUBDOMAIN order:
 * `home.luci` — the label first, then the main username (Lucian, 2026-12-20,
 * superseding DECISIONS #32's `lucian.subaccount1`). ⚠ A ROOT name may never
 * contain a dot, or a top-level `support.lucian` impersonates Lucian's
 * sub-account. Delegations bind to the parent's account id, never its
 * username, so a rename cannot re-point children.
 */
export const MAX_LABEL_LENGTH = 32;
export const MAX_ROOT_LENGTH = 32;

/** Lowercase ASCII, digits, hyphen only — Unicode and case allow homograph impersonation. */
const NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/** Is this a valid ROOT (human) username? Dots are forbidden here. */
export function isValidRootName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_ROOT_LENGTH) return false;
  if (name.includes('.')) return false;
  return NAME_RE.test(name);
}

/** Is this a valid sub-account label — the part after the dot? */
export function isValidLabel(label: string): boolean {
  if (label.length === 0 || label.length > MAX_LABEL_LENGTH) return false;
  return NAME_RE.test(label);
}

/** Build `label.root`, or null if either part is invalid; two levels, matching the delegation depth rule. */
export function subAccountName(rootName: string, label: string): string | null {
  if (!isValidRootName(rootName) || !isValidLabel(label)) return null;
  return `${label}.${rootName}`;
}

export interface ParsedName {
  root: string;
  /** Undefined for a root account. */
  label?: string;
}

/** Split a name into root and optional label; null for anything malformed, never salvaged. */
export function parseName(name: string): ParsedName | null {
  const parts = name.split('.');
  if (parts.length === 1) {
    return isValidRootName(parts[0]!) ? { root: parts[0]! } : null;
  }
  if (parts.length !== 2) return null;
  const [label, root] = parts as [string, string];
  if (!isValidRootName(root) || !isValidLabel(label)) return null;
  return { root, label };
}

/** Does this name belong to `rootName`'s namespace? */
export function isUnderRoot(name: string, rootName: string): boolean {
  const p = parseName(name);
  return !!p && p.root === rootName && p.label !== undefined;
}

// ── On chain (2026-12-20) ───────────────────────────────────────────────────

/**
 * What the main key signs to create a sub-account: bound to the network, the
 * main and child keys and the label, so a delegation cannot be replayed onto
 * another network, another key, or renamed.
 */
export function delegationPayload(network: string, parent: string, child: string, label: string): string {
  return ['neuron-sub-account-v1', network, parent, child, label].join('\n');
}

/** Sub-accounts one main may hold — a relay admission cap, not consensus (relay/engine-blocks.ts). */
export const MAX_SUBS_PER_PARENT = 16;

/**
 * Is `block` a valid sub-account genesis on `network`? Self-contained, like
 * an open (any replay order): index 0, no mint, a valid label, and the MAIN
 * key's signature over the delegation. Whether the main is itself a root is
 * a counting question (EngineLedger.rootOf), never a reason to refuse.
 */
export function subOpenError(block: BlockContent, network: string): string | undefined {
  if (block.type !== 'sub-open' || block.index !== 0 || block.previousHash !== GENESIS_PREV) return 'bad sub-account genesis';
  if (block.balance !== 0n) return 'a sub-account mints nothing (its human was minted once)';
  if (typeof block.parent !== 'string' || !/^0[23][0-9a-f]{64}$/.test(block.parent)) return 'sub-account names no main key';
  if (block.parent === block.accountId) return 'a key cannot delegate to itself';
  if (typeof block.label !== 'string' || !isValidLabel(block.label)) return 'invalid sub-account label';
  if (typeof block.delegation !== 'string'
    || !verify(block.delegation, delegationPayload(network, block.parent, block.accountId, block.label), block.parent)) {
    return 'sub-account delegation is not signed by its main key';
  }
  return undefined;
}

/** The main key's delegation of `child` under `label` on `network`: the only text a join has the main key sign. */
export function signDelegation(network: string, parent: Pick<KeyPair, 'pub' | 'priv'>, child: string, label: string): string {
  return sign(delegationPayload(network, parent.pub, child, label), parent.priv);
}

/** The sub's genesis: the main key signs the delegation, the sub key signs the block. */
export function createSubOpenBlock(
  params: { network: string; child: KeyPair; parent: KeyPair; label: string; timestamp: number; numShards?: number },
  acc: AccountAccumulator,
): Block {
  const { parent, ...rest } = params;
  return createSubOpenFromDelegation(
    { ...rest, parent: parent.pub, delegation: signDelegation(params.network, parent, params.child.pub, params.label) }, acc);
}

/**
 * The sub's genesis from a delegation signed elsewhere (join-request.ts), so
 * only the sub key is here. Throws, before `acc` is touched, on what `subOpenError` refuses.
 */
export function createSubOpenFromDelegation(
  params: { network: string; child: KeyPair; parent: string; label: string; delegation: string; timestamp: number; numShards?: number },
  acc: AccountAccumulator,
): Block {
  const { network, child, parent, label, delegation } = params;
  const content: BlockContent = {
    accountId: child.pub, index: 0, type: 'sub-open', previousHash: GENESIS_PREV,
    shard: getShard(child.pub, params.numShards ?? DEFAULT_NUM_SHARDS), timestamp: params.timestamp, balance: 0n,
    parent, label, delegation,
  };
  const err = subOpenError(content, network);
  if (err) throw new Error(err);
  return createBlock(content, child.priv, acc);
}

/**
 * Is `block` a valid revocation on the MAIN's own chain? Deterministic in the
 * main's chain alone: the main is a root (its genesis an attested `open`),
 * names another key, revokes it once, and its balance rises by exactly the
 * swept amount — which credits nothing until the sub's chain through the cut
 * is held and shows that balance (D16, pending-credits.ts). The authority is
 * the main key's signature on its own chain; WHERE it may cut is refereed
 * (D25, sub-cut.ts). Nothing is ranked by time (T3).
 */
export function subRevokeError(
  block: BlockContent, base: bigint, ownGenesisType: BlockContent['type'] | undefined, alreadyRevoked: boolean, policy: CheckpointPolicy,
): string | undefined {
  if (block.type !== 'sub-revoke') return 'not a sub-revoke';
  if (ownGenesisType !== 'open') return 'only a main (attested) account revokes sub-accounts';
  if (typeof block.recipient !== 'string' || block.recipient === block.accountId) return 'sub-revoke names no other key';
  if (!Number.isSafeInteger(block.cutIndex) || block.cutIndex! < 0) return 'sub-revoke needs a cut index';
  if (!block.sourceHash) return 'sub-revoke needs the cut block';
  if (typeof block.amount !== 'bigint' || block.amount < 0n) return 'sub-revoke amount must be ≥ 0';
  if (block.balance !== base + block.amount) return 'sub-revoke balance must rise by exactly the swept amount';
  if (alreadyRevoked) return 'sub-account already revoked by this chain';
  return subCutBlockError(block, policy);
}
