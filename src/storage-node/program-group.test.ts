import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { FakeS3 } from '../storage/fake-s3-server';
import { S3Backend } from '../storage/s3-backend';
import { TransferBudget, UNMETERED } from '../storage/transfer-budget';
import { publicKeyFromPrivate, type KeyPair } from '../engine/core/keys';
import { GROUP_FILE, GROUP_NOTE, keepSharedKey, type GroupRemote, type SharedKey } from './program-group';
import { accountFigures, MeasuredAccount, type Account } from './program-account';
import { formatStatus } from './program-status';

let root: string;
let fake: FakeS3 | undefined;
const kept: SharedKey[] = [];
beforeEach(async () => { root = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'program-group-')); });
afterEach(async () => {
  for (const k of kept.splice(0)) k.stop();
  await fake?.close(); fake = undefined;
  await fs.rm(root, { recursive: true, force: true });
});

const KEY = { accessKeyId: 'AKIDNEURONGROUP01', secretAccessKey: 'neuron/Group+Secret/0123456789/abcdefghij' };
const SCOPED = { accessKeyId: 'AKIDNEURONSCOPED1', secretAccessKey: 'neuron/Scoped+Secret/0123456789/abcdefgh' };
const ROOT_KEY = `.${GROUP_NOTE}`;

async function startFake(): Promise<FakeS3> {
  return (fake = await FakeS3.start({
    bucket: 'shared', region: 'us-east-1', keys: { [KEY.accessKeyId]: KEY.secretAccessKey, [SCOPED.accessKeyId]: SCOPED.secretAccessKey },
    scopes: { [SCOPED.accessKeyId]: 'limited/' },
  }));
}

const backend = (f: FakeS3, prefix: string, o: { key?: typeof KEY; budget?: TransferBudget; bucket?: string } = {}) =>
  new S3Backend({ endpoint: f.url, bucket: o.bucket ?? 'shared', region: 'us-east-1', prefix, ...(o.key ?? KEY), timeoutMs: 2_000 }, { budget: o.budget ?? UNMETERED });

interface Node { shared: SharedKey; used: Array<KeyPair | undefined>; logs: string[]; dir: string }

/** One node's shared key, started on `remote`; resolves once its first read has ended. */
async function node(f: FakeS3, name: string, remote: GroupRemote, where = { endpoint: f.url, bucket: 'shared' }): Promise<Node> {
  const dir = join(root, name);
  await fs.mkdir(dir, { recursive: true });
  const used: Array<KeyPair | undefined> = [], logs: string[] = [];
  const shared = keepSharedKey({ remote, where, dir, use: k => used.push(k), log: m => logs.push(m), everyMs: 3_600_000 });
  kept.push(shared);
  await shared.refresh();
  return { shared, used, logs, dir };
}

const savedPriv = async (dir: string) => (JSON.parse(await fs.readFile(join(dir, GROUP_FILE), 'utf8')) as { priv: string }).priv;
const objectKey = (f: FakeS3) => /key ([0-9a-f]{64})/.exec(f.objects.get(ROOT_KEY)?.toString() ?? '')?.[1];

describe('the account\'s shared key', () => {
  it('the first node creates it at the root, outside every prefix; a node on another prefix uses the same; each keeps it, 0600', async () => {
    const f = await startFake();
    const a = await node(f, 'a', backend(f, 'node-a'));
    const priv = objectKey(f)!;
    expect(priv).toMatch(/^[0-9a-f]{64}$/);
    expect(a.shared.key()).toEqual({ priv, pub: publicKeyFromPrivate(priv) });
    expect(a.used).toEqual([a.shared.key()]);
    const b = await node(f, 'b', backend(f, ''));
    expect(b.shared.key()?.priv).toBe(priv);
    expect(f.objects.size).toBe(1);
    expect(f.counts()).toMatchObject({ reads: 0, writes: 0 });   // upkeep, as the budget counts it: a node whose reads are used up still learns it
    expect(await savedPriv(a.dir)).toBe(priv);
    if (process.platform !== 'win32') expect(statSync(join(a.dir, GROUP_FILE)).mode & 0o777).toBe(0o600);
    expect(a.shared.figures()).toMatchObject({ known: true });
    expect(a.logs.at(-1)).toMatch(/shared key is known/);
    // Read again: nothing written, nothing said again.
    await a.shared.refresh();
    expect(f.log.filter(l => l.method === 'PUT')).toHaveLength(1);
    expect(a.used).toHaveLength(1);
    expect(a.logs).toHaveLength(1);
  });

  it('two buckets of one account: copying the object is all it takes, with no setting', async () => {
    const f = await startFake();
    const a = await node(f, 'a', backend(f, 'node-a'));
    const other = await FakeS3.start({ bucket: 'second', region: 'us-east-1', keys: { [KEY.accessKeyId]: KEY.secretAccessKey } });
    try {
      other.objects.set(ROOT_KEY, f.objects.get(ROOT_KEY)!);
      const b = await node(other, 'b', backend(other, 'node-b', { bucket: 'second' }), { endpoint: other.url, bucket: 'second' });
      expect(b.shared.key()).toEqual(a.shared.key());
    } finally { await other.close(); }
  });

  it('two first starts at once on a store that honours the condition: one key, at once', async () => {
    const f = await startFake();
    // Both have read "none" before either writes.
    let release = () => {};
    const both = new Promise<void>(ok => { let n = 0; release = () => { if (++n === 2) ok(); }; });
    const gated = (be: S3Backend): GroupRemote => ({
      readNote: async (n, r) => { const t = await be.readNote(n, r); if (t === undefined) { release(); await both; } return t; },
      writeNote: (n, t, c, r) => be.writeNote(n, t, c, r),
    });
    const [a, b] = await Promise.all([node(f, 'a', gated(backend(f, 'a'))), node(f, 'b', gated(backend(f, 'b')))]);
    expect(f.log.filter(l => l.method === 'PUT').map(l => l.status).sort()).toEqual([200, 412]);
    expect(a.shared.key()).toEqual(b.shared.key());
    expect(a.shared.key()?.priv).toBe(objectKey(f));
  });

  it('two first starts at once on a store that ignores it, or refuses it (501): they may differ, and the next read joins them', async () => {
    for (const refuses of [false, true]) {
      const f = await startFake();
      const first = backend(f, 'a'), second = backend(f, 'b');
      let puts = 0;
      // A store that refuses the condition answers 501 to each conditional write: here every other one, the program's first try.
      if (refuses) f.onRequest = (r) => { if (r.method === 'PUT' && r.key === ROOT_KEY) f.faults = ++puts % 2 ? [{ fault: { kind: 'status', status: 501 }, times: 1 }] : []; };
      // b's write lands after a has read its own back: each then names its own key. A store that ignores the condition
      // is one whose writes carry none.
      let aDone = () => {};
      const aRead = new Promise<void>(ok => { aDone = ok; });
      const remoteA: GroupRemote = {
        readNote: async (n, r) => { const t = await first.readNote(n, r); if (t !== undefined) aDone(); return t; },
        writeNote: (n, t, c, r) => first.writeNote(n, t, refuses && c, r),
      };
      const remoteB: GroupRemote = {
        readNote: (n, r) => second.readNote(n, r),
        writeNote: async (n, t, c, r) => { await aRead; return second.writeNote(n, t, refuses && c, r); },
      };
      const [a, b] = await Promise.all([node(f, `a${refuses}`, remoteA), node(f, `b${refuses}`, remoteB)]);
      expect(f.log.filter(l => l.method === 'PUT').map(l => l.status)).toEqual(refuses ? [501, 200, 501, 200] : [200, 200]);
      expect(a.shared.key()).not.toEqual(b.shared.key());
      expect(b.shared.key()?.priv).toBe(objectKey(f));
      await a.shared.refresh();
      expect(a.shared.key()).toEqual(b.shared.key());
      expect(a.used.map(k => k?.pub)).toEqual([expect.any(String), b.shared.key()!.pub]);
      await f.close(); fake = undefined;
    }
  });

  it('two first starts at once on AWS: the loser\'s 409 reads back the winner\'s key at once', async () => {
    const f = await startFake();
    const winner = `neuron storage group\nkey ${'cd'.repeat(32)}\n`;
    // The other node's write lands while this one's is in flight; AWS then answers 409 ConditionalRequestConflict.
    f.onRequest = (r) => {
      if (r.method !== 'PUT' || r.key !== ROOT_KEY) return;
      f.objects.set(ROOT_KEY, Buffer.from(winner));
      f.faults = [{ fault: { kind: 'status', status: 409, code: 'ConditionalRequestConflict' }, times: 1 }];
    };
    const a = await node(f, 'a', backend(f, 'a'));
    expect(f.log.filter(l => l.method === 'PUT').map(l => l.status)).toEqual([409]);
    expect(a.shared.key()?.priv).toBe('cd'.repeat(32));
    expect(a.shared.figures().problem).toBeUndefined();
  });

  it('AWS answers a missing object with 403 to a key that may not list the bucket: it is created all the same, under the condition', async () => {
    const f = await startFake();
    // GET of a missing key without s3:ListBucket: 403 AccessDenied, not 404.
    f.faults = [{ fault: { kind: 'status', status: 403, code: 'AccessDenied' }, match: r => r.method === 'GET' && r.key === ROOT_KEY && !f.objects.has(ROOT_KEY) }];
    const a = await node(f, 'a', backend(f, 'a'));
    expect(a.shared.key()?.priv).toBe(objectKey(f));
    expect(a.shared.figures()).toMatchObject({ known: true });
    const b = await node(f, 'b', backend(f, 'b'));
    expect(b.shared.key()).toEqual(a.shared.key());
    expect(f.log.filter(l => l.method === 'PUT').map(l => l.status)).toEqual([200]);
    // Once a key was read, a 403 is never taken for "missing": nothing written, the key kept.
    f.objects.delete(ROOT_KEY);
    await a.shared.refresh();
    expect(f.log.filter(l => l.method === 'PUT')).toHaveLength(1);
    expect(a.shared.key()).toEqual(b.shared.key());
    // An object there that this key may not read is never overwritten: the conditional write finds it, no key is named.
    const other = `neuron storage group\nkey ${'ef'.repeat(32)}\n`;
    f.objects.set(ROOT_KEY, Buffer.from(other));
    f.faults = [{ fault: { kind: 'status', status: 403, code: 'AccessDenied' }, match: r => r.method === 'GET' && r.key === ROOT_KEY }];
    const c = await node(f, 'c', backend(f, 'c'));
    expect(c.shared.key()).toBeUndefined();
    expect(c.shared.figures().problem).toMatch(/refused .*status 403/);
    expect(f.objects.get(ROOT_KEY)!.toString()).toBe(other);
  });

  it('a key replaced at the root is taken at the next read, and the old one named no more', async () => {
    const f = await startFake();
    const a = await node(f, 'a', backend(f, 'a'));
    const old = a.shared.key()!;
    const next = 'ab'.repeat(32);
    f.objects.set(ROOT_KEY, Buffer.from(`neuron storage group\nkey ${next}\n`));
    await a.shared.refresh();
    expect(a.shared.key()?.priv).toBe(next);
    expect(a.used.map(k => k?.priv)).toEqual([old.priv, next]);
    expect(await savedPriv(a.dir)).toBe(next);
  });
});

describe('a declaration never stops the node: what keeps the last key, and what drops it', () => {
  it('on a store that ignores the condition, a key that may write at the root and not read replaces the others\' key once a run at most', async () => {
    const f = await startFake();
    const a = await node(f, 'a', backend(f, 'node-a'));
    const be = backend(f, 'node-b');
    // The condition is dropped on the way, and every read at the root is refused.
    const writeOnly: GroupRemote = {
      readNote: async (n, r) => { f.faults = [{ fault: { kind: 'status', status: 403, code: 'AccessDenied' }, times: 1 }]; return be.readNote(n, r); },
      writeNote: (n, t, _c, r) => be.writeNote(n, t, false, r),
    };
    const b = await node(f, 'b', writeOnly);
    const puts = () => f.log.filter(l => l.method === 'PUT').length;
    expect(puts()).toBe(2);
    await b.shared.refresh(); await b.shared.refresh();
    expect(puts()).toBe(2);
    expect(b.shared.figures().known).toBe(false);
    f.faults = [];
    await a.shared.refresh();
    expect(a.shared.key()?.priv).toBe(objectKey(f));
  });

  it('stopped while a read is under way: that read names and saves nothing', async () => {
    const f = await startFake();
    const be = backend(f, 'node-a');
    let go = () => {};
    const held = new Promise<void>(ok => { go = ok; });
    const dir = join(root, 'a');
    await fs.mkdir(dir);
    const used: unknown[] = [], logs: string[] = [];
    const shared = keepSharedKey({
      remote: { readNote: async (n, r) => { await held; return be.readNote(n, r); }, writeNote: (n, t, c, r) => be.writeNote(n, t, c, r) },
      where: { endpoint: f.url, bucket: 'shared' }, dir, use: k => used.push(k), log: m => logs.push(m),
    });
    const reading = shared.refresh();
    shared.stop();
    go();
    await reading;
    expect([used, logs, await fs.readdir(dir)]).toEqual([[], [], []]);
  });

  it('a key limited to its own prefix (403 at the root): no key, said in the log and status; its blocks are served all the same', async () => {
    const f = await startFake();
    const be = backend(f, 'limited', { key: SCOPED });
    const a = await node(f, 'a', be);
    expect(f.objects.has(ROOT_KEY)).toBe(false);
    expect(a.shared.key()).toBeUndefined();
    expect(a.used).toEqual([]);
    expect(a.shared.figures()).toMatchObject({ known: false, readAt: 'not known', problem: expect.stringMatching(/refused .* \(status 403\)/) });
    expect(a.logs.at(-1)).toMatch(/give this node's key read and write on it .*: naming no shared key/);
    await be.put('ab12', new Uint8Array([1]));
    expect(await be.list()).toEqual(['ab12']);
  });

  it('every failure keeps the key it read last, and says so: refused, no answer, an error, a used-up budget, an object holding no key', async () => {
    const f = await startFake();
    const budget = await TransferBudget.open(join(root, 'budget.json'), { period: 'day', downloadBytes: 'unlimited', reads: 'unlimited', writes: 'unlimited' });
    const a = await node(f, 'a', backend(f, 'a', { budget }));
    const known = a.shared.key()!;
    const failures: Array<[string, () => void, RegExp]> = [
      ['refused', () => { f.faults = [{ fault: { kind: 'status', status: 403, code: 'AccessDenied' } }]; }, /refused .*status 403/],
      ['no answer', () => { f.faults = [{ fault: { kind: 'reset' } }]; }, /could not be asked .*got no answer/],
      ['an error', () => { f.faults = [{ fault: { kind: 'status', status: 500 } }]; }, /could not be asked .*returned 500/],
      ['no key there', () => { f.faults = []; f.objects.set(ROOT_KEY, Buffer.from('something else')); }, /holds no key this program wrote/],
    ];
    for (const [what, fail, said] of failures) {
      fail();
      await a.shared.refresh();
      expect(a.shared.key(), what).toEqual(known);
      expect(a.shared.figures().problem, what).toMatch(said);
      expect(a.logs.at(-1), what).toMatch(/naming the shared key it read last$/);
    }
    expect(f.objects.get(ROOT_KEY)?.toString()).toBe('something else');   // never overwritten
    f.objects.delete(ROOT_KEY);
    await budget.close();
    const spent = await TransferBudget.open(join(root, 'spent.json'), { period: 'day', downloadBytes: 'unlimited', reads: 'unlimited', writes: 0 });
    const b = keepSharedKey({ remote: backend(f, 'a', { budget: spent }), where: { endpoint: f.url, bucket: 'shared' }, dir: a.dir, use: () => {}, log: () => {} });
    kept.push(b);
    await b.refresh();
    expect(b.key()).toEqual(known);                 // from the saved file, with nothing sent
    expect(b.figures().problem).toMatch(/limit/);
    expect(f.objects.has(ROOT_KEY)).toBe(false);
    expect(a.used).toHaveLength(1);
    await spent.close();
  });

  it('a restart names the saved key before the account answers; settings naming another account drop it', async () => {
    const f = await startFake();
    const a = await node(f, 'a', backend(f, 'a'));
    const known = a.shared.key()!;
    a.shared.stop();
    f.faults = [{ fault: { kind: 'reset' } }];
    const used: Array<KeyPair | undefined> = [];
    const again = keepSharedKey({ remote: backend(f, 'a'), where: { endpoint: f.url, bucket: 'shared' }, dir: a.dir, use: k => used.push(k), log: () => {} });
    kept.push(again);
    expect(used).toEqual([known]);                  // at once
    await again.refresh();
    expect(again.key()).toEqual(known);
    const logs: string[] = [];
    const moved = keepSharedKey({ remote: backend(f, 'a'), where: { endpoint: f.url, bucket: 'another' }, dir: a.dir, use: k => used.push(k), log: m => logs.push(m) });
    kept.push(moved);
    await moved.refresh();
    expect(moved.key()).toBeUndefined();
    expect(used).toHaveLength(1);
    expect(logs[0]).toMatch(/another account's: dropped/);
    writeFileSync(join(a.dir, GROUP_FILE), '{"priv": 1');
    const damaged = keepSharedKey({ remote: backend(f, 'a'), where: { endpoint: f.url, bucket: 'shared' }, dir: a.dir, use: () => {}, log: m => logs.push(m) });
    kept.push(damaged);
    await damaged.refresh();
    expect(damaged.key()).toBeUndefined();
    expect(logs.at(-1)).toMatch(/naming no shared key/);
  });

  it('reads again on its own, every quarter lease by default', async () => {
    const f = await startFake();
    await fs.mkdir(join(root, 'a'));
    const s = keepSharedKey({ remote: backend(f, 'a'), where: { endpoint: f.url, bucket: 'shared' }, dir: join(root, 'a'), use: () => {}, log: () => {}, everyMs: 50 });
    kept.push(s);
    await vi.waitFor(() => expect(f.log.filter(l => l.method === 'GET' && l.key === ROOT_KEY).length).toBeGreaterThan(3), { timeout: 10_000 });
  });
});

describe('the private key stays inside', () => {
  it('never reaches a log line, the status or an error, whatever the account answers; and the search can find it', async () => {
    const f = await startFake();
    const be = backend(f, 'a');
    const account: Account = { where: { endpoint: f.url, bucket: 'shared', prefix: 'a' }, remote: new MeasuredAccount(be), budget: await TransferBudget.open(join(root, 'b.json'), { period: 'day', downloadBytes: 'unlimited', reads: 'unlimited', writes: 'unlimited' }), close: async () => {} };
    const a = await node(f, 'a', be);
    const priv = a.shared.key()!.priv;
    const texts: string[] = [];
    const status = () => {
      const figures = accountFigures(account, undefined, a.shared.figures());
      texts.push(JSON.stringify(figures), formatStatus({
        running: true, joined: false, registered: false, waitingForRelays: null, resetTo: null, offeredGB: 1, blocksHeld: 0, bytesHeld: 0,
        diskFree: 0, bytesServedSinceStart: 0, relays: { connected: 0, given: 1 }, lastSettlement: 'none yet', lastForwarded: 'none yet', reachableFromOutside: 'not known',
        peerId: 'p', paused: { paused: false, reasons: [] }, account: figures,
      }));
    };
    status();
    for (const fault of [{ kind: 'reset' }, { kind: 'status', status: 403, code: 'AccessDenied' }, { kind: 'status', status: 500 }] as const) {
      f.faults = [{ fault }];
      await a.shared.refresh();
      status();
    }
    f.faults = [];
    f.objects.set(ROOT_KEY, Buffer.from(`neuron storage group\nkey ${priv}x\n`));   // a damaged copy of it, quoted nowhere either
    await a.shared.refresh();
    status();
    const everything = [...a.logs, ...texts, inspect(a.shared, { depth: 10, showHidden: true }), JSON.stringify(a.shared.figures())].join('\n');
    expect(texts.join('\n')).toMatch(/shared-account key:\s+known/);
    // The search can match: the bucket's object and the saved file hold it.
    expect(f.objects.get(ROOT_KEY)!.toString().includes(priv)).toBe(true);
    expect((await fs.readFile(join(a.dir, GROUP_FILE), 'utf8')).includes(priv)).toBe(true);
    expect(`${everything}\n${await fs.readFile(join(a.dir, GROUP_FILE), 'utf8')}`.includes(priv)).toBe(true);
    expect(everything.includes(priv)).toBe(false);
    expect(everything.includes(priv.slice(0, 16))).toBe(false);
    await account.budget.close();
  });
});
