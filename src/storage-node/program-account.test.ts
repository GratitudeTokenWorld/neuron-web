import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, promises as fs, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { FakeS3 } from '../storage/fake-s3-server';
import { RemoteError } from '../storage/s3-backend';
import { TierUnavailableError } from '../storage/tiered-backend';
import { BudgetExceededError, type BudgetLimits } from '../storage/transfer-budget';
import {
  BUDGET_FILE, OWNER_NOTE, accountFigures, accountStartError, claimAccount, formatPause, openAccount, pauseOf, type Account, type AccountOptions,
} from './program-account';
import { ConfigError, type S3Settings } from './program-config';
import { formatStatus } from './program-status';

let root: string;
let fake: FakeS3 | undefined;
const opened: Account[] = [];
beforeEach(async () => { root = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'program-account-')); });
afterEach(async () => {
  for (const a of opened.splice(0)) await a.close().catch(() => {});
  await fake?.close(); fake = undefined;
  await fs.rm(root, { recursive: true, force: true });
});

const KEY = { accessKeyId: 'AKIDNEURONTESTKEY01', secretAccessKey: 'neuron/Test+Secret/0123456789/abcdefghij' };
const UNLIMITED: BudgetLimits = { period: 'month', downloadBytes: 'unlimited', reads: 'unlimited', writes: 'unlimited' };
const NODE_A = 'a'.repeat(32), NODE_B = 'b'.repeat(32);

function keyFile(name = 'key.json', content: string = JSON.stringify(KEY)): string {
  const p = join(root, name);
  writeFileSync(p, content);
  if (process.platform !== 'win32') chmodSync(p, 0o600);
  return p;
}

async function startFake(): Promise<FakeS3> {
  return (fake = await FakeS3.start({ bucket: 'neuron-test', region: 'us-east-1', keys: { [KEY.accessKeyId]: KEY.secretAccessKey } }));
}

function options(f: FakeS3, over: Partial<Omit<AccountOptions, 's3'>> & { s3?: Partial<S3Settings> } = {}): AccountOptions {
  const { s3, ...rest } = over;
  return {
    s3: { endpoint: f.url, bucket: 'neuron-test', region: 'us-east-1', prefix: 'node-1', pathStyle: true, credentialsFile: keyFile(), ...s3 },
    budget: UNLIMITED, env: {}, ...rest,
  };
}

async function open(o: AccountOptions, dir = join(root, 'index')): Promise<Account> {
  await fs.mkdir(dir, { recursive: true });
  const a = await openAccount(o, dir);
  opened.push(a);
  return a;
}

const refusal = async (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);

describe('the account\'s key', () => {
  it('comes from s3.credentialsFile, or from systemd\'s credentials directory, and from nowhere else', async () => {
    const f = await startFake();
    await claimAccount(await open(options(f)), NODE_A, true);
    const dir = join(root, 'creds');
    await fs.mkdir(dir);
    keyFile(join('creds', 's3'));
    const viaSystemd = await open(options(f, { s3: { credentialsFile: undefined }, env: { CREDENTIALS_DIRECTORY: dir } }), join(root, 'index2'));
    await claimAccount(viaSystemd, NODE_A, false);
    const none = await refusal(open(options(f, { s3: { credentialsFile: undefined } }), join(root, 'index3')));
    expect(none).toBeInstanceOf(ConfigError);
    expect((none as Error).message).toMatch(/no key for the account: name its file in s3.credentialsFile, or give it with LoadCredential=s3/);
  });

  it.skipIf(process.platform === 'win32')('systemd\'s own copy may show the group\'s bits (its access list\'s mask), never the others\'; a named file neither', async () => {
    const f = await startFake();
    const dir = join(root, 'creds');
    await fs.mkdir(dir);
    const file = keyFile(join('creds', 's3'));
    const env = { CREDENTIALS_DIRECTORY: dir };
    chmodSync(file, 0o440);
    await open(options(f, { s3: { credentialsFile: undefined }, env }));
    expect(await refusal(open(options(f, { s3: { credentialsFile: file } }), join(root, 'i2')))).toBeInstanceOf(ConfigError);
    chmodSync(file, 0o444);
    expect(await refusal(open(options(f, { s3: { credentialsFile: undefined }, env }), join(root, 'i3')))).toBeInstanceOf(ConfigError);
  });

  it('in the environment, where any user can read it from the unit, it stops the start even beside a good key file, naming the variable only', async () => {
    const f = await startFake();
    for (const env of [{ AWS_SECRET_ACCESS_KEY: KEY.secretAccessKey }, { S3_ACCESS_KEY_ID: KEY.accessKeyId }]) {
      const e = await refusal(open(options(f, { env }), join(root, 'index-env')));
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toMatch(new RegExp(`the account's key is in the environment \\(${Object.keys(env)[0]}\\)`));
      expect(`${inspect(e, { showHidden: true })}`).not.toContain(Object.values(env)[0]!);
    }
    expect(f.log).toHaveLength(0);   // refused before anything was sent
  });

  it('a key file other users may read is refused (Linux modes)', async () => {
    const f = await startFake();
    const p = keyFile('modes.json');
    if (process.platform !== 'win32') {
      chmodSync(p, 0o640);
      const e = await refusal(open(options(f, { s3: { credentialsFile: p } })));
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toMatch(/may be read by other users \(mode 640\): chmod 600 it/);
      chmodSync(p, 0o600);
      await open(options(f, { s3: { credentialsFile: p } }), join(root, 'i2'));
    } else {
      // Windows has no such modes: its files read as 666, which the rule refuses when told it runs on Linux.
      const e = await refusal(open(options(f, { s3: { credentialsFile: p }, platform: 'linux' })));
      expect((e as Error).message).toMatch(/may be read by other users \(mode 666\)/);
    }
  });

  it('a key file that is not exactly the two fields is refused without quoting it', async () => {
    const f = await startFake();
    for (const content of [`{"accessKeyId": "${KEY.accessKeyId}", "secretAccessKey": "${KEY.secretAccessKey}"`,
      JSON.stringify({ ...KEY, region: 'x' }), JSON.stringify({ accessKeyId: KEY.accessKeyId, secretAccessKey: `${KEY.secretAccessKey} space` }), KEY.secretAccessKey]) {
      const e = await refusal(open(options(f, { s3: { credentialsFile: keyFile('bad.json', content) } })));
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toMatch(/must be \{"accessKeyId": "…", "secretAccessKey": "…"\} and nothing else/);
      for (const s of [KEY.secretAccessKey, KEY.accessKeyId]) expect(`${inspect(e, { showHidden: true })}${JSON.stringify(e)}`).not.toContain(s);
    }
    expect(await refusal(open(options(f, { s3: { credentialsFile: join(root, 'missing.json') } })))).toMatchObject({ message: expect.stringMatching(/cannot be read \(ENOENT\)/) });
    // Short enough that a parser's own message would quote it whole.
    const short = await refusal(open(options(f, { s3: { credentialsFile: keyFile('short.json', 'hunter2') } })));
    expect(`${inspect(short, { showHidden: true })}`).not.toContain('hunter2');
  });

  it('a download limit below one block, and a count that cannot be read, are settings to fix', async () => {
    const f = await startFake();
    const small = await refusal(open(options(f, { budget: { ...UNLIMITED, downloadBytes: 1_000_000 } })));
    expect(small).toBeInstanceOf(ConfigError);
    expect((small as Error).message).toMatch(/budget.downloadBytes is 1000000, below one block/);
    await fs.mkdir(join(root, 'index'), { recursive: true });
    writeFileSync(join(root, 'index', BUDGET_FILE), '{"v":1,');
    const unreadable = await refusal(open(options(f)));
    expect(unreadable).toBeInstanceOf(ConfigError);
    expect((unreadable as Error).message).toMatch(/is unreadable/);
  });

  it('never reaches a log line, the status, or an error, whatever the account answers; and the search can find it', async () => {
    const f = await startFake();
    const logs: string[] = [];
    const a = await open(options(f));
    await claimAccount(a, NODE_A, true);
    const errors: unknown[] = [];
    const tryIt = async (p: Promise<unknown>) => { await p.catch((e: unknown) => { errors.push(e); logs.push((e as Error).message); }); };
    const hex = '0'.repeat(63) + '1';
    await tryIt(a.remote.write(hex, new Uint8Array([1])));
    for (const fault of [{ kind: 'reset' }, { kind: 'status', status: 403, code: 'SignatureDoesNotMatch' }, { kind: 'status', status: 500 }] as const) {
      f.faults = [{ fault }];
      await tryIt(a.remote.read(hex, 1));
      await tryIt(a.remote.entries());
      await tryIt(claimAccount(a, NODE_B, false));
      errors.push(accountStartError(errors.at(-1), a));
    }
    f.faults = [];
    const wrongKey = await open(options(f, { s3: { credentialsFile: keyFile('wrong.json', JSON.stringify({ ...KEY, secretAccessKey: 'x'.repeat(40) })) } }), join(root, 'i2'));
    await tryIt(claimAccount(wrongKey, NODE_A, false));
    errors.push(accountStartError(errors.at(-1), wrongKey));
    const figures = accountFigures(a, undefined);
    const status = JSON.stringify(figures) + formatStatus({
      running: true, joined: false, registered: false, waitingForRelays: null, resetTo: null, offeredGB: 1, blocksHeld: 0, bytesHeld: 0,
      diskFree: 0, bytesServedSinceStart: 0, relays: { connected: 0, given: 1 }, lastSettlement: 'none yet', lastForwarded: 'none yet', reachableFromOutside: 'not known',
      peerId: 'p', paused: pauseOf(false, a.budget), account: figures,
    });
    const everything = [...logs, status, inspect(a, { depth: 10, showHidden: true }), JSON.stringify(a),
      ...errors.map(e => `${inspect(e, { depth: 10, showHidden: true })} ${String(e)} ${JSON.stringify(e, Object.getOwnPropertyNames(e as object))}`),
      await fs.readFile(join(root, 'index', BUDGET_FILE), 'utf8')].join('\n');
    expect(errors.length).toBeGreaterThan(8);
    expect(errors.some(e => e instanceof ConfigError)).toBe(true);
    // The search can match: the key file holds both, and the account's own requests carried the id.
    const keyText = await fs.readFile(join(root, 'key.json'), 'utf8');
    for (const s of [KEY.secretAccessKey, KEY.accessKeyId]) expect(keyText.includes(s)).toBe(true);
    expect(`${everything}\n${keyText}`.includes(KEY.secretAccessKey)).toBe(true);
    for (const s of [KEY.secretAccessKey, KEY.accessKeyId, 'Signature=', 'AWS4-HMAC']) expect(everything.includes(s), s).toBe(false);
  });
});

describe('a bucket has one owner', () => {
  it('init names the node in an object beside the blocks; run finds it; another node is refused as a setting to fix', async () => {
    const f = await startFake();
    const a = await open(options(f));
    expect(await refusal(claimAccount(a, NODE_A, false))).toMatchObject({ message: expect.stringMatching(/has no neuron-blocks object naming this node .*run init to claim it/) });
    await claimAccount(a, NODE_A, true);
    expect(f.objects.get(`node-1/${OWNER_NOTE}`)!.toString()).toBe(`neuron blocks bucket\nnode ${NODE_A}\n`);
    await claimAccount(a, NODE_A, false);
    await claimAccount(a, NODE_A, true);   // init again: nothing changes
    for (const init of [false, true]) {
      const e = await refusal(claimAccount(a, NODE_B, init));
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toMatch(/holds the blocks of another node \(aaaaaaaa…\), not this one \(bbbbbbbb…\): give each node its own bucket or prefix/);
    }
    // Another prefix in the same bucket is another owner's place.
    const other = await open(options(f, { s3: { prefix: 'node-2' } }), join(root, 'i2'));
    await claimAccount(other, NODE_B, true);
    expect(f.objects.get(`node-1/${OWNER_NOTE}`)!.toString()).toContain(NODE_A);
  });

  it('two inits at once on a store that ignores If-None-Match: the later claim wins and the earlier sees it', async () => {
    const f = await startFake();
    const a = await open(options(f)), b = await open(options(f), join(root, 'i2'));
    // b's unconditional write lands between a's write and a's read back.
    let noteReads = 0;
    f.onRequest = (r) => {
      if (r.method === 'GET' && r.note && ++noteReads === 2) f.objects.set(`node-1/${OWNER_NOTE}`, Buffer.from(`neuron blocks bucket\nnode ${NODE_B}\n`));
    };
    const e = await refusal(claimAccount(a, NODE_A, true));
    expect(noteReads).toBe(2);
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as Error).message).toMatch(/another node \(bbbbbbbb…\)/);
    f.onRequest = undefined;
    await claimAccount(b, NODE_B, false);
  });

  it('a store with no conditional write (501) is claimed without the condition, and read back all the same', async () => {
    const f = await startFake();
    const a = await open(options(f));
    let refusals = 0;
    f.onRequest = (r) => { if (r.method === 'PUT' && r.note && refusals++ === 0) f.faults = [{ fault: { kind: 'status', status: 501 }, times: 1 }]; };
    await claimAccount(a, NODE_A, true);
    expect(refusals).toBe(2);
    expect(f.objects.get(`node-1/${OWNER_NOTE}`)!.toString()).toContain(NODE_A);
    // Any other failure is not such a store: writing without the condition could take a bucket another node has just claimed.
    f.objects.clear();
    let puts = 0;
    f.onRequest = (r) => { if (r.method === 'PUT' && r.note && puts++ === 0) f.faults = [{ fault: { kind: 'status', status: 500 }, times: 1 }]; };
    expect(await refusal(claimAccount(a, NODE_A, true))).toBeInstanceOf(RemoteError);
    expect(f.objects.size).toBe(0);
  });

  it('an owner object naming no node is refused', async () => {
    const f = await startFake();
    f.objects.set(`node-1/${OWNER_NOTE}`, Buffer.from('something else\n'));
    expect(await refusal(claimAccount(await open(options(f)), NODE_A, true))).toMatchObject({ message: expect.stringMatching(/names no node/) });
  });
});

describe('a failure of the account at start', () => {
  it('is a setting to fix when only the operator can fix it, and retried otherwise', async () => {
    const f = await startFake();
    const a = await open(options(f));
    const asked = async (fault: Parameters<typeof f.faults.push>[0]['fault']) => {
      f.faults = [{ fault }];
      return accountStartError(await refusal(claimAccount(a, NODE_A, true)), a);
    };
    for (const status of [301, 400, 401, 403, 404]) {
      const e = await asked({ kind: 'status', status, code: status === 403 ? 'AccessDenied' : 'NoSuchBucket' });
      expect(e, String(status)).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toMatch(new RegExp(`refused this node \\(status ${status}`));
    }
    // A board without a clock battery at boot: its clock is right a moment later, so the service must start it again.
    const skewed = await asked({ kind: 'status', status: 403, code: 'RequestTimeTooSkewed' });
    expect(skewed).not.toBeInstanceOf(ConfigError);
    expect((skewed as Error).message).toMatch(/this machine's clock is wrong: nothing was changed; trying again/);
    // 307: AWS answers so for a while after a bucket is made; a later start gets through.
    for (const fault of [{ kind: 'reset' }, { kind: 'status', status: 500 }, { kind: 'status', status: 503 }, { kind: 'status', status: 307 }] as const) {
      const e = await asked(fault);
      expect(e).toBeInstanceOf(Error);
      expect(e).not.toBeInstanceOf(ConfigError);
      expect((e as Error).message).toMatch(/could not be asked .*nothing was changed; trying again at the next start/);
    }
    // The listing's failure reaches the program as the tier's error: the status is the account's last answer.
    f.faults = [{ fault: { kind: 'status', status: 403, code: 'AccessDenied' } }];
    await a.remote.entries().catch(() => {});
    expect(accountStartError(new TierUnavailableError('S3Backend: LIST returned 403', 'unreachable'), a)).toBeInstanceOf(ConfigError);
    f.faults = [{ fault: { kind: 'reset' } }];
    await a.remote.entries().catch(() => {});
    expect(accountStartError(new TierUnavailableError('S3Backend: LIST got no answer', 'unreachable'), a)).not.toBeInstanceOf(ConfigError);
    const spent = new BudgetExceededError('writes', Date.UTC(2027, 0, 1));
    expect(accountStartError(spent, a)).not.toBeInstanceOf(ConfigError);
    const other = new Error('EIO');
    expect(accountStartError(other, a)).toBe(other);
  });
});

describe('what the account answered last', () => {
  it('is measured by requests: answering, refusing, silent; a request the budget refused measures nothing', async () => {
    const f = await startFake();
    const a = await open(options(f, { budget: { period: 'day', downloadBytes: 'unlimited', reads: 2, writes: 'unlimited' } }));
    expect(accountFigures(a, undefined).lastAnswer).toBe('not known');
    const hex = '0'.repeat(63) + '2';
    await a.remote.read(hex, 1);
    expect(a.remote.last).toMatchObject({ state: 'answering' });
    f.faults = [{ fault: { kind: 'status', status: 503, code: 'SlowDown' }, times: 1 }];
    await a.remote.read(hex, 1).catch(() => {});
    expect(a.remote.last).toMatchObject({ state: 'refusing', status: 503, code: 'SlowDown' });
    const before = a.remote.last;
    const e = await refusal(a.remote.read(hex, 1));
    expect(e).toBeInstanceOf(BudgetExceededError);
    expect(a.remote.last).toBe(before);
    f.faults = [{ fault: { kind: 'reset' } }];
    await a.remote.entries().catch(() => {});
    expect(a.remote.last).toMatchObject({ state: 'silent' });
    expect(accountFigures(a, undefined)).toMatchObject({ endpoint: f.url, bucket: 'neuron-test', prefix: 'node-1', bytesOnDisk: 'not known', bytesInAccount: 'not known' });
    expect(e).not.toBeInstanceOf(RemoteError);
  });
});

describe('the pause', () => {
  it('says whether and why, and ends when the period turns, read afresh each time', async () => {
    const f = await startFake();
    let now = Date.UTC(2026, 11, 27, 23, 0);
    const a = await open(options(f, { budget: { period: 'day', downloadBytes: 'unlimited', reads: 1, writes: 'unlimited' }, now: () => now }));
    expect(pauseOf(false, a.budget)).toEqual({ paused: false, reasons: [] });
    expect(pauseOf(true, a.budget)).toEqual({ paused: true, reasons: [{ why: 'disk' }] });
    await a.budget.reserve('read', 0);
    const p = pauseOf(false, a.budget);
    expect(p).toEqual({ paused: true, reasons: [{ why: 'budget', counter: 'reads', resetsAt: '2026-12-28T00:00:00.000Z' }] });
    expect(formatPause(p)).toBe('yes: the account\'s read request limit is used up until 2026-12-28T00:00:00.000Z');
    expect(formatPause(pauseOf(false))).toBe('no');
    now += 3_600_000;
    expect(pauseOf(false, a.budget)).toEqual({ paused: false, reasons: [] });
  });
});
