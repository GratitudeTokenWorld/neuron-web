import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isValidLabel } from '../engine/core/sub-accounts.js';
import { isFileAddress, MAX_REFUSED } from '../engine/core/label.js';
import { parseLimit, type BudgetLimits } from '../storage/transfer-budget.js';

/** An S3-style server of the operator's own behind the node (step 9), never rented storage: {@link ownNetwork}. The key is not here: {@link S3Settings.credentialsFile}. */
export interface S3Settings {
  endpoint: string;
  bucket: string;
  region: string;
  /** Inside the bucket; '' for none. */
  prefix: string;
  /** `endpoint/bucket/key`, which every self-hosted store speaks; false for `bucket.endpoint/key`. */
  pathStyle: boolean;
  /** The key's file; undefined: `$CREDENTIALS_DIRECTORY/s3` (systemd LoadCredential=s3:…). */
  credentialsFile?: string;
}

/** The storage node program's settings (storage-node.md §6, steps 8 and 9): a local disk, or one in front of an account. */
export interface ProgramConfig {
  dataDir: string;
  markDir: string;
  /** The blocks; their own mount if the operator likes. Default `<dataDir>/blocks`. */
  blocksDir: string;
  /** The space index: in the data directory, never with the blocks (space.ts). */
  indexDir: string;
  /** The space offered; costs the operator disk, so it has no default. */
  offerGB: number;
  /** The operator wants to switch it off for good: nothing new, and its files are copied to others first. */
  leaving: boolean;
  /** Files the operator does not want on this server, by address; what is here of them goes (network/storage/refused.ts). */
  refuse: string[];
  /** Undefined: the baked production relays. */
  relays?: string[];
  /** The UDP ports WebRTC may use, so a firewall can open just these. */
  udpPorts?: [number, number];
  /** The device name the join request carries; default the host name when it is a valid one. */
  label?: string;
  /** Absent: the local disk alone. Present: so is {@link localGB}, which costs the operator disk. */
  s3?: S3Settings;
  /** With an account: the disk used in front of it, for the blocks read most. */
  localGB?: number;
  /** With an account: what the node may ask of it in a period; default no limit, since the operator's own server sends no bill. */
  budget?: BudgetLimits;
}

export const DEFAULT_CONFIG_PATH = '/etc/neuron-storage/config.json';

/** Exit code for a setting the operator must fix: systemd does not restart on it (RestartPreventExitStatus). */
export const EXIT_CONFIG = 78;

/** Something only the operator can put right: the program exits {@link EXIT_CONFIG}, since no restart helps. */
export class ConfigError extends Error {}

/** Named, so an operator who puts the key here learns where it goes instead. */
const SECRET_KEYS = /^(accessKeyId|secretAccessKey|secretKey|accessKey|secret|password|sessionToken)$/i;
/** Account settings written at the top level: named, so the operator learns they go inside s3. */
const S3_PARTS = ['bucket', 'endpoint', 'region', 'prefix', 'pathStyle', 'credentialsFile', 'allowHttp'];

const KNOWN = ['dataDir', 'markDir', 'blocksDir', 'offerGB', 'leaving', 'refuse', 'relays', 'udpPorts', 'label', 's3', 'localGB', 'budget'];
const S3_KNOWN = ['endpoint', 'bucket', 'region', 'prefix', 'pathStyle', 'credentialsFile', 'allowHttp'];
const BUDGET_KNOWN = ['period', 'downloadBytes', 'reads', 'writes'];
const NO_LIMIT = { period: 'month', downloadBytes: 'unlimited', reads: 'unlimited', writes: 'unlimited' };

/** Reads and checks the file; throws a {@link ConfigError} naming the file and the key at fault. */
export function readConfig(path: string): ProgramConfig {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (e) {
    throw new ConfigError(`cannot read the settings file ${path}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  return parseConfig(text, path);
}

export function parseConfig(text: string, source: string): ProgramConfig {
  const fail: (m: string) => never = (m) => { throw new ConfigError(`${source}: ${m}: not started`); };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return fail('not valid JSON'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('not a JSON object');
  const o = raw as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (SECRET_KEYS.test(key)) fail(`${key}: the account's key never goes in the settings file; name its file in s3.credentialsFile, or use LoadCredential=s3`);
    if (S3_PARTS.includes(key)) fail(`${key} belongs inside s3`);
    if (!KNOWN.includes(key)) fail(`unknown key ${key}`);
  }
  const dir = (key: string, required: boolean): string | undefined => {
    const v = o[key];
    if (v === undefined) return required ? fail(`${key} is missing`) : undefined;
    if (typeof v !== 'string' || !v) return fail(`${key} must be a path`);
    if (!isAbsolute(v)) return fail(`${key} must be an absolute path`);
    return resolve(v);
  };
  const dataDir = dir('dataDir', true)!;
  const markDir = dir('markDir', true)!;
  const blocksDir = dir('blocksDir', false) ?? join(dataDir, 'blocks');
  const indexDir = join(dataDir, 'index');

  if (o.offerGB === undefined) fail('offerGB is missing (the space offered, in GB; there is no default)');
  if (typeof o.offerGB !== 'number' || !Number.isFinite(o.offerGB) || o.offerGB <= 0) fail('offerGB must be a number above 0');

  if (o.leaving !== undefined && typeof o.leaving !== 'boolean') fail('leaving must be true or false');

  if (o.refuse !== undefined && !(Array.isArray(o.refuse) && o.refuse.length <= MAX_REFUSED && o.refuse.every(isFileAddress))) fail(`refuse must be a list of file addresses, at most ${MAX_REFUSED}`);

  let relays: string[] | undefined;
  if (o.relays !== undefined) {
    if (!Array.isArray(o.relays) || o.relays.length === 0 || !o.relays.every(r => typeof r === 'string' && r)) {
      fail('relays must be a list of relay addresses');
    }
    relays = [...o.relays as string[]];
  }

  let udpPorts: [number, number] | undefined;
  if (o.udpPorts !== undefined) {
    const p = o.udpPorts;
    const port = (n: unknown) => Number.isInteger(n) && (n as number) >= 1024 && (n as number) <= 65535;
    if (!Array.isArray(p) || p.length !== 2 || !port(p[0]) || !port(p[1]) || p[0] > p[1]) {
      fail('udpPorts must be [first, last], two ports from 1024 to 65535, first not above last');
    }
    udpPorts = [p[0], p[1]];
  }

  let label: string | undefined;
  if (o.label !== undefined) {
    if (typeof o.label !== 'string' || !isValidLabel(o.label)) {
      fail('label must be 1 to 32 of a-z, 0-9 and -, not starting or ending with -');
    }
    label = o.label;
  }

  // Inside one another, one store would read or clean another's files.
  const within = (a: string, b: string) => { const r = relative(b, a); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };
  if (within(blocksDir, markDir) || within(markDir, blocksDir)) fail('blocksDir and markDir must not be inside one another');
  if (within(dataDir, blocksDir)) fail('dataDir must not be inside blocksDir');
  if (within(markDir, dataDir)) fail('markDir must not be inside dataDir, which it guards');
  if (within(blocksDir, indexDir)) fail(`blocksDir must not be inside the index (${indexDir})`);

  const account = parseAccount(o, fail);
  if (account.s3?.credentialsFile && (within(account.s3.credentialsFile, blocksDir) || within(account.s3.credentialsFile, dataDir))) {
    fail('s3.credentialsFile must not be inside blocksDir or dataDir');
  }

  return { dataDir, markDir, blocksDir, indexDir, offerGB: o.offerGB as number, leaving: o.leaving === true, refuse: [...new Set(o.refuse as string[] | undefined ?? [])], relays, udpPorts, label, ...account };
}

/** This machine only: 127.0.0.0/8, [::1] or localhost. */
function loopback(endpoint: string): boolean {
  let host: string;
  try { host = new URL(endpoint).hostname; } catch { return false; }
  return host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * An address only the operator's own machines can have: this machine, a private or link-local range, a private overlay
 * network (100.64.0.0/10), or a name no public server answers to. Rented storage is refused (DECISIONS 2026-12-27:
 * people earn with their own disks, not a cloud company's). It keeps honest setups to the rule and is no proof: a proxy
 * at home can hide a cloud, so a copy behind s3 must pass the same checks as one on a disk.
 */
export function ownNetwork(endpoint: string): boolean {
  let host: string;
  try { host = new URL(endpoint).hostname.replace(/\.$/, ''); } catch { return false; }
  if (loopback(endpoint)) return true;
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (v4) {
    const a = Number(v4[1]), b = Number(v4[2]);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (host.startsWith('[')) return /^\[(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host);
  return host !== '' && (!host.includes('.') || /\.(local|lan|internal|home\.arpa)$/.test(host));
}

/** s3 and localGB: both or neither; budget is optional, but every limit in it is written out. */
function parseAccount(o: Record<string, unknown>, fail: (m: string) => never): Pick<ProgramConfig, 's3' | 'localGB' | 'budget'> {
  if (o.s3 === undefined) {
    for (const key of ['localGB', 'budget']) if (o[key] !== undefined) fail(`${key} is only for an account behind the node: set s3 too, or leave ${key} out`);
    return {};
  }
  const object = (key: string, v: unknown, known: string[]): Record<string, unknown> => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(`${key} must be an object`);
    for (const k of Object.keys(v)) {
      if (SECRET_KEYS.test(k)) fail(`${key}.${k}: the account's key never goes in the settings file; name its file in s3.credentialsFile, or use LoadCredential=s3`);
      if (!known.includes(k)) fail(`unknown key ${key}.${k}`);
    }
    return v as Record<string, unknown>;
  };
  const s = object('s3', o.s3, S3_KNOWN);
  const text = (k: string, re: RegExp, what: string): string => {
    const v = s[k];
    if (v === undefined) return fail(`s3.${k} is missing (${what}; there is no default)`);
    if (typeof v !== 'string' || !re.test(v)) return fail(`s3.${k} must be ${what}`);
    return v;
  };
  const endpoint = text('endpoint', /^https?:\/\/[^\s/@?#]+\/?$/, 'the account\'s address, such as https://192.168.1.20:9000, without a user name, path or query');
  if (!ownNetwork(endpoint)) {
    fail('s3.endpoint must be a server of your own on this machine or your own network, such as http://127.0.0.1:9000 or https://192.168.1.20:9000: rented storage (Amazon and the like) is not supported');
  }
  if (s.allowHttp !== undefined && typeof s.allowHttp !== 'boolean') fail('s3.allowHttp must be true or false');
  // Plain http shows the key id and every signed request to the network between, and lets it change any answer.
  if (/^http:/.test(endpoint) && !loopback(endpoint) && s.allowHttp !== true) {
    fail('s3.endpoint is http://, which anyone on the way can read and change: use https://, or set s3.allowHttp to true for a network only you can reach');
  }
  const bucket = text('bucket', /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'a bucket name (3 to 63 of a-z, 0-9, . and -)');
  const region = text('region', /^[a-z0-9-]{1,40}$/, 'a region name, such as eu-central-1 (us-east-1 for most self-hosted stores)');
  let prefix = '';
  if (s.prefix !== undefined) {
    if (typeof s.prefix !== 'string' || !/^[A-Za-z0-9._\-/]{0,200}$/.test(s.prefix) || /(^|\/)\.\.?(\/|$)/.test(s.prefix)) {
      fail('s3.prefix must be up to 200 of A-Z, a-z, 0-9, . _ - and /, with no . or .. part');
    }
    prefix = s.prefix.replace(/^\/+|\/+$/g, '');
  }
  if (s.pathStyle !== undefined && typeof s.pathStyle !== 'boolean') fail('s3.pathStyle must be true or false');
  let credentialsFile: string | undefined;
  if (s.credentialsFile !== undefined) {
    if (typeof s.credentialsFile !== 'string' || !isAbsolute(s.credentialsFile)) fail('s3.credentialsFile must be an absolute path');
    credentialsFile = resolve(s.credentialsFile as string);
  }

  if (o.localGB === undefined) fail('localGB is missing (the disk used in front of the account, in GB; there is no default)');
  if (typeof o.localGB !== 'number' || !Number.isFinite(o.localGB) || o.localGB <= 0) fail('localGB must be a number above 0');
  const b = object('budget', o.budget === undefined ? NO_LIMIT : o.budget, BUDGET_KNOWN);
  if (b.period !== 'day' && b.period !== 'month') fail('budget.period must be "day" or "month" (no default)');
  const limit = (k: 'downloadBytes' | 'reads' | 'writes', units: boolean) => {
    const v = b[k];
    if (v === undefined) return fail(`budget.${k} is missing: give a limit, or "unlimited"`);
    if (typeof v !== 'string' && typeof v !== 'number') return fail(`budget.${k} must be a number or "unlimited"`);
    try { return parseLimit(`budget.${k}`, v, units); } catch (e) { return fail((e as Error).message); }
  };
  const budget: BudgetLimits = { period: b.period as 'day' | 'month', downloadBytes: limit('downloadBytes', true), reads: limit('reads', false), writes: limit('writes', false) };
  return {
    s3: { endpoint: endpoint.replace(/\/$/, ''), bucket, region, prefix, pathStyle: s.pathStyle !== false, credentialsFile },
    localGB: o.localGB as number,
    budget,
  };
}

/**
 * The account's key in the environment, where any user can read it from the unit (`systemctl show`): refused once an
 * account is set, naming the variable and never its value.
 */
const SECRET_ENV = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];

export function secretEnvError(env: NodeJS.ProcessEnv): string | undefined {
  const set = SECRET_ENV.filter(k => env[k] !== undefined && env[k] !== '');
  return set.length ? `the account's key is in the environment (${set.join(', ')}): remove it, and name a file in s3.credentialsFile or use LoadCredential=s3: not started` : undefined;
}

/** The device name for a join request: the configured one, else the host name, else a message saying to set one. */
export function deviceLabel(cfg: ProgramConfig, host = hostname()): string {
  if (cfg.label) return cfg.label;
  const h = host.toLowerCase().split('.')[0]!.slice(0, 32);
  if (isValidLabel(h)) return h;
  throw new ConfigError(`the host name is not a valid device name: set label in the settings file: not started`);
}

/**
 * What `run` writes for the offer: a first register, a revision when the capacity the chain declares differs from
 * offerGB, or nothing. A register block is a chain write, so an unchanged offer must not add one at each start.
 */
export function offerChange(declaredGB: number | undefined, offerGB: number): 'register' | 'revise' | undefined {
  if (!declaredGB || declaredGB <= 0) return 'register';
  return declaredGB === offerGB ? undefined : 'revise';
}

/**
 * The development switches the app's tools read (vite.config.ts, relay/). The program reads none, but finding one
 * set means a development setup, which must never reach a server.
 */
const DEV_SWITCHES = ['LOCAL_ONLY', 'TEST_FACE', 'STORAGE_TIMING', 'REQUIRED_ATTESTERS', 'RECALL_AFTER_MS'];

export function devSwitchError(env: NodeJS.ProcessEnv): string | undefined {
  const set = DEV_SWITCHES.filter(k => env[k] !== undefined && env[k] !== '');
  return set.length ? `development switch set in the environment (${set.join(', ')}): not started` : undefined;
}

/** MEASURED on Linux: under tsx on Node 22 a library of the WebRTC transport does not load, and the program cannot start. */
export const MIN_NODE_MAJOR = 24;

export function nodeVersionError(version: string): string | undefined {
  return Number(version.split('.')[0]) >= MIN_NODE_MAJOR ? undefined : `Node.js ${MIN_NODE_MAJOR} or later is needed (this is ${version}): not started`;
}

const COMMANDS = ['init', 'join', 'run', 'status'] as const;
type Command = typeof COMMANDS[number];
export const USAGE = 'usage: storage-node <init|join|run|status> [--config <file>] [--answer-file <file>] [--json]';

export interface Args { command: Command; config: string; answerFile?: string; json: boolean }

/** Every argument checked; there is no way to pass the answer itself, which any user could read in the process list. */
export function parseArgs(argv: readonly string[]): Args {
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command as Command)) throw new ConfigError(USAGE);
  const a: Args = { command: command as Command, config: DEFAULT_CONFIG_PATH, json: false };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    const value = () => { const v = rest[++i]; if (!v || v.startsWith('--')) throw new ConfigError(`${flag} needs a value`); return v; };
    if (flag === '--config') a.config = value();
    else if (flag === '--answer-file' && a.command === 'join') a.answerFile = value();
    else if (flag === '--json' && a.command === 'status') a.json = true;
    else throw new ConfigError(`${flag} is not an option of ${a.command}. ${USAGE}`);
  }
  return a;
}
