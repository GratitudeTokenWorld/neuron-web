import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { EXIT_CONFIG, MIN_NODE_MAJOR, nodeVersionError } from './program-config';
import { STOP_WITHIN_MS } from './program-process';

/** scripts/neuron-storage.service and scripts/setup-storage-node.sh, as an operator installs them. */
const unit = readFileSync(new URL('../../scripts/neuron-storage.service', import.meta.url), 'utf8');
const setup = readFileSync(new URL('../../scripts/setup-storage-node.sh', import.meta.url), 'utf8');
const directives = (text: string) => text.split('\n').filter(l => /^[A-Za-z]+=/.test(l));
const value = (key: string) => directives(unit).filter(l => l.startsWith(`${key}=`)).map(l => l.slice(key.length + 1));

const DEV = /\b(LOCAL_ONLY|TEST_FACE|STORAGE_TIMING|REQUIRED_ATTESTERS|RECALL_AFTER_MS|DEV_ATTESTERS|BOOTSTRAP_ADDRS)\b/;

describe('the systemd unit and the setup script', () => {
  it('set no development switch', () => {
    expect('Environment=TEST_FACE=1').toMatch(DEV);   // the check can match
    expect(unit).not.toMatch(DEV);
    expect(setup).not.toMatch(DEV);
  });

  it('restart on failure after a delay, but not on a setting the operator must fix', () => {
    expect(value('Restart')).toEqual(['on-failure']);
    expect(parseInt(value('RestartSec')[0]!, 10)).toBeGreaterThanOrEqual(5);
    expect(value('RestartPreventExitStatus')).toEqual([String(EXIT_CONFIG)]);
  });

  it('never reach a start limit: a relay outage must not leave the node stopped for good', () => {
    // Exit 1 while the relays do not answer; any burst within an interval is reached by an outage long enough.
    expect(value('StartLimitIntervalSec')).toEqual(['0']);
    expect(value('StartLimitBurst')).toEqual([]);
    expect(parseInt(value('RestartMaxDelaySec')[0]!, 10)).toBeGreaterThanOrEqual(1);
    expect(parseInt(value('RestartSteps')[0]!, 10)).toBeGreaterThanOrEqual(1);
  });

  it('the program sets its own umask before anything writes, as the unit does', () => {
    const main = readFileSync(new URL('./headless-program-main.ts', import.meta.url), 'utf8');
    const body = main.slice(main.indexOf('async function main'));
    expect(body.indexOf('process.umask(0o077)')).toBeGreaterThan(0);
    // Before the settings are read and anything is imported that could write.
    expect(body.indexOf('process.umask(0o077)')).toBeLessThan(body.indexOf('readConfig('));
  });

  it('give no default account, and never take its key from the environment', () => {
    expect('Environment=AWS_SECRET_ACCESS_KEY=x').toMatch(/^Environment=(AWS|S3)_/m);   // the check can match
    expect(directives(unit).join('\n')).not.toMatch(/^Environment=(AWS|S3)_/m);
    expect(`${unit}${setup}`).not.toMatch(/"(endpoint|bucket)"\s*:/);
    expect(value('LoadCredential')).toEqual([]);   // an option the operator turns on, never on by default
    // A key in the environment is refused where the account is opened (program-account.test.ts).
  });

  it('run says the start went on to run, or every restart after it would wait before listing the account (program-dirs.ts)', () => {
    const program = readFileSync(new URL('./headless-program.ts', import.meta.url), 'utf8');
    const body = program.slice(program.indexOf('export async function runCommand'), program.indexOf('export async function runUntilSignal'));
    expect(body.indexOf('await store.running()')).toBeGreaterThan(body.indexOf('serveStatus('));
  });

  it('the setup script and the program ask for the same Node, and the program says so before it loads anything', () => {
    expect(setup).toContain(`"$NODE_MAJOR" -ge ${MIN_NODE_MAJOR} ]`);
    expect(nodeVersionError('22.24.0')).toMatch(/Node.js 24 or later is needed \(this is 22.24.0\)/);
    expect([nodeVersionError('24.0.0'), nodeVersionError('26.15.1')]).toEqual([undefined, undefined]);
  });

  it('give the clean stop its time before the kill', () => {
    expect(parseInt(value('TimeoutStopSec')[0]!, 10) * 1000).toBeGreaterThan(STOP_WITHIN_MS);
    expect(value('KillSignal').every(s => s === 'SIGTERM' || s === 'SIGINT')).toBe(true);
  });

  it('run as their own user, hardened without what breaks Node and its WebRTC library', () => {
    expect(value('User')).toEqual(['neuron-storage']);
    expect(value('NoNewPrivileges')).toEqual(['yes']);
    expect(value('ProtectSystem')).toEqual(['strict']);
    expect(value('UMask')).toEqual(['0077']);
    expect(value('CapabilityBoundingSet')).toEqual(['']);
    // Node's JIT needs writable executable memory; WebRTC lists interfaces over netlink.
    expect(value('MemoryDenyWriteExecute')).toEqual([]);
    expect(value('RestrictAddressFamilies')[0]!.split(' ')).toEqual(expect.arrayContaining(['AF_UNIX', 'AF_INET', 'AF_INET6', 'AF_NETLINK']));
    expect(value('PrivateNetwork')).toEqual([]);
  });

  it('the setup script makes only parents, mode 0700, and never one of the three directories itself', () => {
    expect(setup).toMatch(/install -d -m 0700 -o "\$SVC_USER" -g "\$SVC_USER" "\$parent"/);
    expect(setup).not.toMatch(/mkdir[^\n]*(BLOCKS_DIR|DATA_DIR|MARK_DIR)/);
    // The default blocks directory's parent IS the data directory.
    expect(setup).toMatch(/case "\$parent" in\s+"\$DATA_DIR"\|"\$MARK_DIR"\|"\$BLOCKS_DIR"\) ;;\s+\*\) \[ -d "\$parent" \] \|\| install/);
    expect(setup).not.toMatch(/offerGB"?\s*:/);   // no default offer
    expect(setup).toMatch(/^set -euo pipefail$/m);
  });
});
