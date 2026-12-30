/**
 * G1 — on-demand account resolution: the decision of when the local cache may
 * answer, and what a relay answer (or a relay dispute) turns into. The ledger,
 * archive query and cache are injected so the rules are testable without a node.
 */
import type { LedgerAccount } from '../../ledger/engine-ledger';
import type { AccountRecord, ResolveOutcome } from '../account-resolver';
import { looksLikeAccountPub } from '../account-resolver';
import { optionalAccountFields } from './account-records';

/**
 * Trust the local answer only when AUTHORITATIVE: our own account, or the
 * identifier already IS a pub. A cached foreign username must be re-confirmed
 * before value routes by it (a stale one once misrouted a transfer).
 */
export function localIsAuthoritative(
  identifier: string, local: string | null, isOwnAccount: (pub: string) => boolean,
): local is string {
  return !!local && (isOwnAccount(local) || looksLikeAccountPub(identifier));
}

/** The archive query an identifier asks: a pub (lower-cased) or a username. */
export function resolveQueryFor(identifier: string): { pub: string } | { username: string } {
  return looksLikeAccountPub(identifier)
    ? { pub: identifier.toLowerCase() }
    : { username: identifier };
}

/**
 * A verified directory record → the account to register. Zero balance because
 * a directory record does not KNOW the balance (it is outside `_sig`). Real
 * balances come from chain/proof (G2). registerAccount is insert-only, so this
 * never overwrites a balance learned properly.
 */
export function accountFromRecord(rec: AccountRecord): LedgerAccount & Record<string, unknown> {
  const r = rec as unknown as Record<string, unknown>;
  return {
    username: String(rec.username), pub: String(rec.pub),
    balance: 0, nonce: 0,
    createdAt: Number(r.createdAt || 0), faceMapHash: String(r.faceMapHash || ''),
    ...optionalAccountFields(r),
  };
}

export interface ResolveDeps {
  /** The ledger's synchronous cache lookup (resolveToPublicKey). */
  resolveLocal(identifier: string): string | null;
  isOwnAccount(pub: string): boolean;
  /** The verified archive query across the relay bases. */
  query(q: { pub: string } | { username: string }): Promise<ResolveOutcome>;
  /** Register in the ledger, cache locally (NO gossip re-publish: we are not the owner), notify. */
  /** `rec` null: a name nobody confirmed is not kept. */
  adopt(account: LedgerAccount & Record<string, unknown>, rec: AccountRecord | null): Promise<void>;
}

/**
 * Resolve a username or accountId to its pub. Falls back to the local cache
 * (possibly null) when no relay produces a verifiable record — but NEVER when
 * relays disagree: then the cached binding may be the very one in dispute, so
 * value must not route by it (S15) and the answer is null.
 */
export async function resolveAccountWith(identifier: string, deps: ResolveDeps): Promise<string | null> {
  const local = deps.resolveLocal(identifier);
  if (localIsAuthoritative(identifier, local, deps.isOwnAccount)) return local;

  const q = resolveQueryFor(identifier), { record: rec, conflict } = await deps.query(q);
  if (conflict.length > 0) return null;
  if (!rec) return local;

  // Asked by key, its record names it as it likes: the name counts only if the relays, asked for the name, say this key.
  const named = 'username' in q || (await deps.query({ username: rec.username })).record?.pub === rec.pub;
  await deps.adopt(accountFromRecord(named ? rec : { ...rec, username: '' }), named ? rec : null);
  return String(rec.pub);
}
