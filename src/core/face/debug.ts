/**
 * `[face]` trace. `localStorage.neuron_debug = '1'`: one EVENT line per outcome
 * (quality, calibration, aborts, timeouts, recovery match); `'2'` adds the
 * per-frame stream (~15 lines/s) threshold tuning needs (ARCHITECTURE.md §10.6).
 * Exported so face-store logs the recovery distance on the same channel.
 */
export function debugMetrics(msg: string): void {
  try {
    const v = localStorage.getItem('neuron_debug');
    if (v === '1' || v === '2') console.log(`[face] ${msg}`);
  } catch { /* no localStorage */ }
}

/** Per-frame tier — only at neuron_debug='2' (see debugMetrics). */
export function debugFrames(msg: string): void {
  try { if (localStorage.getItem('neuron_debug') === '2') console.log(`[face] ${msg}`); } catch { /* no localStorage */ }
}

/**
 * The two trace tiers, injected into the pure decision modules so they log on
 * the same channel without touching storage themselves (tests pass a recorder).
 */
export interface FaceLog {
  metrics(msg: string): void;
  frames(msg: string): void;
}

export const NO_LOG: FaceLog = { metrics: () => {}, frames: () => {} };

export const CONSOLE_LOG: FaceLog = { metrics: debugMetrics, frames: debugFrames };
