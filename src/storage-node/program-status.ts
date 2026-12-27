import { createHash } from 'node:crypto';
import { chmodSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { ConfigError } from './program-config.js';
import { gb } from './program-dirs.js';

/**
 * What `status` shows about a running storage node, over a socket only its user can open. A figure nobody measured
 * reads "not known", never 0: a zero is read as a measurement (CLAUDE.md, "never render the unmeasured as fact").
 */
export const NOT_KNOWN = 'not known';
export type Known<T> = T | typeof NOT_KNOWN;

export interface StatusFigures {
  running: true;
  /** The account it joined, as the device name the owner approved; false before joining. */
  joined: Known<{ as: string; account: string } | false>;
  /** The capacity its chain declares, and whether the publish quorum of its relays is known to hold that block; false when none. */
  registered: Known<{ capacityGB: number; onRelays: Known<boolean> } | false>;
  /** The own-chain block every write waits for the relays to hold (ServerNode.writesWaiting); null when none waits. */
  waitingForRelays: { index: number; waitedMs: number } | null;
  /** The generation the network was reset to while this node ran; null when it was not. */
  resetTo: number | null;
  offeredGB: number;
  blocksHeld: Known<number>;
  bytesHeld: Known<number>;
  diskFree: Known<number>;
  bytesServedSinceStart: Known<number>;
  relays: { connected: Known<number>; given: number };
  /** ISO time of the chain's last settlement, or "none yet". */
  lastSettlement: Known<string>;
  /** Nothing measures it yet. */
  reachableFromOutside: Known<boolean>;
  peerId: Known<string>;
}

/**
 * Whether the relays hold the register block, as last measured. A network reset takes it back to not known: the
 * relays then hold nothing of this chain, and the node keeps running (it never wipes on its own).
 */
export class RelayStanding {
  onRelays: Known<boolean> = NOT_KNOWN;
  resetTo: number | null = null;
  constructor(net: { on(event: string, fn: (generation: unknown) => void): unknown }) {
    net.on('generation:refused', (g) => { this.onRelays = NOT_KNOWN; this.resetTo = Number(g); });
  }
}

/** A figure, or "not known" when reading it failed or gave no number: never a 0 standing in for it. */
export async function figure<T>(read: () => T | undefined | Promise<T | undefined>): Promise<Known<T>> {
  try {
    const v = await read();
    if (v === undefined || v === null || (typeof v === 'number' && !Number.isFinite(v))) return NOT_KNOWN;
    return v;
  } catch { return NOT_KNOWN; }
}

/** A socket in the data directory (mode 0600, in a 0700 directory); a named pipe on Windows, for the tests. */
export function statusEndpoint(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return `\\\\.\\pipe\\neuron-storage-status-${createHash('sha256').update(resolve(dataDir).toLowerCase()).digest('hex').slice(0, 24)}`;
  }
  const path = join(dataDir, 'status.sock');
  // sun_path holds 108 bytes on Linux, 104 on BSDs.
  if (Buffer.byteLength(path) > 100) throw new ConfigError(`the status socket path ${path} is too long; use a shorter dataDir: not started`);
  return path;
}

export interface StatusServer { close(): Promise<void> }

/**
 * Answers every connection with the figures and closes it. The caller holds the data directory's lock, so a socket
 * file already there is one a killed run left.
 */
export async function serveStatus(endpoint: string, snapshot: () => Promise<StatusFigures>): Promise<StatusServer> {
  const pipe = endpoint.startsWith('\\\\.\\pipe\\');
  if (!pipe) rmSync(endpoint, { force: true });
  const server = createServer((sock) => {
    sock.on('error', () => {});
    snapshot().then(f => sock.end(`${JSON.stringify(f)}\n`), () => sock.destroy());
  });
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(endpoint, () => ok()); });
  if (!pipe) chmodSync(endpoint, 0o600);
  server.unref();
  return { close: () => new Promise<void>(ok => server.close(() => ok())) };
}

/** The figures of the node running on `endpoint`, or null when none answers there. */
export function readStatus(endpoint: string, timeoutMs = 10_000): Promise<StatusFigures | null> {
  return new Promise((ok, fail) => {
    const sock = connect(endpoint);
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => { sock.destroy(); fail(new Error('the node did not answer in time')); }, timeoutMs);
    sock.on('data', (d: Buffer) => chunks.push(d));
    sock.on('end', () => {
      clearTimeout(timer);
      try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8')) as StatusFigures); } catch { fail(new Error('the node answered something unreadable')); }
    });
    sock.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') ok(null); else fail(e);
    });
  });
}

const bytes = (n: Known<number>): string => n === NOT_KNOWN ? n : n < 1e6 ? `${n} B` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : gb(n);

export function formatStatus(f: StatusFigures | null): string {
  if (!f) return 'not running\n';
  const joined = f.joined === NOT_KNOWN ? NOT_KNOWN : f.joined ? `yes, as ${f.joined.as} of ${f.joined.account}` : 'no';
  const onRelays = (r: Known<boolean>) => r === NOT_KNOWN ? 'held by the relays: not known' : r ? 'held by the relays' : 'not held by the relays yet';
  const registered = f.registered === NOT_KNOWN ? NOT_KNOWN : f.registered ? `yes, ${f.registered.capacityGB} GB (${onRelays(f.registered.onRelays)})` : 'no';
  const held = f.blocksHeld === NOT_KNOWN ? NOT_KNOWN : `${f.blocksHeld} (${bytes(f.bytesHeld)})`;
  const rows: Array<[string, string]> = [
    ['joined', joined],
    ['registered', registered],
    ...f.resetTo === null ? [] : [['network', `was reset (generation ${f.resetTo}): this node must be set up again`] as [string, string]],
    ...f.waitingForRelays ? [['own chain', `block #${f.waitingForRelays.index} not on enough relays for ${Math.round(f.waitingForRelays.waitedMs / 1000)} s: nothing new is written`] as [string, string]] : [],
    ['blocks held', held],
    ['offered', `${f.offeredGB} GB`],
    ['disk free', bytes(f.diskFree)],
    ['served since start', bytes(f.bytesServedSinceStart)],
    ['relays connected', `${f.relays.connected} of ${f.relays.given}`],
    ['last settlement', f.lastSettlement],
    ['reachable from outside', f.reachableFromOutside === NOT_KNOWN ? NOT_KNOWN : f.reachableFromOutside ? 'yes' : 'no'],
  ];
  return rows.map(([k, v]) => `${`${k}:`.padEnd(24)}${v}\n`).join('');
}
