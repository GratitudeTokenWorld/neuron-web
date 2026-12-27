import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPair } from '../engine/core/keys';
import { testIdentity } from '../engine/core/test-identity';
import { testLedger } from '../ledger/test-ledger';
import { decodeBlock, encodeBlock, type Block } from '../engine/core/block';
import { FileRecords } from './file-records';
import { frameBatch } from './journal';
import { openDataDir } from './data-dir';

// Hundreds of durable writes: about 5 ms each on a Linux disk.
vi.setConfig({ testTimeout: 60_000 });

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(join(tmpdir(), 'neuron-records-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

/** alice opens and pays bob; bob receives the first payment. */
async function world() {
  const l = testLedger();
  const alice = generateKeyPair(), bob = generateKeyPair();
  await l.openAccount(alice.pub, alice, testIdentity(alice.pub, `nid-a-${alice.pub.slice(0, 8)}#0`));
  await l.openAccount(bob.pub, bob, testIdentity(bob.pub, `nid-b-${bob.pub.slice(0, 8)}#0`));
  l.registerAccount({ username: 'bob', pub: bob.pub });
  const pay1 = (await l.createSend(alice.pub, bob.pub, 5, alice)).block!;
  const pay2 = (await l.createSend(alice.pub, bob.pub, 3, alice)).block!;
  const recv = (await l.createReceive(bob.pub, pay1.hash, bob)).block!;
  return { alice, bob, pay1, pay2, recv, blocks: [...l.getAccountChain(alice.pub), ...l.getAccountChain(bob.pub)] };
}

async function opened(): Promise<FileRecords> { const r = new FileRecords(dir, 'testnet'); await r.open(); return r; }
const reopen = async (r: FileRecords) => { r.close(); return opened(); };
const enc = (blocks: Block[]) => blocks.map(b => Buffer.from(encodeBlock(b)).toString('hex'));

describe('FileRecords: what the browser store does, in files', () => {
  it('engine blocks come back sorted, with their version watermark, first sight and claim kept across re-saves (S42)', async () => {
    const w = await world();
    let r = await opened();
    for (const b of [...w.blocks].reverse()) await r.saveEngineBlock(b, 1000);
    expect(r.getEngineBlockVersionCounter()).toBe(w.blocks.length);
    await r.markEngineClaimShown(w.recv.hash);
    await r.saveEngineBlock(w.recv, 9999);   // a re-save must not make an old claim look fresh
    r = await reopen(r);
    const all = await r.loadAllEngineBlocks();
    const expected = [...w.blocks].sort((a, b) => a.accountId === b.accountId ? a.index - b.index : (a.accountId < b.accountId ? -1 : 1));
    expect(enc(all)).toEqual(enc(expected));
    expect(r.getEngineBlockVersionCounter()).toBe(w.blocks.length + 1);
    expect((await r.loadEngineBlockMeta()).get(w.recv.hash)).toEqual({ seenAt: 1000, claimShown: true });
    expect((await r.loadEngineBlocksSince(w.blocks.length)).map(b => b.hash)).toEqual([w.recv.hash]);
    expect((await r.engineBlockBytesAfter(w.alice.pub, 0)).map(b => decodeBlock(b).hash)).toEqual([w.pay1.hash, w.pay2.hash]);
    r.close();
  });

  it('accounts: generation filter, own-version stamps, no face descriptor; a reset keeps only the known relays', async () => {
    const w = await world();
    let r = await opened();
    await r.putAccount({ pub: 'old', username: 'o', _gen: 1 });
    await r.putAccount({ pub: 'cur', username: 'c', faceDescriptor: [1, 2] });
    const own = r.putOwnAccount({ pub: 'me', username: 'm' }, 2);
    expect(own).toMatchObject({ _gen: 2, _version: 1 });
    await r.putKnownRelay({ addr: '/dns4/a/tcp/1/ws/p2p/x', peerId: 'x', lastSeen: 1, failCount: 0, announcerPub: '' });
    await r.saveChainStart({ pub: 'p', seenAt: 1, genesis: new Uint8Array([1]), checkpoint: new Uint8Array([2]), parent: new Uint8Array(), state: 's', refs: [new Uint8Array([3, 4])], earlier: [] });
    await r.saveEngineBlock(w.blocks[0]!);
    r = await reopen(r);
    expect([...(await r.loadAccounts(2)).keys()].sort()).toEqual(['cur', 'me']);
    expect((await r.loadAccounts(2)).get('cur')).not.toHaveProperty('faceDescriptor');
    expect([...(await r.loadChangedAccounts(0, 2)).keys()]).toEqual(['me']);
    expect(r.getAccountVersionCounter()).toBe(1);
    const [start] = await r.loadChainStarts();
    expect(start!.refs[0]).toEqual(new Uint8Array([3, 4]));
    expect(start!.genesis).toBeInstanceOf(Uint8Array);
    await r.clearForReset();
    r = await reopen(r);
    expect(await r.loadAllEngineBlocks()).toEqual([]);
    expect(await r.loadChainStarts()).toEqual([]);
    expect((await r.loadAccounts(0)).size).toBe(0);
    expect(r.getEngineBlockVersionCounter()).toBe(0);
    expect((await r.loadKnownRelays()).map(k => k.addr)).toEqual(['/dns4/a/tcp/1/ws/p2p/x']);
    r.close();
  });

  it('a saved block is served to peers once durable, without a restart; a reset empties what is served and the version', async () => {
    const w = await world();
    const r = await opened();
    const saving = r.saveEngineBlock(w.pay1);
    expect(await r.engineBlockBytesAfter(w.alice.pub, 0)).toEqual([]);
    await saving;
    expect((await r.engineBlockBytesAfter(w.alice.pub, 0)).map(b => decodeBlock(b).hash)).toEqual([w.pay1.hash]);
    expect(r.getEngineBlockVersionCounter()).toBe(1);
    await r.clearForReset();
    expect(await r.engineBlockBytesAfter(w.alice.pub, 0)).toEqual([]);
    expect((r as unknown as { byAccount: Map<string, unknown> }).byAccount.size).toBe(0);
    expect(r.getEngineBlockVersionCounter()).toBe(0);
    r.close();
  });

  it('records go in and out as copies: a change that is not saved is not kept', async () => {
    let r = await opened();
    const cid = { cid: 'c', ownerPub: 'o', additionalCids: [] as string[], confirmedProviders: ['p'], lastDistributed: 0 };
    await r.saveTrackedCid(cid);
    cid.confirmedProviders.push('in');
    (await r.loadTrackedCids())[0]!.confirmedProviders.push('out');
    await r.putAccount({ pub: 'a', username: 'a', n: 1 });
    (await r.getAccount('a'))!.n = 2;
    (await r.loadAccounts(0)).get('a')!.n = 3;
    await r.putKeyBlob({ pub: 'a', username: 'a', n: 1 });
    (await r.loadKeyBlob('a'))!.n = 2;
    (await r.newestKeyBlobByUsername('a'))!.n = 3;
    (r as unknown as { j: { compact(): void } }).j.compact();   // a snapshot writes what memory holds
    r = await reopen(r);
    expect((await r.loadTrackedCids())[0]!.confirmedProviders).toEqual(['p']);
    expect((await r.getAccount('a'))!.n).toBe(1);
    expect((await r.loadKeyBlob('a'))!.n).toBe(1);
    r.close();
  });

  it('loadAccount drops an earlier generation; the newest key blob of a name wins', async () => {
    const r = await opened();
    await r.putAccount({ pub: 'old', username: 'o', _gen: 1 });
    await r.putAccount({ pub: 'cur', username: 'c', _gen: 2 });
    expect(await r.loadAccount('old', 2)).toBeNull();
    expect(await r.loadAccount('cur', 2)).toMatchObject({ pub: 'cur' });
    await r.putKeyBlob({ pub: 'k1', username: 'n', createdAt: 5 });
    await r.putKeyBlob({ pub: 'k2', username: 'n', createdAt: 1, updatedAt: 9 });
    await r.putKeyBlob({ pub: 'k3', username: 'n', createdAt: 7 });
    expect((await r.newestKeyBlobByUsername('n'))?.pub).toBe('k2');
    r.close();
  });

  it('the generation lives in the records file, apart from the tables a reset wipes', async () => {
    let r = await opened();
    r.setMeta('neuronchain_generation_testnet', '9');
    await r.clearForReset();
    r.close();
    r = new FileRecords(dir, 'testnet');
    expect(r.getMeta('neuronchain_generation_testnet')).toBe('9');
    r.close();
  });

  it.each([
    ['a row under another key', (row: Record<string, unknown>) => ({ ...row, hash: 'f'.repeat(64) })],
    ['a row naming another account', (row: Record<string, unknown>) => ({ ...row, accountId: 'someone' })],
    ['a row at another index', (row: Record<string, unknown>) => ({ ...row, index: 7 })],
    ['a row with a seenAt that is not a number', (row: Record<string, unknown>) => ({ ...row, seenAt: '1' })],
    ['a row with claimShown not true', (row: Record<string, unknown>) => ({ ...row, claimShown: 1 })],
  ])('%s stops the open', async (_name, change) => {
    const w = await world();
    const r = await opened();
    await r.saveEngineBlock(w.recv);
    r.close();
    const log = join(dir, 'records-testnet.log');
    const [head, rowLine] = (await fs.readFile(log, 'utf8')).split('\n');
    const row = JSON.parse(rowLine!);
    row[3] = change(row[3]);
    await fs.writeFile(log, Buffer.concat([Buffer.from(`${head}\n`), frameBatch(`${JSON.stringify(row)}\n`)]));
    await expect(opened()).rejects.toThrow(/unreadable.*line 2/);
  });

  it('a record whose key field is not its key stops the open', async () => {
    const r = await opened();
    await r.saveTrackedCid({ cid: 'c1', ownerPub: 'o', additionalCids: [], confirmedProviders: [], lastDistributed: 0 });
    r.close();
    const log = join(dir, 'records-testnet.log');
    const [head, rowLine] = (await fs.readFile(log, 'utf8')).split('\n');
    await fs.writeFile(log, Buffer.concat([Buffer.from(`${head}\n`), frameBatch(`${rowLine!.replace('"cid":"c1"', '"cid":"c2"')}\n`)]));
    await expect(opened()).rejects.toThrow(/unreadable.*line 2/);
  });

  it('a block whose bytes were changed on the disk stops the open, and the file is left as it was', async () => {
    const w = await world();
    const r = await opened();
    for (const b of w.blocks) await r.saveEngineBlock(b);
    r.close();
    const log = join(dir, 'records-testnet.log');
    const text = await fs.readFile(log, 'utf8');
    const lines = text.split('\n');
    // One row's block with its balance changed: valid JSON, a block that decodes, not the block hashed, and a commit
    // line made to match, as a deliberate edit would.
    const row = JSON.parse(lines[1]!);
    const block = decodeBlock(new Uint8Array(Buffer.from(row[3].block.$b, 'base64')));
    row[3].block.$b = Buffer.from(encodeBlock({ ...block, balance: block.balance + 1n })).toString('base64');
    const rest = lines.slice(3).join('\n');
    await fs.writeFile(log, Buffer.concat([Buffer.from(`${lines[0]}\n`), frameBatch(`${JSON.stringify(row)}\n`), Buffer.from(rest)]));
    const before = await fs.readFile(log);
    await expect(opened()).rejects.toThrow(/unreadable.*line 2/);
    expect(await fs.readFile(log)).toEqual(before);
  });
});

const child = fileURLToPath(new URL('./records-kill-child.ts', import.meta.url));

/** Starts the child, waits for `blocks` acknowledged saves, kills it a random moment later; resolves with what it acknowledged. */
async function runAndKill(where: string, blocks: number): Promise<string[]> {
  const p = spawn(process.execPath, ['--import', 'tsx', child, where], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  p.stderr.on('data', (d: Buffer) => { err += d; });
  await new Promise<void>((go, fail) => {
    p.stdout.on('data', (d: Buffer) => { out += d; if (out.split('\n').length > blocks) go(); });
    p.on('exit', (code) => fail(new Error(`child ended (${code}): ${err}`)));
  });
  await new Promise(go => setTimeout(go, Math.random() * 30));
  p.removeAllListeners('exit');
  const gone = new Promise(go => p.on('exit', go));
  p.kill('SIGKILL');
  await gone;
  return out.split('\n').filter(l => /^[0-9a-f]{64}$/.test(l));
}

describe('FileRecords: killed during writes', () => {
  it('every restart holds each acknowledged block, as one unbroken chain per account', async () => {
    const where = join(dir, 'node'), acked: string[] = [];
    for (let round = 0; round < 3; round++) {
      // Same directory each round: each run starts over what the last kill left.
      const now = await runAndKill(where, 40 + Math.floor(Math.random() * 200));
      acked.push(...now);
      const dd = await openDataDir(where);
      try {
        const r = dd.records('testnet');
        await r.open();
        const all = await r.loadAllEngineBlocks();
        const held = new Set(all.map(b => b.hash));
        const sent = Number(dd.kv.get('sent'));
        const why = `round ${round}: acked ${acked.length} (this run ${now.length}), held ${all.length}, kv sent ${sent}`;
        for (const h of acked) expect(held.has(h), `${why}, missing ${h}`).toBe(true);
        const byAccount = new Map<string, Block[]>();
        for (const b of all) byAccount.set(b.accountId, [...byAccount.get(b.accountId) ?? [], b]);
        for (const chain of byAccount.values()) {
          chain.forEach((b, i) => { expect(b.index, why).toBe(i); if (i) expect(b.previousHash, why).toBe(chain[i - 1]!.hash); });
        }
        // This run's payer (its first block printed): each send counted in kv was saved first, and at most the
        // save in flight beyond it. Printing can lag (a pipe), so the printed count is only a lower bound.
        const payer = all.find(b => b.hash === now[0])!.accountId;
        const sends = byAccount.get(payer)!.length - 1;
        expect(sent, why).toBeGreaterThanOrEqual(now.length - 2);
        expect(sends - sent, why).toBeGreaterThanOrEqual(0);
        expect(sends - sent, why).toBeLessThanOrEqual(1);
        expect(r.getEngineBlockVersionCounter(), why).toBeGreaterThanOrEqual(all.length);
      } finally { await dd.close(); }
    }
  }, 180_000);
});
