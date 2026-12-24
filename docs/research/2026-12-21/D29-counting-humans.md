# D29 — Counting verified, or active, humans without scanning the network

> **Status, 2026-12-21.** Research for Lucian. **Nothing here is decided and
> nothing is built.** Code read at `228ec46`. No production path, consensus rule
> or relay file was changed. Sim: `src/engine/sim/human-count.ts`
> (+ `.test.ts`, 18 tests). Print the tables with
> `npx vitest run src/engine/sim/human-count.test.ts --reporter=verbose`.
> This is the sub-problem shared by [D28 — the 2M charge](D28-idle-balance-charge.md)
> and [D30 — governance](D30-governance.md).

**Labels.** MEASURED = bytes or times from running the shipping code
(`merkleRoot` / `merkleProof`, P-256 signatures, the block codec) on this
machine. CODE = read in the repo. ASSUMED = an input nobody has measured.
DERIVED = arithmetic on those. Hypotheses H-29a … H-29f with their falsifiers
are at the top of the sim file; each is pinned by a test that can fail. **One
was falsified as first stated (H-29f) and is reported that way** (§6).

---

## 0. The short answer

1. **Three different things are being called "the count"**, and they do not
   cost the same:
   - *how many verified humans exist* — cheap and exact;
   - *how many were active in a window* — cheap only as an estimate with a
     stated error, exact only with committees that do not exist yet;
   - *a sum of money over everyone* (a pot) — not cheap by any method.
2. **Verified humans: let each attester keep a signed, append-only log of the
   opens it judged, and add the log sizes.** Every open carries exactly one
   `personhood-judged` attestation, so counting by judge needs no dedup
   (H-29a). A light client reads one 140-byte signed head per attester —
   **25.6 KB at 10¹⁰ humans** under the ASSUMED 179 attesters, the same bytes
   at any N — and any open is proven in or out of the count with 26 hashes.
   Inflating the count by one valid entry costs what a Sybil costs (k
   attesters); padding with invalid entries is caught by audit (§3).
3. **Active humans: sample the logs.** The logs make every human addressable
   by number, so a seed picks n of them; each answers with a cosigner-dated
   record or is counted inactive. 16,590 sampled humans give the active share
   to ± 1 point at 99 % (MEASURED coverage 99.0 %). The bytes follow the
   sample, not N.
4. **"Active" must mean "has a cosigner-dated record in the window"** — a
   checkpoint, a ballot. On the account's own timestamps an idle account can
   date a block into a window that has already closed (T3; test). The yearly
   UBI claim is already exactly such a record.
5. **Money cannot be counted this way.** A sampled sum of heavy-tailed charges
   is off by a few percent with no bound, and any error on a pot is minted or
   destroyed. An exact pot needs a party, or a committee hierarchy, that sees
   every contribution (D28 §4).
6. **None of this dedups one human across attesters (S6).** The count is of
   accounts that pass the consensus open rule. With separate face databases
   the bound is ⌊N·F/k⌋ accounts per face — 89 at 179 attesters. Every
   per-human rule (grant, share, vote) inherits it; the logs make the count
   *checkable*, not the humans *unique*.

---

## 1. What needs a count, and what is O(N) today

| use | what it needs | how exact |
|---|---|---|
| UBI share (D21, built) | pot ÷ verified humans, per period | the *count* may be exact or an upper bound (a too-high count only rolls a remainder over; a too-low one overdraws the pot) |
| the pot itself (D21; D28 if a pot is chosen) | Σ pooled or charged amounts over every chain | exact — it is money |
| governance quorum (D30) | active verified humans in a window; yes-ballots among them | a margin can absorb a stated error |
| the 2M rule (D28) | nothing, if the charge is burned | — |

**What is O(N) and testnet-only today** (CODE):

- the checkpoint cosigner's view: each relay replays its whole archive to
  state `pending` (`relay/checkpoints.ts`, §13 S34);
- the UBI pot and its human count: `potEventsFromChains` walks every held
  chain — opens, pooled sends, claimers;
- the D21 referee table: one entry per archived send;
- the relay's face match: a linear scan (`findMatchingFace`), per relay, with
  no cross-relay dedup (S6);
- the relay archive itself, rewritten whole on save.

All five work because two relays hold everything. None survives the move to
"each account's own k holders", because then nobody holds everything.

---

## 2. The candidates

DERIVED at N = 10¹⁰ (10⁹ in brackets where it differs). Inputs: a signed head
139–141 B MEASURED (+ 4 B of size varint at scale); an open block 566 B and a
checkpoint block 586 B MEASURED (binary); 4,096 shards CODE; 67 committee
signatures per shard ASSUMED; attesters from an ASSUMED enrolment over ten
years at 45 s of judge time per open and 8 workers per attester.

| candidate | exact? | a light client fetches | order in N | heaviest party | who can inflate | who can deflate | needs |
|---|---|---|---|---|---|---|---|
| today: cosigners count their archive | yes | nothing — it is told the share and cannot check it | **O(N)** | each cosigner replays 10¹⁰ chains | the k cosigners | the k cosigners | two relays that hold everything |
| **per-attester open logs, summed by judge** | yes | 179 heads = **25.6 KB** (18 heads, 2.6 KB) | O(attesters) | an attester keeps 32 B per open it judged (1.8 GB) | one attester, by padding — caught by audit (§3); a *valid* entry needs k attesters | one attester, by omitting an open — the open itself (it carries that attester's signature) proves the omission | a log and a signed head per attester; nothing else |
| nullifier accumulator (one global set, D0b) | yes | a root + one path ≈ 1.2 KB | O(N) for whoever orders it | the set is 320 GB (32 GB) and every open must be ordered into one tree | whoever signs the root | the same | a global serialisation point — the thing this design does not have. **The only candidate that dedups a human across attesters** |
| per-shard counts signed by shard committees | yes | 4,096 × (count + 67 signatures) = **26.8 MB**, or trust a top-level aggregate | O(N / shards) | a committee validates its 2.4 M accounts (it does anyway) | a shard's committee majority | the same | a live validator population (§5); sums money too |
| **a sample of the logs** | no — an estimate with an interval | the whole certificate 32.9 MB; a phone's 100-slot spot check ≈ 200 KB | O(sample) | the collector makes 55,300 bounded queries | nobody (each slot's evidence is self-verifying) | whoever can withhold evidence from every holder asked — and anyone holding it can add it back | the logs (to address humans by number) and a seed |
| the committee, when one exists | — | 67 signatures ≈ 6.5 KB | O(1) | — | — | — | it is a sample of *bonded validators*, not of humans: it can sign a figure others computed; it counts nothing itself |

---

## 3. Verified humans: the open log (H-29a, H-29b, H-29c)

**Design.** Each baked attester keeps an append-only RFC 6962 Merkle log of
the open blocks **it judged** (leaf = the open's hash), and signs a head per
period: `(network, attester, period, size, root)`. The count of verified
humans is the sum of sizes over the baked set. The accumulator, the proof
format and the key type already exist (`engine/core/accumulator.ts`).

- **No dedup needed (H-29a).** Since D14 an open carries one
  `personhood-judged` and k − 1 `personhood-spotcheck` attestations
  (`open-identity.ts`). Counting by judge partitions the opens: over 100,000
  simulated opens and 2–40 attesters the by-judge sum is exactly 100,000 and
  the by-signer sum exactly k × that.
- **MEASURED** (real logs, real signatures):

  | log size | proof hashes | proof bytes | signed head |
  |---|---|---|---|
  | 1 | 0 | 0 | 139 B |
  | 1,000 | 10 | 320 | 140 B |
  | 16,384 | 14 | 448 | 141 B |

  One head verifies in 2.76 ms here (one P-256 check; machine-dependent), so
  179 heads cost about half a second, once per period.
- **A missing head is "no count", not zero** (test): the sum is defined only
  when every baked attester's head is present and valid. A retired attester's
  final head has to be carried in the release that retires it (D30).
- **The size is bound by the signature, not by the proof** (found writing the
  test): an audit path for leaf 42 verifies against the same root whether the
  verifier is told the tree has 99 or 100 leaves. A client must check the
  head's signature first; the head is what it sums.

**Who can inflate it.** A leaf is supposed to be an open that passes
`checkOpenBlock` — k attesters, bound to an account key, a network and a
15-minute window. So:

- one *valid* extra leaf costs k colluding attesters: exactly the power to
  make a Sybil, which they hold already;
- one attester padding its log with leaves that are not valid opens is
  caught by anyone who asks for random leaves and checks them. MEASURED
  against the formula 1 − (1 − f)^s:

  | padded share | audits | caught (formula) | caught (4,000 trials) |
  |---|---|---|---|
  | 10 % | 10 | 65.1 % | 64.2 % |
  | 1 % | 500 | 99.3 % | 99.4 % |
  | 0.1 % | 1,000 | 63.2 % | 63.3 % |
  | 0.01 % | 1,000 | 9.5 % | 10.1 % |

  What survives s audits at even odds: 0.069 % at 1,000, 0.0007 % at 100,000
  (under 70,000 invented humans of 10¹⁰). An audit is not a proof — a
  small padding hides — but every auditor adds to s, and a too-high count
  only *lowers* a UBI share (the remainder rolls over) and *raises* a
  governance bar; it never mints.
- two heads for one (period, size) with different roots are self-incriminating,
  like a forked chain (test). Consistency between sizes (that the log only
  appends) needs RFC 6962 consistency proofs — not modelled.

**Who can deflate it.** An attester that leaves an open out. The open carries
that attester's own `personhood-judged` signature, so the account holds the
proof of omission; a claim rule ("a share or a ballot needs an inclusion
proof") makes each human enforce its own entry. The attester keeps the power
it already has at enrolment: to refuse.

**How many attesters (ASSUMED → DERIVED).** Heads follow the enrolment
*rate*, not the population: 10¹⁰ humans in ten years is 31.7 opens a second →
179 attesters at 45 s a session and 8 workers each; 10⁹ → 18; once everyone
is enrolled, births alone (~130 M a year) → 24. A judge worker is MEASURED at
326–345 MB and ~0.23 s a frame (ARCHITECTURE §10.6); session length and
workers per box are ASSUMED.

**What it does not do.** It does not find one human holding accounts at
several attesters (S6): with per-attester face databases the bound is
⌊N·F/k⌋ = 89 accounts per face at N = 179, F = 1, k = 2
(`sim/identity-dedup.ts`). Growing the attester set without the global
registry (D0b) multiplies every per-human quantity. And the reference
accumulator recomputes from all leaves; a log of 5.6 × 10⁷ opens needs an
incremental tree (an MMR), which is engineering, not design.

---

## 4. Active humans: sampling the logs (H-29d)

**Design.** The logs give every verified human a number: (attester, leaf).
A seed nobody controls picks n numbers. For each, the collector asks the
account's holders one bounded, self-verifying question — "the open at this
leaf, its inclusion proof, and a cosigner-dated record of this account inside
the window, if there is one" — the same pattern as every closed scale gap
(G1–G3: a bounded, client-verified archive query). A slot with evidence is
*active*; a slot without is *not shown active*.

MEASURED (2,000 trials each; Wilson interval):

| true active share | sample | confidence | coverage | half-width |
|---|---|---|---|---|
| 30 % | 2,000 | 95 % | 95.3 % | ± 2.01 points |
| 30 % | 16,590 | 99 % | 99.0 % | ± 0.92 |
| 5 % | 16,590 | 99 % | 98.5 % | ± 0.44 |
| 60 % | 16,590 | 99 % | 99.1 % | ± 0.98 |

DERIVED sample sizes: ± 1 point on a share needs 16,590 at 99 % (9,604 at
95 %); ± 0.1 point needs 1.66 million. To know the **active count** to ± 1 %
of itself: 44,239 if 60 % are active, 154,835 at 30 %, 597,220 at 10 %,
1,260,798 at 5 % — rare activity is expensive to count precisely.

Bytes: one active slot is an open (566 B) + 26 hashes (832 B) + a checkpoint
(586 B) ≈ 2 KB. A 55,300-slot sample with 30 % active is **32.9 MB at 10⁹ and
at 10¹⁰** (the ratio is under 1.02: only the proof depth moves). A phone
checks 100 random slots (≈ 200 KB) rather than the whole certificate.

**Who can inflate.** Nobody: each slot's evidence is an attested open plus a
k-cosigned, account-signed record. **Who can deflate.** Whoever can keep a
sampled human's evidence from the collector. It takes *every* holder asked:
with 10 independent holders of whom 30 % are hostile, 0.3¹⁰ < 10⁻⁵ of slots;
with two relays under one operator, all of them (today). And withheld evidence
can be re-added by anyone holding it — the active human's own device first —
so a tally must stay open to additions for a stated window (D30 §3).

**The seed.** It must be unknown until the window closes, or the sampled
humans become targets. The existing accumulated-VRF seed
(`consensus/seed.ts`) leaves one withhold-or-reveal bit per member; what that
costs is a wider margin, priced in D30 §3 (2¹⁰ tried seeds cost half a point).

**With no index at all.** Account ids are uniform hashes, so "every account
whose id starts with these b bits" is a 2^−b sample of everyone and N̂ =
count × 2^b. MEASURED: over 1,000,000 accounts and a 7-bit prefix (7,813 in
the slice) the RMS error is 1.11 % against the predicted 1/√count = 1.13 %.
DERIVED: 16 bits at 10⁹ (15,259 accounts, ± 0.81 %), 19 bits at 10¹⁰ (19,073,
± 0.72 %). It needs no logs, and gives a *second, independently denominated*
estimate of N to check the logs against (DECISIONS D7's lesson) — but each
node that picks its own prefix gets its own number, so it is an audit, never
the consensus figure.

---

## 5. "Active in the last N days" with no cross-signer clock (H-29e)

A timestamp orders only its own signer's records (T3). An account's own
blocks may carry any time from its parent's (T1) to five minutes ahead of the
receiver (T2) — so the past is open. MODEL (`canCountAsActive`): an account
whose head is dated before a 30-day window can, twenty days after the window
closed, write a block dated inside it. Under "active = wrote in the window by
its own clock" the denominator of a vote could be raised *after the vote
closed*.

A **cosigner-dated record** cannot be dated back: a checkpoint's timestamp
must lie inside each cosigner's ≤ 15-minute window (T6), which the cosigner
opens at its own now. The slack is one window past the close (test). So:

> **active in W := the account has a k-cosigned record dated in W.**

Records that qualify today: an open (T5), a checkpoint (T6), a recall's
outcome. A ballot would (D30). Two consequences:

- **The yearly active count already exists as a by-product**: the number of
  root accounts whose checkpoint claimed UBI period p (`claimers` in
  `ubi.ts`) is exactly "verified humans active in p" — summed O(N) today.
- **Activity depends on a cosigner answering.** A cosigner that refuses to
  cosign makes a human inactive. With two relays under one operator that is
  one party; with the account's own k holders it takes k − (k − 1) = 1 honest
  holder to refuse a *quorum*, so a refusal rule (ask another holder set,
  fall back to any k of a wider set) is part of the unbuilt scale-correct
  cosigning, not of this note.

Activity cannot be forged for someone else (the account signs its record),
and cannot be *denied* for someone else except by withholding (§4). What an
account does with its own activity is its own vote (D30 §4).

---

## 6. Money is different (H-29f — falsified as first stated)

The hypothesis was that a sample would miss a heavy-tailed total by "tens of
percent". MEASURED (16,590-account samples of Pareto charges, 300 trials):

| tail α | median error | 90th percentile | worst of 300 |
|---|---|---|---|
| 1.2 | 15.60 % | 24.25 % | 588 % |
| 1.5 | 2.89 % | 6.63 % | 79.5 % |
| 3.0 | 0.28 % | 0.66 % | 1.3 % |

At α = 1.5 the median is 2.9 %, not tens of percent — **the hypothesis as
stated is false**. What stands, and is what the test now pins: the error is
ten times a mild tail's, it has no bound (the variance is infinite below
α = 2 — the worst trial is 27× the median), and on a pot *any* error is
minted or destroyed. A head-count has no tail: every human is worth exactly
one. So sampling is right for shares and counts and wrong for pots — the
conclusion holds, on different grounds than I first gave.

---

## 7. Recommendation

Nothing here is decided.

1. **Count verified humans from per-attester open logs** (by judge). It is
   the only candidate that is exact, checkable by a phone, O(attesters), and
   needs no committee. It can be built on the testnet now, next to the
   existing archive count, as a second number that must agree.
2. **Define "active" as "has a cosigner-dated record in the window".** Never
   an account's own timestamps.
3. **Estimate active counts and tallies by sampling the logs**, with the
   interval stated and a margin wherever a decision hangs on it (D30). Use the
   id-prefix estimate as the independent audit of N.
4. **Do not sum money by any of these.** Burn (D28), or wait for shard
   committees.
5. **Say plainly that S6 is not solved by counting.** Before the attester set
   grows past a handful, the cross-attester registry (D0b) decides whether
   "one human" means anything — for the grant, the share and the vote alike.

---

## 8. What could not be measured, and why

| unknown | why | what would settle it |
|---|---|---|
| The active share of real humans in a 30-day window | no population | a testnet with users; the claimers count per period |
| How many attesters a real network needs | session length under load and workers per box are ASSUMED | the D14 judge under real enrolment |
| How often holders actually withhold | needs independent holders; today both relays are one operator | a federation in more than one failure domain |
| The seed's real bias | committee randomness is modules, not a running beacon (§5.4) | validators live |
| An incremental log's cost at 10⁷–10⁸ leaves | the reference accumulator is O(n) per append | an MMR implementation, measured |
| Whether clients can afford 179 signature checks a period on a microcontroller-class device | not benchmarked off this machine | one run on a single-board computer |

---

## 9. Choices for Lucian

1. **Count verified humans from the attesters' own signed lists** (each
   attester publishes how many people it enrolled, in a form anyone can
   audit), instead of the relays scanning everything? **Recommended: yes** —
   it is the one count that stays cheap at any size.
2. **What "active" means:** a human is active in a period if a checkpoint (or
   a vote) of theirs was countersigned inside it. The alternative — trusting
   each account's own clock — lets people become "active" in the past.
   **Recommended: countersigned records only.**
3. **Accept estimates for active counts?** "62 % ± 1 point" from a random
   sample, rather than an exact figure that needs committees we do not have.
   **Recommended: yes, with the error always shown** — and exact tallies
   later, when validators exist.
4. **One human, several attesters (S6):** the count cannot see it. Before
   adding attesters beyond the current two, decide whether the global
   registry (D0b) is built first. **Recommended: yes — registry before a
   larger attester set.**
