/**
 * The face model: OpenCV's SFace with 8-bit weights, run on the tfjs each side already has (WebGL in the browser,
 * WebAssembly in the relay's worker), so no second inference engine ships. Alignment, network and unit length live
 * here, once, for both sides. File built by scripts/face-model/convert-sface.py; why this model: DECISIONS D0b.1.
 *
 * Loaded by relay/judge/detect-worker.ts under plain Node type stripping: erasable syntax only, no imports.
 */

/**
 * Stored beside every face and sealed face. Vectors of two models cannot be compared, so a change to the model,
 * its weights or the alignment below needs a new name (face-models.md §7).
 */
export const FACE_MODEL = 'sface-w8-1';
export const DESCRIPTOR_LENGTH = 128;
/** Side of the aligned RGB crop the network reads. */
export const CROP = 112;

type P = { x: number; y: number };

/** Where the eyes, nose tip and mouth corners sit in the crop (the ArcFace template SFace was trained on). */
const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]] as const;

/**
 * The 112×112 RGB crop, 0–255: the least-squares rotation + scale + shift that puts five points of the 68 landmarks on
 * the template, sampled bilinearly. `channels`: 3 (decoded JPEG) or 4 (canvas RGBA).
 */
export function alignFace(px: ArrayLike<number>, width: number, height: number, channels: 3 | 4, pts: readonly P[]): Float32Array {
  const mean = (a: number, b: number): P => {
    let x = 0, y = 0;
    for (let i = a; i < b; i++) { x += pts[i]!.x; y += pts[i]!.y; }
    return { x: x / (b - a), y: y / (b - a) };
  };
  const src = [mean(36, 42), mean(42, 48), pts[30]!, pts[48]!, pts[54]!];
  const sx = src.reduce((s, p) => s + p.x, 0) / 5, sy = src.reduce((s, p) => s + p.y, 0) / 5;
  const tx = TEMPLATE.reduce((s, p) => s + p[0], 0) / 5, ty = TEMPLATE.reduce((s, p) => s + p[1], 0) / 5;
  let a = 0, b = 0, n = 0;
  src.forEach((p, i) => {
    const u = p.x - sx, v = p.y - sy, d = TEMPLATE[i]![0] - tx, e = TEMPLATE[i]![1] - ty;
    a += u * d + v * e; b += u * e - v * d; n += u * u + v * v;
  });
  // Inverse map, crop → picture. Degenerate landmarks give NaN, which `embed` rejects.
  const k = n / (a * a + b * b), ia = a * k, ib = b * k;
  const out = new Float32Array(CROP * CROP * 3);
  const at = (x: number, y: number, c: number) => (x < 0 || y < 0 || x >= width || y >= height ? 127 : px[(y * width + x) * channels + c]!);
  for (let v = 0, o = 0; v < CROP; v++) {
    for (let u = 0; u < CROP; u++) {
      const x = ia * (u - tx) + ib * (v - ty) + sx, y = ia * (v - ty) - ib * (u - tx) + sy;
      const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
      for (let c = 0; c < 3; c++) {
        out[o++] = (at(x0, y0, c) * (1 - fx) + at(x0 + 1, y0, c) * fx) * (1 - fy) + (at(x0, y0 + 1, c) * (1 - fx) + at(x0 + 1, y0 + 1, c) * fx) * fy;
      }
    }
  }
  return out;
}

interface Tensor { data(): Promise<ArrayLike<number>>; dispose(): void }
interface Layer { /** Stored as 32-bit floats: too small to be worth rounding. */ exact: boolean; depthwise: boolean; in: number; out: number; k: number; stride: number; pad: number }
interface Head { layers: Layer[]; dense: { in: number; out: number; channels: number } }

/** `tf` is whichever tfjs the side runs; its types differ between the two builds, so only the result is typed. */
export interface FaceNet { embed(crop: Float32Array): Promise<number[]> }

/** Unpack the weights and keep them as tensors. Throws on a file that is not exactly the expected layout. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function loadSface(tf: any, file: Uint8Array): FaceNet {
  const bytes = new Uint8Array(file); // a real copy, aligned from 0: slice() on a Node Buffer shares its memory
  if (bytes.length < 8 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'SFW1') throw new Error('not an SFace weight file');
  const headLength = new DataView(bytes.buffer).getUint32(4, true);
  const head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headLength))) as Head;
  let at = 8 + headLength;
  const take = (n: number) => { if (at + n > bytes.length) throw new Error('SFace weights cut short'); at += n; return bytes.slice(at - n, at); };
  const ints = (n: number) => new Int8Array(take(n).buffer);
  const floats = (n: number) => new Float32Array(take(n * 4).buffer);
  /** int8 → float, with the channel's scale; `stride` = channels, the last axis. */
  const widen = (q: Int8Array | Float32Array, scale: Float32Array, mul?: Float32Array) => {
    const w = new Float32Array(q.length), c = scale.length;
    for (let i = 0; i < q.length; i++) w[i] = q[i]! * scale[i % c]! * (mul ? mul[i % c]! : 1);
    return w;
  };
  const layers = head.layers.map((l) => {
    const size = l.k * l.k * (l.depthwise ? 1 : l.in) * l.out;
    const q = l.exact ? floats(size) : ints(size), scale = floats(l.out), mul = floats(l.out);
    return {
      ...l,
      filter: tf.tensor4d(widen(q, scale, mul), l.depthwise ? [l.k, l.k, l.in, 1] : [l.k, l.k, l.in, l.out]),
      bias: tf.tensor1d(floats(l.out)),
      slope: tf.tensor3d(floats(l.out), [1, 1, l.out]),
    };
  });
  const { dense } = head;
  const midMul = tf.tensor1d(floats(dense.channels)), midAdd = tf.tensor1d(floats(dense.channels));
  const q = ints(dense.in * dense.out), scale = floats(dense.out), bias = floats(dense.out), mul = floats(dense.out), add = floats(dense.out);
  if (at !== bytes.length || dense.out !== DESCRIPTOR_LENGTH) throw new Error('unexpected SFace weights');
  const gain = scale.map((s, i) => s * mul[i]!), offset = bias.map((b, i) => b * mul[i]! + add[i]!);

  return {
    async embed(crop) {
      const y: Tensor = tf.tidy(() => {
        let x = tf.tensor4d(crop, [1, CROP, CROP, 3]).sub(127.5).div(128);
        for (const l of layers) {
          const o = {
            x, filter: l.filter, strides: l.stride, pad: l.pad, dimRoundingMode: 'floor',
            bias: l.bias, activation: 'prelu', preluActivationWeights: l.slope,
          };
          x = l.depthwise ? tf.fused.depthwiseConv2d(o) : tf.fused.conv2d(o);
        }
        return x.mul(midMul).add(midAdd);
      });
      try {
        // The last layer here, not in tfjs: 6.4 M multiplications in one GPU pass is what a phone's driver may abort, and
        // the int8 kernel stays 6 MB instead of 25.
        const x = await y.data(), sum = new Float64Array(dense.out);
        for (let i = 0, k = 0; i < dense.in; i++) {
          const v = x[i]!;
          for (let o = 0; o < dense.out; o++) sum[o]! += v * q[k++]!;
        }
        return unitLength(Array.from(sum, (s, o) => s * gain[o]! + offset[o]!));
      } finally {
        y.dispose();
      }
    },
  };
}

/** Scaled to length 1, the form every distance and MATCH_THRESHOLD is measured in. Throws on NaN or an all-zero vector. */
export function unitLength(v: readonly number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  if (!(n > 0) || !Number.isFinite(n)) throw new Error('the face model returned no usable vector');
  return v.map(x => x / n);
}
