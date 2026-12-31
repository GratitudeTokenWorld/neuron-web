import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, promises as fs, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError } from './program-config';
import type { AccountFigures } from './program-account';
import { figure, formatStatus, NOT_KNOWN, readStatus, RelayStanding, serveStatus, statusEndpoint, type StatusFigures, type StatusServer } from './program-status';

let root: string;
let server: StatusServer | undefined;
beforeEach(async () => { root = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'program-status-')); });
afterEach(async () => { await server?.close(); server = undefined; await fs.rm(root, { recursive: true, force: true }); });

const figures = (over: Partial<StatusFigures> = {}): StatusFigures => ({
  running: true, joined: { as: 'box', account: 'mainpub' }, registered: { capacityGB: 2, onRelays: true }, waitingForRelays: null, resetTo: null, offeredGB: 2,
  blocksHeld: 3, bytesHeld: 2_500_000, diskFree: 40e9, bytesServedSinceStart: 0, relays: { connected: 1, given: 2 },
  pay: NOT_KNOWN, reachableFromOutside: NOT_KNOWN, peerId: 'peer', paused: { paused: false, reasons: [] }, leaving: null, account: null, ...over,
});

describe('the status figures', () => {
  it('a figure that could not be read is "not known", never 0; a measured 0 stays 0', async () => {
    expect(await figure(() => { throw new Error('gone'); })).toBe(NOT_KNOWN);
    expect(await figure(async () => { throw new Error('gone'); })).toBe(NOT_KNOWN);
    expect(await figure(() => undefined)).toBe(NOT_KNOWN);
    expect(await figure(() => NaN)).toBe(NOT_KNOWN);
    expect(await figure(() => 0)).toBe(0);
    expect(await figure(() => false)).toBe(false);
  });

  it('reads "not known" wherever nothing was measured', () => {
    const text = formatStatus(figures({ diskFree: NOT_KNOWN, blocksHeld: NOT_KNOWN, bytesHeld: NOT_KNOWN, relays: { connected: NOT_KNOWN, given: 2 } }));
    expect(text).toMatch(/disk free:\s+not known/);
    expect(text).toMatch(/blocks held:\s+not known/);
    expect(text).toMatch(/relays connected:\s+not known of 2/);
    expect(text).toMatch(/reachable from outside:\s+not known/);
    expect(text).not.toMatch(/disk free:\s+0/);
    const known = formatStatus(figures());
    expect(known).toMatch(/joined:\s+yes, as box of mainpub/);
    expect(known).toMatch(/registered:\s+yes, 2 GB \(held by the relays\)/);
    // A register block only this chain holds is not shown as if the relays held it.
    expect(formatStatus(figures({ registered: { capacityGB: 2, onRelays: false } }))).toMatch(/registered:\s+yes, 2 GB \(not held by the relays yet\)/);
    expect(formatStatus(figures({ registered: { capacityGB: 2, onRelays: NOT_KNOWN } }))).toMatch(/registered:\s+yes, 2 GB \(held by the relays: not known\)/);
    expect(known).toMatch(/blocks held:\s+3 \(2.5 MB\)/);
    expect(known).toMatch(/served since start:\s+0 B/);
    expect(formatStatus(figures({ joined: false, registered: false }))).toMatch(/joined:\s+no\nregistered:\s+no/);
    expect(formatStatus(null)).toBe('not running\n');
  });

  it('the account\'s pay so far, or not known', () => {
    expect(formatStatus(figures())).toMatch(/account's pay so far:\s+not known/);
    expect(formatStatus(figures({ pay: { days: 3, soFar: '878', waiting: { amount: '1200', until: '2029-12-30' } } }))).toMatch(/ready for the account:\s+1200 milli-UNIT: open the main account before 2029-12-30/);
    expect(formatStatus(figures({ pay: { days: 3, soFar: '878' } }))).not.toContain('ready for the account');
    expect(formatStatus(figures({ pay: { days: 3, soFar: '878' } }))).toMatch(/account's pay so far:\s+878 milli-UNIT over 3 paid day/);
  });
});

describe('leaving', () => {
  it('says to switch it off only once the relays know of no file that counts on it', () => {
    const row = (leaving: StatusFigures['leaving']) => /^leaving:.*$/m.exec(formatStatus(figures({ leaving })))?.[0];
    expect(row(null)).toBeUndefined();
    expect(row({ people: 0, bytes: 0 })).toContain('can be switched off');
    for (const l of [NOT_KNOWN, { people: 3, bytes: 5e6 }] as const) expect(row(l)).toMatch(/keep it running$/);
    expect(row({ people: 3, bytes: 5e6 })).toContain('3 person(s)');
  });
});

describe('what the relays hold', () => {
  it('a network reset takes "held by the relays" back to not known, and is shown', () => {
    const net = new EventEmitter();
    const s = new RelayStanding(net);
    s.onRelays = true;
    net.emit('generation:refused', 10);
    expect([s.onRelays, s.resetTo]).toEqual([NOT_KNOWN, 10]);
    expect(formatStatus(figures({ resetTo: 10 }))).toMatch(/network:\s+was reset \(generation 10\): this node must be set up again/);
    expect(formatStatus(figures())).not.toMatch(/network:/);
  });

  it('a chain that waits for its relays is told apart from an idle one', () => {
    expect(formatStatus(figures({ waitingForRelays: { index: 3, waitedMs: 720_000 } }))).toMatch(/own chain:\s+block #3 not on enough relays for 720 s/);
    expect(formatStatus(figures())).not.toMatch(/own chain:/);
  });
});

describe('the status socket', () => {
  it('a socket in the data directory, a named pipe on Windows; a path too long for a socket is refused', () => {
    expect(statusEndpoint('/var/lib/neuron-storage/data', 'linux')).toBe(join('/var/lib/neuron-storage/data', 'status.sock'));
    expect(statusEndpoint('C:/x/data', 'win32')).toMatch(/^\\\\\.\\pipe\\neuron-storage-status-[0-9a-f]{24}$/);
    expect(statusEndpoint('C:/x/data', 'win32')).toBe(statusEndpoint('c:/X/data', 'win32'));
    // A setting only the operator can fix: exit 78, not a restart loop.
    expect(() => statusEndpoint(`/${'d'.repeat(100)}`, 'linux')).toThrow(ConfigError);
    expect(() => statusEndpoint(`/${'d'.repeat(100)}`, 'linux')).toThrow(/too long/);
  });

  it('answers with the figures; nothing listening reads as not running', async () => {
    const endpoint = statusEndpoint(join(root, 'data'));
    await fs.mkdir(join(root, 'data'));
    expect(await readStatus(endpoint)).toBeNull();
    server = await serveStatus(endpoint, async () => figures());
    expect(await readStatus(endpoint)).toEqual(figures());
    await server.close(); server = undefined;
    expect(await readStatus(endpoint)).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('is mode 0600, and a socket a killed run left is replaced', async () => {
    const endpoint = statusEndpoint(root);
    writeFileSync(endpoint, 'left behind');
    server = await serveStatus(endpoint, async () => figures());
    expect(statSync(endpoint).isSocket()).toBe(true);
    expect(statSync(endpoint).mode & 0o777).toBe(0o600);
    expect((await readStatus(endpoint))?.peerId).toBe('peer');
    expect(existsSync(endpoint)).toBe(true);
  });

  it('a snapshot that fails closes the connection instead of answering half', async () => {
    const endpoint = statusEndpoint(root);
    server = await serveStatus(endpoint, async () => { throw new Error('no'); });
    await expect(readStatus(endpoint, 2_000)).rejects.toThrow();
  });
});

describe('the account and the pause in the status', () => {
  const account = (over: Partial<AccountFigures> = {}): AccountFigures => ({
    endpoint: 'https://s3.example.com', bucket: 'blocks', prefix: 'node-1', lastAnswer: NOT_KNOWN,
    budget: {
      period: 'month', resetsAt: '2027-01-01T00:00:00.000Z',
      downloadBytes: { used: 2e9, limit: 500e9, left: 498e9 }, reads: { used: 10, limit: 'unlimited', left: 'unlimited' }, writes: { used: 5, limit: 100, left: 95 },
    },
    bytesOnDisk: NOT_KNOWN, bytesInAccount: NOT_KNOWN, sharedKey: NOT_KNOWN, ...over,
  });

  it('none with the local disk alone; with one, where it is, its last answer, the limits and the bytes on each side; unmeasured is "not known"', () => {
    const plain = formatStatus(figures());
    expect(plain).not.toMatch(/account(?!'s pay)/);
    expect(plain).toMatch(/paused:\s+no\n/);
    const text = formatStatus(figures({ account: account() }));
    expect(text).toMatch(/account:\s+https:\/\/s3.example.com, bucket blocks, prefix node-1\n/);
    expect(text).toMatch(/account answers:\s+not known\n/);
    expect(text).toMatch(/account downloads:\s+2.0 GB of 500.0 GB used, 498.0 GB left\n/);
    expect(text).toMatch(/account reads:\s+10 of unlimited used, unlimited left\n/);
    expect(text).toMatch(/account writes:\s+5 of 100 used, 95 left\n/);
    expect(text).toMatch(/account limits reset:\s+2027-01-01T00:00:00.000Z \(each month\)\n/);
    expect(text).toMatch(/bytes on the disk:\s+not known\n/);
    expect(text).toMatch(/bytes in the account:\s+not known\n/);
    const measured = formatStatus(figures({ account: account({ lastAnswer: { state: 'refusing', status: 403, code: 'AccessDenied', at: '2026-12-27T10:00:00.000Z' }, bytesOnDisk: 0, bytesInAccount: 3e6 }) }));
    expect(measured).toMatch(/account answers:\s+refusing \(status 403, AccessDenied\), as of 2026-12-27T10:00:00.000Z/);
    expect(measured).toMatch(/bytes on the disk:\s+0 B\n/);
    expect(measured).toMatch(/bytes in the account:\s+3.0 MB\n/);
    expect(formatStatus(figures({ account: account({ lastAnswer: { state: 'silent', at: 'T' } }) }))).toMatch(/account answers:\s+no answer, as of T/);
  });

  it('whether the account\'s shared key is named, and why not, never the key', () => {
    expect(formatStatus(figures({ account: account() }))).toMatch(/shared-account key:\s+not known\n/);
    expect(formatStatus(figures({ account: account({ sharedKey: { known: true, readAt: '2026-12-27T10:00:00.000Z' } }) })))
      .toMatch(/shared-account key:\s+known, read 2026-12-27T10:00:00.000Z\n/);
    expect(formatStatus(figures({ account: account({ sharedKey: { known: false, readAt: NOT_KNOWN, problem: 'refused' } }) })))
      .toMatch(/shared-account key:\s+none, so owners count this node apart from others on the account; refused\n/);
  });

  it('says why it takes in nothing new', () => {
    const p = { paused: true, reasons: [{ why: 'disk' as const }, { why: 'budget' as const, counter: 'downloadBytes' as const, resetsAt: '2027-01-01T00:00:00.000Z' }] };
    expect(formatStatus(figures({ paused: p }))).toMatch(/paused:\s+yes: the disk under the blocks is nearly full; the account's download limit is used up until 2027-01-01T00:00:00.000Z\n/);
  });
});
