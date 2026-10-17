/**
 * ⚠ DEV/TEST ONLY — a synthetic face, so automated tests can create accounts.
 * **REMOVE BEFORE PRODUCTION, INCLUDING TESTNET.** See CLAUDE.md → *Remove
 * before production*.
 *
 * Replaces only the camera: the descriptor comes from a seed, and everything
 * downstream (FaceMap, attestation, nullifier, v3 seal, Shamir split) runs as
 * shipped. No relay change was needed because liveness is client-side only
 * (ARCHITECTURE.md §10.6).
 *
 * Gate, both required: `__TEST_FACE__` (true only for `vite serve` with
 * `TEST_FACE=1`; a build bakes `false` and eliminates every branch — verify with
 * `grep -r "neuron_test_face" dist/`), and a seed in
 * `localStorage.neuron_test_face` (survives the reload account creation does).
 */

declare const __TEST_FACE__: boolean | undefined;

/** Baked at build time. `false` in any built bundle — see the gate above. */
export const TEST_FACE_BUILD: boolean =
  typeof __TEST_FACE__ !== 'undefined' ? __TEST_FACE__ === true : false;

export const TEST_FACE_KEY = 'neuron_test_face';

/** The active synthetic identity, or `null` (always, when the build flag is off) for the real camera. */
export function testFaceSeed(): string | null {
  if (!TEST_FACE_BUILD) return null;
  try {
    const seed = localStorage.getItem(TEST_FACE_KEY);
    return seed && seed.trim() ? seed.trim() : null;
  } catch {
    return null; // private mode, blocked storage — fail to the real path
  }
}

/** FNV-1a, so a seed string becomes a stable 32-bit PRNG state. */
function seedState(seed: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h || 1;
}

/** mulberry32 — small, and deterministic across engines, which is the point. */
function prng(state: number): () => number {
  let a = state >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A deterministic synthetic 128-D descriptor for `seed`. Unit norm, like real
 * face-api output, because every threshold (`MATCH_THRESHOLD` 0.45, `QUANT_BIN`
 * 0.1 vs per-component RMS ~0.088) is calibrated to that scale. Independent
 * seeds sit ~1.41 apart, so each is a distinct human to `findMatchingFace`
 * (pinned in `test-face.test.ts`).
 */
export function syntheticDescriptor(seed: string): number[] {
  const rand = prng(seedState(seed));
  const v = new Array<number>(128);
  // Box–Muller: Gaussian components make directions uniform on the sphere;
  // uniform components would cluster and two seeds could land within the match threshold.
  for (let i = 0; i < 128; i++) {
    const u1 = Math.max(rand(), Number.EPSILON);
    const u2 = rand();
    v[i] = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < 128; i++) v[i] = v[i]! / norm;
  return v;
}

/** Euclidean distance — the same measure every "same human?" gate uses. */
export function descriptorDistance(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i]! - b[i]!;
    sum += d * d;
  }
  return Math.sqrt(sum);
}
