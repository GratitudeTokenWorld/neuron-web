/**
 * Whom this device answers a shelf question (smoke/shelf.ts), and about which blocks. Two may ask, by their signature, for
 * this address, now: the owner of a file here, about its own; and a holder or stand-in named in the owner's newest list
 * known here (engine/content/holder-list.ts), about that file, because it looks after it while the owner is away (watch.ts).
 * Anyone hears "not here" of a file that is not: a device that lost everything has no claim or list left to go by, and
 * silence would hide the loss for hours or days. It tells nobody more than asking for the block does, and such an asker
 * waits behind people (smoke/shelf.ts).
 */

import { askedSlice, SHELF_ROOTS, shelfPayload, type ShelfQuestion } from '../smoke/shelf';
import { timedPayload, type TimedQuestion } from '../smoke/timed';
import { verifyStorageMsg } from '../storage-signing';
import { claimOf, type Claim, type ClaimSet } from './claims';
import type { HolderList } from '../../engine/content/holder-list';

/** How far the asker's clock may be off. A question read off the wire is good for no other address, so this only bounds a repeat. */
export const SHELF_CLOCK_MS = 60 * 60 * 1000;
/** Newer lists handed to one asker for one question; it asks again within the hour. */
export const LISTS_A_QUESTION = 8;

export interface ShelfPass {
  /** The claim it asks by was shown to be a person's (claims.ts). */
  human: boolean;
  /** Is this block one it may ask about? False: "not here". A throw: "cannot say". */
  mine: (cid: string) => Promise<boolean>;
}

export interface ShelfGateDeps {
  address: string | undefined;
  /** Throws when the store does not answer: that is no "not here". */
  claims: (cid: string) => Promise<ClaimSet | null>;
  /** The other blocks held here under this root. */
  partsOf: (root: string) => Promise<readonly string[]>;
  /** Is this file being taken in now? Then it is not "not here": the asker would have another device take it as well. */
  takingIn?: (root: string) => boolean;
  /** An owner asked: it is there, and looks after its files itself. */
  ownerAsked?: (owner: string) => void;
  /** The asker goes by an older list than the one here. */
  outdated?: (asker: string, list: HolderList) => void;
  now?: number;
}

export async function mayAskShelf(q: ShelfQuestion, here: ShelfGateDeps): Promise<ShelfPass | undefined> {
  const { sig, ...signed } = q;
  if (!here.address || q.to !== here.address || Math.abs((here.now ?? Date.now()) - q.ts) > SHELF_CLOCK_MS) return undefined;
  if (!verifyStorageMsg(sig, shelfPayload(signed), q.owner)) return undefined;
  if (q.lists) return watcherPass(q, q.lists, here);
  const mine = async (c: string) => !!claimOf(await here.claims(c), q.owner);
  let nothingHere = false;
  for (const cid of q.blocks.slice(0, SHELF_ROOTS)) {
    const set = await here.claims(cid).catch(() => undefined), claim = claimOf(set, q.owner);
    nothingHere ||= set !== undefined;
    if (!claim) continue;
    here.ownerAsked?.(q.owner);
    return { human: !!claim.attested, mine };
  }
  return nothingHere ? { human: false, mine } : undefined;
}

/** Who may time this device (smoke/timed.ts), and over which blocks: an owner, over what is held for it. */
export async function mayAskTimed(q: TimedQuestion, here: Pick<ShelfGateDeps, 'address' | 'claims' | 'now'>): Promise<ShelfPass | undefined> {
  const { sig, ...signed } = q;
  if (!here.address || q.to !== here.address || Math.abs((here.now ?? Date.now()) - q.ts) > SHELF_CLOCK_MS) return undefined;
  if (!verifyStorageMsg(sig, timedPayload(signed), q.owner)) return undefined;
  const mine = async (cid: string) => !!claimOf(await here.claims(cid), q.owner);
  for (const cid of q.blocks.slice(0, SHELF_ROOTS)) {
    const claim = claimOf(await here.claims(cid).catch(() => undefined), q.owner);
    if (claim) return { human: !!claim.attested, mine };
  }
  return undefined;
}

const names = (list: HolderList | undefined, pub: string): boolean => !!list && (list.holders.includes(pub) || list.standIns.includes(pub));

async function watcherPass(q: ShelfQuestion, lists: number[], here: ShelfGateDeps): Promise<ShelfPass | undefined> {
  /** block → the root it was asked under, and when the asker's list of that file was signed. */
  const under = new Map<string, { root: string; at: number }>();
  let file = { root: '', at: 0 };
  q.blocks.forEach((cid, i) => { if (lists[i]) file = { root: cid, at: lists[i]! }; under.set(askedSlice(cid)?.cid ?? cid, file); });

  const parts = new Map<string, Promise<ReadonlySet<string>>>(), told = new Set<string>();
  const claims = new Map<string, Promise<Claim | undefined>>();
  const lookUp = async (root: string): Promise<Claim | undefined> => {
    const set = await here.claims(root);
    const claims = set?.claims ?? [];
    if (claims.length === 0 && !here.takingIn?.(root)) return undefined;
    const claim = claims.find(c => names(c.list, q.owner));
    if (!claim) throw new Error('no list here names the asker for this file');
    return claim;
  };
  /** The claim that lets it ask about this file; undefined: not held here. Held, but not for it to know: a throw. */
  const claimFor = (root: string): Promise<Claim | undefined> => {
    let claim = claims.get(root);
    if (!claim) claims.set(root, claim = lookUp(root));
    return claim;
  };
  const mine = async (cid: string): Promise<boolean> => {
    const { root, at } = under.get(cid)!;
    const claim = await claimFor(root);
    if (!claim) return false;
    if (cid !== root) {
      let held = parts.get(root);
      if (!held) parts.set(root, held = here.partsOf(root).then(p => new Set(p)));
      if (!(await held).has(cid)) throw new Error('not a part of that file here');
    } else if (claim.list!.timestamp > at && told.size < LISTS_A_QUESTION && !told.has(root)) {
      told.add(root);
      here.outdated?.(q.owner, claim.list!);
    }
    return true;
  };
  let nothingHere = false;
  for (const root of q.blocks.filter((_, i) => lists[i]).slice(0, SHELF_ROOTS)) {
    const claim = await claimFor(root).catch(() => null);
    if (claim) return { human: !!claim.attested, mine };
    nothingHere ||= claim === undefined || !!here.takingIn?.(root);
  }
  return nothingHere ? { human: false, mine } : undefined;
}
