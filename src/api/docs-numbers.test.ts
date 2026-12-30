import { describe, it, expect } from 'vitest';
import page from '../../index.html?raw';
import { BURN_PERCENT, COLLECT_PERIODS, PERIOD_DAYS, SWAP_MILLI } from '../engine/content/escrow';
import { STORAGE_CHARGE_MILLI_PER_GB_PERIOD } from '../engine/content/storage-charge';
import { COPIES_CHARGED, FREE_TIER_BYTES, GB_BYTES, MILLI_PER_GB_COPY } from '../engine/content/storage-price';
import { MAX_REPLICA_TARGET, REDUNDANCY_TARGET, RELEASE_AT } from '../engine/content/custody';
import { MAX_OFFLINE_MS } from '../engine/content/provider-ledger';
import { CHECKPOINT_SOFT_BLOCKS, D21_DEFAULTS, PAYMENT_RETENTION_PERIODS } from '../engine/core/checkpoint';
import { MINT_AMOUNT } from '../engine/core/block';
import { DEFAULT_NUM_SHARDS } from '../engine/core/partition';
import { CHALLENGE_WINDOW_MS, DEFAULT_COMMITTEE_SIZE } from '../ledger/engine/types';
import { STREAM_CHUNK_SIZE } from '../network/smoke/manifest';
import rebind from '../../relay/face-rebind.ts?raw';   // as text: the relay is not in the app's type check

const DAY = 86_400_000, unit = (milli: number | bigint) => (Number(milli) / 1000).toLocaleString('en-US');
const text = page.slice(page.indexOf('id="helpContent"')).replace(/<\/t[dh]>/g, ' ').replace(/<[^>]*>/g, '').replace(/&times;/g, '×').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');

/** The Docs tab is written by hand outside the API reference; a number in it that the code no longer has is found here (C14). */
describe('the numbers in the Docs tab are those of the code', () => {
  it.each([
    ['the grant', `${unit(MINT_AMOUNT)} UNIT minted per new account`],
    ['the price', `storing beyond the free gigabyte costs ${unit(STORAGE_CHARGE_MILLI_PER_GB_PERIOD)} UNIT per GB per ${PERIOD_DAYS} days`],
    ['the pay', `${unit(MILLI_PER_GB_COPY)} UNIT for each GB kept for ${PERIOD_DAYS} days`],
    ['the free space', `free up to ${FREE_TIER_BYTES / GB_BYTES} GB per person`],
    ['the swap', `${unit(SWAP_MILLI / BigInt(MILLI_PER_GB_COPY) * 100n)} GB kept covers`],
    ['the pay period', `Storage pay period ${PERIOD_DAYS} days`],
    ['the copies', `The target is ${REDUNDANCY_TARGET} copies. A file that is read often gets more holders, up to ${MAX_REPLICA_TARGET}.`],
    ['the owner\'s own copy', `keeps its own copy until ${RELEASE_AT} independent holders`],
    ['the lease', `After ${MAX_OFFLINE_MS / 3_600_000} hours with no observed service`],
    ['the recall', `after ${D21_DEFAULTS.recallAfterMs / DAY} days`],
    ['the pot', `within ${PAYMENT_RETENTION_PERIODS} years`],
    ['the checkpoints', `when ${CHECKPOINT_SOFT_BLOCKS} blocks have passed`],
    ['the challenge window', `${CHALLENGE_WINDOW_MS / 1000}-second challenge window`],
    ['the committee', `(${DEFAULT_COMMITTEE_SIZE} seats per shard)`],
    ['the shards', `(${DEFAULT_NUM_SHARDS.toLocaleString('en-US')} shards)`],
    ['the pieces of a large file', `split into ${STREAM_CHUNK_SIZE / 2 ** 20} MB chunks`],
    ['a new face', `once every ${/REBIND_SPACING_MS = (\d+) \* 24 \* 60 \* 60 \* 1000/.exec(rebind)?.[1]} days`],
  ])('%s', (_, said) => { expect(text.toLowerCase()).toContain(said.toLowerCase()); });

  it('and in words', () => {
    expect([COPIES_CHARGED, BURN_PERCENT, Math.round(COLLECT_PERIODS * PERIOD_DAYS / 365)]).toEqual([10, 10, 3]);
    for (const said of ['one for each of its ten copies', 'a tenth is burned', 'not collected within three years is gone']) expect(text).toContain(said);
  });
});
