/**
 * Test-only: point every relay data path at a fresh temp dir BEFORE config.ts
 * evaluates. Import it FIRST in each relay test file — ESM evaluates imports in
 * order, so this runs before any module that reads RELAY_DATA_DIR, and no test
 * can write to (or read) the real `.relay-data/`, which holds live identity
 * keys and biometrics.
 */

import { mkdtempSync, rmSync } from 'fs';
import { afterAll } from 'vitest';
import { tmpdir } from 'os';
import { join } from 'path';

export const TEST_DATA_DIR = mkdtempSync(join(tmpdir(), 'neuron-relay-test-'));
process.env.RELAY_DATA_DIR = TEST_DATA_DIR;
// Every *_FILE override would bypass the temp dir; a test run must not inherit one.
for (const k of Object.keys(process.env)) {
  if (k.endsWith('_FILE')) delete process.env[k];
}
// Archive on, quiet logs, no peers: tests never reach the network.
delete process.env.ARCHIVE;
delete process.env.DEBUG_ARCHIVE;
delete process.env.PEER_RELAYS;
delete process.env.TRUSTED_PROXIES;
// A LOCAL_ONLY shell would make admission trust the relay's own key (server.ts).
delete process.env.LOCAL_ONLY;
delete process.env.REQUIRED_ATTESTERS;

// Removed after the importing file's tests (a top-level hook registers on that
// file). The short wait lets fire-and-forget persists (wipe, slot release) land.
afterAll(async () => {
  await new Promise(r => setTimeout(r, 100));
  try { rmSync(TEST_DATA_DIR, { recursive: true, force: true }); } catch { /* best effort */ }
});
