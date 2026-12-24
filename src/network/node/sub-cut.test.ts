import { describe, it, expect } from 'vitest';
import { cosignSubCut, subCutRequestPayload, type SubCutStatement } from '../../engine/core/sub-cut';
import { TEST_ATTESTERS } from '../../engine/core/test-identity';
import { verify, generateKeyPair, type KeyPair } from '../../engine/core/keys';
import { testLedger } from '../../ledger/test-ledger';
import { all, open, pub, receive, send, sub } from '../../ledger/test-chains';
import { revokeSub } from './sub-cut';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('client revoke — the cut is cosigned by k referees before any block is written (D25)', () => {
  function setup() {
    const luci = open(), home = sub(luci);
    receive(home, send(luci, home, 1000n));
    const l = testLedger();
    l.replayPersisted(all(luci, home));
    /** Each base answers as its own referee, or refuses. */
    const referees = (by: Record<string, KeyPair | { status: number; body: unknown }>) => (async (url: string, init: RequestInit) => {
      const who = by[new URL(String(url)).host]!;
      if ('status' in who) return json(who.status, who.body);
      const b = JSON.parse(String(init.body)) as SubCutStatement & { ts: number; sig: string };
      expect(verify(b.sig, subCutRequestPayload(b, b.ts), b.main)).toBe(true);
      const { network, main, sub: child, cutIndex, cutHash } = b;
      return json(200, { cosig: cosignSubCut({ network, main, sub: child, cutIndex, cutHash }, who, Date.now()) });
    }) as unknown as typeof fetch;
    const go = (by: Parameters<typeof referees>[0]) => revokeSub(l, ['http://a', 'http://b'], pub(luci), pub(home), luci.keys, Date.now(), referees(by));
    return { l, luci, home, go };
  }

  it('both referees sign: the device is cut at the head held here and its balance comes home', async () => {
    const { l, luci, home, go } = setup();
    const before = l.getAccountBalance(pub(luci));
    const r = await go({ a: TEST_ATTESTERS[0]!, b: TEST_ATTESTERS[1]! });
    expect(r.block).toMatchObject({ type: 'sub-revoke', cutIndex: 1 });
    expect(l.getAccountBalance(pub(luci))).toBe(before + 1000);
    expect(l.cutOffOf(pub(home))?.index).toBe(1);
  });

  it('one refusal, or a signature by nobody designated, writes nothing — and reports the floor to catch up to', async () => {
    const { l, luci, go } = setup();
    const head = l.getAccountHead(pub(luci))!.hash;
    expect(await go({ a: TEST_ATTESTERS[0]!, b: { status: 409, body: { error: 'paid through #4', floor: 4 } } })).toEqual({ error: 'paid through #4', floor: 4 });
    expect(await go({ a: TEST_ATTESTERS[0]!, b: { status: 404, body: { error: 'the cut block is not archived here' } } })).toMatchObject({ missing: true });
    expect((await go({ a: TEST_ATTESTERS[0]!, b: generateKeyPair() })).error).toMatch(/not enough referees/);
    expect((await go({ a: TEST_ATTESTERS[0]!, b: TEST_ATTESTERS[0]! })).error).toMatch(/not enough referees/);
    expect(l.getAccountHead(pub(luci))!.hash).toBe(head);
  });
});
