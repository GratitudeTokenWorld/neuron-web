import { describe, it, expect } from 'vitest';
import { MINT } from './engine/types.js';
import { testLedger } from './test-ledger.js';
import { all, forgedReceive, open, pub, receive, send } from './test-chains.js';

/**
 * S50 (ARCHITECTURE §13): the non-monotone arrivals (a recall, a cut, a dating
 * checkpoint) re-derive D16 from scratch. Done chain by chain, a recipient whose
 * key sorts before its sender's was judged before the sender's forged receive
 * was filed again — so anything that triggers a recompute released forged credit.
 */
describe('a recompute reaches the same fixpoint whatever the keys', () => {
  it('a payment spending forged credit stays pending when the recipient sorts first, and when it sorts last', () => {
    for (const recipientFirst of [true, false]) {
      let eve = open(), bob = open();
      if ((pub(bob) < pub(eve)) !== recipientFirst) [eve, bob] = [bob, eve];
      forgedReceive(eve, 900n);
      receive(bob, send(eve, bob, MINT + 500n));
      const l = testLedger();
      expect(l.replayPersisted(all(eve, bob)).failed).toBe(0);
      const before = [l.getAccountBalance(pub(bob)), l.getPendingCredit(pub(bob))];
      expect(before[1]).toBe(Number(MINT) + 500);
      l.recomputeCredits();
      expect([l.getAccountBalance(pub(bob)), l.getPendingCredit(pub(bob))]).toEqual(before);
    }
  });

  it('honest credit through a chain of accounts is still released, in every key order', () => {
    for (let round = 0; round < 6; round++) {
      const a = open(), b = open(), c = open();
      receive(b, send(a, b, 500n));
      receive(c, send(b, c, MINT + 500n));        // spends what a sent
      const l = testLedger();
      l.replayPersisted(all(a, b, c));
      l.recomputeCredits();
      expect(l.getPendingCredit(pub(c))).toBe(0);
      expect(l.getAccountBalance(pub(c))).toBe(2 * Number(MINT) + 500);
    }
  });
});
