import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import {
  getGeneration, getOperators, handleResetMessage, performTestnetWipe, recordOperator,
} from './generation.js';
import { promises as fs } from 'fs';
import path from 'path';
import * as config from './config.js';
import { OPERATOR_COUNT } from './config.js';
import { Journal } from '../src/storage-node/journal.js';
import { loadSendOutcomes, saveSendOutcomes } from './send-outcomes.js';
import { loadSubCuts, saveSubCuts } from './sub-cuts.js';
import { loadUnseen, saveUnseen } from './unseen-locks.js';
import { loadUbiPot, saveUbiPot } from './ubi-pot.js';
import { loadAttendance, saveAttendance } from './attendance.js';
import { loadDayChecks, saveDayChecks } from './day-checks.js';
import { loadLabels, saveLabels } from './labels.js';
import { loadOwnChecks, saveOwnChecks } from './own-checks.js';
import { closeDayPay, loadDayPay } from './day-pay.js';
import { probeResultStore } from './calibration.js';
import { presenceStore } from './presence.js';
import { tickets } from './judge/tickets.js';
import { D21_DEFAULTS } from '../src/engine/core/checkpoint.js';
import { PotTable } from '../src/engine/core/ubi.js';
import { ofNetwork } from './network-keys.js';
import { faceDB, setFaceDB } from './face.js';
import { FACE_USE_TTL_MS, pendingFaceUses, releaseStaleFaceUses } from './face-slots.js';
import { usernameRegistry } from './usernames.js';
import { accountStore } from './accounts.js';
import { fileStore } from './files.js';
import { holderListStore } from './holder-lists.js';
import { keyBlobStore } from './keyblobs.js';
import { recoveryShareStore } from './recovery.js';
import { engineBlockStore } from './engine-blocks.js';
import { FACE_MODEL } from '../src/core/face/sface.js';

function seedEverything() {
  accountStore.set('testnet:a', { pub: 'a' });
  fileStore.set('testnet:c:a', { cid: 'c', sizeBytes: 1, timestamp: 1, uploaderPub: 'a', signature: 's', network: 'testnet' });
  holderListStore.set('testnet:c:a', { network: 'testnet', list: { cid: 'c', owner: 'a', timestamp: 1, holders: ['h'], standIns: [], parts: '', signature: 's' } });
  keyBlobStore.set('testnet:a', { pub: 'a', network: 'testnet' });
  recoveryShareStore.set('testnet:a', { accountId: 'a', nid: 'n', network: 'testnet', shareHex: '00', ts: 1, fails: 0, lockedUntil: 0 });
  engineBlockStore.set('h', { hash: 'h', accountId: 'a', index: 0, shard: 0, network: 'testnet', block: new Uint8Array(0) });
  usernameRegistry.set('testnet:alice', { accountId: 'a', nid: 'n' });
  pendingFaceUses.set('testnet:a', { nid: 'n', username: 'alice', at: 0, network: 'testnet' });
  setFaceDB([{ model: FACE_MODEL, descriptor: new Array(128).fill(0.1), count: 2, network: 'testnet', nid: 'n' }]);
}

describe('performTestnetWipe', () => {
  it('clears every account-derived store, testnet faces included', () => {
    seedEverything();
    recordOperator('testnet', 'op-1');
    performTestnetWipe(getGeneration() + 5, 'test');
    for (const store of [accountStore, fileStore, holderListStore, keyBlobStore, recoveryShareStore, engineBlockStore, usernameRegistry, pendingFaceUses]) {
      expect(store.size).toBe(0);
    }
    expect(faceDB()).toEqual([]);
    expect(getOperators()).toEqual([]);
  });

  it('adopts the new generation', () => {
    const g = getGeneration() + 3;
    performTestnetWipe(g, 'test');
    expect(getGeneration()).toBe(g);
  });
});

describe('a testnet reset leaves the other network whole (S62)', () => {
  const NETS = ['testnet', 'mainnet'];

  it('every store in memory keeps exactly its mainnet entries', () => {
    performTestnetWipe(getGeneration() + 1, 'test');
    const stores: Array<Map<string, unknown>> = [accountStore, fileStore, holderListStore, keyBlobStore, recoveryShareStore, engineBlockStore, usernameRegistry, pendingFaceUses, presenceStore, probeResultStore];
    for (const network of NETS) {
      for (const s of stores) {
        s.set(`${network}:a:b`, { network, pub: 'a', username: 'u', cid: 'c', uploaderPub: 'a', hash: 'a:b', accountId: 'a', index: 0, block: new Uint8Array(0),
          env: { beacon: { pub: 'a', ts: 1 } }, listed: true, result: { network, provider: 'a', prober: 'b' } });
      }
      tickets.set(`self:${network}:a`, { ticket: { network } } as never);
    }
    performTestnetWipe(getGeneration() + 1, 'test');
    for (const s of stores) { expect([...s.keys()]).toEqual(['mainnet:a:b']); s.clear(); }
    expect([...tickets.keys()]).toEqual(['self:mainnet:a']);
    tickets.clear();
  });

  it('every store on disk keeps exactly its mainnet entries', async () => {
    const hash = 'ab'.repeat(32), rows = (row: (n: string) => unknown) => JSON.stringify(NETS.map(row));
    const files: Array<[string, (n: string) => unknown, () => Promise<unknown>, () => Promise<unknown>]> = [
      [config.SUB_CUTS_FILE, n => [`${n}:${hash}`, { covered: 1 }], loadSubCuts, saveSubCuts],
      [config.UNSEEN_LOCKS_FILE, n => [`${n}:${hash}`, 1, [['5', 5, 5]]], loadUnseen, saveUnseen],
      [config.UBI_POT_FILE, n => [n, new PotTable(D21_DEFAULTS).toJSON()], loadUbiPot, saveUbiPot],
      [config.ATTENDANCE_FILE, n => [n, [[1, { list: {} }]]], loadAttendance, saveAttendance],
      [config.LABELS_FILE, n => [n, { rows: [], fresh: { day: 1, n: [] } }], loadLabels, saveLabels],
      [config.DAY_CHECKS_FILE, n => [`${n} 1`, false, [], [], []], loadDayChecks, saveDayChecks],
      [config.OWN_CHECKS_FILE, n => [`${n} 1 ${hash}`, { due: 1 }], loadOwnChecks, saveOwnChecks],
    ];
    for (const [file, row, load] of files) { await fs.writeFile(file, rows(row)); await load(); }
    const outcomes = () => Journal.open(path.dirname(config.SEND_OUTCOMES_FILE), path.basename(config.SEND_OUTCOMES_FILE, '.json'), () => true);
    const signed = outcomes();
    for (const n of NETS) { signed.putNow('sends', `${n}:${hash}`, { kind: 'recall', at: 1 }); signed.putNow('settled', `${n}:${hash}`, 4); }
    signed.close();
    await loadSendOutcomes();
    closeDayPay();
    const open = () => Journal.open(path.dirname(config.DAY_PAY_FILE), path.basename(config.DAY_PAY_FILE, '.json'), () => true);
    const before = open();
    for (const n of NETS) { before.putNow('since', `${n} -`, 7); before.putNow('first', `${n} -`, 3); }
    before.close();
    await loadDayPay();

    performTestnetWipe(getGeneration() + 1, 'test');
    for (const [file, , , save] of files) {
      await save();
      const kept = JSON.parse(await fs.readFile(file, 'utf8')) as Array<[string]>;
      expect(kept.map(r => NETS.filter(n => ofNetwork(r[0], n))), file).toEqual([['mainnet']]);
    }
    await saveSendOutcomes();
    const left = outcomes();
    expect([...left.entries('sends'), ...left.entries('settled')]).toEqual([[`mainnet:${hash}`, { kind: 'recall', at: 1 }], [`mainnet:${hash}`, 4]]);
    left.close();
    closeDayPay();
    const after = open();
    expect([...after.entries('since'), ...after.entries('first')]).toEqual([['mainnet -', 7], ['mainnet -', 3]]);
    after.close();
  });

  it('every store of the relay that can be cleared is in the list', async () => {
    const own = await fs.readFile('relay/generation.ts', 'utf8'), at = own.indexOf('const STORES'), list = own.slice(at, own.indexOf('];', at));
    let found = 0;
    for (const dir of ['relay', 'relay/judge']) for (const f of await fs.readdir(dir)) {
      if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue;
      for (const [, name] of (await fs.readFile(`${dir}/${f}`, 'utf8')).matchAll(/export (?:async )?function (clear\w+)\(([^)]*)/g)) {
        found++;
        // This one also draws a new salt; the reset takes forgetProbeResults.
        expect(list, `${f}: ${name}`).toContain(name === 'clearProbeResults' ? 'forgetProbeResults' : name);
      }
    }
    expect(found).toBeGreaterThan(17);
  });

  it('nobody becomes an operator of the testnet by an account on the other network', () => {
    performTestnetWipe(getGeneration() + 1, 'test');
    recordOperator('mainnet', 'm');
    expect(getOperators()).toEqual([]);
  });
});

describe('recordOperator', () => {
  beforeEach(() => { performTestnetWipe(getGeneration() + 1, 'test'); });

  it('elects the first OPERATOR_COUNT distinct accounts, in order, and no more', () => {
    for (let i = 0; i < OPERATOR_COUNT + 2; i++) { recordOperator('testnet', `acct-${i}`); recordOperator('testnet', `acct-${i}`); }
    expect(getOperators()).toEqual(Array.from({ length: OPERATOR_COUNT }, (_, i) => `acct-${i}`));
  });
});

describe('handleResetMessage — wipe ONLY on an operator-signed testnet reset', () => {
  const op = generateKeyPair();
  beforeEach(() => {
    performTestnetWipe(getGeneration() + 1, 'test');
    recordOperator('testnet', op.pub);
  });
  const reset = (signer: { priv: string }, operatorPub: string, generation: number, resetAt = 42) =>
    ({ operatorPub, generation, resetAt, signature: sign(`reset:${generation}:${resetAt}`, signer.priv) });

  it('wipes on a valid operator signature', () => {
    seedEverything();
    const g = getGeneration() + 1;
    handleResetMessage('testnet', reset(op, op.pub, g));
    expect(getGeneration()).toBe(g);
    expect(accountStore.size).toBe(0);
  });

  it('ignores a non-operator, a forged signature, a tampered generation, mainnet, and a missing resetAt', () => {
    seedEverything();
    const g0 = getGeneration();
    const stranger = generateKeyPair();
    handleResetMessage('testnet', reset(stranger, stranger.pub, g0 + 1));          // signs as itself
    handleResetMessage('testnet', reset(stranger, op.pub, g0 + 1));                // claims to be the operator
    handleResetMessage('testnet', { ...reset(op, op.pub, g0 + 1), generation: g0 + 9 }); // replayed with a new generation
    handleResetMessage('mainnet', reset(op, op.pub, g0 + 1));                      // reset is testnet-only
    handleResetMessage('testnet', { ...reset(op, op.pub, g0 + 1), resetAt: '42' });
    expect(getGeneration()).toBe(g0);
    expect(accountStore.size).toBe(1);
  });
});

describe('releaseStaleFaceUses — an abandoned attempt gives back its name, never its slot (F1, D0)', () => {
  beforeEach(() => { performTestnetWipe(getGeneration() + 1, 'test'); });

  it('after the TTL, gives back the name — but only a name THIS attempt still holds — and keeps every slot', () => {
    setFaceDB([
      { model: FACE_MODEL, descriptor: new Array(128).fill(0), count: 2, network: 'testnet', nid: 'n1' },
      { model: FACE_MODEL, descriptor: new Array(128).fill(0), count: 1, network: 'testnet', nid: 'n2' },
    ]);
    pendingFaceUses.set('testnet:acct-1', { nid: 'n1', username: 'alice', at: 0, network: 'testnet' });
    pendingFaceUses.set('testnet:acct-2', { nid: 'n2', username: 'bob', at: 0, network: 'testnet' });
    pendingFaceUses.set('testnet:acct-3', { nid: 'n2', username: '', at: FACE_USE_TTL_MS, network: 'testnet' }); // still fresh
    usernameRegistry.set('testnet:alice', { accountId: 'acct-1', nid: 'n1' });
    usernameRegistry.set('testnet:bob', { accountId: 'acct-other', nid: 'n2' });   // re-claimed by another account since

    releaseStaleFaceUses(FACE_USE_TTL_MS);

    expect([...pendingFaceUses.keys()]).toEqual(['testnet:acct-3']);
    expect(faceDB().map(e => e.count)).toEqual([2, 1]);
    expect(usernameRegistry.has('testnet:alice')).toBe(false);
    expect(usernameRegistry.get('testnet:bob')).toEqual({ accountId: 'acct-other', nid: 'n2' });
  });

  it('a testnet wipe leaves the humans of another network as they were', () => {
    const face = { model: FACE_MODEL, descriptor: new Array(128).fill(0), count: 1, nid: 'n1', bound: { k: 0 } };
    setFaceDB([{ ...face, network: 'testnet' }, { ...face, network: 'mainnet' }]);
    performTestnetWipe(getGeneration() + 1, 'test');
    expect(faceDB()).toHaveLength(1);
    expect(faceDB()[0]).toEqual({ ...face, network: 'mainnet' });
  });
});
