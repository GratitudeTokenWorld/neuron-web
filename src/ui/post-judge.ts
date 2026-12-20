/**
 * The device-side step after a judged session passes (D14): the custody
 * canonical from the judge's sample frames. Kept apart from capture.ts so its
 * deadline and failure paths are tested without a DOM. Every outcome is a
 * value — never a pending promise or an escaping throw — because the caller's
 * spinner stays up until one arrives (TESTPLAN T1, 2026-12-20: a phone sat on
 * "Captured" here, with nothing logged anywhere).
 */
import type { FaceMap } from '../core/face-verify';

/**
 * Generous on purpose: the nets are warmed before the camera starts
 * (face-verify.ts loadModels), so this runs warm — 0.26–0.74 s for three frames
 * on a desktop at 1–6× CPU throttle (MEASURED, scripts/facemap-cold.mts); cold,
 * before the warm-up, 6.1–7.8 s. 30 s is ~40× the slowest warm figure, and far
 * inside the attestation window the spot-check still needs (15 min).
 */
export const TEMPLATE_DEADLINE_MS = 30_000;

/**
 * Loading AND warming the nets before the camera starts (face-verify.ts
 * loadModels): ~6 MB of weights (48 s at 1 Mbit/s) plus the warm-up, 7.5–9.1 s
 * on a desktop at 1–6× CPU throttle (MEASURED, scripts/facemap-cold.mts). A device past this cannot finish a
 * session either; it is told so instead of spinning.
 */
export const MODELS_DEADLINE_MS = 120_000;

/** loadModels() under MODELS_DEADLINE_MS; throws a sentence a person can act on. */
export async function modelsReady(load: () => Promise<void>, ms: number = MODELS_DEADLINE_MS): Promise<void> {
  if (await withDeadline(load(), ms) === 'timeout') {
    throw new Error(`Face recognition did not start on this device within ${Math.round(ms / 1000)} s. Reload the page and try again, or use another browser.`);
  }
}

export type TemplateFailure =
  | { kind: 'quality' }
  | { kind: 'multi' }
  | { kind: 'capture' }
  | { kind: 'template'; reason: 'timeout' | 'error'; detail?: string };

/** `p`, or 'timeout' after `ms` — the timer is cleared either way. */
export async function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<'timeout'>(r => { timer = setTimeout(() => r('timeout'), ms); })]);
  } finally { clearTimeout(timer); }
}

export async function computeTemplate(
  compute: () => Promise<FaceMap | 'low-quality' | 'multi' | null>,
  ms: number = TEMPLATE_DEADLINE_MS,
): Promise<{ faceMap: FaceMap } | { failure: TemplateFailure }> {
  let r: FaceMap | 'low-quality' | 'multi' | null | 'timeout';
  try {
    r = await withDeadline(compute(), ms);
  } catch (e) {
    return { failure: { kind: 'template', reason: 'error', detail: e instanceof Error ? e.message : String(e) } };
  }
  if (r === 'timeout') return { failure: { kind: 'template', reason: 'timeout' } };
  if (r === 'low-quality') return { failure: { kind: 'quality' } };
  if (r === 'multi') return { failure: { kind: 'multi' } };
  if (!r) return { failure: { kind: 'capture' } };
  return { faceMap: r };
}
