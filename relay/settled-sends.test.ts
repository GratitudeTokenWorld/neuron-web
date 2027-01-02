import './test-data-dir.js';
import './test-chains.js';   // trusts the test attesters at admission
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { describe, it, expect, beforeEach } from 'vitest';
import { encodeBlock, type Block } from '../src/engine/core/block.js';
import { checkpointPolicyFrom, checkpointToHex, decodeStatement } from '../src/engine/core/checkpoint.js';
import { cosignOutcome, outcomeToHex, recallRequestPayload, OUTCOME_RECALL } from '../src/engine/core/send-outcome.js';
import { subCutRequestPayload } from '../src/engine/core/sub-cut.js';
import { sign, type KeyPair } from '../src/engine/core/keys.js';
import { TEST_ATTESTERS, testIdentityPolicy } from '../src/engine/core/test-identity.js';
import { all, append, head, open, pub, receive, send, sub, type Chain } from '../src/ledger/test-chains.js';
import { archiveEngineBlock, clearEngineBlocks, engineBlockStore } from './engine-blocks.js';
import { clearCosignerLedgers, cosignCheckpoint, cosignerView, REBUILD_MIN_MS } from './checkpoints.js';
import {
  clearSendOutcomes, commitPool, decideRecall, forgetFinalSends, isForgotten, loadSendOutcomes, outcomeOf, saveSendOutcomes, sendOutcomeCount, settledThrough, signedAnswer,
} from './send-outcomes.js';
import { clearSubCuts, decideSubCut, loadSubCuts } from './sub-cuts.js';
import { frameBatch } from '../src/storage-node/journal.js';
import { SEND_OUTCOMES_FILE } from './config.js';

/**
 * The referee's table bounded (§4.6 prerequisite 3), attacked: once an entry is
 * dropped, no route makes this referee sign a second outcome for that send —
 * not a re-gossiped block, not a restart, not a pruned archive.
 */
const [R1, R2] = TEST_ATTESTERS as [KeyPair, KeyPair];
const policy = checkpointPolicyFrom(testIdentityPolicy('testnet'));
const H = policy.recallAfterMs;
let clock = Date.now();
const NOW = () => (clock += REBUILD_MIN_MS + 1);
const archive = (...bs: Block[]) => { for (const b of bs) archiveEngineBlock(encodeBlock(b), 'testnet', clock); };
const view = () => cosignerView('testnet', engineBlockStore, NOW());
const statementOf = (c: Chain, key = R1) => {
  const v = view();
  const r = cosignCheckpoint(v.ledger, engineBlockStore, 'testnet', pub(c), head(c).index, head(c).hash, key, clock, v.pot);
  if (!r.ok) throw new Error(r.error);
  return r;
};
function checkpoint(c: Chain): Block {
  const a = statementOf(c, R1), b = statementOf(c, R2);
  const st = decodeStatement(a.statement);
  const cp = append(c, { type: 'checkpoint', balance: head(c).balance + st.ubi, checkpoint: checkpointToHex({ statement: st, cosigs: [a.cosig, b.cosig] }) }, clock - head(c).timestamp);
  archive(cp);
  return cp;
}
const recall = (c: Chain, s: Block, now: number) =>
  decideRecall({ network: 'testnet', sendHash: s.hash, ts: now, sig: sign(recallRequestPayload('testnet', s.hash, now), c.keys.priv) }, engineBlockStore, policy, R1, now);
const forget = (c: Chain, upTo?: number) => forgetFinalSends('testnet', pub(c), view().ledger, upTo);

/** alice pays bob three times; bob claims the first (`claimed`) and the last, and his checkpoint makes both final. */
function scene() {
  const alice = open(), bob = open();
  const claimed = send(alice, bob, 100n), waiting = send(alice, bob, 7n), last = send(alice, bob, 9n);
  receive(bob, claimed); receive(bob, last);
  archive(...all(alice, bob));
  checkpoint(bob);
  return { alice, bob, claimed, waiting, last };
}

beforeEach(() => { clock = Date.now(); clearEngineBlocks(); clearCosignerLedgers(); clearSendOutcomes(); clearSubCuts(); });

describe('what may be forgotten', () => {
  it('a final claim goes; an unclaimed send stops the walk, and keeps its entry', () => {
    const { alice, claimed, waiting, last } = scene();
    expect(sendOutcomeCount()).toBe(3);
    expect(forget(alice)).toBe(1);
    expect(settledThrough('testnet', pub(alice))).toBe(claimed.index);
    expect(outcomeOf('testnet', claimed.hash)).toBeUndefined();
    expect(outcomeOf('testnet', waiting.hash)?.seenAt).toBeDefined();
    expect(outcomeOf('testnet', last.hash)?.kind).toBe('claim');   // final, but past one that is not
    expect(forget(alice)).toBe(0);
    expect(view().ledger.isClaimFinal(last.hash)).toBe(true);
  });

  it('a claim no checkpoint of the recipient covers stays; so does one a checkpoint covers as still pending', () => {
    const alice = open(), bob = open(), s = send(alice, bob, 100n);
    receive(bob, s);
    archive(...all(alice, bob));
    expect(outcomeOf('testnet', s.hash)?.kind).toBe('claim');
    expect(forget(alice)).toBe(0);
    // Covered but listed: bob checkpoints a claim before this relay ever saw the send.
    clearEngineBlocks(); clearCosignerLedgers(); clearSendOutcomes();
    archive(...bob.blocks);
    expect(decodeStatement(statementOf(bob).statement).pendingReceives).toEqual([1]);
    checkpoint(bob);
    archive(...alice.blocks);
    expect(outcomeOf('testnet', s.hash)?.kind).toBe('claim');
    expect(forget(alice)).toBe(0);
  });

  it('a recall only once its record is on the chain, not while tentative', () => {
    const alice = open(), bob = open(), s = send(alice, bob, 100n);
    archive(...all(alice, bob));
    const now = clock += H + REBUILD_MIN_MS * 100;
    expect(recall(alice, s, now).ok).toBe(true);
    expect(forget(alice)).toBe(0);
    const statement = { network: 'testnet', sendHash: s.hash, kind: OUTCOME_RECALL } as const;
    const record = outcomeToHex({ statement, cosigs: [R1, R2].map(a => cosignOutcome(statement, a, now)) });
    const rc = append(alice, { type: 'recall', sourceHash: s.hash, amount: 100n, outcome: record, balance: head(alice).balance + 100n }, now - s.timestamp);
    archive(rc);
    expect(forget(alice)).toBe(1);
    // Even with the recall itself gone from the archive, the late receive earns nothing here.
    engineBlockStore.delete(`testnet:${rc.hash}`);
    receive(bob, s);
    archive(head(bob));
    expect(view().ledger.getPendingCredit(pub(bob))).toBe(100);
    expect(decodeStatement(statementOf(bob).statement).pending).toBe(100n);
  });

  it('never past a send this relay is missing', () => {
    const alice = open(), bob = open();
    const first = send(alice, bob, 1n), second = send(alice, bob, 2n);
    receive(bob, second);
    archive(...bob.blocks, alice.blocks[0]!, second);     // `first` never reached us
    expect(forget(alice)).toBe(0);
    archive(first);
    expect(outcomeOf('testnet', first.hash)?.seenAt).toBeDefined();
    expect(forget(alice)).toBe(0);
  });

  it('forgetting changes no statement this relay signs', () => {
    const { alice, bob } = scene();
    receive(bob, send(alice, bob, 3n));
    archive(...all(alice, bob));
    const before = [statementOf(alice), statementOf(bob)].map(r => decodeStatement(r.statement));
    expect(forget(alice)).toBe(1);
    expect([statementOf(alice), statementOf(bob)].map(r => decodeStatement(r.statement))).toEqual(before);
  });
});

describe('the attack: a forgotten claim, recalled', () => {
  const attack = (alice: Chain, claimed: Block) => {
    const later = clock + 2 * H;
    expect(recall(alice, claimed, later)).toMatchObject({ ok: false, status: 409 });
    expect(commitPool('testnet', [claimed], later)).toEqual([]);
    expect(outcomeOf('testnet', claimed.hash)).toBeUndefined();
    expect(signedAnswer('testnet', claimed.hash, R1, later).kind).toBe('none');
  };

  it('the block gossiped again is not a new send, with its row here or pruned away', () => {
    const { alice, bob, claimed } = scene();
    forget(alice);
    attack(alice, claimed);
    engineBlockStore.delete(`testnet:${claimed.hash}`);
    engineBlockStore.delete(`testnet:${bob.blocks[1]!.hash}`);           // the claim is gone too
    archive(claimed);
    expect(engineBlockStore.has(`testnet:${claimed.hash}`)).toBe(true);
    attack(alice, claimed);
    archive(bob.blocks[1]!);                                // nor does the claim, seen again, open an entry
    attack(alice, claimed);
  });

  it('nor after a restart: the number is in the same file as the entries it replaced', async () => {
    const { alice, claimed, waiting } = scene();
    await saveSendOutcomes();                               // the entry is on disk before it is dropped
    const log = SEND_OUTCOMES_FILE.replace(/\.json$/, '.log'), before = (await fs.readFile(log)).length;
    forget(alice);
    await saveSendOutcomes();
    const wrote = (await fs.readFile(log)).subarray(before).toString();
    expect(wrote).toContain(`"sends","testnet:${claimed.hash}",null]`);
    expect(wrote.match(/^\{"c":/gm)).toHaveLength(1);          // one flush: no crash leaves the entry gone and the number missing
    clearSendOutcomes();
    expect(isForgotten('testnet', claimed)).toBe(false);
    await loadSendOutcomes();
    attack(alice, claimed);
    expect(outcomeOf('testnet', waiting.hash)?.seenAt).toBeDefined();
  });

  it('a device whose settled payment was forgotten cannot be cut below it', () => {
    const luci = open(), home = sub(luci), shop = open();
    const got = receive(home, send(luci, home, 1000n)), paid = send(home, shop, 600n);
    receive(shop, paid);
    archive(...all(luci, home, shop));
    checkpoint(shop);
    expect(forget(home)).toBe(1);
    const cut = { network: 'testnet', main: pub(luci), sub: pub(home), cutIndex: got.index, cutHash: got.hash };
    const now = NOW();
    expect(decideSubCut({ ...cut, ts: now, sig: sign(subCutRequestPayload(cut, now), luci.keys.priv) }, engineBlockStore, policy, R1, now))
      .toMatchObject({ ok: false, status: 409, floor: paid.index });
  });
});

describe('a referee that cannot read what it signed does not start', () => {
  it('send outcomes and sub cuts: absent is empty, anything else unreadable throws', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'settled-')), file = join(dir, 'x.json');
    await loadSubCuts(file);
    await expect(loadSubCuts(dir)).rejects.toThrow();       // there, but not readable as a file
    clearSendOutcomes(); await saveSendOutcomes(); await loadSendOutcomes();
    const log = SEND_OUTCOMES_FILE.replace(/\.json$/, '.log'), fine = await fs.readFile(log);
    const good: unknown[] = ['sends', 'testnet:aa', { kind: 'claim', seenAt: 1, at: 2, onChain: true }];
    const from = (rows: unknown[][]) => fs.writeFile(log, Buffer.concat([Buffer.from('{"v":1,"from":0}\n'), frameBatch(rows.map((r, i) => `${JSON.stringify([i + 1, ...r])}\n`).join(''))]));
    for (const bad of [
      ['sends', 'testnet:ab', { kind: 'void' }], ['sends', 'testnet:ab', { seenAt: '9' }], ['sends', 'testnet:ab', { at: 1.5 }], ['sends', 'testnet:ab', { kind: 'recall', onChain: 'no' }],
      ['sends', 'testnet:ab', 7], ['sends', 'testnet:ab', []], ['settled', 'testnet:ab', '9'], ['settled', 'testnet:ab', { through: 9 }], ['other', 'testnet:ab', 9],
    ]) {
      await from([good, bad]);
      const before = await fs.readFile(log);
      await expect(loadSendOutcomes(), JSON.stringify(bad)).rejects.toThrow(/unreadable/);
      await expect(loadSendOutcomes()).rejects.toThrow();
      expect(sendOutcomeCount()).toBe(0);                    // nothing half-loaded
      expect((await fs.readFile(log)).equals(before)).toBe(true);
    }
    await from([good]);
    await loadSendOutcomes();                                // what makes each of them fail is the record after it
    expect(outcomeOf('testnet', 'aa')).toEqual({ kind: 'claim', seenAt: 1, at: 2, onChain: true });
    clearSendOutcomes();
    await fs.writeFile(log, fine); await loadSendOutcomes();
  });
});
