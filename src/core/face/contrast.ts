/**
 * A copy of a picture with its contrast evened out region by region (CLAHE), for FINDING a face the detector missed: a
 * turned face in a dim room, or in shadow before a window. Brightening the whole picture hardly helps there, as the
 * camera has already done it. Only the face's POSITION is taken from the copy; landmarks, eyes and descriptor are read
 * from the original pixels, which every limit was measured on.
 *
 * Loaded by relay/judge/detect-worker.ts under plain Node type stripping: erasable syntax only, no imports.
 */
const TILES = 8;
/** A brightness may hold at most this many times its even share of a region, so a blank wall does not turn into texture. */
const CLIP = 3;

/** `rgb` is 3 bytes a pixel and is not changed. */
export function localContrast(rgb: ArrayLike<number>, width: number, height: number): Uint8Array {
  const n = width * height;
  const luma = new Uint8Array(n);
  for (let i = 0, o = 0; i < n; i++, o += 3) luma[i] = (54 * rgb[o]! + 183 * rgb[o + 1]! + 19 * rgb[o + 2]!) >> 8;

  const maps = new Float32Array(TILES * TILES * 256);
  const hist = new Float32Array(256);
  for (let ty = 0; ty < TILES; ty++) for (let tx = 0; tx < TILES; tx++) {
    const x0 = Math.floor(tx * width / TILES), x1 = Math.floor((tx + 1) * width / TILES);
    const y0 = Math.floor(ty * height / TILES), y1 = Math.floor((ty + 1) * height / TILES);
    const area = Math.max(1, (x1 - x0) * (y1 - y0));
    hist.fill(0);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) hist[luma[y * width + x]!]!++;
    const cap = Math.max(1, (CLIP * area) / 256);
    let over = 0;
    for (let v = 0; v < 256; v++) if (hist[v]! > cap) { over += hist[v]! - cap; hist[v] = cap; }
    let sum = 0;
    const at = (ty * TILES + tx) * 256;
    for (let v = 0; v < 256; v++) { sum += hist[v]! + over / 256; maps[at + v] = Math.min(255, (sum * 255) / area); }
  }

  // Between region centres the maps are blended, or their borders would show as edges.
  const out = new Uint8Array(n * 3);
  const cell = (p: number, size: number): [number, number, number] => {
    const f = ((p + 0.5) * TILES) / size - 0.5, a = Math.floor(f);
    return [Math.max(0, a), Math.min(TILES - 1, a + 1), f - a];
  };
  const cols = Array.from({ length: width }, (_, x) => cell(x, width));
  for (let y = 0; y < height; y++) {
    const [ra, rb, fy] = cell(y, height);
    for (let x = 0; x < width; x++) {
      const [ca, cb, fx] = cols[x]!, i = y * width + x, v = luma[i]!;
      const top = maps[(ra * TILES + ca) * 256 + v]! * (1 - fx) + maps[(ra * TILES + cb) * 256 + v]! * fx;
      const low = maps[(rb * TILES + ca) * 256 + v]! * (1 - fx) + maps[(rb * TILES + cb) * 256 + v]! * fx;
      const d = top * (1 - fy) + low * fy - v;
      for (let c = 0; c < 3; c++) out[i * 3 + c] = Math.max(0, Math.min(255, rgb[i * 3 + c]! + d));
    }
  }
  return out;
}
