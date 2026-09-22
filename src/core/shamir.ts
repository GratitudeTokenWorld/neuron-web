/**
 * Shamir secret sharing over GF(256), fixed at threshold k=2.
 *
 * Used to split the pinVersion=3 recovery share (see face-store.ts) across the
 * attester relays so that NO single relay holds the third key factor: one share
 * is information-theoretically independent of the secret (for every candidate
 * secret there is exactly one polynomial producing the observed share), so a
 * rogue or compromised relay learns nothing, and an attacker must pass TWO
 * independent face-gated, backoff-limited release endpoints instead of one.
 *
 * k is fixed at 2 deliberately:
 *  - it is the smallest threshold that denies a single custodian, and
 *  - with the dev topology of three attesters (two cloud relays + the local
 *    dev relay) it keeps one-relay-down recovery working (any 2 of 3), which
 *    TESTPLAN T5 requires. A general-k implementation would be more code to
 *    review in a security-critical path for no present benefit.
 *
 * Per byte: pick random r, share for x-coordinate x is  y = s ⊕ mul(r, x).
 * Reconstruction from (x1,y1),(x2,y2) is Lagrange at 0:
 *   s = y1·x2/(x1⊕x2) ⊕ y2·x1/(x1⊕x2)
 * (in GF(256) addition IS xor, and x1⊕x2 ≠ 0 whenever x1 ≠ x2).
 *
 * x = 0 is reserved: it would make the share equal the secret. Callers use
 * x ≥ 1; the wire format's legacy "full secret" records are represented as
 * x = 0 upstream (recovery-share.ts) and never touch this module.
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
 * Does distributing one share per attester actually deny the secret to a
 * single adversary?
 *
 * **Counting relays is the wrong question, and it took a measurement to see
 * it.** The module header above says the split means "no single relay — rogue,
 * compromised, or subpoenaed — holds the third key factor". That is true of a
 * *relay* and false of a *custodian*: `shamirCombine` needs any two shares, so
 * whoever can reach two shares holds the secret, and two relays in one rack
 * behind one hypervisor, one operator account and one court order are one
 * reachable thing.
 *
 * Measured 2026-09-22: the two cloudify boxes answer each other in ~1.1 ms,
 * which is one datacentre. So today's production topology is two shares in one
 * failure domain with k=2 — the split is arithmetically correct and buys
 * nothing against the exact adversary it was built for.
 *
 * The rule is therefore about domains, not counts: **no single failure domain
 * may hold k or more shares.** Note what this implies and what it does not —
 * adding a third attester in a new location does NOT fix a 2-in-one-domain
 * set, because the original domain still reaches k. The fix is to stop the
 * co-located pair holding two shares.
 *
 * `domains` maps each attester base to its failure domain: not its hostname,
 * but the thing whose loss or seizure takes it — the operator, the datacentre,
 * the jurisdiction. Two VPS from one provider are one domain even on different
 * IPs, which is the same reasoning `engine/content/failure-domain.ts` applies
 * to replicas, for the same reason.
 */
export function custodyIsSplit(domains: readonly string[], k = SHAMIR_K): boolean {
  if (domains.length < k) return false;
  const perDomain = new Map<string, number>();
  for (const d of domains) perDomain.set(d, (perDomain.get(d) ?? 0) + 1);
  for (const n of perDomain.values()) if (n >= k) return false;
  return true;
}

/**
 * How many domains must be compromised to reconstruct — the number to report,
 * because `custodyIsSplit` returning false does not say how badly.
 *
 * Greedy largest-first, which is what an attacker does: take the domain holding
 * the most shares, then the next.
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
