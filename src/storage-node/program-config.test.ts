import { describe, expect, it } from 'vitest';
import { join, resolve } from 'node:path';
import { ConfigError, devSwitchError, deviceLabel, offerChange, parseArgs, parseConfig, DEFAULT_CONFIG_PATH } from './program-config';

const root = resolve('/srv/neuron');
const base = { dataDir: join(root, 'data'), markDir: join(root, 'marks'), offerGB: 2 };
const parse = (o: Record<string, unknown>) => parseConfig(JSON.stringify(o), 'config.json');
const refused = (o: Record<string, unknown>) => { try { parse(o); } catch (e) { expect(e).toBeInstanceOf(ConfigError); return (e as Error).message; } return 'accepted'; };

describe('the storage node settings', () => {
  it('reads the minimum, with the blocks and the index in the data directory by default', () => {
    expect(parse(base)).toEqual({
      ...base, blocksDir: join(root, 'data', 'blocks'), indexDir: join(root, 'data', 'index'),
      relays: undefined, udpPorts: undefined, label: undefined,
    });
    const full = parse({ ...base, blocksDir: join(root, 'disk2'), relays: ['/dns4/a/tcp/443/wss/p2p/x'], udpPorts: [50000, 50099], label: 'box-1' });
    expect([full.blocksDir, full.relays, full.udpPorts, full.label]).toEqual([join(root, 'disk2'), ['/dns4/a/tcp/443/wss/p2p/x'], [50000, 50099], 'box-1']);
  });

  it('stops on a missing required key, naming it; offerGB has no default', () => {
    expect(refused({ markDir: base.markDir, offerGB: 1 })).toMatch(/dataDir is missing/);
    expect(refused({ dataDir: base.dataDir, offerGB: 1 })).toMatch(/markDir is missing/);
    expect(refused({ dataDir: base.dataDir, markDir: base.markDir })).toMatch(/offerGB is missing/);
  });

  it('stops on an unknown key, naming it, and on object storage settings as not supported yet', () => {
    expect(refused({ ...base, offerGb: 3 })).toMatch(/unknown key offerGb/);
    for (const key of ['s3', 'bucket', 'secretAccessKey', 's3Endpoint']) expect(refused({ ...base, [key]: 'x' })).toMatch(new RegExp(`${key}: object storage is not supported yet`));
  });

  it('stops on a wrong type, naming the key', () => {
    expect(refused({ ...base, offerGB: '2' })).toMatch(/offerGB must be a number/);
    expect(refused({ ...base, offerGB: 0 })).toMatch(/offerGB must be a number above 0/);
    expect(refused({ ...base, dataDir: 5 })).toMatch(/dataDir must be a path/);
    expect(refused({ ...base, markDir: 'marks' })).toMatch(/markDir must be an absolute path/);
    expect(refused({ ...base, relays: '/dns4/a' })).toMatch(/relays must be a list/);
    expect(refused({ ...base, relays: [] })).toMatch(/relays must be a list/);
    expect(refused({ ...base, udpPorts: [50100, 50000] })).toMatch(/udpPorts must be/);
    expect(refused({ ...base, udpPorts: [80, 90] })).toMatch(/udpPorts must be/);
    expect(refused({ ...base, label: 'Box 1' })).toMatch(/label must be/);
    expect(refused([] as unknown as Record<string, unknown>)).toMatch(/not a JSON object/);
    expect(() => parseConfig('{', 'c.json')).toThrow(/c.json: not valid JSON/);
  });

  it('stops when the block directory overlaps another store', () => {
    expect(refused({ ...base, blocksDir: base.dataDir })).toMatch(/dataDir must not be inside blocksDir/);
    expect(refused({ ...base, blocksDir: join(base.dataDir, 'index') })).toMatch(/blocksDir must not be inside the index/);
    expect(refused({ ...base, blocksDir: join(base.dataDir, 'index', 'b') })).toMatch(/blocksDir must not be inside the index/);
    expect(refused({ ...base, blocksDir: join(base.markDir, 'b') })).toMatch(/blocksDir and markDir/);
    expect(refused({ ...base, blocksDir: root })).toMatch(/blocksDir and markDir|dataDir must not be inside blocksDir/);
    expect(refused({ ...base, markDir: join(base.dataDir, 'marks') })).toMatch(/markDir must not be inside dataDir/);
    expect(refused({ ...base, markDir: join(root, 'blk', 'm'), blocksDir: join(root, 'blk') })).toMatch(/blocksDir and markDir/);
    expect(refused({ dataDir: join(root, 'blk', 'd'), markDir: base.markDir, offerGB: 1, blocksDir: join(root, 'blk') })).toMatch(/dataDir must not be inside blocksDir/);
  });

  it('names the device after the host unless set, and says so when the host name will not do', () => {
    const cfg = parse(base);
    expect(deviceLabel(cfg, 'Storage-7.example.org')).toBe('storage-7');
    expect(deviceLabel(parse({ ...base, label: 'mine' }), 'other')).toBe('mine');
    expect(() => deviceLabel(cfg, 'my_box')).toThrow(/set label/);
  });

  it('registers once, revises only a changed offer', () => {
    expect([offerChange(undefined, 2), offerChange(0, 2), offerChange(2, 2), offerChange(1, 2)]).toEqual(['register', 'register', undefined, 'revise']);
  });

  it('refuses a development switch in the environment', () => {
    expect(devSwitchError({ PATH: '/bin' })).toBeUndefined();
    expect(devSwitchError({ LOCAL_ONLY: '' })).toBeUndefined();
    for (const k of ['LOCAL_ONLY', 'TEST_FACE', 'STORAGE_TIMING', 'REQUIRED_ATTESTERS', 'RECALL_AFTER_MS']) {
      expect(devSwitchError({ [k]: '1' })).toMatch(new RegExp(k));
    }
  });

  it('takes the answer only from a file or stdin, never as an argument', () => {
    expect(parseArgs(['run'])).toEqual({ command: 'run', config: DEFAULT_CONFIG_PATH, json: false });
    expect(parseArgs(['join', '--config', '/c.json', '--answer-file', '/a'])).toEqual({ command: 'join', config: '/c.json', answerFile: '/a', json: false });
    expect(parseArgs(['status', '--json']).json).toBe(true);
    expect(() => parseArgs(['join', 'neuron-join-answer x y'])).toThrow(/not an option of join/);
    expect(() => parseArgs(['join', '--answer', 'x'])).toThrow(/not an option of join/);
    expect(() => parseArgs(['run', '--answer-file', '/a'])).toThrow(/not an option of run/);
    expect(() => parseArgs(['run', '--config'])).toThrow(/needs a value/);
    expect(() => parseArgs(['serve'])).toThrow(/usage/);
  });
});
