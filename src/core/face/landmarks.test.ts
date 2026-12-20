import { describe, it, expect } from 'vitest';
import {
  eyeAspectRatio, meanEyeAspectRatio, faceScale, mouthMetrics, frameCentreX,
  yawSignals, rollDegrees, metricsOf, edgeRoom,
} from './landmarks';
import { syntheticLandmarks } from './fixtures.test-util';

const FEED = { videoWidth: 640, videoHeight: 480 };

describe('landmark geometry', () => {
  it('EAR reads ~0.3 open and falls with the lid gap', () => {
    const open = syntheticLandmarks();
    const shut = syntheticLandmarks({ eyeOpen: 0.5 });
    expect(meanEyeAspectRatio(open)).toBeCloseTo(0.3, 6);
    expect(meanEyeAspectRatio(shut)).toBeCloseTo(0.15, 6);
  });

  it('EAR of a degenerate eye (corners coincide) is 0, not Infinity', () => {
    const p = { x: 1, y: 1 };
    expect(eyeAspectRatio([p, p, p, p, p, p])).toBe(0);
  });

  it('mouth openness is lip gap over mouth width, scale-free', () => {
    expect(mouthMetrics(syntheticLandmarks()).open).toBeCloseTo(10 / 60, 6);
    expect(mouthMetrics(syntheticLandmarks({ mouthOpen: 30 })).open).toBeCloseTo(40 / 60, 6);
  });

  it('a nose shift moves BOTH yaw signals the same way (the turn agreement rule)', () => {
    const base = yawSignals(syntheticLandmarks());
    const turned = yawSignals(syntheticLandmarks({ noseDx: 20 }));
    expect(base.jawRatio).toBeCloseTo(0.5, 6);
    expect(base.skew).toBeCloseTo(0, 6);
    expect(Math.sign(turned.jawRatio - base.jawRatio)).toBe(Math.sign(turned.skew - base.skew));
  });

  it('frame centre is measured against the centred SQUARE, not the full width', () => {
    // 640x480 → 480 square starting at x=80; a face at x=320 is dead centre.
    expect(frameCentreX(syntheticLandmarks(), FEED)).toBeCloseTo(0.5, 6);
    expect(frameCentreX(syntheticLandmarks({ dx: 120 }), FEED)).toBeCloseTo(0.75, 6);
  });

  it('roll is the eye-line angle, unsigned', () => {
    expect(rollDegrees(syntheticLandmarks())).toBeCloseTo(0, 6);
    expect(rollDegrees(syntheticLandmarks({ tiltDy: 120 }))).toBeCloseTo(45, 4);
    expect(rollDegrees(syntheticLandmarks({ tiltDy: -120 }))).toBeCloseTo(45, 4);
  });

  it('metricsOf: a still photo yields identical measurements every frame', () => {
    const pts = syntheticLandmarks();
    const a = metricsOf(pts, FEED), b = metricsOf(pts.map(p => ({ ...p })), FEED);
    expect(a).toEqual(b);
    expect(a.frac).toBeCloseTo(faceScale(pts) / 480, 9);
    expect(a.shape).toBeCloseTo(120 / 200, 9);
  });

  it('metricsOf survives a not-yet-loaded video (0x0) without NaN in the framing fields', () => {
    const m = metricsOf(syntheticLandmarks(), { videoWidth: 0, videoHeight: 0 });
    expect(Number.isFinite(m.frac)).toBe(true);
    expect(Number.isFinite(m.centreX)).toBe(true);
  });
});

describe('edgeRoom: how near the face outline is to the frame edge, in eye spans', () => {
  const face = (dy: number) => {
    const pts = Array.from({ length: 68 }, () => ({ x: 320, y: 240 + dy }));
    pts[36] = { x: 270, y: 200 + dy }; pts[45] = { x: 370, y: 200 + dy };   // span 100
    pts[8] = { x: 320, y: 330 + dy };                                       // chin
    pts[0] = { x: 250, y: 220 + dy }; pts[16] = { x: 390, y: 220 + dy };
    pts[19] = { x: 290, y: 170 + dy }; pts[24] = { x: 350, y: 170 + dy };
    return pts;
  };
  const v = { videoWidth: 640, videoHeight: 480 };
  it('is the nearest edge distance over the span; negative once the chin is cut off', () => {
    expect(edgeRoom(face(0), v)).toBeCloseTo(1.5, 9);        // chin 330 → 150 px from the bottom
    expect(edgeRoom(face(170), v)).toBeCloseTo(-0.2, 9);     // chin 500: 20 px past the bottom
    expect(metricsOf(face(0), v).room).toBeCloseTo(1.5, 9);
  });
  it('is unknown without a frame size', () => {
    expect(edgeRoom(face(0), { videoWidth: 0, videoHeight: 0 })).toBeUndefined();
  });
});
