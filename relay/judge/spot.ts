/**
 * The spot-check (D14): a second relay re-judges frames IT drew from a judged
 * session, after the judge's receipt fixed every frame by hash. Independent
 * evidence, not a countersignature (d0-d14 §5: a countersigned verdict or a
 * detector-only sample collapses 2-of-N to 1-of-N): this relay runs its own
 * detector on the frames, and re-runs the SAME pure decisions the judge ran on
 * them — the depth sweep's legs (sweepLeg), the neutral baseline
 * (framingIssue, yawStable, neutralFrom), one whole action replayed through
 * ChallengeDetector at the judge's recorded times — then computes its own
 * descriptor, checks the depth-sweep and rest frames are that human, and runs
 * its own 1:N gate.
 *
 * What it does NOT prove (ARCHITECTURE §10.6): that the frames came from a
 * live camera at those times — timing and the frames it did not draw are the
 * judge's word. A rogue judge plus recorded video of a real stranger passes
 * here; this relay's 1:N gate still allows that stranger's face only FACE_MAX
 * accounts.
 */
import type { Analyzer, Detection } from './analyzer.js';
import { frameAllowed, sha256Hex } from './frames.js';
import { framingIssue, LEGS, neutralFrom, sweepLeg, yawStable } from '../../src/core/face/calibration.js';
import { ChallengeDetector } from '../../src/core/face/challenges.js';
import type { ChallengeAction } from '../../src/core/face/cues.js';
import { metricsOf, rollDegrees, type FaceMetrics } from '../../src/core/face/landmarks.js';
import { averageDescriptors, classifySpread, compareFaces, descriptorSpread } from '../../src/core/face/matching.js';
import type { JudgeReceipt, SpotDraw } from '../../src/core/judge-protocol.js';

/** `sweepMax` / `restMax`: largest distances from this relay's canonical, for the log (T1 measures the gate with them). */
export type SpotResult = { ok: true; descriptor: number[]; sweepMax: number; restMax: number } | { ok: false; reason: string; sweepMax?: number; restMax?: number };

const sizeOf = (d: Detection) => ({ videoWidth: d.width, videoHeight: d.height });

/**
 * `frames`: index → the bytes the client uploaded. Every drawn index must be
 * present and hash to the receipt's record before anything decodes it.
 */
export async function runSpotCheck(
  det: Analyzer, receipt: JudgeReceipt, draw: SpotDraw, frames: ReadonlyMap<number, Uint8Array>,
): Promise<SpotResult> {
  for (const i of draw.indices) {
    const b = frames.get(i);
    if (!b) return { ok: false, reason: `frame ${i} missing` };
    if (sha256Hex(b) !== receipt.frames[i]!.h) return { ok: false, reason: `frame ${i} is not the frame the judge analysed` };
    if (!frameAllowed(b)) return { ok: false, reason: `frame ${i} refused before decoding` };
  }
  const seg = receipt.segments;
  const withDescriptor = new Set([...seg.legs, ...seg.samples, ...draw.rests]);
  const seen = new Map<number, Detection>();
  for (const i of draw.indices) {
    const a = await det.analyze(frames.get(i)!, receipt.frames[i]!.s, withDescriptor.has(i), receipt.frames[i]!.c ? 'contrast' : 'plain');
    if (a) seen.set(i, a);
  }
  const one = (i: number): Detection | null => {
    const d = seen.get(i);
    return d && d.count === 1 && d.pts ? d : null;
  };
  const metrics = (i: number): FaceMetrics | null => {
    const d = one(i);
    return d ? metricsOf(d.pts!, sizeOf(d)) : null;
  };

  // Exactly one face wherever the judge needed one; more than one anywhere drawn ends it.
  for (const i of draw.indices) if ((seen.get(i)?.count ?? 0) > 1) return { ok: false, reason: `more than one face in frame ${i}` };
  for (const i of [...seg.legs, ...seg.baseline, ...seg.samples, ...draw.rests]) {
    if (!one(i)) return { ok: false, reason: `no single face in frame ${i}` };
  }

  // Depth sweep: each leg judged from its start frame to its confirming frame, as calibration did.
  for (let l = 0; l < LEGS.length; l++) {
    const a = metrics(seg.legs[l]!)!, b = metrics(seg.legs[l + 1]!)!;
    if (!sweepLeg(LEGS[l]!.in, b, a.frac, a.shape).confirmed) return { ok: false, reason: `depth leg ${l + 1} not confirmed` };
  }

  // Baseline: framed, level, frontal and stable — then the neutral, as calibration took it.
  const base = seg.baseline.map(i => metrics(i)!);
  for (const i of seg.baseline) {
    const d = one(i)!;
    if (framingIssue(metrics(i)!, rollDegrees(d.pts!))) return { ok: false, reason: `baseline frame ${i} not framed` };
  }
  if (!yawStable(base)) return { ok: false, reason: 'baseline not stable' };
  const neutral = neutralFrom(base);

  // One whole action, replayed: no-face frames skipped exactly as the judge skipped them.
  const detector = new ChallengeDetector(draw.action.action as ChallengeAction, neutral);
  let passed = false;
  for (let i = draw.action.from; i <= draw.action.pass && !passed; i++) {
    const m = metrics(i);
    if (!m) continue;
    passed = detector.step(m, receipt.frames[i]!.t).kind === 'pass';
  }
  if (!passed) return { ok: false, reason: `action ${draw.action.action} not reproduced` };

  // Our own descriptor, and the same human at rest throughout.
  const samples = seg.samples.map(i => one(i)!.descriptor);
  if (samples.some(d => !d)) return { ok: false, reason: 'no descriptor on a sample frame' };
  if (classifySpread(descriptorSpread(samples as number[][]).max) === 'reject') return { ok: false, reason: 'samples disagree' };
  const canonical = averageDescriptors(samples as number[][]);
  // The sweep is what a picture cannot pass: its frames must be the sampled human.
  const dist = (i: number) => { const d = one(i)!.descriptor; return d ? compareFaces(d, canonical) : null; };
  const sweep = seg.legs.map(dist), rest = draw.rests.map(dist);
  const max = (cs: ({ distance: number } | null)[]) => Math.max(...cs.map(c => c?.distance ?? Infinity));
  const sweepMax = max(sweep), restMax = max(rest);
  const badSweep = sweep.findIndex(c => !c?.match);
  if (badSweep >= 0) return { ok: false, reason: `depth-sweep frame ${seg.legs[badSweep]} is not the sampled face`, sweepMax, restMax };
  const badRest = rest.findIndex(c => !c?.match);
  if (badRest >= 0) return { ok: false, reason: `rest frame ${draw.rests[badRest]} is not the sampled face`, sweepMax, restMax };
  return { ok: true, descriptor: canonical, sweepMax, restMax };
}
