import { TEST_DATA_DIR } from './test-data-dir.js';
import { spawn } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { expect, it } from 'vitest';
import { ENGINE_BLOCKS_FILES } from './config.js';

it('a relay that cannot read its archive says so and ends with code 1, so pm2 shows it', async () => {
  writeFileSync(ENGINE_BLOCKS_FILES.testnet, 'not an archive');
  const p = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./server.ts', import.meta.url))], {
    env: { ...process.env, RELAY_DATA_DIR: TEST_DATA_DIR, PORT: '39390', RELAY_LISTEN: '127.0.0.1', JUDGE: '0' }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let said = '';
  p.stderr.on('data', d => { said += d; });
  const late = setTimeout(() => p.kill('SIGKILL'), 120_000);
  const code = await new Promise(ok => p.once('close', ok));
  clearTimeout(late);
  expect(code).toBe(1);
  expect(said).toMatch(/FATAL: not started: .*relay-engine-blocks-testnet\.bin is unreadable/);
  expect(readFileSync(ENGINE_BLOCKS_FILES.testnet, 'utf8')).toBe('not an archive');
}, 150_000);
