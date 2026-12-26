import { describe, it, expect, beforeAll, vi } from 'vitest';
import { generateKeyPair } from '../../src/engine/core/keys.js';
import { drawSpotCheck, receiptProblem, signReceipt, verifyReceipt, type JudgeReceipt, type SpotDraw } from '../../src/core/judge-protocol.js';
import { judgeSession, challengeOrder, newSessionStats, failureLine, FALLBACK_INPUT, STATIC_RUN, type JudgedSession, type SessionStats } from './session.js';
import { FACE_ABSENCE_LIMIT_FRAMES, FACE_ABSENCE_LIMIT_MS } from '../../src/core/face/presence.js';
import type { Detection, Look } from './analyzer.js';
import { runSpotCheck } from './spot.js';
import { sha256Hex, type FrameSource } from './frames.js';
import { actionsWellFormed, TRANSCRIPT_RULES } from './service.js';
import { descriptorOf, FakeAnalyzer, ScriptedPerson, frameOf, landmarksOf, poseOf as poseOfBytes, REST, type Pose } from './judge-fixtures.test-util.js';
import { ONE_FACE, TURN_BACK, type CaptureCue } from '../../src/core/face/cues.js';

/**
 * The judged session and the spot-check, end to end on a scripted person:
 * what the judge records must be exactly what a second relay can re-judge.
 * Real time (the session's own sleeps and holds): ~15 s for the honest run.
 */

const judgeKey = generateKeyPair();
const fixed = (seq: number[]) => { let i = 0; return (n: number) => seq[i++ % seq.length]! % n; };

async function judged(person: ScriptedPerson, det = new FakeAnalyzer()) {
  const cues: CaptureCue[] = [];
  const r = await judgeSession(det, person, {
    cue: (c) => { cues.push(c); person.onCue(c); },
    steps: () => {},
  }, challengeOrder(), newSessionStats());
  return { r, cues };
}

function receiptFor(s: JudgedSession, over: Partial<JudgeReceipt> = {}): JudgeReceipt {
  return signReceipt({
    purpose: 'open', network: 'testnet', accountId: '02' + 'a'.repeat(64), requestId: 'b'.repeat(32), ticketsDigest: 'c'.repeat(64),
    nullifier: 'ab12cd#0', frames: s.frames, segments: s.segments, issuedAt: Date.now(), judgePub: judgeKey.pub, ...over,
  }, judgeKey.priv);
}

const ACTION_GUIDES = new Set<string>(['smile', 'mouth', 'brow', 'eyes', 'turn']);
const uploads = (person: ScriptedPerson, draw: SpotDraw) => new Map(draw.indices.map(i => [i, person.used[i]!]));

describe('an honest judged session', () => {
  let person: ScriptedPerson;
  let session: JudgedSession;

  beforeAll(async () => {
    person = new ScriptedPerson();
    const { r } = await judged(person);
    if ('failure' in r) throw new Error(`honest session failed: ${JSON.stringify(r.failure)}`);
    session = r;
  }, 90_000);

  it('records every analysed frame by hash, and names the frames of every stage', () => {
    expect(session.frames.length).toBe(person.used.length);
    session.frames.forEach((f, i) => expect(f.h).toBe(sha256Hex(person.used[i]!)));
    expect(session.segments.legs).toHaveLength(4);
    expect(session.segments.baseline).toHaveLength(8);
    expect(session.segments.samples).toHaveLength(3);
    expect(actionsWellFormed(session.segments.actions)).toBe(true);
    expect(session.segments.rests.length).toBeGreaterThan(0);
    expect(session.descriptors).toHaveLength(3);
  });

  it('the receipt is well-formed and verifies; any edit breaks it', () => {
    const r = receiptFor(session);
    expect(receiptProblem(r, TRANSCRIPT_RULES)).toBeUndefined();
    expect(verifyReceipt(r)).toBe(true);
    expect(verifyReceipt({ ...r, nullifier: 'ab12ce#0' })).toBe(false);
    expect(verifyReceipt({ ...r, frames: r.frames.map((f, i) => (i === 3 ? { ...f, t: f.t + 1 } : f)) })).toBe(false);
    expect(verifyReceipt({ ...r, segments: { ...r.segments, samples: [...r.segments.samples].reverse() } })).toBe(false);
  });

  it('a second relay re-judges it — whichever action it draws', async () => {
    const r = receiptFor(session);
    for (let a = 0; a < session.segments.actions.length; a++) {
      const draw = drawSpotCheck(session.segments, fixed([a, 0, 1, 2]))!;
      expect(draw.action).toBe(session.segments.actions[a]);
      const out = await runSpotCheck(new FakeAnalyzer(), r, draw, uploads(person, draw));
      expect(out, draw.action.action).toMatchObject({ ok: true });
    }
  });

  it('asks for far fewer frames than the judge analysed', () => {
    const draw = drawSpotCheck(session.segments, fixed([0, 1, 2, 3]))!;
    expect(draw.indices.length).toBeLessThan(session.frames.length / 2);
  });

  it('a substituted frame is refused by hash before anything decodes it', async () => {
    const r = receiptFor(session);
    const draw = drawSpotCheck(session.segments, fixed([0]))!;
    const up = uploads(person, draw);
    const det = new FakeAnalyzer();
    up.set(draw.indices[2]!, frameOf({ ...REST }));
    const out = await runSpotCheck(det, r, draw, up);
    expect(out.ok).toBe(false);
    expect(det.calls).toBe(0);
  });

  it('a missing frame is refused', async () => {
    const draw = drawSpotCheck(session.segments, fixed([0]))!;
    const up = uploads(person, draw);
    up.delete(draw.indices[0]!);
    expect((await runSpotCheck(new FakeAnalyzer(), receiptFor(session), draw, up)).ok).toBe(false);
  });
});

describe('a rogue judge cannot pass what the frames do not show', () => {
  /** A receipt a compromised judge might sign over frames it chose itself. */
  function forged(frames: Uint8Array[], segments: JudgedSession['segments']): { receipt: JudgeReceipt; frames: Uint8Array[] } {
    const s: JudgedSession = { frames: frames.map(b => ({ h: sha256Hex(b), t: 1000, s: 320 })), segments, descriptors: [] };
    s.frames.forEach((f, i) => { f.t = 1000 + i * 70; });
    return { receipt: receiptFor(s), frames };
  }
  const plan = (n: number) => ({
    legs: [0, 1, 2, 3], baseline: [4, 5, 6, 7, 8, 9, 10, 11],
    actions: ['smile', 'mouth-open', 'raise-brows', 'close-eyes', 'look-left'].map(action => ({ action, from: 12, pass: 12 + n - 1 })),
    rests: [12 + n], samples: [13 + n, 14 + n, 15 + n],
  });

  it('a flat picture moved closer and back: the depth legs do not confirm', async () => {
    const flat: Pose = { ...REST, depth: false };
    const frames = [110, 140, 108, 140].map(span => frameOf({ ...flat, span }));
    for (let i = 0; i < 8; i++) frames.push(frameOf({ ...flat, span: 140 }));
    for (let i = 0; i < 10; i++) frames.push(frameOf({ ...flat, span: 140, smile: true }));
    for (let i = 0; i < 4; i++) frames.push(frameOf({ ...flat, span: 140 }));
    const { receipt, frames: f } = forged(frames, plan(10));
    const draw = drawSpotCheck(receipt.segments, fixed([0, 0, 0, 0]))!;
    const out = await runSpotCheck(new FakeAnalyzer(), receipt, draw, new Map(draw.indices.map(i => [i, f[i]!])));
    expect(out).toEqual({ ok: false, reason: 'depth leg 1 not confirmed' });
  });

  it('a segment labelled "smile" in which nobody smiles is not reproduced', async () => {
    const frames = [110, 140, 108, 140].map(span => frameOf({ ...REST, span }));
    for (let i = 0; i < 8; i++) frames.push(frameOf({ ...REST, span: 140 }));
    for (let i = 0; i < 10; i++) frames.push(frameOf({ ...REST, span: 140 }));
    for (let i = 0; i < 4; i++) frames.push(frameOf({ ...REST, span: 140 }));
    const { receipt, frames: f } = forged(frames, plan(10));
    const draw = drawSpotCheck(receipt.segments, fixed([0, 0, 0, 0]))!;
    const out = await runSpotCheck(new FakeAnalyzer(), receipt, draw, new Map(draw.indices.map(i => [i, f[i]!])));
    expect(out).toEqual({ ok: false, reason: 'action smile not reproduced' });
  });

  it('rest frames of another human than the samples are refused (a splice)', async () => {
    const frames = [110, 140, 108, 140].map(span => frameOf({ ...REST, span }));
    for (let i = 0; i < 8; i++) frames.push(frameOf({ ...REST, span: 140 }));
    for (let i = 0; i < 10; i++) frames.push(frameOf({ ...REST, span: 140, smile: i > 2 }));
    frames.push(frameOf({ ...REST, span: 140, who: 2 }));               // the rest frame
    for (let i = 0; i < 3; i++) frames.push(frameOf({ ...REST, span: 140 }));
    const { receipt, frames: f } = forged(frames, plan(10));
    const draw = drawSpotCheck(receipt.segments, fixed([0, 0, 0, 0]))!;
    const out = await runSpotCheck(new FakeAnalyzer(), receipt, draw, new Map(draw.indices.map(i => [i, f[i]!])));
    expect(out.ok).toBe(false);
    expect((out as { reason: string }).reason).toMatch(/not the sampled face/);
  });

  it('a live head for the sweep, a picture of someone else for the identity: refused at the sweep frames', async () => {
    const frames = [110, 140, 108, 140].map(span => frameOf({ ...REST, span, who: 2 }));   // the live sweep
    for (let i = 0; i < 8; i++) frames.push(frameOf({ ...REST, span: 140 }));
    for (let i = 0; i < 10; i++) frames.push(frameOf({ ...REST, span: 140, smile: i > 2 }));
    for (let i = 0; i < 4; i++) frames.push(frameOf({ ...REST, span: 140 }));             // rests + samples: who 1
    const { receipt, frames: f } = forged(frames, plan(10));
    const draw = drawSpotCheck(receipt.segments, fixed([0, 0, 0, 0]))!;
    const out = await runSpotCheck(new FakeAnalyzer(), receipt, draw, new Map(draw.indices.map(i => [i, f[i]!])));
    expect(out.ok).toBe(false);
    expect((out as { reason: string }).reason).toMatch(/depth-sweep frame \d+ is not the sampled face/);
  });

  it('a second face anywhere drawn ends it', async () => {
    const frames = [110, 140, 108, 140].map(span => frameOf({ ...REST, span }));
    for (let i = 0; i < 8; i++) frames.push(frameOf({ ...REST, span: 140, faces: i === 3 ? 2 : 1 }));
    for (let i = 0; i < 14; i++) frames.push(frameOf({ ...REST, span: 140, smile: i > 2 && i < 10 }));
    const { receipt, frames: f } = forged(frames, plan(10));
    const draw = drawSpotCheck(receipt.segments, fixed([0, 0, 0, 0]))!;
    const out = await runSpotCheck(new FakeAnalyzer(), receipt, draw, new Map(draw.indices.map(i => [i, f[i]!])));
    expect(out.ok).toBe(false);
  });
});

describe('the judge ends hopeless sessions early', () => {
  it('a looped still (byte-identical frames) ends as "static" within STATIC_RUN frames', async () => {
    const still = frameOf({ ...REST });
    let n = 0;
    const src = { closed: false, async next() { n++; return { bytes: still, seq: n }; } };
    const r = await judgeSession(new FakeAnalyzer(), src, { cue: () => {}, steps: () => {} }, challengeOrder());
    expect(r).toEqual({ failure: { kind: 'static' } });
    expect(n).toBeLessThanOrEqual(STATIC_RUN + 1);
  });

  // S38 (e): a stream with no face held the box's one worker for the whole 60 s setup.
  const noFaceRun = async (firstFaceAt: number, before: Partial<Pose>) => {
    vi.useFakeTimers();
    try {
      const began = Date.now();
      const det = new FakeAnalyzer();
      const src: FrameSource = {
        closed: false,
        next: async () => {
          await new Promise(r => setTimeout(r, 400)); // the relay's frame interval (365–572 ms, MEASURED)
          return { bytes: frameOf({ ...REST, ...(Date.now() - began < firstFaceAt ? before : {}) }), seq: 0 };
        },
      };
      let endedAt = -1;
      const run = judgeSession(det, src, { cue: () => {}, steps: () => {} }, ['smile'])
        .then(r => { endedAt = Date.now() - began; return r; });
      await vi.advanceTimersByTimeAsync(70_000);
      return { r: await run, endedAt };
    } finally { vi.useRealTimers(); }
  };

  it('a stream with no face ends about 20 s in, not at 60 s', async () => {
    const { r, endedAt } = await noFaceRun(Infinity, { faces: 0 });
    expect(r).toEqual({ failure: { kind: 'setup', reason: 'no-face' } });
    expect(endedAt).toBeGreaterThan(20_000);
    expect(endedAt).toBeLessThan(22_000);
  });

  it('two faces from the start do not buy the full 60 s either', async () => {
    const { r, endedAt } = await noFaceRun(Infinity, { faces: 2 });
    expect(r).toEqual({ failure: { kind: 'setup', reason: 'multi-face' } });
    expect(endedAt).toBeLessThan(22_000);
  });

  it('a person who appears after 15 s is not cut off: setup keeps its own 60 s deadline', async () => {
    const { r, endedAt } = await noFaceRun(15_000, { faces: 0 });
    expect(r).toEqual({ failure: { kind: 'setup', reason: 'timeout' } }); // this one never moves closer
    expect(endedAt).toBeGreaterThanOrEqual(60_000);
  });

  it('the judge itself refuses a splice: one human sweeps, another is sampled', async () => {
    const person = new ScriptedPerson();
    let acting = false;
    const src = {
      get closed() { return person.closed; },
      next: async () => {
        const f = await person.next();
        // After setup, another face takes over — with a virtual camera this costs nothing.
        return f && acting ? { ...f, bytes: frameOf({ ...poseOfBytes(f.bytes)!, who: 2 }) } : f;
      },
      onCue: (c: CaptureCue) => { if (ACTION_GUIDES.has(c.guide)) acting = true; person.onCue(c); },
    };
    const { r } = await judged(src as unknown as ScriptedPerson);
    expect(r).toEqual({ failure: { kind: 'identity' } });
  }, 60_000);

  it('two faces in shot during setup: no frame of them is used, and setup never advances', async () => {
    // Setup waits (as the client does) rather than failing at once — a passer-by is not an attack —
    // but no two-face frame enters calibration, and the deadline (setupMs) ends it.
    const person = new ScriptedPerson({ faces: 2 }, 100);
    const t0 = Date.now();
    const src = { get closed() { return Date.now() - t0 > 3000; }, next: () => person.next(), onCue: (c: CaptureCue) => person.onCue(c) };
    const { r, cues } = await judged(src as unknown as ScriptedPerson);
    expect(r).toEqual({ failure: { kind: 'closed' } });
    expect(cues.some(c => c.label === ONE_FACE)).toBe(true);
    expect(cues.every(c => c.guide === 'search' || /face/i.test(c.label))).toBe(true);
  }, 20_000);

  it('a second face during an action ends the session as multi-face', async () => {
    const person = new ScriptedPerson();
    let n = 0;
    const src = {
      get closed() { return person.closed; },
      next: async () => {
        const f = await person.next();
        // Once the actions have begun, a second face joins.
        if (f && cuesSeen.some(c => ACTION_GUIDES.has(c.guide))) n++;
        return f && n > 3 ? { ...f, bytes: frameOf({ ...poseOfBytes(f.bytes)!, faces: 2 }) } : f;
      },
      onCue: (c: CaptureCue) => { cuesSeen.push(c); person.onCue(c); },
    };
    const cuesSeen: CaptureCue[] = [];
    const { r } = await judged(src as unknown as ScriptedPerson);
    expect(r).toEqual({ failure: { kind: 'multi' } });
  }, 60_000);
});

/**
 * The relay as T1 measured it (2026-12-20): ~230 ms of worker time a frame, so 3–4 analysed frames a second, and
 * a face cropped by the frame edge on a "closer" leg missed at input 320 but found at 224 (TESTPLAN T1 log).
 */
class RelayRateAnalyzer extends FakeAnalyzer {
  sizes: number[] = [];
  constructor(private readonly ms = 230, private readonly bigSpan = 140) { super(); }
  override async analyze(jpeg: Uint8Array, inputSize: number, withDescriptor: boolean): Promise<Detection | null> {
    const p = poseOfBytes(jpeg);
    const missed = !!p && (p.faces === 0 || (p.faces === 1 && p.span >= this.bigSpan && inputSize === 320));
    // A look that finds nothing skips the landmarks: 10 missed frames of two looks took 3.25 s (MEASURED on a relay, 2026-12-26).
    await new Promise(r => setTimeout(r, missed ? this.ms / 2 : this.ms));
    this.sizes.push(inputSize);
    if (missed) return { width: 640, height: 480, luma: 120, count: 0 };
    return super.analyze(jpeg, inputSize, withDescriptor);
  }
}

/**
 * A camera feed with sporadic misses (blur, a hand, a turn): frame n carries no face where `miss(n)` says so.
 * `sent` holds the bytes the judge analysed, by transcript index, for a checker.
 */
function sporadic(person: ScriptedPerson, miss: (n: number) => boolean, swap?: { after: () => boolean; who: number; gap: number }) {
  const sent: Uint8Array[] = [];
  let n = 0, gapLeft = swap?.gap ?? 0, swapped = false;
  const src = {
    get closed() { return person.closed; },
    next: async () => {
      const f = await person.next();
      if (!f) return f;
      let pose = poseOfBytes(f.bytes)!;
      if (swap && (swapped || swap.after())) {
        // The face leaves for `gap` analysed frames, then someone else is in front of the camera.
        if (!swapped) swapped = true;
        if (gapLeft > 0) { gapLeft--; pose = { ...pose, faces: 0 }; } else pose = { ...pose, who: swap.who };
      } else if (miss(n)) pose = { ...pose, faces: 0 };
      n++;
      const bytes = frameOf(pose);
      sent.push(bytes);
      return { bytes, seq: f.seq };
    },
    onCue: (c: CaptureCue) => person.onCue(c),
  };
  return { src, sent };
}

// Runs of 1–4 misses, ~30% of frames: 4 misses at ~330 ms a frame is ~1.3 s with no face — past the old 1000 ms.
const MISS_PATTERN = 'HHMHHHMMHHHHMMMMHHHHHHMHHHMMMHHHHHHHHMHH';
const patterned = (n: number) => MISS_PATTERN[n % MISS_PATTERN.length] === 'M';

describe('at the relay frame rate (T1 2026-12-20: every real-camera session failed "presence")', () => {
  async function run(src: { next: () => Promise<unknown>; onCue: (c: CaptureCue) => void }, det: RelayRateAnalyzer) {
    const stats = newSessionStats();
    const r = await judgeSession(det, src as unknown as ScriptedPerson, { cue: src.onCue, steps: () => {} }, challengeOrder(), stats);
    return { r, stats };
  }

  let honest: { r: Awaited<ReturnType<typeof judgeSession>>; stats: SessionStats; sent: Uint8Array[] };
  beforeAll(async () => {
    const det = new RelayRateAnalyzer();
    const { src, sent } = sporadic(new ScriptedPerson(), patterned);
    honest = { ...(await run(src, det)), sent };
  }, 240_000);

  it('an honest session with runs of misses longer than 1000 ms passes', () => {
    if ('failure' in honest.r) throw new Error(failureLine(honest.r.failure, honest.stats));
    // The test exercised what failed T1: no-face runs past the old clock-only limit, below the frame limit.
    expect(honest.stats.presence).toMatch(/missrun=(\d+)f/);
    const run = Number(honest.stats.presence.match(/missrun=(\d+)f/)![1]);
    expect(run).toBeGreaterThanOrEqual(4);
    expect(run).toBeLessThan(FACE_ABSENCE_LIMIT_FRAMES);
    expect(Number(honest.stats.presence.match(/maxgap=(\d+)ms/)![1])).toBeGreaterThan(FACE_ABSENCE_LIMIT_MS);
  });

  it('close-leg faces missed at 320 are found by the 224 second look, recorded at 224, and a checker re-judges them', async () => {
    if ('failure' in honest.r) throw new Error('honest session failed');
    const s = honest.r;
    expect(honest.stats.fallbacks).toBeGreaterThan(0);
    const legSizes = s.segments.legs.map(i => s.frames[i]!.s);
    expect(legSizes).toContain(FALLBACK_INPUT);
    const r = receiptFor(s);
    for (let a = 0; a < s.segments.actions.length; a++) {
      const draw = drawSpotCheck(s.segments, fixed([a, 0, 1, 2]))!;
      const out = await runSpotCheck(new RelayRateAnalyzer(0), r, draw, new Map(draw.indices.map(i => [i, honest.sent[i]!])));
      expect(out, draw.action.action).toMatchObject({ ok: true });
    }
  }, 60_000);

  it('setup at the relay rate: single and double misses never flicker the cue to "Show your face"', async () => {
    let setupDone = false, seen = false;
    const person = new ScriptedPerson();
    const short = 'HHHHHHHHHHMHHHMMHHHHHHHHHMHHMMHHH';
    const { src } = sporadic(person, (n) => short[n % short.length] === 'M');
    const labels: string[] = [];
    const s2 = { get closed() { return setupDone; }, next: src.next, onCue: (c: CaptureCue) => { if (c.guide !== 'search') seen = true; if (seen) labels.push(c.label); src.onCue(c); } };
    const r = await judgeSession(new RelayRateAnalyzer(230, 1000), s2 as unknown as ScriptedPerson,
      { cue: s2.onCue, steps: (done) => { if (done >= 1) setupDone = true; } }, challengeOrder(), newSessionStats());
    expect(setupDone).toBe(true);
    expect(r).toEqual({ failure: { kind: 'closed' } });
    expect(labels.filter(l => l === 'Show your face')).toEqual([]);
  }, 120_000);

  it('the swap the clock guarded against still fails: face gone for a tolerated gap, someone else after it', async () => {
    // After setup, the live face leaves for FACE_ABSENCE_LIMIT_FRAMES − 1 frames (~3 s here: inside the new
    // limit), then another human — with a virtual camera, a picture — does the rest. Identity binds, not the clock.
    let acting = false;
    const person = new ScriptedPerson();
    const { src } = sporadic(person, () => false, { after: () => acting, who: 2, gap: FACE_ABSENCE_LIMIT_FRAMES - 1 });
    const onCue = src.onCue;
    src.onCue = (c: CaptureCue) => { if (ACTION_GUIDES.has(c.guide)) acting = true; onCue(c); };
    const { r, stats } = await run(src, new RelayRateAnalyzer());
    expect(r, failureLine((r as { failure: never }).failure ?? { kind: 'closed' }, stats)).toEqual({ failure: { kind: 'identity' } });
    expect(stats.presence).not.toMatch(/ lost$/);
  }, 240_000);

  it('a swap mid-sweep across a tolerated gap fails at the sweep frames', async () => {
    let legsDone = 0;
    const person = new ScriptedPerson();
    const { src } = sporadic(person, () => false, { after: () => legsDone >= 2, who: 2, gap: FACE_ABSENCE_LIMIT_FRAMES - 1 });
    const onCue = src.onCue;
    src.onCue = (c: CaptureCue) => { if (c.guide === 'depth' && c.state === 'ok') legsDone++; onCue(c); };
    const { r, stats } = await run(src, new RelayRateAnalyzer());
    expect(r, failureLine((r as { failure: never }).failure ?? { kind: 'closed' }, stats)).toEqual({ failure: { kind: 'identity' } });
  }, 240_000);

  it('a face gone for FACE_ABSENCE_LIMIT_FRAMES frames still ends it as presence, and the log line says where and how long', async () => {
    let acting = false;
    const person = new ScriptedPerson();
    const { src } = sporadic(person, () => false, { after: () => acting, who: 1, gap: 1000 });
    const onCue = src.onCue;
    src.onCue = (c: CaptureCue) => { if (ACTION_GUIDES.has(c.guide)) acting = true; onCue(c); };
    const { r, stats } = await run(src, new RelayRateAnalyzer());
    expect(r).toEqual({ failure: { kind: 'presence' } });
    const line = failureLine((r as { failure: { kind: 'presence' } }).failure, stats);
    expect(line).toMatch(/^presence stage=action:[a-z-]+ passed=[a-z,-]+ frames=\d+ faces=\d+ noface=\d+ multi=0 undecodable=0 stalls=0 fallback=\d+ contrast=\d+ turnback=\d+ framegap=\d+ms size=640x480 luma=\d+ frac=0\.\d{3}\/max0\.\d{3} eyes=\[[^\]]+\] \| /);
    expect(line).toMatch(new RegExp(`missrun=${FACE_ABSENCE_LIMIT_FRAMES}f .*openGap=\\d+ms limit=1000ms\\+10f ceiling=6000ms elapsed=\\d+ms lost$`));
    // Counts and times only.
    expect(line).not.toMatch(/descriptor|\[-?0\.\d+,/);
  }, 240_000);
});

/** A dim room: during the turn a face shows only in the contrast copy; `ghost` is what the copy shows in an empty room. */
class DimAnalyzer extends FakeAnalyzer {
  looks: string[] = [];
  /** `flicker`: during the turn every other frame shows the ghost instead of the person. */
  constructor(private readonly ghost?: { dx: number; scale: number }, private readonly flicker = false) { super(); }
  override async analyze(jpeg: Uint8Array, size: number, withDescriptor: boolean, look: Look = 'plain'): Promise<Detection | null> {
    this.looks.push(look);
    const p = poseOfBytes(jpeg)!;
    const none = { width: 640, height: 480, luma: 120, count: 0 };
    if (p.faces === 0 || (this.flicker && p.turn && (p as Pose & { n: number }).n % 2)) {
      if (!this.ghost || look === 'plain') return none;
      const { dx, scale } = this.ghost;
      return { ...none, count: 1, pts: landmarksOf(REST).map(q => ({ x: 320 + (q.x - 320) * scale + dx, y: 240 + (q.y - 240) * scale })) };
    }
    if (p.turn && look === 'plain') return none;
    return super.analyze(jpeg, size, withDescriptor);
  }
}

describe('a face the detector loses in poor light (2026-12-26: head turns on a laptop)', () => {
  it('is found in the contrast copy, the check passes, and a checker reaches the same result from the recorded frames', async () => {
    const person = new ScriptedPerson();
    const stats = newSessionStats();
    const r = await judgeSession(new DimAnalyzer(), person, { cue: c => person.onCue(c), steps: () => {} }, challengeOrder(), stats);
    if ('failure' in r) throw new Error(failureLine(r.failure, stats));
    expect(stats.contrast).toBeGreaterThan(0);
    const turn = r.segments.actions.findIndex(a => a.action.startsWith('look-'));
    const draw = drawSpotCheck(r.segments, fixed([turn, 0, 1, 2]))!;
    expect(draw.action.action).toMatch(/^look-/);
    const frames = new Map(draw.indices.map(i => [i, person.used[i]!]));
    expect(await runSpotCheck(new DimAnalyzer(), receiptFor(r), draw, frames)).toMatchObject({ ok: true });
    // Not one of them carries the baseline, the sweep, a rest frame or the stored face.
    expect([r.segments.legs, r.segments.baseline, r.segments.samples, r.segments.rests].flat().filter(i => r.frames[i]!.c)).toEqual([]);
    const marked = r.frames.findIndex(f => f.c);
    for (const over of [{ rests: [marked] }, { samples: [marked, ...r.segments.samples.slice(1)] }]) {
      expect(receiptProblem(receiptFor({ ...r, segments: { ...r.segments, ...over } }), TRANSCRIPT_RULES)).toMatch(/contrast copy/);
    }
  }, 120_000);

  it('a background "face" the judge turned down is not a face for the checker either', async () => {
    const ghost = { dx: 250, scale: 1 };
    const person = new ScriptedPerson();
    const r = await judgeSession(new DimAnalyzer(ghost, true), person, { cue: c => person.onCue(c), steps: () => {} }, challengeOrder());
    if ('failure' in r) throw new Error(JSON.stringify(r.failure));
    const turn = r.segments.actions.findIndex(a => a.action.startsWith('look-'));
    const { from, pass } = r.segments.actions[turn]!;
    const turned = r.frames.slice(from, pass + 1).filter((_, i) => poseOfBytes(person.used[from + i]!)!.turn);
    expect(turned.some(f => !f.c) && turned.some(f => f.c)).toBe(true);
    const draw = drawSpotCheck(r.segments, fixed([turn, 0, 1, 2]))!;
    expect(await runSpotCheck(new DimAnalyzer(ghost, true), receiptFor(r), draw, new Map(draw.indices.map(i => [i, person.used[i]!])))).toMatchObject({ ok: true });
  }, 120_000);

  it('setup and the final photos never use the copy: a face seen only there is not stored', async () => {
    class OnlyInCopy extends FakeAnalyzer {
      constructor(private readonly dark: (stage: string) => boolean, private readonly stats: SessionStats) { super(); }
      override async analyze(jpeg: Uint8Array, size: number, withDescriptor: boolean, look: Look = 'plain'): Promise<Detection | null> {
        if (this.dark(this.stats.stage) && look === 'plain') return { width: 640, height: 480, luma: 120, count: 0 };
        return super.analyze(jpeg, size, withDescriptor);
      }
    }
    for (const part of ['setup:leg', 'capture:']) {
      const stats = newSessionStats();
      const person = new ScriptedPerson();
      const r = await judgeSession(new OnlyInCopy(s => s.startsWith(part), stats), person, { cue: c => person.onCue(c), steps: () => {} }, challengeOrder(), stats);
      expect(r, part).toHaveProperty('failure');
      expect(stats.contrast, part).toBe(0);
    }
  }, 120_000);

  it.each([['elsewhere', { dx: 250, scale: 1 }], ['far too small', { dx: 0, scale: 0.3 }], ['far too large', { dx: 0, scale: 2.5 }]])(
    'a "face" the copy shows %s does not stand in for someone who left', async (_, ghost) => {
      let acting = false;
      const { src } = sporadic(new ScriptedPerson(), () => false, { after: () => acting, who: 1, gap: 1000 });
      const onCue = src.onCue;
      src.onCue = (c: CaptureCue) => { if (ACTION_GUIDES.has(c.guide)) acting = true; onCue(c); };
      const stats = newSessionStats();
      const r = await judgeSession(new DimAnalyzer(ghost), src as unknown as ScriptedPerson, { cue: src.onCue, steps: () => {} }, challengeOrder(), stats);
      expect(r).toEqual({ failure: { kind: 'presence' } });
      expect(stats.contrast).toBe(0);
    }, 120_000);

  it('an empty stream costs no extra look: the copy is made only once a face has been seen', async () => {
    const det = new DimAnalyzer({ dx: 0, scale: 1 });
    const person = new ScriptedPerson();
    setTimeout(() => { person.closed = true; }, 1500);
    const { src } = sporadic(person, () => true);
    await judgeSession(det, src as unknown as ScriptedPerson, { cue: src.onCue, steps: () => {} }, challengeOrder());
    expect(det.looks.length).toBeGreaterThan(3);
    expect(new Set(det.looks)).toEqual(new Set(['plain']));
  }, 30_000);
});

describe('turning so far that the face disappears (2026-12-26: "out of view" on every laptop turn)', () => {
  /** Turns, is seen turned for one frame, then goes on until the face is gone; `listens` = turns back when told to. */
  const overTurner = async (listens: boolean) => {
    const person = new ScriptedPerson();
    let turnedSeen = 0, told = false;
    const src = {
      get closed() { return person.closed; },
      next: async () => {
        const f = await person.next();
        const pose = f && poseOfBytes(f.bytes)!;
        if (!f || (listens && told)) return f;
        // Once gone, gone: the scripted person faces the camera for a moment at every new cue.
        if (turnedSeen < 2 && !(pose!.turn && ++turnedSeen === 2)) return f;
        return { bytes: frameOf({ ...pose!, faces: 0 }), seq: f.seq };
      },
    };
    const stats = newSessionStats();
    const r = await judgeSession(new RelayRateAnalyzer(), src as unknown as ScriptedPerson,
      { cue: c => { if (c.label === TURN_BACK) told = true; person.onCue(c); }, steps: () => {} }, challengeOrder(), stats);
    return { r, stats, told };
  };

  it('is told to turn back, does, and passes', async () => {
    const { r, stats, told } = await overTurner(true);
    if ('failure' in r) throw new Error(failureLine(r.failure, stats));
    expect(told).toBe(true);
    expect(stats.overTurned).toBeGreaterThan(0);
  }, 240_000);

  it('someone who does not come back still fails: the advice does not extend how long a face may be gone', async () => {
    const { r, stats } = await overTurner(false);
    expect(r).toEqual({ failure: { kind: 'presence' } });
    expect(stats.presence).toMatch(new RegExp(`missrun=${FACE_ABSENCE_LIMIT_FRAMES}f`));
  }, 240_000);
});

describe('the final photos (2026-12-26: a session that had passed everything was refused on one bad still)', () => {
  /** `who` for the n-th photo taken; every other frame is the same person as the sweep (whose own cue is an unnumbered "Hold still"). */
  const photos = async (whoOf: (n: number) => number) => {
    let n = -1;
    class Blurred extends FakeAnalyzer {
      override async analyze(jpeg: Uint8Array, size: number, withDescriptor: boolean): Promise<Detection | null> {
        const d = await super.analyze(jpeg, size, withDescriptor);
        if (!d || !withDescriptor || !holding) return d;
        return { ...d, descriptor: descriptorOf(whoOf(++n)) };
      }
    }
    let holding = false;
    const person = new ScriptedPerson();
    const onCue = person.onCue;
    person.onCue = (c) => { if (/^Hold still \d/.test(c.label)) holding = true; onCue(c); };
    return { ...(await judged(person, new Blurred())), person };
  };

  it('one bad still is retaken, the receipt keeps three good ones, and the checker agrees', async () => {
    const { r, person } = await photos(n => (n === 1 ? 2 : 1));
    if ('failure' in r) throw new Error(JSON.stringify(r.failure));
    expect(r.descriptors).toEqual([1, 1, 1].map(descriptorOf));
    const receipt = receiptFor(r);
    expect(receiptProblem(receipt, TRANSCRIPT_RULES)).toBeUndefined();
    const draw = drawSpotCheck(r.segments, fixed([0, 0, 1, 2]))!;
    expect((await runSpotCheck(new FakeAnalyzer(), receipt, draw, uploads(person, draw))).ok).toBe(true);
  }, 90_000);

  it('photos that never agree are still refused, after a bounded number', async () => {
    let taken = 0;
    const { r } = await photos(n => { taken = n + 1; return n + 1; });
    expect(r).toEqual({ failure: { kind: 'quality' } });
    expect(taken).toBe(6);
  }, 90_000);

  it('three photos of someone else agree with each other and are refused against the sweep', async () => {
    expect((await photos(() => 2)).r).toEqual({ failure: { kind: 'identity' } });
  }, 90_000);
});

describe('the multi-face log (T1 2026-12-20: 4 of 105 frames during a phone look-left)', () => {
  it('names each runner-up box by score, overlap and size, so a split head can be told from a second face', () => {
    const stats = { ...newSessionStats(), frames: 105, faces: 101, multiFrames: 2, stage: 'action:look-left', passed: ['smile', 'close-eyes'],
      seconds: [{ score: 0.341, overlap: 0.42, size: 0.31 }, { score: 0.52, overlap: 0, size: 0.97 }] };
    const line = failureLine({ kind: 'multi' }, stats);
    expect(line).toMatch(/^multi stage=action:look-left passed=smile,close-eyes .* second=\[s0\.341\/ov0\.42\/sz0\.31 s0\.52\/ov0\/sz0\.97\] \| /);
    expect(failureLine({ kind: 'multi' }, newSessionStats())).not.toMatch(/second=/);
  });

  it('a timed-out action says how close it came; every other failure says nothing about it', () => {
    const stats = { ...newSessionStats(), stage: 'action:look-left', near: 0.914, movedFrames: 7 };
    expect(failureLine({ kind: 'challenge', action: 'look-left' }, stats)).toMatch(/^challenge:look-left stage=action:look-left passed=- near=0\.91 moved=7f /);
    expect(failureLine({ kind: 'presence' }, newSessionStats())).not.toMatch(/near=/);
  });
});

describe('the eye measurement (D0b.8, log only)', () => {
  const run = async (over: Partial<Pose>) => {
    const person = new ScriptedPerson(over), stats = newSessionStats();
    const r = await judgeSession(new FakeAnalyzer(), person, { cue: person.onCue, steps: () => {} }, challengeOrder(), stats);
    const m = /^closed:([\d.]+)\/([\d.]+) open:([\d.]+)\/([\d.]+) level:[\d.]+\/[\d.]+ n=(\d+)\+(\d+)$/.exec(stats.eyes)!;
    expect(m, stats.eyes).not.toBeNull();
    return { r, ratio: [Number(m[1]) / Number(m[3]), Number(m[2]) / Number(m[4])] };
  };

  it('bare eyes change when they close; behind dark lenses nothing does, and that person still passes', async () => {
    const [bare, shades] = await Promise.all([run({}), run({ shades: true })]);
    expect('failure' in bare.r).toBe(false);
    expect(Math.min(...bare.ratio)).toBeGreaterThan(3);
    expect(Math.max(...shades.ratio)).toBeLessThan(1.5);
    expect('failure' in shades.r).toBe(false);   // log only: turning it into a gate is a decision
  }, 120_000);
});

describe('challengeOrder', () => {
  it('every expression once and one head turn, in an order the RNG decides', () => {
    for (let i = 0; i < 20; i++) expect(actionsWellFormed(challengeOrder().map(action => ({ action })))).toBe(true);
    const a = challengeOrder(fixed([0, 0, 0, 0, 0])), b = challengeOrder(fixed([1, 3, 2, 1, 0]));
    expect(a.join()).not.toBe(b.join());
  });
});
