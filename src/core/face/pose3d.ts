// How the head stands in space, from the same landmarks the check already reads: degrees turned and centimetres away,
// instead of fractions of the picture, which change with the distance and the camera. MEASURED AND LOGGED ONLY:
// nothing may accept or refuse anyone on it until real checks give the limits.
//
// Two numbers matter. `yaw`: the turn of a 3D head fitted to the points (nose tip, chin, eye corners, mouth corners).
// `depth`: what is left of the points' movement after the best flat explanation (an affine map from the person's own
// neutral face). A photo or a screen moves as a flat thing and leaves little; on a real head the nose stands about 3 cm in
// front of the eyes, so turning leaves more the further it turns. The two are to be read together, never one alone.
import type { Point } from './landmarks';

/** Nose tip, chin, outer eye corners, mouth corners. */
const USED = [30, 8, 36, 45, 48, 54] as const;
/** How far behind the nose tip each lies, cm: the six-point head commonly used with OpenCV, scaled to EYES_CM. An average head, not measured on our users. */
const BEHIND = [0, 1.3, 2.7, 2.7, 2.5, 2.5];
const EYES_CM = 9;
/** Focal length as a fraction of the picture's longer side (about 64 degrees across): cameras differ, so the centimetres are rough; the degrees hardly depend on it. */
const FOCAL = 0.8;

type V3 = [number, number, number];
export type HeadShape = { pts: V3[]; flat: Point[]; span: number };
export type HeadPose = { yaw: number; pitch: number; roll: number; cm: number; /** Fit error, fraction of the eye span. */ err: number; depth: number };
type Size = { width: number; height: number };

const focal = (s: Size) => FOCAL * Math.max(s.width, s.height);
const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const spanOf = (p: Point[]) => Math.hypot(p[2].x - p[3].x, p[2].y - p[3].y);

/** The person's own head: where the points are when facing the camera (the median of several pictures), the depths from the average head. */
export function headShape(frames: Point[][], size: Size): HeadShape | null {
  if (!frames.length) return null;
  const flat = USED.map((i) => ({ x: median(frames.map((p) => p[i].x)), y: median(frames.map((p) => p[i].y)) }));
  const span = spanOf(flat);
  if (!(span > 1)) return null;
  const f = focal(size), eyes = (f * EYES_CM) / span, nose = eyes - BEHIND[2];
  const at = (p: Point, z: number): V3 => [((p.x - size.width / 2) * z) / f, ((p.y - size.height / 2) * z) / f, z];
  const o = at(flat[0], nose);
  return { flat, span, pts: flat.map((p, i) => at(p, nose + BEHIND[i]).map((v, k) => v - o[k]) as V3) };
}

/** Solves the n x n system `a` x = `b` in place; null when it has no single answer. */
function solve(a: number[][], b: number[]): number[] | null {
  const n = b.length;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r;
    if (Math.abs(a[p][i]) < 1e-12) return null;
    [a[i], a[p]] = [a[p], a[i]];
    [b[i], b[p]] = [b[p], b[i]];
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const k = a[r][i] / a[i][i];
      for (let c = i; c < n; c++) a[r][c] -= k * a[i][c];
      b[r] -= k * b[i];
    }
  }
  return b.map((v, i) => v / a[i][i]);
}

/** What a flat thing's movement can't explain, RMS, as a fraction of the eye span now. */
function depthOf(shape: HeadShape, now: Point[]): number {
  const rows = shape.flat.map((p) => [p.x / shape.span, p.y / shape.span, 1]);
  const fit = (v: number[]) => solve([0, 1, 2].map((i) => [0, 1, 2].map((j) => rows.reduce((s, r) => s + r[i] * r[j], 0))),
    [0, 1, 2].map((i) => rows.reduce((s, r, k) => s + r[i] * v[k], 0)));
  const xs = now.map((p) => p.x), ys = now.map((p) => p.y), fx = fit(xs), fy = fit(ys);
  if (!fx || !fy) return NaN;
  const left = rows.reduce((s, r, k) => s + (xs[k] - r.reduce((t, v, i) => t + v * fx[i], 0)) ** 2 + (ys[k] - r.reduce((t, v, i) => t + v * fy[i], 0)) ** 2, 0);
  return Math.sqrt(left / now.length) / spanOf(now);
}

/** The pose that best explains `all` (68 points), by least squares from facing the camera. Yaw is positive toward higher x: the person's left. */
export function headPose(shape: HeadShape, all: Point[], size: Size): HeadPose | null {
  const now = USED.map((i) => all[i]), f = focal(size), span = spanOf(now);
  if (!(span > 1)) return null;
  const project = (q: number[]): number[] => {
    const [rx, ry, rz, tx, ty, tz] = q;
    const [sx, cx, sy, cy, sz, cz] = [Math.sin(rx), Math.cos(rx), Math.sin(ry), Math.cos(ry), Math.sin(rz), Math.cos(rz)];
    return shape.pts.flatMap(([x, y, z]) => {
      const y1 = y * cx - z * sx, z1 = y * sx + z * cx;
      const x2 = x * cy - z1 * sy, z2 = x * sy + z1 * cy;
      const X = x2 * cz - y1 * sz + tx, Y = x2 * sz + y1 * cz + ty, Z = z2 + tz;
      return [size.width / 2 + (f * X) / Z, size.height / 2 + (f * Y) / Z];
    });
  };
  const want = now.flatMap((p) => [p.x, p.y]);
  const cost = (q: number[]) => project(q).reduce((s, v, i) => s + (v - want[i]) ** 2, 0);
  const tz0 = (f * EYES_CM) / span;
  let best: { q: number[]; c: number } | null = null;
  // From both sides: a turn can settle in the mirrored answer when started straight on.
  for (const start of [0, 0.5, -0.5]) {
    let q = [0, start, 0, ((now[0].x - size.width / 2) * tz0) / f, ((now[0].y - size.height / 2) * tz0) / f, tz0];
    let c = cost(q), damp = 1e-3;
    for (let n = 0; n < 25; n++) {
      const r0 = project(q), res = r0.map((v, i) => want[i] - v);
      const J = q.map((v, k) => { const h = k < 3 ? 1e-5 : 1e-4; return project(q.map((w, j) => (j === k ? v + h : w))).map((w, i) => (w - r0[i]) / h); });
      const A = J.map((a, i) => J.map((b, j) => a.reduce((s, v, k) => s + v * b[k], 0) * (i === j ? 1 + damp : 1)));
      const step = solve(A, J.map((a) => a.reduce((s, v, k) => s + v * res[k], 0)));
      if (!step) break;
      const next = q.map((v, i) => v + step[i]), cn = cost(next);
      if (!(cn < c) || next[5] < 5) { damp *= 10; if (damp > 1e6) break; continue; }
      const done = c - cn < 1e-6 * c;
      q = next; c = cn; damp = Math.max(1e-7, damp / 5);
      if (done) break;
    }
    if (!best || c < best.c) best = { q, c };
  }
  if (!best || best.q.some((v) => !Number.isFinite(v))) return null;
  const deg = (v: number) => (v * 180) / Math.PI;
  return { yaw: deg(best.q[1]), pitch: deg(best.q[0]), roll: deg(best.q[2]), cm: best.q[5], err: Math.sqrt(best.c / USED.length) / span, depth: depthOf(shape, now) };
}

export type PoseStage = 'sweep' | 'base' | 'turn' | 'hold';
/**
 * Pictures kept per stage, the newest. `text()` runs on the relay's main thread: this many take about 0.1 s there, and
 * about 0.3 s on points made up to be the slowest to fit (DERIVED from runs of 100 to 600 on a relay, 2027-01-01).
 * One limit for all stages would let a long distance step crowd out the baseline, and with it the whole measurement.
 */
export const KEPT: Record<PoseStage, number> = { sweep: 60, base: 8, turn: 150, hold: 40 };
/** One check's points while it runs; read once at its end, then gone with it. */
export class PoseLog {
  stage: PoseStage | null = null;
  private readonly seen: { stage: PoseStage; pts: Point[]; size: Size }[] = [];

  add(pts: Point[], size: Size): void {
    const { stage, seen } = this;
    if (!stage) return;
    if (seen.filter((s) => s.stage === stage).length >= KEPT[stage]) seen.splice(seen.findIndex((s) => s.stage === stage), 1);
    seen.push({ stage, pts, size: { width: size.width, height: size.height } });
  }
  /** Setup started over: nothing from before counts. */
  clear(): void { this.seen.length = 0; }

  /**
   * For the log line. `turn`: the furthest turn and the one it ended on (degrees, + to the person's left), `depth` the same
   * two moments; `hold`: the furthest from straight and the most depth while holding still (the noise to stay above);
   * `cm`: nearest and farthest in the distance steps; `err`: how well the head fits, holding and turning.
   */
  text(): string {
    const base = this.seen.filter((s) => s.stage === 'base');
    const shape = base.length ? headShape(base.map((s) => s.pts), base[0].size) : null;
    if (!shape) return 'none';
    const of = (stage: PoseStage) => this.seen.filter((s) => s.stage === stage).map((s) => headPose(shape, s.pts, s.size)).filter((p) => p !== null);
    const [turn, hold, sweep] = [of('turn'), of('hold'), of('sweep')];
    const n = (v: number | undefined, d: number) => (v === undefined || !Number.isFinite(v) ? '-' : v.toFixed(d));
    const far = turn.length ? turn.reduce((a, b) => (Math.abs(b.yaw) > Math.abs(a.yaw) ? b : a)) : undefined, end = turn.at(-1);
    const most = (a: number[]) => (a.length ? Math.max(...a) : undefined), mid = (a: number[]) => (a.length ? median(a) : undefined);
    const cm = sweep.map((p) => p.cm);
    return `turn:${n(far?.yaw, 0)}/${n(end?.yaw, 0)} depth:${n(far?.depth, 3)}/${n(end?.depth, 3)} hold:${n(most(hold.map((p) => Math.abs(p.yaw))), 1)}/${n(most(hold.map((p) => p.depth)), 3)} ` +
      `cm:${n(cm.length ? Math.min(...cm) : undefined, 0)}/${n(most(cm), 0)} err:${n(mid(hold.map((p) => p.err)), 3)}/${n(mid(turn.map((p) => p.err)), 3)} n=${sweep.length}+${base.length}+${turn.length}+${hold.length}`;
  }
}
