/**
 * Shamir secret sharing over GF(256), fixed at k=2, splitting the v3 recovery
 * share (face-store.ts) across the attesters: one share is
 * information-theoretically independent of the secret, so a release needs TWO
 * face-gated, backoff-limited relays. k=2 is the smallest threshold that denies
 * a single custodian and keeps one-relay-down recovery (TESTPLAN T5); general k
 * is more security-critical code for no present benefit.
 *
 * Per byte: random r, share y = s ⊕ mul(r, x); combine is Lagrange at 0:
 *   s = y1·x2/(x1⊕x2) ⊕ y2·x1/(x1⊕x2)
 * x = 0 is reserved (the share would equal the secret); recovery-share.ts uses
 * it upstream for legacy full-secret records, which never reach this module.
 */

/** GF(256) log/exp tables, generator 3, reduction polynomial 0x11b (AES field). */
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    // multiply by the generator 3: x·3 = x·2 ⊕ x, with reduction
    x = (x << 1) ^ x;
    if (x & 0x100) x ^= 0x11b;
  }
  // Duplicate so mul() can index exp[la+lb] without a mod 255.
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

function mul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

function div(a: number, b: number): number {
  if (b === 0) throw new Error('GF(256) division by zero');
  if (a === 0) return 0;
  return EXP[LOG[a] + 255 - LOG[b]];
}

export interface ShamirShare {
  /** x-coordinate, 1..255 — identifies the share, safe to store beside it. */
  x: number;
  /** y-values, same length as the secret. */
  data: Uint8Array;
}

/**
 * Split `secret` into `n` shares (x = 1..n), any 2 of which reconstruct it.
 * Fresh randomness per byte; callers must ship each share to a DIFFERENT
 * custodian — two shares in one place defeat the whole construction.
 */
export function shamirSplit(secret: Uint8Array, n: number): ShamirShare[] {
  if (n < 2 || n > 255) throw new Error('shamirSplit: n must be 2..255');
  const r = crypto.getRandomValues(new Uint8Array(secret.length));
  const shares: ShamirShare[] = [];
  for (let x = 1; x <= n; x++) {
    const data = new Uint8Array(secret.length);
    for (let i = 0; i < secret.length; i++) data[i] = secret[i] ^ mul(r[i], x);
    shares.push({ x, data });
  }
  return shares;
}

/** Reconstruct the secret from any two DISTINCT shares of one split. */
export function shamirCombine(a: ShamirShare, b: ShamirShare): Uint8Array {
  if (a.x === b.x) throw new Error('shamirCombine: shares must have distinct x');
  if (a.data.length !== b.data.length) throw new Error('shamirCombine: length mismatch');
  const denom = a.x ^ b.x;
  // Lagrange basis at 0 — constants across all bytes, so hoisted.
  const ca = div(b.x, denom);
  const cb = div(a.x, denom);
  const out = new Uint8Array(a.data.length);
  for (let i = 0; i < out.length; i++) {
    out[i] = mul(a.data[i], ca) ^ mul(b.data[i], cb);
  }
  return out;
}

// ── Whether a split actually buys anything ───────────────────────────────────

/** k, fixed. Any two shares of one split reconstruct the secret. */
export const SHAMIR_K = 2;

/**
 * True when no single failure domain holds k or more shares — the real test of
 * the split, since whoever reaches two shares has the secret. `domains[i]` is
 * attester i's domain (operator / datacentre / jurisdiction, not hostname).
 * ⚠ OPEN: the cloud attesters were one domain; nothing at runtime calls this.
 * ARCHITECTURE.md §10.5.
 */
export function custodyIsSplit(domains: readonly string[], k = SHAMIR_K): boolean {
  if (domains.length < k) return false;
  const perDomain = new Map<string, number>();
  for (const d of domains) perDomain.set(d, (perDomain.get(d) ?? 0) + 1);
  for (const n of perDomain.values()) if (n >= k) return false;
  return true;
}

/**
 * How many domains must be compromised to reconstruct (how badly
 * `custodyIsSplit` fails). Greedy largest-first, as an attacker would.
 */
export function domainsToCompromise(domains: readonly string[], k = SHAMIR_K): number {
  const counts = new Map<string, number>();
  for (const d of domains) counts.set(d, (counts.get(d) ?? 0) + 1);
  const sorted = [...counts.values()].sort((a, b) => b - a);
  let have = 0, used = 0;
  for (const n of sorted) {
    if (have >= k) break;
    have += n; used++;
  }
  return have >= k ? used : Infinity;
}
