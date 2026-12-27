import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { RemoteError, S3Backend, type S3ErrorCode } from '../storage/s3-backend.js';
import { TierUnavailableError, type RemoteStore, type TierState } from '../storage/tiered-backend.js';
import { BudgetExceededError, MAX_BLOCK_BYTES, TransferBudget, type BudgetLimits, type Limit } from '../storage/transfer-budget.js';
import { ConfigError, secretEnvError, type S3Settings } from './program-config.js';
import type { GroupFigures } from './program-group.js';

/**
 * An S3-style server of the operator's own behind the storage node program (storage-node.md §6, step 9; rented storage is
 * refused in program-config.ts). Only ever the operator's choice: nothing here has a default endpoint, bucket or key.
 */

/** The spending count, beside the space index: both are this node's alone, under the same lock. */
export const BUDGET_FILE = 'account-budget.json';
/** The object naming the node that owns the bucket (with its prefix), as the blocks directory's marker does. */
export const OWNER_NOTE = 'neuron-blocks';
/** Where systemd puts `LoadCredential=s3:<file>`. */
export const CREDENTIAL_NAME = 's3';
const MAX_KEY_FILE = 64 * 1024;

export interface AccountOptions {
  s3: S3Settings;
  budget: BudgetLimits;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fetch?: typeof fetch;
  now?: () => number;
  /** For one whole request; default S3Backend's. */
  timeoutMs?: number;
}

/**
 * The key's file: s3.credentialsFile, else `$CREDENTIALS_DIRECTORY/s3`. Refused when others may read it (not on
 * Windows, which has no such mode). systemd lets the service read its own copy by an access list, whose mask shows as
 * the group's bits (0440), so there only the others' bits tell. No message quotes the file's content.
 */
function readKey(o: AccountOptions): { accessKeyId: string; secretAccessKey: string } {
  const dir = (o.env ?? process.env).CREDENTIALS_DIRECTORY;
  const file = o.s3.credentialsFile ?? (dir ? join(dir, CREDENTIAL_NAME) : undefined);
  if (!file) throw new ConfigError('no key for the account: name its file in s3.credentialsFile, or give it with LoadCredential=s3:<file>: not started');
  let fd: number;
  try { fd = openSync(file, 'r'); } catch (e) {
    throw new ConfigError(`the account's key file ${file} cannot be read (${(e as NodeJS.ErrnoException).code ?? 'error'}): not started`);
  }
  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new ConfigError(`the account's key file ${file} is not a file: not started`);
    if ((o.platform ?? process.platform) !== 'win32' && (st.mode & (o.s3.credentialsFile ? 0o077 : 0o007))) {
      throw new ConfigError(`the account's key file ${file} may be read by other users (mode ${(st.mode & 0o777).toString(8)}): chmod 600 it: not started`);
    }
    const buf = Buffer.alloc(MAX_KEY_FILE + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n > MAX_KEY_FILE) throw new ConfigError(`the account's key file ${file} is too long: not started`);
    text = buf.toString('utf8', 0, n);
    buf.fill(0);
  } finally { closeSync(fd); }
  // JSON.parse quotes the text it fails on, so its message is never passed on.
  type KeyFile = { accessKeyId?: unknown; secretAccessKey?: unknown } | null;
  let k: KeyFile = null;
  try { k = JSON.parse(text) as KeyFile; } catch { /* refused below */ }
  const ok = (v: unknown): v is string => typeof v === 'string' && /^[\x21-\x7e]{1,256}$/.test(v);
  if (!k || typeof k !== 'object' || !ok(k.accessKeyId) || !ok(k.secretAccessKey) || Object.keys(k).length !== 2) {
    throw new ConfigError(`the account's key file ${file} must be {"accessKeyId": "…", "secretAccessKey": "…"} and nothing else: not started`);
  }
  return { accessKeyId: k.accessKeyId, secretAccessKey: k.secretAccessKey };
}

/** The account's last answer, as measured by a request; a request the budget refused measures nothing. */
export interface LastAnswer {
  /** 'answering': any answer, "no such object" included; 'refusing': an error status; 'silent': no answer at all. */
  state: 'answering' | 'refusing' | 'silent';
  status?: number;
  code?: S3ErrorCode;
  at: number;
}

/** The account as the tier reaches it, every call's outcome recorded for `status`. */
export class MeasuredAccount implements RemoteStore {
  last: LastAnswer | undefined;
  constructor(readonly s3: S3Backend, private readonly now: () => number = Date.now) {}

  private async measure<T>(call: () => Promise<T>): Promise<T> {
    try {
      const v = await call();
      this.last = { state: 'answering', at: this.now() };
      return v;
    } catch (e) {
      if (e instanceof RemoteError) {
        this.last = e.reason === 'unreachable' ? { state: 'silent', at: this.now() }
          : e.reason === 'refused' ? { state: 'refusing', status: e.status, code: e.code, at: this.now() }
          : { state: 'answering', at: this.now() };
      }
      throw e;
    }
  }

  read(cid: string, size: number, root?: boolean) { return this.measure(() => this.s3.read(cid, size, root)); }
  readRange(cid: string, start: number, end: number) { return this.measure(() => this.s3.readRange(cid, start, end)); }
  write(cid: string, bytes: Uint8Array) { return this.measure(() => this.s3.write(cid, bytes)); }
  remove(cid: string) { return this.measure(() => this.s3.remove(cid)); }
  entries() { return this.measure(() => this.s3.entries()); }
  readNote(name: string) { return this.measure(() => this.s3.readNote(name)); }
  writeNote(name: string, text: string, onlyIfAbsent: boolean) { return this.measure(() => this.s3.writeNote(name, text, onlyIfAbsent)); }
}

export interface Account {
  readonly where: { endpoint: string; bucket: string; prefix: string };
  readonly remote: MeasuredAccount;
  readonly budget: TransferBudget;
  /** Writes the exact count. */
  close(): Promise<void>;
}

/**
 * The key read, then the count opened in `dir` (the index directory, locked by the caller). Sends nothing. Refused
 * while the key is in the environment, where any user can read it from the unit: every command that reaches the
 * account comes through here.
 */
export async function openAccount(o: AccountOptions, dir: string): Promise<Account> {
  const inEnv = secretEnvError(o.env ?? process.env);
  if (inEnv) throw new ConfigError(inEnv);
  const d = o.budget.downloadBytes;
  if (d !== 'unlimited' && d > 0 && d < MAX_BLOCK_BYTES) {
    throw new ConfigError(`budget.downloadBytes is ${d}, below one block (${MAX_BLOCK_BYTES} bytes): give at least that, or 0 to read nothing: not started`);
  }
  const key = readKey(o);
  let budget: TransferBudget;
  try { budget = await TransferBudget.open(join(dir, BUDGET_FILE), o.budget, { now: o.now }); } catch (e) {
    // The count unreadable: starting from zero would hand out the limit twice.
    if (/unreadable/.test((e as Error).message)) throw new ConfigError(`${(e as Error).message}: not started`);
    throw e;
  }
  let s3: S3Backend;
  try {
    s3 = new S3Backend({
      endpoint: o.s3.endpoint, bucket: o.s3.bucket, region: o.s3.region, prefix: o.s3.prefix, forcePathStyle: o.s3.pathStyle,
      ...key, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
    }, { budget, fetch: o.fetch, now: o.now });
  } catch (e) {
    await budget.close();
    throw e instanceof ConfigError ? e : new ConfigError(`${(e as Error).message}: not started`);
  }
  return {
    where: { endpoint: o.s3.endpoint, bucket: o.s3.bucket, prefix: o.s3.prefix },
    remote: new MeasuredAccount(s3, o.now),
    budget,
    close: () => budget.close(),
  };
}

export const describeAccount = (w: Account['where']): string => `${w.endpoint}, bucket ${w.bucket}${w.prefix ? `, prefix ${w.prefix}` : ''}`;

const ownerOf = (text: string): string | undefined => /^node ([0-9a-f]{32})$/m.exec(text)?.[1];

/**
 * The bucket (with its prefix) must name this node, as the blocks directory does: two nodes over one would take each
 * other's blocks for spares and delete them (SCREENING §35). Only `init` claims an unnamed one; another node's is a
 * {@link ConfigError}. A store that ignores the write's condition lets the later of two claims win, and the earlier
 * finds the other name when it reads back.
 */
export async function claimAccount(a: Account, nodeId: string, init: boolean): Promise<void> {
  const where = describeAccount(a.where);
  const check = (text: string) => {
    const id = ownerOf(text);
    if (!id) throw new ConfigError(`the ${OWNER_NOTE} object in ${where} names no node: not started`);
    if (id !== nodeId) {
      throw new ConfigError(`${where} holds the blocks of another node (${id.slice(0, 8)}…), not this one (${nodeId.slice(0, 8)}…): give each node its own bucket or prefix: not started`);
    }
  };
  const there = await a.remote.readNote(OWNER_NOTE);
  if (there !== undefined) return check(there);
  if (!init) {
    throw new ConfigError(`${where} has no ${OWNER_NOTE} object naming this node (the wrong bucket or prefix?): run init to claim it: not started`);
  }
  const text = `neuron blocks bucket\nnode ${nodeId}\n`;
  try { await a.remote.writeNote(OWNER_NOTE, text, true); } catch (e) {
    if (!(e instanceof RemoteError && e.status === 501)) throw e;   // 501: the store has no conditional write at all
    await a.remote.writeNote(OWNER_NOTE, text, false);
  }
  const back = await a.remote.readNote(OWNER_NOTE);
  if (back === undefined) throw new Error(`${where} did not keep the ${OWNER_NOTE} object written just now: not started`);
  check(back);
}

/** Statuses that say the settings or the key are wrong, which no restart fixes. Not 307: AWS sends it for a while after a bucket is made. */
const OPERATORS = new Set([301, 400, 401, 403, 404]);

/**
 * A failure of the account at start, as the program exits on it: a refusal that only the operator can fix is a
 * {@link ConfigError}; no answer, an error of the account's own, or a used-up budget is retried by a restart.
 */
export function accountStartError(e: unknown, a: Pick<Account, 'where' | 'remote'>): unknown {
  const w = describeAccount(a.where);
  // The tier keeps only a message; the status of the request that failed is the account's last answer.
  const last = e instanceof TierUnavailableError && e.reason === 'unreachable' ? a.remote.last : undefined;
  const status = e instanceof RemoteError && e.reason === 'refused' ? e.status : last?.state === 'refusing' ? last.status : undefined;
  const code = e instanceof RemoteError ? e.code : last?.code;
  if (code === 'RequestTimeTooSkewed') {
    // A board without a clock battery starts before the network has set its clock: right a moment later, so retried.
    return new Error(`${w} refused this node because this machine's clock is wrong: nothing was changed; trying again at the next start`);
  }
  if (status !== undefined && OPERATORS.has(status)) {
    return new ConfigError(`${w} refused this node (status ${status}${code ? `, ${code}` : ''}): check the endpoint, region, bucket, key and its permissions: not started`);
  }
  if (e instanceof RemoteError || e instanceof TierUnavailableError) {
    return new Error(`${w} could not be asked (${e.message}): nothing was changed; trying again at the next start`);
  }
  if (e instanceof BudgetExceededError) return new Error(`${w}: ${e.message}: nothing was changed; trying again at the next start`);
  return e;
}

export type PauseReason = { why: 'disk' } | { why: 'budget'; counter: 'downloadBytes' | 'reads' | 'writes'; resetsAt: string };
/** Whether the node takes in nothing new, and why. What is held is kept and served either way. */
export interface Pause { paused: boolean; reasons: PauseReason[] }

/**
 * The node's pause, as of now: the disk under the blocks too full, or a limit of the account used up (until its period
 * turns, which this reads afresh each time). Nothing is deleted for it.
 */
export function pauseOf(diskFull: boolean, budget?: TransferBudget): Pause {
  const reasons: PauseReason[] = diskFull ? [{ why: 'disk' }] : [];
  if (budget) {
    const s = budget.state();
    const resetsAt = new Date(s.resetsAt).toISOString();
    for (const counter of ['downloadBytes', 'reads', 'writes'] as const) if (s[counter].blocked) reasons.push({ why: 'budget', counter, resetsAt });
  }
  return { paused: reasons.length > 0, reasons };
}

export function formatPause(p: Pause): string {
  if (!p.paused) return 'no';
  const what = { downloadBytes: 'download', reads: 'read request', writes: 'write request' } as const;
  return `yes: ${p.reasons.map(r => r.why === 'disk' ? 'the disk under the blocks is nearly full'
    : `the account's ${what[r.counter]} limit is used up until ${r.resetsAt}`).join('; ')}`;
}

type Known<T> = T | 'not known';
interface Row { used: number; limit: Limit; left: Limit }

/** What `status` shows of the account: where (never the key), its last answer, the count, and the bytes on each side. */
export interface AccountFigures {
  endpoint: string;
  bucket: string;
  prefix: string;
  lastAnswer: Known<{ state: LastAnswer['state']; status?: number; code?: string; at: string }>;
  budget: { period: 'day' | 'month'; resetsAt: string; downloadBytes: Row; reads: Row; writes: Row };
  bytesOnDisk: Known<number>;
  bytesInAccount: Known<number>;
  /** Whether the node names the account's shared key (program-group.ts); never the key. */
  sharedKey: Known<GroupFigures>;
}

export function accountFigures(a: Account, tier: TierState | undefined, group?: GroupFigures): AccountFigures {
  const s = a.budget.state();
  const row = (r: { used: number; limit: Limit }): Row => ({ used: r.used, limit: r.limit, left: r.limit === 'unlimited' ? 'unlimited' : Math.max(0, r.limit - r.used) });
  const l = a.remote.last;
  return {
    ...a.where,
    lastAnswer: l ? { state: l.state, ...(l.status !== undefined ? { status: l.status } : {}), ...(l.code ? { code: l.code } : {}), at: new Date(l.at).toISOString() } : 'not known',
    budget: { period: s.period, resetsAt: new Date(s.resetsAt).toISOString(), downloadBytes: row(s.downloadBytes), reads: row(s.reads), writes: row(s.writes) },
    bytesOnDisk: tier ? tier.local.bytes : 'not known',
    bytesInAccount: tier?.remote ? tier.remote.bytes : 'not known',
    sharedKey: group ?? 'not known',
  };
}
