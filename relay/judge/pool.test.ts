import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { workerExecArgv, MODEL_DIR } from './pool.js';

/**
 * The detector worker parses attacker bytes, so it runs where the relay's
 * secrets cannot be read. This runs code under the worker's exact flags and
 * asks what it may touch. (relay/config.ts stands in for the .relay-* files:
 * same directory tree, not a secret — the test never opens a real one.)
 */
const ROOT = path.resolve(MODEL_DIR, '..', '..');

function underWorkerFlags(code: string): string {
  const r = spawnSync(process.execPath, [...workerExecArgv(), '-e', code], { env: {}, encoding: 'utf8', timeout: 20_000 });
  return (r.stdout + r.stderr).trim();
}

const attempt = (expr: string) => `try { ${expr}; console.log('ALLOWED') } catch (e) { console.log(e.code || e.message) }`;

describe('detector worker permissions', () => {
  it('cannot read the relay outside node_modules and the models', () => {
    const p = JSON.stringify(path.join(ROOT, 'relay', 'config.ts'));
    expect(underWorkerFlags(attempt(`require('fs').readFileSync(${p})`))).toBe('ERR_ACCESS_DENIED');
    expect(underWorkerFlags(attempt(`require('fs').readdirSync(${JSON.stringify(ROOT)})`))).toBe('ERR_ACCESS_DENIED');
  });

  it('can read the models it needs', () => {
    expect(underWorkerFlags(attempt(`require('fs').readdirSync(${JSON.stringify(MODEL_DIR)})`))).toBe('ALLOWED');
  });

  it('cannot write, spawn processes or start threads', () => {
    const out = path.join(MODEL_DIR, 'x.tmp');
    expect(underWorkerFlags(attempt(`require('fs').writeFileSync(${JSON.stringify(out)}, 'x')`))).toBe('ERR_ACCESS_DENIED');
    expect(underWorkerFlags(attempt(`require('child_process').execSync('echo hi')`))).toBe('ERR_ACCESS_DENIED');
    expect(underWorkerFlags(attempt(`new (require('worker_threads').Worker)('1', { eval: true })`))).toBe('ERR_ACCESS_DENIED');
  });
});
