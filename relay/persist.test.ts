import { TEST_DATA_DIR } from './test-data-dir.js';
import { describe, it, expect, vi } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { syncDir } from '../src/storage/sync-dir.js';
import { atomicWrite, durableSaver, writeDurably } from './persist.js';
import * as config from './config.js';
import { loadAccounts } from './accounts.js';
import { loadEngineBlocks } from './engine-blocks.js';
import { loadFaceDB } from './face.js';
import { loadFiles } from './files.js';
import { loadHolderLists } from './holder-lists.js';
import { getGeneration, loadGeneration, loadOperators } from './generation.js';
import { loadOrCreateAttesterKey, loadOrCreatePrivKey, loadOrCreateSigningKey } from './identity-keys.js';
import { loadKeyBlobs } from './keyblobs.js';
import { loadRecoveryShares } from './recovery.js';
import { loadSendOutcomes } from './send-outcomes.js';
import { loadSubCuts } from './sub-cuts.js';
import { loadUnseen } from './unseen-locks.js';
import { loadUbiPot } from './ubi-pot.js';
import { loadAttendance } from './attendance.js';
import { loadDayChecks } from './day-checks.js';
import { loadUsernames } from './usernames.js';

vi.mock('../src/storage/sync-dir.js', () => ({ syncDir: vi.fn(async () => {}) }));

describe('atomicWrite', () => {
  it('flushes the directory once the new file has its name, and fails if that fails', async () => {
    const f = join(TEST_DATA_DIR, 'named.json');
    vi.mocked(syncDir).mockImplementationOnce(async dir => { expect(dir).toBe(TEST_DATA_DIR); expect(readFileSync(f, 'utf8')).toBe('1'); });
    vi.mocked(syncDir).mockClear();
    await writeDurably(f, '1');
    expect(syncDir).toHaveBeenCalledTimes(1);
    vi.mocked(syncDir).mockRejectedValueOnce(new Error('EIO'));
    await expect(writeDurably(f, '2')).rejects.toThrow('EIO');
  });

  it('writes the file, keeps the previous copy as .bak, and leaves no .tmp behind', async () => {
    const f = join(TEST_DATA_DIR, 'store.json');
    await atomicWrite(f, '{"v":1}');
    expect(readFileSync(f, 'utf8')).toBe('{"v":1}');
    expect(existsSync(`${f}.bak`)).toBe(false);   // first write: nothing to roll back to
    await atomicWrite(f, '{"v":2}');
    expect(readFileSync(f, 'utf8')).toBe('{"v":2}');
    expect(readFileSync(`${f}.bak`, 'utf8')).toBe('{"v":1}');
    expect(existsSync(`${f}.tmp`)).toBe(false);
  });

  it('logs and swallows a failure rather than throwing into a timer', async () => {
    const f = join(TEST_DATA_DIR, 'no-such-dir', 'x.json');
    await expect(atomicWrite(f, '{}')).resolves.toBeUndefined();
    expect(existsSync(f)).toBe(false);
  });
});

describe('durableSaver — what a referee awaits before its signature leaves', () => {
  it('a second save during the first one\'s write resolves only once the file holds its change too', async () => {
    const f = join(TEST_DATA_DIR, 'durable.json');
    let v = 1;
    const s = durableSaver(f, () => String(v));
    s.mark();
    const first = s.save();
    v = 2; s.mark();
    const second = s.save(), third = s.save();
    await third;                                  // nothing newly marked, and still after the write it depends on
    expect(readFileSync(f, 'utf8')).toBe('2');
    await Promise.all([first, second]);
  });

  it('rejects when the disk refuses, and keeps what it could not write for the next save', async () => {
    const s = durableSaver(join(TEST_DATA_DIR, 'no-such-dir', 'x.json'), () => 'kept');
    s.mark();
    await expect(s.save()).rejects.toThrow();
    const f = join(TEST_DATA_DIR, 'later.json');
    await s.save(f);
    expect(readFileSync(f, 'utf8')).toBe('kept');
  });
});

describe('every store stops the relay on a file it cannot read, and leaves the file as it was (S61)', () => {
  const stores: [string, string, () => Promise<unknown>][] = [
    ['faces', config.FACE_DB_FILE, loadFaceDB],
    ['testnet blocks', config.ENGINE_BLOCKS_FILES.testnet, loadEngineBlocks],
    ['mainnet blocks', config.ENGINE_BLOCKS_FILES.mainnet, loadEngineBlocks],
    ['recovery shares', config.RECOVERY_SHARES_FILE, loadRecoveryShares],
    ['usernames', config.USERNAMES_FILE, loadUsernames],
    ['key blobs', config.KEYBLOBS_FILE, loadKeyBlobs],
    ['accounts', config.ACCOUNTS_FILE, loadAccounts],
    ['file index', config.FILES_FILE, loadFiles],
    ['holder lists', config.HOLDER_LISTS_FILE, loadHolderLists],
    ['generation', config.GENERATION_FILE, loadGeneration],
    ['operators', config.OPERATORS_FILE, loadOperators],
    ['send outcomes', config.SEND_OUTCOMES_FILE.replace(/\.json$/, '.log'), loadSendOutcomes],
    ['sub cuts', config.SUB_CUTS_FILE, loadSubCuts],
    ['unseen locks', config.UNSEEN_LOCKS_FILE, loadUnseen],
    ['ubi pot', config.UBI_POT_FILE, loadUbiPot],
    ['attendance', config.ATTENDANCE_FILE, loadAttendance],
    ['who was heard', config.HEARD_FILE, loadAttendance],
    ['the drawn checks', config.DAY_CHECKS_FILE, loadDayChecks],
    ['attester key', config.ATTESTER_KEY_FILE, loadOrCreateAttesterKey],
    ['signing key', config.SIGNING_KEY_FILE, loadOrCreateSigningKey],
    ['peer key', config.PEER_ID_FILE, loadOrCreatePrivKey],
  ];
  it.each(stores)('%s', async (_name, file, load) => {
    for (const bad of ['[{"cut off', '{}']) {
      writeFileSync(file, bad);
      await expect(load(), bad).rejects.toThrow();
      expect(readFileSync(file, 'utf8')).toBe(bad);
    }
    rmSync(file);
    await expect(load()).resolves.not.toThrow();   // none yet: a new relay
  });

  it('an identity key is the same after a restart, and generation 0 is only a relay that never had one', async () => {
    const first = await loadOrCreateAttesterKey();
    expect((await loadOrCreateAttesterKey()).pub).toBe(first.pub);
    writeFileSync(config.GENERATION_FILE, '8');
    await loadGeneration();
    expect(getGeneration()).toBe(8);
  });
});
