/**
 * Sub-accounts (device / domain keys) — many keys, one human. Built and tested,
 * UNWIRED: no production caller (DECISIONS.md decision→implementation map).
 *
 * Every Sybil defence is priced in humans (CUSTODY-PROOFS.md → B6), so:
 * 1. `rootOf` collapses a key to its human; every cap, floor and weight counts
 *    the root, never the signing key.
 * 2. Depth is exactly one — else a compromised device mints an unbounded tree
 *    its human cannot enumerate.
 * Sub-accounts get their own keys, custody, routing reputation and calibration;
 * never personhood, an attestation budget, or a vote.
 */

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
 * Sub-account names are parent-scoped and domain-shaped: `lucian.sensor1`
 * (Lucian, 2026-09-22). ⚠ A ROOT name may never contain a dot, or a top-level
 * `lucian.support` impersonates Lucian's sub-account. Delegations bind to the
 * parent's account id, never its username, so a rename cannot re-point children.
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

/** Build `root.label`, or null if either part is invalid; two levels, matching the delegation depth rule. */
export function subAccountName(rootName: string, label: string): string | null {
  if (!isValidRootName(rootName) || !isValidLabel(label)) return null;
  return `${rootName}.${label}`;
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
  const [root, label] = parts as [string, string];
  if (!isValidRootName(root) || !isValidLabel(label)) return null;
  return { root, label };
}

/** Does this name belong to `rootName`'s namespace? */
export function isUnderRoot(name: string, rootName: string): boolean {
  const p = parseName(name);
  return !!p && p.root === rootName && p.label !== undefined;
}
