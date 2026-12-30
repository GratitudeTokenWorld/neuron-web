import { describe, it, expect, vi } from 'vitest';
import type { AccountRecord, ResolveOutcome } from '../account-resolver';
import {
  resolveAccountWith, localIsAuthoritative, resolveQueryFor, accountFromRecord, type ResolveDeps,
} from './account-resolution';

const PUB_A = '02' + 'a'.repeat(64);
const PUB_B = '03' + 'b'.repeat(64);

const record = (pub: string, username: string): AccountRecord => ({
  pub, username, createdAt: 1, faceMapHash: 'fm', _sig: 'sig', pqPub: 'pq',
});

/** A cache that answers `cached` for every identifier, and a relay answering `outcome`. */
function deps(cached: Record<string, string>, outcome: ResolveOutcome, own: string[] = []) {
  const query = vi.fn(async () => outcome);
  const adopt = vi.fn(async () => {});
  const d: ResolveDeps = {
    resolveLocal: (id) => cached[id] ?? null,
    isOwnAccount: (pub) => own.includes(pub),
    query,
    adopt,
  };
  return { d, query, adopt };
}

describe('resolveAccountWith', () => {
  it('a DISPUTED username resolves to null, never the cached binding (S15)', async () => {
    const { d, adopt } = deps({ alice: PUB_A }, { record: record(PUB_B, 'alice'), conflict: [PUB_A, PUB_B] });
    expect(await resolveAccountWith('alice', d)).toBeNull();
    expect(adopt).not.toHaveBeenCalled();
  });

  it('a dispute with no cached binding is still null', async () => {
    const { d } = deps({}, { record: null, conflict: [PUB_A, PUB_B] });
    expect(await resolveAccountWith('alice', d)).toBeNull();
  });

  it('a pub identifier is authoritative locally — no archive query', async () => {
    const { d, query } = deps({ [PUB_A]: PUB_A }, { record: null, conflict: [] });
    expect(await resolveAccountWith(PUB_A, d)).toBe(PUB_A);
    expect(query).not.toHaveBeenCalled();
  });

  it('our own account is authoritative locally — no archive query', async () => {
    const { d, query } = deps({ me: PUB_A }, { record: null, conflict: [] }, [PUB_A]);
    expect(await resolveAccountWith('me', d)).toBe(PUB_A);
    expect(query).not.toHaveBeenCalled();
  });

  it('a cached FOREIGN username is re-confirmed, and the archive answer wins', async () => {
    const { d, query, adopt } = deps({ bob: PUB_A }, { record: record(PUB_B, 'bob'), conflict: [] });
    expect(await resolveAccountWith('bob', d)).toBe(PUB_B);
    expect(query).toHaveBeenCalledWith({ username: 'bob' });
    expect(adopt).toHaveBeenCalledTimes(1);
  });

  it('no relay answer falls back to the cache (possibly null)', async () => {
    expect(await resolveAccountWith('bob', deps({ bob: PUB_A }, { record: null, conflict: [] }).d)).toBe(PUB_A);
    expect(await resolveAccountWith('nobody', deps({}, { record: null, conflict: [] }).d)).toBeNull();
  });

  it('a stranger whose record says "maria" is found by its key and never becomes maria here', async () => {
    const adopt = vi.fn(async (_: { username: string }, __: unknown) => {}), names: Record<string, string> = { maria: PUB_A };
    const query = async (q: { pub: string } | { username: string }) => ({ record: 'pub' in q ? record(q.pub, 'maria') : record(names[q.username]!, q.username), conflict: [] });
    const d: ResolveDeps = { resolveLocal: () => null, isOwnAccount: () => false, query, adopt };
    expect(await resolveAccountWith(PUB_B, d)).toBe(PUB_B);
    expect(adopt.mock.calls[0]).toEqual([expect.objectContaining({ pub: PUB_B, username: '' }), null]);
    await resolveAccountWith(PUB_A, d);
    expect(adopt.mock.calls[1]).toEqual([expect.objectContaining({ pub: PUB_A, username: 'maria' }), expect.anything()]);
  });

  it('an unknown pub is asked for by pub, lower-cased', async () => {
    const upper = '02' + 'A'.repeat(64);
    const { d, query } = deps({}, { record: record(PUB_A, 'x'), conflict: [] });
    expect(await resolveAccountWith(upper, d)).toBe(PUB_A);
    expect(query).toHaveBeenCalledWith({ pub: PUB_A });
  });
});

describe('localIsAuthoritative / resolveQueryFor / accountFromRecord', () => {
  it('null local is never authoritative, even for a pub', () => {
    expect(localIsAuthoritative(PUB_A, null, () => true)).toBe(false);
  });

  it('a username is a username query', () => {
    expect(resolveQueryFor('alice')).toEqual({ username: 'alice' });
  });

  it('a directory record registers with zero balance — it does not know the balance', () => {
    const acc = accountFromRecord({ ...record(PUB_A, 'a'), balance: 999, nonce: 7 });
    expect(acc.balance).toBe(0);
    expect(acc.nonce).toBe(0);
    expect(acc.pqPub).toBe('pq');
    expect(acc.pinSalt).toBeUndefined();
  });
});
