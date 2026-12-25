/**
 * D0b — can relays stop one human holding several accounts? (ARCHITECTURE.md §13 S6.)
 *
 * H-A  With one honest-relay rule "refuse a face I already hold", a human gets one
 *      account per slot iff 2k > n + d (n relays, k signatures, d relays that lie or
 *      forgot). Falsified by an assignment the search finds outside that bound.
 * H-B  A majority quorum alone settles two enrolments at once; asking the others first does not.
 *      Falsified by an interleaving where a majority accepts both, or by ask-then-sign never accepting
 *      both at k ≤ n/2. The second clause WAS falsified: when every signer asks after the signer before it
 *      has bound, that first slot is the warning. Asking once at the start does accept both.
 *
 * Faces are taken as recognised without error here; the model's own error rates are not public (D0b.9).
 */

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
