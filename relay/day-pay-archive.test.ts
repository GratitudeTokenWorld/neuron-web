import './test-data-dir.js';
import './test-peer.js';
import '../relay/test-chains.js';   // trusts the test attesters at admission
import path from 'path';
import { beforeEach, describe, expect, it } from 'vitest';
import { encodeBlock } from '../src/engine/core/block.js';
import { closedPayload } from '../src/engine/content/day-pay.js';
import { dayFee, PERIOD_DAYS } from '../src/engine/content/escrow.js';
import { decodeStatement } from '../src/engine/core/checkpoint.js';
import { sign } from '../src/engine/core/keys.js';
import { Journal } from '../src/storage-node/journal.js';
import { DAY_PAY_FILE } from './config.js';
import { clearDayPay, closeDayPay, loadDayPay } from './day-pay.js';
import { dayOf } from '../src/engine/content/checker-draw.js';
import { GB_BYTES } from '../src/engine/content/storage-price.js';
import { TEST_ATTESTERS } from '../src/engine/core/test-identity.js';
import { all, head, open, pub, receive, revoke, send, sub, type Chain } from '../src/ledger/test-chains.js';
import { at, checkpointAt, DAY, worldLedger } from '../src/ledger/test-world.js';
import { archiveOf, storersOn } from './day-pay-archive.js';
import { clearCosignerLedgers, cosignCheckpoint, cosignerView } from './checkpoints.js';
import { archiveEngineBlock, clearEngineBlocks, engineBlockStore } from './engine-blocks.js';
import { clearSendOutcomes } from './send-outcomes.js';
import { clearSubCuts } from './sub-cuts.js';
import { clearUbiPot } from './ubi-pot.js';
import { clearUnseen } from './unseen-locks.js';

/** In ten copies. */
const GB = 10 * GB_BYTES;
const N = 'testnet', T0 = (dayOf(Date.now()) - 40) * DAY + 3_600_000, D = dayOf(T0), F = dayFee(31 * GB);
beforeEach(() => { clearEngineBlocks(); clearCosignerLedgers(); clearSendOutcomes(); clearSubCuts(); clearUnseen(); clearUbiPot(); });
const put = (...chains: Chain[]) => { for (const b of all(...chains)) archiveEngineBlock(encodeBlock(b), N); clearCosignerLedgers(); };
const ledgerOf = (...chains: Chain[]) => { const l = worldLedger(); for (const b of all(...chains)) expect(l.addBlock(b).error).toBeUndefined(); return l; };
const store = (c: Chain, ts: number, others: Chain[] = [], days = 90n) => {
  at(c, ts, { type: 'storage-commit', storedBytes: 31 * GB, storage: { publishRoot: 'ab'.repeat(32), fileCount: 1 } }, 0n);
  checkpointAt(c, ledgerOf(...others, c), ts + 1, {}, { reserved: 31 * GB, locked: days * F });
};

describe('a checkpoint a relay signs', () => {
  /** Closed periods as this relay has them on disk, under the names of `by`. */
  const closed = async (rows: Array<[number, string, bigint, bigint]>, by = TEST_ATTESTERS) => {
    const periods = [...new Set(rows.map(([p]) => p))].map(p => {
      const of = rows.filter(r => r[0] === p).sort((a, b) => (a[1] < b[1] ? -1 : 1)), map = new Map(of.map(([, who, earned, back]) => [who, { earned, back }]));
      return [p, of.map(([, who, e, b]) => [who, String(e), String(b)]), by.map(a => [a.pub, sign(closedPayload(N, p, map), a.priv)])];
    });
    clearDayPay(); closeDayPay();
    const j = Journal.open(path.dirname(DAY_PAY_FILE), path.basename(DAY_PAY_FILE, '.json'), () => true);
    j.putNow('first', `${N} -`, Math.min(...periods.map(([p]) => p as number)));
    for (const [p, ...c] of periods) j.putNow('closed', `${N} ${p as number}`, c);
    j.close();
    await loadDayPay();
  };
  const now = Date.now(), period = Math.floor(dayOf(now) / PERIOD_DAYS);
  const ask = (c: Chain, wish?: { reserved: number; locked: bigint }) => {
    const v = cosignerView(N, engineBlockStore, now), h = head(c), r = cosignCheckpoint(v.ledger, engineBlockStore, N, pub(c), h.index, h.hash, TEST_ATTESTERS[0]!, now, v.pot, wish);
    return r.ok ? decodeStatement(r.statement) : r.error;
  };

  it('collects what its person is owed, and says through when; a device of theirs, or a stranger, collects nothing', async () => {
    const a = open(T0), d = sub(a, 'phone', T0 + 1000), b = open(T0);
    put(a, d, b);
    await closed([[period - 2, pub(a), 500n, 40n], [period - 1, pub(a), 7n, 0n], [period - 1, pub(d), 9n, 0n]]);
    expect(ask(a)).toMatchObject({ paid: 547n, paidThrough: period - 1 });
    expect(ask(d)).toMatchObject({ paid: 0n, paidThrough: 0 });
    expect(ask(b)).toMatchObject({ paid: 0n, paidThrough: 0 });
  });

  it('collects nothing the other referee has not signed', async () => {
    const a = open(T0); put(a);
    await closed([[period - 1, pub(a), 500n, 0n]], [TEST_ATTESTERS[0]!]);
    expect(ask(a)).toMatchObject({ paid: 0n, paidThrough: 0 });
    await closed([[period - 1, pub(a), 500n, 0n]]);
    expect(ask(a)).toMatchObject({ paid: 500n });
  });

  it('locks what it collects at once, and not a milli more than there is', async () => {
    const a = open(T0), F31 = dayFee(31 * GB), rich = 200n * F31; put(a);
    await closed([[period - 1, pub(a), rich, 0n]]);
    const all = head(a).balance + rich;
    expect(ask(a, { reserved: 31 * GB, locked: all })).toMatchObject({ paid: rich, locked: all });
    expect(ask(a, { reserved: 31 * GB, locked: all + 1n })).toMatch(/more than there is to spend/);
  });
});

describe('what the archive says about storers', () => {
  it('each lock pays from the day after its checkpoint until it is dry', () => {
    const a = open(T0), b = open(T0);
    store(a, T0 + 1, [], 40n); put(a, b);
    const mine = { owner: pub(a), person: pub(a), fee: F, reserved: 31 * GB };
    expect([D, D + 1, D + 40, D + 41].map(d => storersOn(N, d))).toEqual([[], [mine], [mine], []]);
    expect([archiveOf(N).reservedOf(pub(a)), archiveOf(N).reservedOf(pub(b)), archiveOf(N).personOf(pub(b)), archiveOf(N).personOf('02' + 'ab'.repeat(32))]).toEqual([31 * GB, 0, pub(b), undefined]);
  });

  it('a lock that ran dry pays for no lines, whatever its last checkpoint reserved', () => {
    const a = open(T0); store(a, T0 + 1, [], 30n); put(a);
    expect([storersOn(N, D + 30).map(s => s.reserved), archiveOf(N).reservedOf(pub(a))]).toEqual([[31 * GB], 0]);
  });

  it('a checkpoint this relay signed and nobody has shown counts as if it were there', () => {
    const a = open(T0); store(a, T0 + 1); put(a);
    const now = T0 + 10 * DAY, v = cosignerView(N, engineBlockStore, now), h = head(a);
    expect(cosignCheckpoint(v.ledger, engineBlockStore, N, pub(a), h.index, h.hash, TEST_ATTESTERS[0]!, now, v.pot, { reserved: 31 * GB, locked: 30n * F }).ok).toBe(true);
    expect([D + 5, D + 40, D + 41].map(d => storersOn(N, d)[0]?.fee)).toEqual([F, F, undefined]);
  });

  it('what a lost device had locked comes back to its human: its lock is listed under them after the cut', () => {
    const a = open(T0), d = sub(a, 'phone', T0 + 1000);
    receive(d, send(a, d, 10n ** 8n));
    store(d, T0 + DAY, [a]);
    revoke(a, d, head(d));
    put(a, d);
    expect([archiveOf(N).personOf(pub(d)), archiveOf(N).humanOf(pub(d))]).toEqual([undefined, pub(a)]);
    expect(storersOn(N, D + 20)).toEqual([{ owner: pub(d), person: pub(a), fee: F, reserved: 31 * GB }]);
  });
});
