import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, promises as fs, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError } from './program-config';
import { figure, formatStatus, NOT_KNOWN, readStatus, RelayStanding, serveStatus, statusEndpoint, type StatusFigures, type StatusServer } from './program-status';

let root: string;
let server: StatusServer | undefined;
beforeEach(async () => { root = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'program-status-')); });
afterEach(async () => { await server?.close(); server = undefined; await fs.rm(root, { recursive: true, force: true }); });

const figures = (over: Partial<StatusFigures> = {}): StatusFigures => ({
  running: true, joined: { as: 'box', account: 'mainpub' }, registered: { capacityGB: 2, onRelays: true }, waitingForRelays: null, resetTo: null, offeredGB: 2,
  blocksHeld: 3, bytesHeld: 2_500_000, diskFree: 40e9, bytesServedSinceStart: 0, relays: { connected: 1, given: 2 },
  lastSettlement: 'none yet', reachableFromOutside: NOT_KNOWN, peerId: 'peer', ...over,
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
