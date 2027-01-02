/**
 * Who a held copy is held FOR: a capped SET of claimants per CID (DECISIONS.md
 * 2026-12-19, D18). It used to be the first signed claim alone, so an honest
 * second owner of identical bytes — or the real owner after a squatter — got
 * no copy at that holder (ARCHITECTURE.md §13 S27). Each claimant's own
 * verified withdrawal removes only its claim; the bytes go when the set empties.
 *
 * Pure: SmokeStore persists the set (`/cached-meta/<cid>`), the intake and the
 * withdrawal path decide with it, and the tests drive it directly.
 *
 * The squatter. Claims come from signed cache requests, and keys are free, so
 * a cap alone lets one person fill the set with fresh keys before the owner's
 * request lands. A claimant whose request carries its own open block, valid
 * under the same identity rule consensus applies (`checkOpenBlock`, D0: k
 * attesters from the baked set), is ATTESTED — one human, one account. When
 * the set is full an attested newcomer displaces the oldest unattested claim;
 * attested claims are never displaced. So filling the set against an attested
 * owner takes `MAX_CLAIMANTS_PER_CID` attested accounts — that many humans —
 * per CID. A displaced claimant may still count this copy, so a set that ever
 * displaced one is PINNED: no withdrawal deletes its bytes again; they stay as
 * a spare until disk pressure reclaims them, never on a clock.
 */

import { attestedOpenText, MAX_OPEN_TEXT_CHARS } from '../../engine/core/open-identity';
import type { QuorumPolicy } from '../../engine/core/attestation';
import { parseHolderList, type HolderList } from '../../engine/content/holder-list';

/**
 * Claimants kept per held CID. ASSUMED, not measured: identical bytes held for
 * more than 16 owners at ONE holder needs a file most owners re-upload (each
 * owner places ~10 of N holders), and the 17th only places elsewhere. Large
 * enough that locking out an attested owner takes 16 attested humans per CID;
 * small enough that the record stays ≤ ~2 KB (16 × a 64-char key + two numbers), and a file's root ≤ ~45 KB with 16 lists.
 */
export const MAX_CLAIMANTS_PER_CID = 16;

/** The longest open block a request may carry (open-identity.ts → MAX_OPEN_TEXT_CHARS). */
export const MAX_OWNER_OPEN_CHARS = MAX_OPEN_TEXT_CHARS;

/** One claimant: from its own signed cache or replace request, never from a push. */
export interface Claim {
  uploaderPub: string;
  /** The newest publish time this claimant signed for the CID here — its own clock, weighed only against its own records (T3). */
  publishedAt: number;
  /** Proved one-human-one-account with its open block when it claimed (see the header). */
  attested?: boolean;
  /** This claimant asked for the CID as a file, not only as a part of one: it stays when a file that lists it goes (SmokeStore.listedByAnotherRoot). */
  file?: boolean;
  /** On a file's root: the newest holder list this claimant signed for it, verified on arrival (watch.ts). Goes with the claim. */
  list?: HolderList;
}

export interface ClaimSet {
  /** In admission order (oldest first). */
  claims: Claim[];
  /** A claim was displaced: the bytes are no longer any withdrawal's to delete. */
  pinned?: boolean;
}

/** Read a persisted record; unknown shapes (incl. pre-D18 single-owner records — dev mode wipes) read as no claim. */
export function parseClaimSet(raw: unknown): ClaimSet | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const claim = (c: unknown): Claim | undefined => {
    const o = c as Record<string, unknown> | null;
    if (!o || typeof o.uploaderPub !== 'string' || !o.uploaderPub) return undefined;
    const publishedAt = typeof o.publishedAt === 'number' && Number.isFinite(o.publishedAt) ? o.publishedAt : 0;
    const list = o.list === undefined ? null : parseHolderList(o.list);
    return { uploaderPub: o.uploaderPub, publishedAt, ...(o.attested === true ? { attested: true } : {}), ...(o.file === true ? { file: true } : {}), ...(list ? { list } : {}) };
  };
  if (!Array.isArray(r.claims)) return null;
  const claims = r.claims.map(claim).filter((c): c is Claim => !!c).slice(0, MAX_CLAIMANTS_PER_CID);
  return { claims, ...(r.pinned === true ? { pinned: true } : {}) };
}

export function claimOf(set: ClaimSet | null | undefined, owner: string): Claim | undefined {
  return set?.claims.find(c => c.uploaderPub === owner);
}

/** Held for anyone — a claimant, or a pinned spare. Neither is an unclaimed push to expire. */
export function heldForSomeone(set: ClaimSet | null | undefined): boolean {
  return !!set && (set.claims.length > 0 || set.pinned === true);
}

export type AdmitOutcome = 'added' | 'raised' | 'kept' | 'displaced' | 'full';

/**
 * Add `claim` to the set (a new object; the input is not mutated). The same
 * claimant raises its publish time, never lowers it, and an attested request
 * marks it attested. A newcomer joins while there is room; when full, only an
 * attested newcomer gets in, by displacing the oldest unattested claim and
 * pinning the set. `displaced` names who lost its claim.
 */
export function admitClaim(
  set: ClaimSet | null | undefined, claim: Claim, cap = MAX_CLAIMANTS_PER_CID,
): { set: ClaimSet; outcome: AdmitOutcome; displaced?: string } {
  const claims = [...(set?.claims ?? [])];
  const pinned = set?.pinned === true;
  const i = claims.findIndex(c => c.uploaderPub === claim.uploaderPub);
  if (i >= 0) {
    const prev = claims[i]!;
    const publishedAt = Math.max(prev.publishedAt, claim.publishedAt);
    const attested = prev.attested === true || claim.attested === true;
    const file = prev.file === true || claim.file === true;
    if (publishedAt === prev.publishedAt && attested === (prev.attested === true) && file === (prev.file === true)) {
      return { set: { claims, ...(pinned ? { pinned } : {}) }, outcome: 'kept' };
    }
    claims[i] = { uploaderPub: prev.uploaderPub, publishedAt, ...(attested ? { attested: true } : {}), ...(file ? { file: true } : {}), ...(prev.list ? { list: prev.list } : {}) };
    return { set: { claims, ...(pinned ? { pinned } : {}) }, outcome: 'raised' };
  }
  const fresh: Claim = { uploaderPub: claim.uploaderPub, publishedAt: claim.publishedAt, ...(claim.attested ? { attested: true } : {}), ...(claim.file ? { file: true } : {}) };
  if (claims.length < cap) {
    return { set: { claims: [...claims, fresh], ...(pinned ? { pinned } : {}) }, outcome: 'added' };
  }
  const victim = claim.attested ? claims.findIndex(c => !c.attested) : -1;
  if (victim < 0) return { set: { claims, ...(pinned ? { pinned } : {}) }, outcome: 'full' };
  const displaced = claims[victim]!.uploaderPub;
  claims.splice(victim, 1);
  return { set: { claims: [...claims, fresh], pinned: true }, outcome: 'displaced', displaced };
}

/** `list` as its owner's newest, or undefined when it has no claim here or a list as new. The caller has verified it. */
export function withList(set: ClaimSet | null | undefined, list: HolderList): ClaimSet | undefined {
  const mine = claimOf(set, list.owner);
  if (!mine || (mine.list && mine.list.timestamp >= list.timestamp)) return undefined;
  return { ...set!, claims: set!.claims.map(c => (c === mine ? { ...c, list } : c)) };
}

/**
 * Remove `owner`'s claim. `bytesGo` only when that empties the set and it was
 * never pinned — a claimant's withdrawal never deletes a copy another claimant
 * (or a displaced one) may still count.
 */
export function withdrawClaim(
  set: ClaimSet | null | undefined, owner: string,
): { set: ClaimSet; removed: boolean; bytesGo: boolean } {
  const claims = (set?.claims ?? []).filter(c => c.uploaderPub !== owner);
  const pinned = set?.pinned === true;
  const removed = claims.length !== (set?.claims.length ?? 0);
  return { set: { claims, ...(pinned ? { pinned } : {}) }, removed, bytesGo: removed && claims.length === 0 && !pinned };
}

/**
 * Does `member`'s set lie inside `root`'s — every claimant of the member also
 * claims the root, at no later publish? Gates a root's cache-group cascade on
 * the local delete path (SmokeStore.deleteBlock): a member any other key
 * claims, or that a claimant published again after the root, is not the
 * root's to take. A pinned member goes only with a pinned root.
 */
export function coveredBy(member: ClaimSet | null | undefined, root: ClaimSet | null | undefined): boolean {
  if (member?.pinned && !root?.pinned) return false;
  return (member?.claims ?? []).every(c => {
    const r = claimOf(root, c.uploaderPub);
    return !!r && c.publishedAt <= r.publishedAt;
  });
}

/**
 * Is `owner` an attested account — does `openText` open `owner`'s own chain
 * under the identity rule consensus applies? Pure and local: the baked
 * attester keys, no relay (open-identity.ts → attestedOpenText).
 */
export function attestedClaimant(openText: unknown, owner: string, policy: QuorumPolicy | undefined): boolean {
  return attestedOpenText(openText, owner, policy);
}
