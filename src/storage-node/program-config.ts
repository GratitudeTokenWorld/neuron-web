import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isValidLabel } from '../engine/core/sub-accounts.js';

/** The storage node program's settings (storage-node.md §6, step 8): local disk only. */
export interface ProgramConfig {
  dataDir: string;
  markDir: string;
  /** The blocks; their own mount if the operator likes. Default `<dataDir>/blocks`. */
  blocksDir: string;
  /** The space index: in the data directory, never with the blocks (space.ts). */
  indexDir: string;
  /** The space offered; costs the operator disk, so it has no default. */
  offerGB: number;
  /** Undefined: the baked production relays. */
  relays?: string[];
  /** The UDP ports WebRTC may use, so a firewall can open just these. */
  udpPorts?: [number, number];
  /** The device name the join request carries; default the host name when it is a valid one. */
  label?: string;
}

export const DEFAULT_CONFIG_PATH = '/etc/neuron-storage/config.json';

/** Exit code for a setting the operator must fix: systemd does not restart on it (RestartPreventExitStatus). */
export const EXIT_CONFIG = 78;

/** Something only the operator can put right: the program exits {@link EXIT_CONFIG}, since no restart helps. */
export class ConfigError extends Error {}

/** The next step's settings: named, so an operator who sets them learns they do nothing yet. */
const NOT_YET = new Set(['s3', 'bucket', 'endpoint', 'region', 'accessKeyId', 'secretAccessKey', 'secretFile', 'budgetGB', 'downloadBudgetGB']);

const KNOWN = ['dataDir', 'markDir', 'blocksDir', 'offerGB', 'relays', 'udpPorts', 'label'];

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
    if (NOT_YET.has(key) || /^s3/i.test(key)) fail(`${key}: object storage is not supported yet; only a local disk`);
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

  return { dataDir, markDir, blocksDir, indexDir, offerGB: o.offerGB as number, relays, udpPorts, label };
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
