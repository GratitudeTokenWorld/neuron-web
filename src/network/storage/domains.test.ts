import { describe, it, expect } from 'vitest';
import { CORRELATION_RETAIN_MS } from '../../engine/content/failure-domain';
import { FailureDomains } from './domains';

function domains(known: Set<string>): FailureDomains {
  return new FailureDomains({
    knownProviders: () => known,
    providerOf: pub => (known.has(pub) ? {} : undefined),
    humanOf: pub => pub,
  });
}

describe('FailureDomains — co-failure history is outsider-keyed, so it is bounded', () => {
  it('records nothing for a provider nobody knows', () => {
    const d = domains(new Set(['p1']));
    d.record('p1', false);
    for (let i = 0; i < 100; i++) d.record(`made-up-${i}`, false);
    expect(d.trackedHolders()).toBe(1);
  });

  it('sweep forgets holders silent for the whole retention window', () => {
    const d = domains(new Set(['old', 'fresh']));
    const now = 10 * CORRELATION_RETAIN_MS;
    d.record('old', false, now - 2 * CORRELATION_RETAIN_MS);
    d.record('fresh', false, now);
    expect(d.sweep(now)).toBe(1);
    expect(d.trackedHolders()).toBe(1);
  });

  it('sweep forgets providers that are no longer known, calibrated or not', () => {
    const known = new Set(['p1', 'p2']);
    const d = domains(known);
    const now = Date.now();
    d.record('p1', true, now);
    d.record('p2', false, now);
    known.delete('p2');                      // deregistered / fell out of discovery
    expect(d.sweep(now)).toBe(1);
    expect(d.trackedHolders()).toBe(1);
  });
});
