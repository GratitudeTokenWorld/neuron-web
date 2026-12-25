/**
 * D0b — can a global face registry stop one human holding several accounts?
 * (research/2026-12-24/D0b-face-registry.md; ARCHITECTURE.md §13 S6.)
 *
 * Four independent questions, each with its hypothesis and falsifier:
 *
 * H-A  With one honest-relay rule "refuse a face I already hold", a human gets one
 *      account per slot iff 2k > n + d (n relays, k signatures, d relays that lie or
 *      forgot). Falsified by an assignment the search finds outside that bound.
 * H-B  A majority quorum alone settles two enrolments at once; asking the others first does not.
 *      Falsified by an interleaving where a majority accepts both, or by ask-then-sign never accepting
 *      both at k ≤ n/2. The second clause WAS falsified: when every signer asks after the signer before it
 *      has bound, that first slot is the warning. Asking once at the start does accept both.
 * H-C  At MATCH_THRESHOLD 0.45 this model refuses honest strangers long before 10^10.
 *      Falsified by a published stranger rate below 10^-12 at 0.45.
 * H-D  A sharded registry must ask many shards to find a returning human, because in ~30–40
 *      effective dimensions nearly every face is near a border. Falsified by ≥ 99 % recall
 *      from a handful of shards.
 * H-E  A freely licensed model of similar size moves the limit by 10× or more for the worst-served group without
 *      missing more returning people, and still falls short of 10^10 by orders of magnitude. Falsified by a gain under 10×, or by
 *      any measured rate below 10^-11. (research/2026-12-24/face-models.md)
 *
 * Inputs. PUBLISHED counts are MEASURED by others on this exact network: the weights file
 * public/models/face_recognition_model-shard1/2 (removed 2026-12-25; in git before that) is byte-identical (SHA-256) to the
 * face-api.js weights Burgess et al. (USENIX Security 2022) ran; their released distances
 * were re-counted here at each threshold. Only counts are kept: no image, name or descriptor.
 * Everything else is synthetic. How far the synthetic faces can be trusted is itself tested:
 * see `chiSquareStrangerRate`.
 */

import { rng } from './human-count.js';

// ── Published distances for this model ──────────────────────────────────────

export const THRESHOLDS = [0.30, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60] as const;

export interface PairCounts {
  label: string;
  pairs: number;
  /** Pairs closer than THRESHOLDS[i]. */
  below: readonly number[];
  mean: number;
  sd: number;
}

/** Different people. Pairs where the detector found no face are excluded. */
export const STRANGERS = {
  /** LFW and VGGFace2 are photographs of celebrities; a few mislabelled pairs are likely, so an upper reading. */
  lfw: { label: 'LFW, mixed', pairs: 242_442, below: [5, 10, 13, 31, 92, 404, 1987], mean: 0.8112, sd: 0.0899 },
  vggface2: { label: 'VGGFace2, mixed', pairs: 430_432, below: [1, 6, 10, 34, 128, 501, 1905], mean: 0.8542, sd: 0.0943 },
  multipie: { label: 'Multi-PIE, studio', pairs: 168_871, below: [3, 105, 653, 2831, 8447, 18_823, 32_873], mean: 0.7211, sd: 0.1278 },
  morph: { label: 'MORPH-II, all', pairs: 679_498, below: [0, 24, 522, 4626, 21_949, 66_076, 139_856], mean: 0.7216, sd: 0.1307 },
  morphBlackMen: { label: 'MORPH-II, Black men', pairs: 285_394, below: [0, 23, 517, 4528, 21_178, 62_320, 126_983], mean: 0.6130, sd: 0.0797 },
  morphBlackWomen: { label: 'MORPH-II, Black women', pairs: 7990, below: [0, 1, 4, 41, 284, 1130, 2769], mean: 0.6301, sd: 0.0750 },
  morphWhiteMen: { label: 'MORPH-II, White men', pairs: 15_497, below: [0, 0, 0, 0, 4, 39, 233], mean: 0.7572, sd: 0.0714 },
} as const satisfies Record<string, PairCounts>;

/** The same person, two captures. */
export const SAME_PERSON = {
  morph: { label: 'MORPH-II, all', pairs: 41_407, below: [14_667, 25_774, 34_024, 38_525, 40_439, 41_074, 41_240], mean: 0.3340, sd: 0.0760 },
  morphBlackMen: { label: 'MORPH-II, Black men', pairs: 27_908, below: [12_138, 19_870, 24_632, 26_765, 27_541, 27_778, 27_820], mean: 0.3182, sd: 0.0705 },
  morphWhiteMen: { label: 'MORPH-II, White men', pairs: 5888, below: [758, 2047, 3631, 4861, 5483, 5748, 5831], mean: 0.3835, sd: 0.0780 },
  multipie: { label: 'Multi-PIE, other session', pairs: 75_229, below: [31_261, 44_436, 55_656, 64_035, 69_390, 72_352, 73_872], mean: 0.3369, sd: 0.1066 },
  vggface2: { label: 'VGGFace2', pairs: 417_086, below: [21_740, 81_812, 187_854, 291_620, 356_125, 383_917, 394_390], mean: 0.4241, sd: 0.1020 },
} as const satisfies Record<string, PairCounts>;

/**
 * Pairs of strangers closer than 0.90 = twice the gate: a face half-way between them (a morph, or two people
 * averaged into one entry) would match both. DERIVED upper reading: it assumes an image can reach that midpoint.
 */
export const MIDPOINT_MATCHES_BOTH = {
  lfw: 201_966 / 242_442, vggface2: 290_740 / 430_432, morph: 617_218 / 679_498, morphBlackMen: 285_255 / 285_394,
} as const;

/** Share of pairs closer than `threshold`: the false-match rate on STRANGERS, the hit rate on SAME_PERSON. */
export function shareBelow(c: PairCounts, threshold: number): number {
  const i = THRESHOLDS.indexOf(threshold as typeof THRESHOLDS[number]);
  if (i < 0) throw new Error(`no counts at threshold ${threshold}`);
  return c.below[i]! / c.pairs;
}

/** One-sided 95 % upper bound when NO pair matched: 1 − 0.05^(1/pairs) ("rule of three"). Pairs taken as independent. */
export function zeroCountUpper95(pairs: number): number {
  return -Math.expm1(Math.log(0.05) / pairs);
}

// ── C: how many strangers match one newcomer (NIST's binomial model) ───────

export function expectedStrangers(stored: number, fmr: number): number { return stored * fmr; }

/** Chance that a newcomer who never enrolled matches at least one stored face: 1 − (1 − FMR)^N. */
export function refusedShare(stored: number, fmr: number): number {
  return -Math.expm1(stored * Math.log1p(-fmr));
}

/** Stored faces at which a share `p` of honest newcomers match a stranger. */
export function populationAtRefusal(p: number, fmr: number): number {
  return Math.log1p(-p) / Math.log1p(-fmr);
}

/** The false-match rate a gallery of `stored` needs to refuse at most `p` of honest newcomers. */
export function requiredFmr(stored: number, p: number): number {
  return -Math.expm1(Math.log1p(-p) / stored);
}

/** Bits of identity a match at this rate carries: what guessing with random faces costs. log2(10^10) is 33.2. */
export function matchBits(fmr: number): number { return -Math.log2(fmr); }

/** Chance a returning human goes unrecognised at least once in `tries` captures, taken as independent. */
export function missedAtLeastOnce(hitRate: number, tries: number): number { return -Math.expm1(tries * Math.log(hitRate)); }

// ── Other face models, measured on our own detector and landmarks ──────────

/**
 * MEASURED 2026-12-24 (research/2026-12-24/face-models.md): every model on the same faces, found and landmarked by
 * the detector and landmarks in public/models. `today` = the model replaced on 2026-12-25 by `round2.sfaceCompact`. `groups`: [pairs under the gate, pairs] of strangers of ONE FairFace race label and one
 * sex; `mixed`: the same over all FairFace pairs, likely duplicates of one person removed (first round: only inside one label,
 * so its strict mixed rates read over twice too high; use the `round2` rows); `missed`: LFW pairs of one person at
 * or past the gate, single photographs. Gates other than today's were set on this data so that the worst-served group sits at the
 * named rate. Only counts are kept: no image, name or descriptor.
 */
export interface MeasuredModel {
  label: string;
  gate: number;
  megabytes: number;
  /** Embedding time ÷ today's model's, both WebAssembly, one thread, back to back. */
  slower: number;
  groups: Record<FaceGroup, readonly [number, number]>;
  mixed: readonly [number, number];
  missed: readonly [number, number];
}
export type FaceGroup = 'black' | 'eastAsian' | 'indian' | 'latino' | 'middleEastern' | 'southeastAsian' | 'white';

const PAIRS: Record<FaceGroup, number> = { black: 253_031, eastAsian: 293_460, indian: 281_936, latino: 341_399, middleEastern: 257_529, southeastAsian: 228_909, white: 624_822 };
const ROUND_1 = { groups: PAIRS, mixed: 30_454_101, same: 8552 };
/** The larger second round (research/2026-12-24/face-models-2.md): 26,611 FairFace faces, duplicates removed across labels too. */
const ROUND_2: typeof ROUND_1 = {
  groups: { black: 3_400_992, eastAsian: 3_706_836, indian: 3_594_769, latino: 3_908_559, middleEastern: 2_801_581, southeastAsian: 3_553_497, white: 4_569_995 },
  mixed: 354_059_355, same: 8517,
};
const measured = (label: string, gate: number, megabytes: number, slower: number, hits: readonly number[], mixed: number, missed: number, set = ROUND_1): MeasuredModel => ({
  label, gate, megabytes, slower, mixed: [mixed, set.mixed], missed: [missed, set.same],
  groups: Object.fromEntries(Object.entries(set.groups).map(([g, n], i) => [g, [hits[i]!, n]])) as unknown as MeasuredModel['groups'],
});

export const FACE_MODELS = {
  today: measured('dlib / face-api, today, at 0.45', 0.45, 6.4, 1, [363, 3599, 116, 40, 37, 831, 71], 11_881, 4043),
  intel: measured('face-reidentification-retail-0095, worst group 1e-3', 0.992, 4.4, 1.1, [156, 151, 109, 35, 21, 229, 40], 1708, 625),
  intelStrict: measured('face-reidentification-retail-0095, worst group 1e-4', 0.909, 4.4, 1.1, [23, 12, 17, 6, 7, 22, 10], 433, 1528),
  sface: measured('OpenCV SFace, worst group 1e-3', 1.035, 38.7, 2.1, [156, 73, 284, 80, 70, 124, 88], 2256, 236),
  sfaceStrict: measured('OpenCV SFace, worst group 1e-4', 0.961, 38.7, 2.1, [21, 11, 29, 18, 13, 14, 25], 512, 695),
  facenet: measured('FaceNet on VGGFace2, worst group 1e-3', 0.72, 23.9, 4.7, [96, 205, 78, 12, 3, 228, 12], 1323, 3084),
  /** Research yardstick only: its authors restrict the weights to non-commercial research. */
  lvface: measured('LVFace-T int8 (licence fails), worst group 1e-4', 1.06, 19.8, 2.8, [21, 30, 19, 14, 23, 11, 21], 593, 232),
  round2: {
    today: measured('dlib / face-api, today, at 0.45', 0.45, 6.4, 1, [5284, 50_582, 1838, 371, 291, 12_304, 220], 140_867, 3970, ROUND_2),
    intel: measured('face-reidentification-retail-0095, worst group 1e-3', 0.9914, 4.4, 1.1, [2260, 2382, 1801, 488, 419, 3553, 216], 18_097, 595, ROUND_2),
    intelStrict: measured('face-reidentification-retail-0095, worst group 1e-4', 0.912, 4.4, 1.1, [267, 286, 194, 113, 128, 355, 68], 2155, 1416, ROUND_2),
    /** SFace with weights stored in 8 bits: our own conversion of OpenCV's file. */
    sfaceCompact: measured('OpenCV SFace, 8-bit weights, worst group 1e-3', 1.0293, 9.9, 2.2, [1859, 860, 3594, 996, 836, 1526, 547], 19_246, 232, ROUND_2),
    sfaceCompactStrict: measured('OpenCV SFace, 8-bit weights, worst group 1e-4', 0.9577, 9.9, 2.2, [240, 213, 359, 284, 250, 153, 162], 2463, 682, ROUND_2),
    sfaceStrict: measured('OpenCV SFace, full, worst group 1e-4', 0.9586, 38.7, 2.1, [242, 219, 359, 294, 254, 155, 166], 2506, 679, ROUND_2),
  },
} as const;

const share = ([hits, pairs]: readonly [number, number]): number => hits / pairs;
export function mixedRate(m: MeasuredModel): number { return share(m.mixed); }
export function missRate(m: MeasuredModel): number { return share(m.missed); }

/** The group a gate treats worst. One gate for everyone is only as fair as this. */
export function worstGroup(m: MeasuredModel): { group: FaceGroup; rate: number } {
  const all = (Object.keys(m.groups) as FaceGroup[]).map(group => ({ group, rate: share(m.groups[group]) }));
  return all.reduce((a, b) => (b.rate > a.rate ? b : a));
}

// ── A: quorums, liars, absences ─────────────────────────────────────────────

/** Majority with room for `d` lying or forgetful relays: the smallest k with 2k > n + d. */
export function quorumFor(n: number, d: number): number { return Math.floor((n + d) / 2) + 1; }

/** What a quorum survives: liars it can hold, and relays that may be down while enrolment continues. */
export function tolerance(n: number, k: number): { liars: number; offline: number } {
  return { liars: Math.max(0, 2 * k - n - 1), offline: n - k };
}

/**
 * Most accounts one face gets by exhaustive search: honest relays sign ≤ f accounts, `d` relays sign
 * anything. Infinity when the liars are a quorum alone.
 */
export function maxAccounts(n: number, f: number, k: number, d: number): number {
  if (k > n) return 0;
  if (d >= k) return Infinity;
  const need = k - d;                       // honest signatures an account cannot do without
  const memo = new Map<string, number>();
  const best = (slots: number[]): number => {
    const key = slots.join(',');
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let most = 0;
    const choose = (from: number, picked: number[]): void => {
      if (picked.length === need) {
        const next = slots.slice();
        for (const i of picked) next[i]! -= 1;
        most = Math.max(most, 1 + best(next.sort((a, b) => b - a)));
        return;
      }
      for (let j = from; j < slots.length; j++) if (slots[j]! > 0) choose(j + 1, [...picked, j]);
    };
    choose(0, []);
    memo.set(key, most);
    return most;
  };
  return best(Array<number>(n - d).fill(f));
}

/** DERIVED closed form of `maxAccounts`: honest slots ÷ honest signatures each account needs. */
export function maxAccountsBound(n: number, f: number, k: number, d: number): number {
  if (k > n) return 0;
  return d >= k ? Infinity : Math.floor(((n - d) * f) / (k - d));
}

function subsets(items: readonly number[], size: number): number[][] {
  if (size === 0) return [[]];
  return items.flatMap((x, i) => subsets(items.slice(i + 1), size - 1).map(s => [x, ...s]));
}

/**
 * Can a human who enrolled once enrol again? Exhaustive over who lies (`d`), who signed the first time,
 * who is down the second time (`offline`), and who signs then.
 *   'local'  an honest relay checks only its own faces
 *   'ask'    it also asks every reachable relay; a liar answers "never seen"
 *   'copy'   as 'ask', and the first enrolment was copied to every honest relay
 * Returns the share of (first signers, down set, second signers) that let a second account through,
 * for the worst choice of liars, and whether honest enrolment is possible at all.
 */
export function secondAccount(n: number, k: number, d: number, offline: number, mode: 'local' | 'ask' | 'copy'):
{ possible: boolean; share: number; enrolmentLives: boolean } {
  const all = Array.from({ length: n }, (_, i) => i);
  const liars = new Set(all.slice(0, d));   // relays are interchangeable: which ones lie does not matter
  let through = 0, total = 0;
  for (const first of subsets(all, k)) {
    const knows = new Set((mode === 'copy' ? all : first).filter(r => !liars.has(r)));
    for (const down of subsets(all, offline)) {
      const up = all.filter(r => !down.includes(r));
      const caughtByAsking = mode !== 'local' && up.some(r => knows.has(r));
      for (const second of subsets(up, k)) {
        total++;
        const honest = second.filter(r => !liars.has(r));
        if (honest.length === 0 || (!caughtByAsking && !honest.some(r => knows.has(r)))) through++;
      }
    }
  }
  return { possible: through > 0, share: total ? through / total : 0, enrolmentLives: n - offline >= k };
}

/** Share of random k-relay picks that contain none of `d` relays refusing on purpose: how often a blocked person's try succeeds. */
export function pickAvoids(n: number, k: number, d: number): number {
  let p = 1;
  for (let i = 0; i < k; i++) p *= Math.max(0, n - d - i) / (n - i);
  return p;
}

/** Chance at least `need` of `n` relays answer, each up with probability `up` (independent: two in one datacentre are not). */
export function available(n: number, need: number, up: number): number {
  let sum = 0;
  for (let i = need; i <= n; i++) {
    let c = 1;
    for (let j = 0; j < i; j++) c = (c * (n - j)) / (j + 1);
    sum += c * up ** i * (1 - up) ** (n - i);
  }
  return sum;
}

// ── A: two enrolments of one human at once ─────────────────────────────────

export type RaceProtocol = 'local' | 'ask' | 'askOnce';

/**
 * Every interleaving of two enrolments X and Y of one human, over every pair of ordered signer lists.
 * Each step is atomic on one relay (the relay binds a slot with no await between check and bind,
 * relay/attest.ts); a question to the others is a separate earlier step, answered at once by all:
 *   'local'    per signer: [check own + bind + sign]
 *   'ask'      per signer: [ask all] [check own + bind + sign]
 *   'askOnce'  [ask all] once, then as 'local' (a client that collects the answers up front, or signers in parallel)
 * `most`: the most accounts opened; `none`: whether some interleaving opens neither (both stopped by the other's
 * half-finished attempt; each keeps its slot until relay/face-slots.ts gives it back).
 */
export function race(n: number, k: number, protocol: RaceProtocol): { most: number; none: boolean } {
  const all = Array.from({ length: n }, (_, i) => i);
  const lists = ordered(all, k);
  let most = 0, none = false;
  /** relay ≥ 0: sign there; −1: ask every relay. */
  const script = (signers: number[]): number[] =>
    protocol === 'local' ? signers : protocol === 'askOnce' ? [-1, ...signers] : signers.flatMap(r => [-1, r]);
  for (const a of lists) for (const b of lists) {
    const scripts = [script(a), script(b)] as const;
    const seen = new Set<string>();
    const walk = (at: readonly [number, number], stopped: readonly [boolean, boolean], bound: readonly number[]): void => {
      const key = `${at}|${stopped}|${bound}`;
      if (seen.has(key)) return;
      seen.add(key);
      let moved = false;
      for (const who of [0, 1] as const) {
        const step = scripts[who][at[who]];
        if (stopped[who] || step === undefined) continue;
        moved = true;
        const other = 2 - who, mine = 1 + who;      // bit 1 = X, bit 2 = Y
        const stop = step < 0 ? bound.some(m => m & other) : (bound[step]! & other) !== 0;
        const next = step < 0 || stop ? bound : bound.map((m, r) => (r === step ? m | mine : m));
        walk(who ? [at[0], at[1] + 1] : [at[0] + 1, at[1]], who ? [stopped[0], stop] : [stop, stopped[1]], next);
      }
      if (moved) return;
      const opened = stopped.filter(x => !x).length;
      most = Math.max(most, opened);
      if (opened === 0) none = true;
    };
    walk([0, 0], [false, false], all.map(() => 0));
  }
  return { most, none };
}

function ordered(items: readonly number[], size: number): number[][] {
  if (size === 0) return [[]];
  return items.flatMap(x => ordered(items.filter(y => y !== x), size - 1).map(s => [x, ...s]));
}

// ── B: why an exact tag cannot stand in for a face ─────────────────────────

/**
 * Chance two captures `distance` apart round to the same bins in all `dims` components, for a random
 * grid offset and Gaussian component differences of sd distance/√dims (DERIVED). The same formula at the
 * strangers' distance gives how often strangers would share the tag.
 */
export function sameTagChance(distance: number, bin: number, dims = 128): number {
  const s = distance / Math.sqrt(dims) / bin;       // sd of a component difference, in bins
  // E[max(0, 1 − |δ|)], δ ~ N(0, s²); P(|Z| < x) = P(χ²₁ < x²).
  const inside = 1 / s > 30 ? 1 : chiSquareCdf(1 / s ** 2, 1);
  const p = inside - s * Math.sqrt(2 / Math.PI) * -Math.expm1(-1 / (2 * s * s));
  return Math.max(0, p) ** dims;
}

// ── Synthetic faces, and how far to trust them ─────────────────────────────

/** P(χ²_dof < x): the regularised lower incomplete gamma, by its series. */
export function chiSquareCdf(x: number, dof: number): number {
  const a = dof / 2, z = x / 2;
  if (z <= 0) return 0;
  let term = 1 / a, sum = term;
  for (let i = 1; i < 2000; i++) { term *= z / (a + i); sum += term; if (term < sum * 1e-15) break; }
  let logGamma = 0, y = a;                          // Stirling after shifting the argument up
  while (y < 20) { logGamma -= Math.log(y); y++; }
  logGamma += (y - 0.5) * Math.log(y) - y + 0.5 * Math.log(2 * Math.PI) + 1 / (12 * y) - 1 / (360 * y ** 3);
  return Math.min(1, sum * Math.exp(a * Math.log(z) - z - logGamma));
}

/** Effective dimensions of a Gaussian face cloud whose stranger distances have this mean and sd (delta method). */
export function effectiveDims(c: Pick<PairCounts, 'mean' | 'sd'>): number {
  return Math.round((c.mean ** 2 + c.sd ** 2) ** 2 * 2 / (2 * c.mean * c.sd) ** 2);
}

/**
 * The stranger rate a Gaussian cloud with the same mean and sd would show. Compared with the measured rate it
 * says where synthetic faces may be believed: inside one homogeneous group yes, in a mixed crowd no.
 */
export function chiSquareStrangerRate(c: Pick<PairCounts, 'mean' | 'sd'>, threshold: number): number {
  const m = effectiveDims(c);
  return chiSquareCdf((threshold ** 2 * m) / (c.mean ** 2 + c.sd ** 2), m);
}

// ── B: which shards must an enrolment ask? ─────────────────────────────────

export interface ShardRecall { shards: number; dims: number; distance: number; ask90: number; ask99: number; steered50: number }

/**
 * Shards are the cells of `shards` random stored faces (what an index without training does; trained cells
 * are better, not different in kind). A human enrolled in their home cell returns `distance` away in a random
 * direction; the rank of the home cell among the probe's nearest cells is how many shards had to be asked.
 * `steered50`: the median rank when the person moves straight away from the home cell's centre instead.
 */
export function shardRecall(o: { shards: number; cloud: Pick<PairCounts, 'mean' | 'sd'>; distance: number; trials: number; seed: number }): ShardRecall {
  const rnd = rng(o.seed);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  const m = effectiveDims(o.cloud);
  const sigma = Math.sqrt((o.cloud.mean ** 2 + o.cloud.sd ** 2) / (2 * m));
  const point = () => Float64Array.from({ length: m }, () => sigma * gauss());
  const centres = Array.from({ length: o.shards }, point);
  const d2 = (a: Float64Array, b: Float64Array) => { let s = 0; for (let i = 0; i < m; i++) s += (a[i]! - b[i]!) ** 2; return s; };
  const rankOf = (probe: Float64Array, home: number) => {
    const h = d2(probe, centres[home]!);
    let r = 1;
    for (let c = 0; c < centres.length; c++) if (c !== home && d2(probe, centres[c]!) < h) r++;
    return r;
  };
  const random: number[] = [], steered: number[] = [];
  for (let t = 0; t < o.trials; t++) {
    const face = point();
    let home = 0, best = Infinity;
    for (let c = 0; c < centres.length; c++) { const d = d2(face, centres[c]!); if (d < best) { best = d; home = c; } }
    const dir = Float64Array.from({ length: m }, gauss);
    const away = face.map((x, i) => x - centres[home]![i]!);
    const moved = (v: Float64Array) => { const len = Math.sqrt(v.reduce((s, x) => s + x * x, 0)); return face.map((x, i) => x + (v[i]! / len) * o.distance); };
    random.push(rankOf(moved(dir), home));
    steered.push(rankOf(moved(away), home));
  }
  const at = (xs: number[], q: number) => xs.sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(q * xs.length) - 1)]!;
  return { shards: o.shards, dims: m, distance: o.distance, ask90: at(random, 0.9), ask99: at(random, 0.99), steered50: at(steered, 0.5) };
}

/** Comparisons for one enrolment when `asked` of `shards` equal cells are scanned. */
export function comparisonsPerOpen(population: number, shards: number, asked: number): number {
  return (population / shards) * asked;
}
