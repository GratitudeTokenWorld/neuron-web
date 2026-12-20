import { describe, it, expect } from 'vitest';
import { computeTemplate, modelsReady, withDeadline } from './post-judge';
import type { FaceMap } from '../core/face-verify';

/**
 * TESTPLAN T1 2026-12-20: after a judged pass the phone sat on "Captured" —
 * the template step had no deadline and no failure path of its own. Each
 * outcome here must come back as a value the UI renders, within the deadline.
 */
const never = <T>() => new Promise<T>(() => {});
const map: FaceMap = { canonical: [0.1], quantized: [1], hash: 'h', samples: 3, createdAt: 1 };

describe('computeTemplate: the step after a judged pass', () => {
  it('a step that never settles is a timeout failure within the deadline, not a spinner', async () => {
    const t0 = Date.now();
    const r = await computeTemplate(() => never(), 150);
    expect(r).toEqual({ failure: { kind: 'template', reason: 'timeout' } });
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('a throw (WebGL lost, decode failure) is a failure with its message, never an escaping rejection', async () => {
    const r = await computeTemplate(() => Promise.reject(new Error('webgl context lost')), 1_000);
    expect(r).toEqual({ failure: { kind: 'template', reason: 'error', detail: 'webgl context lost' } });
  });

  it('maps the detector verdicts to the failures the UI already words', async () => {
    expect(await computeTemplate(async () => 'multi', 1_000)).toEqual({ failure: { kind: 'multi' } });
    expect(await computeTemplate(async () => 'low-quality', 1_000)).toEqual({ failure: { kind: 'quality' } });
    expect(await computeTemplate(async () => null, 1_000)).toEqual({ failure: { kind: 'capture' } });
    expect(await computeTemplate(async () => map, 1_000)).toEqual({ faceMap: map });
  });
});

describe('modelsReady: loading and warming before the camera starts', () => {
  it('a load that never finishes throws a sentence a person can act on, within the deadline', async () => {
    await expect(modelsReady(() => never(), 150)).rejects.toThrow(/did not start on this device/);
  });

  it('a load that finishes in time passes', async () => {
    await expect(modelsReady(async () => {}, 1_000)).resolves.toBeUndefined();
  });
});

describe('withDeadline', () => {
  it('returns the value when it comes first, and "timeout" when the clock does', async () => {
    expect(await withDeadline(Promise.resolve(7), 1_000)).toBe(7);
    expect(await withDeadline(never<number>(), 50)).toBe('timeout');
  });
});
