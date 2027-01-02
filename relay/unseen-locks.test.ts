import './test-data-dir.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { encodeBlock } from '../src/engine/core/block.js';
import { balanceAfter, checkpointAskPayload, checkpointToHex, decodeStatement, type CheckpointAsk } from '../src/engine/core/checkpoint.js';
import { TEST_ATTESTERS } from '../src/engine/core/test-identity.js';
import { closedOn, dayFee, raiseFee } from '../src/engine/content/escrow.js';
import { dayOf } from '../src/engine/content/checker-draw.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { GB_BYTES } from '../src/engine/content/storage-price.js';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import { archiveEngineBlock, clearEngineBlocks, engineBlockStore } from './engine-blocks.js';
import { clearCosignerLedgers, cosignCheckpoint, cosignerView, readCheckpointAsk } from './checkpoints.js';
import { clearUnseen, loadUnseen, MAX_UNSEEN, mayAsk, noteAnswered, noteUnseen, OTHER_DEVICE_WAIT_MS, saveUnseen, sweepUnseen, unseenLocks } from './unseen-locks.js';
import { TestChain } from './test-chains.js';

const [R1, R2] = TEST_ATTESTERS as [typeof TEST_ATTESTERS[0], typeof TEST_ATTESTERS[0]];
/** In ten copies. */
const GB = 10 * GB_BYTES;
const DAY = STORAGE_EPOCH_MS, FEE = dayFee(31 * GB);
beforeEach(() => { clearEngineBlocks(); clearCosignerLedgers(); clearUnseen(); });

const last = (c: TestChain) => c.blocks[c.blocks.length - 1]!;
const put = (c: TestChain) => { for (const b of c.blocks) archiveEngineBlock(encodeBlock(b), 'testnet'); clearCosignerLedgers(); };
const ask = (c: TestChain, now: number, wish?: { reserved: number; locked: bigint }, key = R1) =>
  cosignCheckpoint(cosignerView('testnet', engineBlockStore, now).ledger, engineBlockStore, 'testnet', c.pub, last(c).index, last(c).hash, key, now, undefined, wish);

/** A storer of 31 GB with 100 days locked, on chain. */
function storer() {
  const c = new TestChain(), fee = raiseFee(0, 31 * GB), now = last(c).timestamp + 1000;
  c.append('storage-commit', { storedBytes: 31 * GB, storage: { publishRoot: 'ab'.repeat(32), fileCount: 1 }, storageCharge: fee, balance: last(c).balance - fee });
  put(c);
  const wish = { reserved: 31 * GB, locked: 100n * FEE }, at = Math.max(now, last(c).timestamp);
  const a = ask(c, at, wish), b = ask(c, at, wish, R2);
  if (!a.ok || !b.ok) throw new Error('refused');
  expect(a.statement).toEqual(b.statement);
  const statement = decodeStatement(a.statement);
  c.append('checkpoint', { timestamp: at, storedBytes: 31 * GB, balance: balanceAfter(statement), checkpoint: checkpointToHex({ statement, cosigs: [a.cosig, b.cosig] }) });
  return { c, at };
}

describe('a relay remembers what it signed about a lock', () => {
  it('and a close pays no more than the hidden checkpoint leaves; a later block on the chain ends it', () => {
    const { c, at } = storer();
    expect(unseenLocks('testnet', c.pub, 1)).toEqual([]);           // the lock was empty: nothing to pay twice
    put(c);
    const head = last(c).index, lock = { locked: 100n * FEE, bytes: 31 * GB, day: dayOf(at) };
    const drop = ask(c, at + 5000, { reserved: 31 * GB, locked: 30n * FEE });
    expect(drop.ok).toBe(true);
    const seen = unseenLocks('testnet', c.pub, head);
    expect(seen).toEqual([{ locked: 30n * FEE, bytes: 31 * GB, day: dayOf(at + 5000) }]);
    expect(closedOn(lock, seen, dayOf(at) + 20)).toBe(FEE);         // both pay it
    expect(closedOn(lock, seen, dayOf(at) + 40)).toBe(0n);          // the hidden one does not
    expect(unseenLocks('testnet', c.pub, head + 1)).toEqual([]);
    sweepUnseen(() => head); expect(unseenLocks('testnet', c.pub, head)).toHaveLength(1);
    sweepUnseen(() => head + 1); expect(unseenLocks('testnet', c.pub, head)).toEqual([]);
  });

  it('what the rule refuses is not signed, and not remembered', () => {
    const { c, at } = storer();
    put(c);
    const over = ask(c, at + 5000, { reserved: 31 * GB, locked: 30n * FEE - 1n });
    expect(over).toMatchObject({ ok: false, error: expect.stringMatching(/takes back/) });
    expect(ask(c, at + 5000, { reserved: 31 * GB, locked: 10n ** 12n })).toMatchObject({ ok: false, error: expect.stringMatching(/locks more/) });
    expect(ask(c, at + 5000, { reserved: 0, locked: 0n })).toMatchObject({ ok: false, status: 400 });
    expect(unseenLocks('testnet', c.pub, last(c).index)).toEqual([]);
  });

  it('it signs nothing past midnight: what is left of the lock is of that day', () => {
    const { c } = storer();
    put(c);
    const night = (dayOf(last(c).timestamp) + 2) * DAY - 60_000, a = ask(c, night);
    expect(a).toMatchObject({ ok: true, cosig: { issuedAt: night, expiresAt: night + 59_999 } });
    expect(ask(c, night + 59_999)).toMatchObject({ ok: false, error: expect.stringMatching(/day is ending/) });
  });

  it('a bounded number over one block, the same one once; kept over a restart, and nothing unreadable is passed over', async () => {
    for (let i = 0; i < MAX_UNSEEN; i++) expect(noteUnseen('testnet', 'x', 4, { locked: 5n, bytes: 1, day: i })).toBe(true);
    expect(noteUnseen('testnet', 'x', 4, { locked: 5n, bytes: 1, day: 0 })).toBe(true);
    expect(noteUnseen('testnet', 'x', 4, { locked: 5n, bytes: 1, day: 999 })).toBe(false);
    expect(noteUnseen('testnet', 'x', 5, { locked: 5n, bytes: 1, day: 999 })).toBe(true);        // the chain went on
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'unseen-')), 'u.json');
    await saveUnseen(file);
    clearUnseen(); await loadUnseen(file);
    expect(unseenLocks('testnet', 'x', 5)).toEqual([{ locked: 5n, bytes: 1, day: 999 }]);
    await fs.writeFile(file, '[["testnet:x",5,[["1","a",3]]]]');
    await expect(loadUnseen(file)).rejects.toThrow();
  });
});

describe('who may ask', () => {
  const k = generateKeyPair(), now = Date.now();
  const body = (over: Partial<CheckpointAsk> = {}, signer = k) => {
    const a: CheckpointAsk = { network: 'testnet', pub: k.pub, through: 3, hash: 'ab'.repeat(32), from: '00'.repeat(8), ts: now, ...over };
    return { ...a, ...(a.locked !== undefined ? { locked: String(a.locked) } : {}), sig: sign(checkpointAskPayload(a), signer.priv) } as Record<string, unknown>;
  };

  it('the account alone, freshly, and for exactly what it signed', () => {
    expect(readCheckpointAsk(body(), now)).toMatchObject({ ask: { pub: k.pub, through: 3 } });
    expect(readCheckpointAsk(body({ reserved: 0, locked: 0n }), now)).toMatchObject({ wish: { reserved: 0, locked: 0n } });
    expect(readCheckpointAsk(body({}, generateKeyPair()), now)).toMatchObject({ status: 403 });
    expect(readCheckpointAsk({ ...body({ reserved: 5, locked: 5n }), locked: '6' }, now)).toMatchObject({ status: 403 });
    expect(readCheckpointAsk({ ...body(), reserved: 5, locked: '6' }, now)).toMatchObject({ status: 403 });
    expect(readCheckpointAsk(body({ ts: now - 6 * 60_000 }), now)).toMatchObject({ status: 400 });
    expect(readCheckpointAsk(body({ ts: NaN }), now)).toMatchObject({ status: 400 });
    for (const bad of [{ locked: '-1' }, { locked: '1e9' }, { locked: 5 }, { reserved: 1.5 }, { reserved: -1 }]) {
      expect(readCheckpointAsk({ ...body({ reserved: 5, locked: 5n }), ...bad }, now)).toMatchObject({ status: 400 });
    }
    expect(readCheckpointAsk(body({ reserved: 5 }), now)).toMatchObject({ status: 400 });         // half a wish
    expect(readCheckpointAsk(null as never, now)).toMatchObject({ status: 400 });
  });

  it('one device of an account at a time: once one has a signature the other waits until that is void, or for the next block', () => {
    const may = (pub: string, through: number, from: string, at: number) => mayAsk('testnet', pub, through, from, at);
    expect([may('p', 3, 'a', 0), may('p', 3, 'b', 0)]).toEqual([true, true]);      // refused ones hold nobody up
    noteAnswered('testnet', 'p', 3, 'a', 0);
    expect([may('p', 3, 'b', OTHER_DEVICE_WAIT_MS - 1), may('p', 3, 'a', 2000), may('q', 3, 'b', 2000), may('p', 4, 'b', 3000)]).toEqual([false, true, true, true]);
    expect(may('p', 3, 'b', OTHER_DEVICE_WAIT_MS)).toBe(true);
  });
});
