import './test-data-dir.js';
import './test-peer.js';
import '../relay/test-chains.js';   // trusts the test attesters at admission
import { beforeEach, describe, expect, it } from 'vitest';
import { encodeBlock } from '../src/engine/core/block.js';
import { dayFee } from '../src/engine/content/escrow.js';
import { dayOf } from '../src/engine/content/checker-draw.js';
import { GB_BYTES as GB } from '../src/engine/content/storage-settlement.js';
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

const N = 'testnet', T0 = (dayOf(Date.now()) - 40) * DAY + 3_600_000, D = dayOf(T0), F = dayFee(31 * GB);
beforeEach(() => { clearEngineBlocks(); clearCosignerLedgers(); clearSendOutcomes(); clearSubCuts(); clearUnseen(); clearUbiPot(); });
const put = (...chains: Chain[]) => { for (const b of all(...chains)) archiveEngineBlock(encodeBlock(b), N); clearCosignerLedgers(); };
const ledgerOf = (...chains: Chain[]) => { const l = worldLedger(); for (const b of all(...chains)) expect(l.addBlock(b).error).toBeUndefined(); return l; };
const store = (c: Chain, ts: number, others: Chain[] = [], days = 90n) => {
  at(c, ts, { type: 'storage-commit', storedBytes: 31 * GB, storage: { publishRoot: 'ab'.repeat(32), fileCount: 1 } }, 0n);
  checkpointAt(c, ledgerOf(...others, c), ts + 1, {}, { reserved: 31 * GB, locked: days * F });
};

describe('what the archive says about storers', () => {
  it('each lock pays from the day after its checkpoint until it is dry', () => {
    const a = open(T0), b = open(T0);
    store(a, T0 + 1, [], 40n); put(a, b);
    const mine = { owner: pub(a), person: pub(a), fee: F, reserved: 31 * GB };
    expect([D, D + 1, D + 40, D + 41].map(d => storersOn(N, d))).toEqual([[], [mine], [mine], []]);
    expect([archiveOf(N).reservedOf(pub(a)), archiveOf(N).reservedOf(pub(b)), archiveOf(N).personOf(pub(b)), archiveOf(N).personOf('02' + 'ab'.repeat(32))]).toEqual([31 * GB, 0, pub(b), undefined]);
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
    expect(archiveOf(N).personOf(pub(d))).toBeUndefined();
    expect(storersOn(N, D + 20)).toEqual([{ owner: pub(d), person: pub(a), fee: F, reserved: 31 * GB }]);
  });
});
