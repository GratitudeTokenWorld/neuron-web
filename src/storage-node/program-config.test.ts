import { describe, expect, it } from 'vitest';
import { join, resolve } from 'node:path';
import { ConfigError, devSwitchError, deviceLabel, offerChange, ownNetwork, parseArgs, parseConfig, secretEnvError, DEFAULT_CONFIG_PATH } from './program-config';

const root = resolve('/srv/neuron');
const base = { dataDir: join(root, 'data'), markDir: join(root, 'marks'), offerGB: 2 };
const parse = (o: Record<string, unknown>) => parseConfig(JSON.stringify(o), 'config.json');
const refused = (o: Record<string, unknown>) => { try { parse(o); } catch (e) { expect(e).toBeInstanceOf(ConfigError); return (e as Error).message; } return 'accepted'; };

describe('the storage node settings', () => {
  it('reads the minimum, with the blocks and the index in the data directory by default', () => {
    expect(parse(base)).toEqual({
      ...base, blocksDir: join(root, 'data', 'blocks'), indexDir: join(root, 'data', 'index'),
      leaving: false, refuse: [], relays: undefined, udpPorts: undefined, label: undefined,
    });
    const full = parse({ ...base, blocksDir: join(root, 'disk2'), relays: ['/dns4/a/tcp/443/wss/p2p/x'], udpPorts: [50000, 50099], label: 'box-1' });
    expect([full.blocksDir, full.relays, full.udpPorts, full.label]).toEqual([join(root, 'disk2'), ['/dns4/a/tcp/443/wss/p2p/x'], [50000, 50099], 'box-1']);
  });

  it('stops on a missing required key, naming it; offerGB has no default', () => {
    expect(refused({ markDir: base.markDir, offerGB: 1 })).toMatch(/dataDir is missing/);
    expect(refused({ dataDir: base.dataDir, offerGB: 1 })).toMatch(/markDir is missing/);
    expect(refused({ dataDir: base.dataDir, markDir: base.markDir })).toMatch(/offerGB is missing/);
  });

  it('stops on an unknown key, naming it', () => {
    expect(refused({ ...base, offerGb: 3 })).toMatch(/unknown key offerGb/);
    expect(refused({ ...base, s3Endpoint: 'x' })).toMatch(/unknown key s3Endpoint/);
  });

  it('stops on a wrong type, naming the key', () => {
    expect(refused({ ...base, offerGB: '2' })).toMatch(/offerGB must be a number/);
    expect(refused({ ...base, offerGB: 0 })).toMatch(/offerGB must be a number above 0/);
    expect(refused({ ...base, leaving: 'yes' })).toMatch(/leaving must be true or false/);
    expect(refused({ ...base, refuse: ["../x"] })).toMatch(/refuse must be a list of file addresses/);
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

describe('an account behind the node', () => {
  const s3 = { endpoint: 'https://192.168.1.20:9000', bucket: 'my-blocks', region: 'eu-central-1' };
  const budget = { period: 'month', downloadBytes: '500GB', reads: 1_000_000, writes: 'unlimited' };
  const account = { ...base, s3, localGB: 20, budget };

  it('absent: the local disk alone, as before', () => {
    const c = parse(base);
    expect([c.s3, c.localGB, c.budget]).toEqual([undefined, undefined, undefined]);
  });

  it('reads the account, the disk in front of it and every limit', () => {
    const c = parse({ ...account, s3: { ...s3, prefix: '/node-1/', pathStyle: false, credentialsFile: '/etc/neuron-storage/s3.json' } });
    expect(c.s3).toEqual({ endpoint: 'https://192.168.1.20:9000', bucket: 'my-blocks', region: 'eu-central-1', prefix: 'node-1', pathStyle: false, credentialsFile: resolve('/etc/neuron-storage/s3.json') });
    expect(c.localGB).toBe(20);
    expect(c.budget).toEqual({ period: 'month', downloadBytes: 500e9, reads: 1_000_000, writes: 'unlimited' });
    expect(parse(account).s3).toMatchObject({ prefix: '', pathStyle: true, credentialsFile: undefined });
  });

  it('no default endpoint, bucket, region or disk; a budget is optional, but one that is given names every limit', () => {
    for (const k of ['endpoint', 'bucket', 'region'] as const) {
      const { [k]: _, ...rest } = s3;
      expect(refused({ ...account, s3: rest })).toMatch(new RegExp(`s3.${k} is missing .*there is no default`));
    }
    const { localGB: _l, ...noLocal } = account;
    expect(refused(noLocal)).toMatch(/localGB is missing/);
    const { budget: _b, ...noBudget } = account;
    expect(parse(noBudget).budget).toEqual({ period: 'month', downloadBytes: 'unlimited', reads: 'unlimited', writes: 'unlimited' });
    expect(refused({ ...account, budget: null })).toMatch(/budget must be an object/);
    for (const k of ['period', 'downloadBytes', 'reads', 'writes'] as const) {
      const { [k]: _, ...rest } = budget;
      expect(refused({ ...account, budget: rest })).toMatch(new RegExp(`budget.${k}`));
    }
  });

  it('localGB and budget alone, without s3, are refused rather than ignored', () => {
    expect(refused({ ...base, localGB: 5 })).toMatch(/localGB is only for an account behind the node/);
    expect(refused({ ...base, budget })).toMatch(/budget is only for an account behind the node/);
  });

  it('unknown keys inside s3 and budget are refused by name; a key is never taken from the settings', () => {
    expect(refused({ ...account, s3: { ...s3, enpoint: 'x' } })).toMatch(/unknown key s3.enpoint/);
    expect(refused({ ...account, budget: { ...budget, download: '5GB' } })).toMatch(/unknown key budget.download/);
    for (const k of ['secretAccessKey', 'accessKeyId', 'secret']) {
      expect(refused({ ...account, s3: { ...s3, [k]: 'x' } })).toMatch(new RegExp(`s3.${k}: the account's key never goes in the settings file`));
      expect(refused({ ...account, [k]: 'x' })).toMatch(new RegExp(`${k}: the account's key never goes in the settings file`));
    }
    for (const k of ['bucket', 'endpoint', 'region', 'prefix']) expect(refused({ ...account, [k]: 'x' })).toMatch(new RegExp(`${k} belongs inside s3`));
  });

  it('stops on a wrong value, naming the key', () => {
    for (const endpoint of ['s3.example.com', 'ftp://s3.example.com', 'https://user:pw@s3.example.com', 'https://s3.example.com/path', 'https://s3.example.com?x=1']) {
      expect(refused({ ...account, s3: { ...s3, endpoint } })).toMatch(/s3.endpoint must be/);
    }
    expect(refused({ ...account, s3: { ...s3, bucket: 'My_Bucket' } })).toMatch(/s3.bucket must be/);
    expect(refused({ ...account, s3: { ...s3, prefix: 'a/../b' } })).toMatch(/s3.prefix must be/);
    expect(refused({ ...account, s3: { ...s3, pathStyle: 'yes' } })).toMatch(/s3.pathStyle must be true or false/);
    expect(refused({ ...account, s3: { ...s3, credentialsFile: 'key.json' } })).toMatch(/s3.credentialsFile must be an absolute path/);
    expect(refused({ ...account, s3: { ...s3, credentialsFile: join(base.dataDir, 'key.json') } })).toMatch(/must not be inside blocksDir or dataDir/);
    expect(refused({ ...account, localGB: 0 })).toMatch(/localGB must be a number above 0/);
    expect(refused({ ...account, budget: { ...budget, period: 'week' } })).toMatch(/budget.period must be "day" or "month"/);
    expect(refused({ ...account, budget: { ...budget, reads: '5GB' } })).toMatch(/budget.reads is not a whole number/);
    expect(refused({ ...account, budget: { ...budget, downloadBytes: -1 } })).toMatch(/budget.downloadBytes is not a whole number/);
    expect(refused({ ...account, budget: { ...budget, writes: null } })).toMatch(/budget.writes must be a number or "unlimited"/);
    expect(refused({ ...account, s3: 'https://s3.example.com' })).toMatch(/s3 must be an object/);
  });

  it('only a server of the operator\'s own: rented storage is refused, whatever its name looks like', () => {
    const rented = ['https://s3.eu-central-1.amazonaws.com', 'https://x.r2.cloudflarestorage.com', 'https://s3.example.com', 'https://52.95.1.1',
      'https://172.32.0.1', 'https://172.15.0.1', 'https://100.128.0.1', 'https://192.169.0.1', 'https://[2600:1f00::1]', 'https://[fec0::1]',
      'http://127.0.0.1.example.com', 'https://10.0.0.1.example.com', 'https://local.example.com', 'https://amazonaws.com.', 'https://localhost.example.com', 'https://[::ffff:52.95.1.1]'];
    for (const endpoint of rented) {
      expect([endpoint, ownNetwork(endpoint)]).toEqual([endpoint, false]);
      expect(refused({ ...account, s3: { ...s3, endpoint, allowHttp: true } })).toMatch(/s3.endpoint must be a server of your own .*rented storage/);
    }
    for (const endpoint of ['https://10.1.2.3:9000', 'https://172.16.0.1', 'https://172.31.255.1', 'https://192.168.1.20', 'https://169.254.3.4', 'https://100.64.0.1',
      'https://[fd12:3456::1]:9000', 'https://[fe80::1]', 'https://nas.local', 'https://S3.LAN:9000', 'https://box.home.arpa', 'https://floci:4566', 'http://127.0.0.1:4566', 'https://localhost']) {
      expect([endpoint, ownNetwork(endpoint)]).toEqual([endpoint, true]);
    }
  });

  it('plain http only to this machine, or when the operator writes allowHttp: anyone on the way could read the key id and change answers', () => {
    for (const endpoint of ['http://s3.home.arpa', 'http://192.168.1.20:9000', 'http://minio:9000']) {
      expect(refused({ ...account, s3: { ...s3, endpoint } })).toMatch(/s3.endpoint is http:\/\/.*allowHttp/);
      expect(parse({ ...account, s3: { ...s3, endpoint, allowHttp: true } }).s3!.endpoint).toBe(endpoint);
      expect(refused({ ...account, s3: { ...s3, endpoint, allowHttp: false } })).toMatch(/s3.endpoint is http:\/\//);
    }
    for (const endpoint of ['http://127.0.0.1:9000', 'http://localhost:9000', 'http://[::1]:9000', 'https://192.168.1.20:9000']) {
      expect(parse({ ...account, s3: { ...s3, endpoint } }).s3!.endpoint).toBe(endpoint);
    }
    expect(refused({ ...account, s3: { ...s3, allowHttp: 'yes' } })).toMatch(/s3.allowHttp must be true or false/);
    expect(refused({ ...account, allowHttp: true })).toMatch(/allowHttp belongs inside s3/);
  });

  it('refuses the account\'s key in the environment, naming the variable and never its value', () => {
    expect(secretEnvError({ PATH: '/bin', AWS_REGION: 'eu-west-1' })).toBeUndefined();
    for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) {
      const m = secretEnvError({ [k]: 'hunter2-value' });
      expect(m).toMatch(new RegExp(k));
      expect(m).not.toMatch(/hunter2/);
    }
  });
});
