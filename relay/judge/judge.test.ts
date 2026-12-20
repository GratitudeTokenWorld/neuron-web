import { describe, it, expect, beforeAll } from 'vitest';
import { generateKeyPair } from '../../src/engine/core/keys.js';
import { drawSpotCheck, receiptProblem, signReceipt, verifyReceipt, type JudgeReceipt, type SpotDraw } from '../../src/core/judge-protocol.js';
import { judgeSession, challengeOrder, newSessionStats, STATIC_RUN, type JudgedSession } from './session.js';
import { runSpotCheck } from './spot.js';
import { sha256Hex } from './frames.js';
import { actionsWellFormed, TRANSCRIPT_RULES } from './service.js';
import { FakeAnalyzer, ScriptedPerson, frameOf, poseOf as poseOfBytes, REST, type Pose } from './judge-fixtures.test-util.js';
import type { CaptureCue } from '../../src/core/face/cues.js';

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
    network: 'testnet', accountId: '02' + 'a'.repeat(64), requestId: 'b'.repeat(32), ticketsDigest: 'c'.repeat(64),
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
    expect(cues.some(c => c.label === 'Only one face in frame')).toBe(true);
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

describe('challengeOrder', () => {
  it('every expression once and one head turn, in an order the RNG decides', () => {
    for (let i = 0; i < 20; i++) expect(actionsWellFormed(challengeOrder().map(action => ({ action })))).toBe(true);
    const a = challengeOrder(fixed([0, 0, 0, 0, 0])), b = challengeOrder(fixed([1, 3, 2, 1, 0]));
    expect(a.join()).not.toBe(b.join());
  });
});
