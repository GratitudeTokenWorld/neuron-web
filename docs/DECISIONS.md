# Decision log — session of 2026-09-21 to 2026-09-23

Written because I got one wrong. Lucian asked (msg 67) for the corrections and
decisions of this session in order, and then read backwards to find what drifted
after he stopped arguing. Both passes are below.

Every entry cites the message number from the session transcript, so a claim
here can be checked against what was actually said rather than against what I
remember. That is the point of the file: **my summary of a long session is not
evidence, and it was wrong about a decision Lucian had explicitly reversed.**

---

## Forward pass — what was decided, in order

### 2026-09-21 — method

| # | Decision |
|---|---|
| 5 | The core principles go into `docs/` and `CLAUDE.md`. |
| 6 | Development mode: data is disposable, clean up at the end, don't engineer around stale state. |
| 13 | **The trinity: SECURITY → PERFORMANCE → DECENTRALISATION, in that order.** Also: the scale-invariant improvement is *not* a principle change — it is a core technical improvement. Also: keep a running list of what to screen for and what to stress-test (→ `SCREENING.md`). |
| 14 | **Principle: when testing security, think like a black hat** — find it before the real ones do on mainnet. |
| 16 | When stuck, ask *what can we remove that is problematic* and replace it. Decentralisation's priority is **flexibility and adaptation speed**; cleaning up cache or content is **secondary**. Performance is king for storage — nobody waits 3 seconds for an image. **Minting or issuing blocks for storage may itself be the problem.** |
| 18 | **Stop paying for heartbeats; pay for successful reads and writes, especially reads.** The reader signals the read, the size, and the time it took. Keep these as *balances* — **replace the value, don't append blocks**. Also: reverse `planRejoin`. Also: what happens to an account with a billion followers? (→ fan-in) |
| 19 | `PRINCIPLES.md` must be concise and abstract; detail belongs in the other docs. |

### 2026-09-22 — storage and replication

| # | Decision |
|---|---|
| 21 | **Minimum 10 copies of every file; more for high demand; give them back when reads fall.** Prove it scientifically. |
| 22 | A cap of 30 holders against a million readers is a problem — but **reader-side cache scales reads for free**, so the permanent copy is the real concern. `deviceId` needs a safer replacement. |
| 23 | **Device TYPE sets a concurrent-read limit** (a phone is not a server). Saturation of that limit creates a new permanent copy; release back down to 10 when demand falls. |
| 24 | **Calibration is mandatory**: a node hosts a small and a big file, real peers fetch at increasing concurrency, and the knee is the measured capacity. |
| 25 | Consider compressing manifests. |
| 27 | Don't remove payment yet. Deploy the laptop and use it. |
| 28 | "This is a really bad system that can be fooled." |

### 2026-09-22 — the payment rework (the main debate)

| # | Decision |
|---|---|
| 29 | **Delete the heartbeat.** Custody is proved by successful reads. Earnings depend on **volume of reads and size read**, not on intervals. Claim manually (24 h floor) and automatically every 30 days. Throttle reads per IP and device. |
| 30 | **B1** — a fake read is impossible: the hash will not match, so a successful read *is* the proof. **B2/B3** — track it per provider. **B4** — **the failure penalty is not required**; self-limiting successful reads are enough. **B5** — no minting per file; **one updateable object per user, and two of them: one for uploading, one for providing service.** **B6** — the synthetic face is temporary and must never be screened against; the real software is **one human = one account**, and sub-accounts are a *future* feature for IoT. |
| 31 | **Auto-claim only, every 30 days — no manual claim at all** (365 claims/user/year is too many). Implement sub-accounts now. Work the reward formula scientifically. |
| 32 | Sub-accounts are named `lucian.subaccount1`, domain-style. **Do not fix the auto-claim day** — spread it out or it overwhelms the chain. |
| 33 | **Correction.** Storing alone pays nothing, so a datacentre hoarding unread content is a non-problem — **no compensation for small devices, no device-type weighting.** Reward is **total file size + their reads, consistent across device types.** Forget device running costs. |
| 34 | **UNIT is inflationary — no max supply.** Storing content **burns** UNITS. Provide 10× your data and it pays for itself. Free **1 GB** (or 10) per human for life. **1M UNITS at signup.** |
| 35 | **Correction.** Emission as a % of supply and burn as a quantity of bytes were *my* assumptions, not the design. Inflation is fine. **Tie emission to activity**: storing 1 GB extra requires providing **10 GB served — not declared capacity** — and it zeroes out. |
| 36 | **Correction, and the one that reframed everything.** Decentralisation does not require a deflationary currency. *"The universe is abundant, everything regenerates and recycles and so must our system... a deflationary currency is a ponzi scheme."* (→ Principle 6) |
| 37 | Update the principles, and **the wash-reading finding is MUTED** by the session's reasoning. |
| 38 | **The reading cap gets diminishing returns AND IS EXPANDED AT THE SAME TIME.** At least one paid read of *every* file a provider holds, per reader, per cache-expiry window, so people can read everything and cache it; beyond that, stop counting or taper, from the same reader, per file. Also: **reporting happens on the reader's machine and updates a chain object the provider can never alter**, even though it mints for him. |
| 39 | Fix the self-reported bytes. Clean up the old code. |
| 40 | Delete the obsolete machinery now — development, things can come back if needed. |
| 48+, 68 | **Free tier = 1 GB for now** (settled at 68 by the fleet-footprint measurement; 68 also raised the per-pair ceiling to 1 GB and proposed a pattern measure — D1, D5). Denomination was already decided long ago (`UNIT_DECIMALS = 3`) — the open question was precision, and it was not open. |
| 69 | **One paid read per file per cache window, network-wide** (D6). |
| 70 | **No flat per-pair cap** (D6). |

---

## Decision → implementation map (audited 2026-09-23)

Newest decision wins; superseded ones are struck through with what replaced
them. Every row was checked in the code, not recalled.

### Superseded during the session — do not reinstate

| earlier | superseded by | note |
|---|---|---|
| 29: claim manually every 24 h **and** auto every 30 days | **31**: auto-only, no manual claim at all | 365 claims/user/year is too many |
| 29: penalise earnings on a read/write failure | **30/B4**: no failure penalty | self-limiting successful reads are enough |
| 32: the reward should cover the cost of running the device | **33**: forget device running costs | and no device-type weighting anywhere |
| 34: free tier of "1 GB or even 10" | **68**: 1 GB | fleet-footprint measurement decided it |
| my 128 MB / 1 GB flat per-pair caps | **70**: no flat cap | three numbers, all wrong in shape |
| my pattern-suspicion penalty | **measured, not shipped** | convicts honest users, misses careful ones |

### Implemented, wired and verified

| # | decision | where |
|---|---|---|
| 13, 14 | trinity + black-hat screening | `PRINCIPLES.md`, `SCREENING.md`, `CLAUDE.md` |
| 36 | abundance / regeneration | `PRINCIPLES.md` → Principle 6 |
| 21 | ≥ 10 copies, demand-scaled, released back down | `custody.ts` → `replicaTarget`, sliding window |
| 22 | `deviceId` is unsafe | `failure-domain.ts` — observed co-failure |
| 23 | device type → concurrency → saturation replication | `device-capacity.ts` → `planBySaturation`, wired |
| 24 | calibration is mandatory | `calibration.ts`, enforced at SELECTION not `validate()` |
| 18 | reverse `planRejoin` | `custody.ts` — returning nodes keep foreign bytes |
| 29, 40 | delete the heartbeat | gone: block type, scheduling, uptime, UI |
| 30/B1 | a successful read IS the custody proof | `custody-sampling.ts` |
| 30/B5 | two updateable objects | `publishRoot` (uploads) / `serviceRoot` (service) |
| 31, 32 | auto-settle only, spread out | `settlementSlot`, minute granularity |
| 33 | reward = size + reads, device-neutral | device class touches capacity only, never earnings |
| 34, 35 | inflationary, activity-tied, **served** not declared | `token-economy.ts`, `settlementOutcome` |
| 38 | per-file diminishing returns, reader-side | `read-credit.ts`; reporting is reader-signed |
| 68 | free tier 1 GB | `FREE_TIER_BYTES` |
| 69 | one paid read per file per cache window, network-wide | cache-gated credit + mesh-first `retrieve` |
| 70 | no flat cap | `NO_FLAT_PER_PAIR_CAP` |

### Implemented but NOT wired — real gaps

| decision | state |
|---|---|
| 31, 32: sub-accounts, `lucian.subaccount1` | `sub-accounts.ts` is complete and tested with **zero production callers** (sims import it) — no ledger or network integration |
| 25: compress manifests | `encodeManifest`/`decodeManifest` exist in `chunking.ts` and **nothing in `src/network` uses them** |
| sampled custody (D6's second bound) | `selectChallenges` (`custody-sampling.ts`) has **no production caller**; settlement never consults custody |
| distinct-reader floor counts humans | `distinctHumans` (`sub-accounts.ts`) has **no production caller**, and the `rootOf` hooks in `read-receipts.ts` (~423) and `storage-settlement.ts` (~105) are never passed, so they default to identity — the floor counts keys |

---

## D7 — bytes were being minted as currency (found 2026-09-23)

The worst defect of the session, found while auditing decision 34/35 against the
code rather than against my own changelog.

`createStorageSettle` set `amount = BigInt(payableBytes)`. Amounts are
**milli-UNIT**; `payableBytes` is **bytes**. So 1 GB served minted
1,073,741,824 milli-UNIT ≈ **1,073,741 UNIT**, against a decided rate of **1**.
A factor of ~1.07 million.

The validator had the same error — it compared a milli-UNIT `amount` against a
byte count — so the two agreed perfectly and every test passed. `settlementOutcome`,
which does the conversion correctly and was written for exactly this, had **zero
production callers**. The burn could not be computed at all, because the
settlement payload carried no `storedBytes`, so the whole economy of msgs 34/35
existed as tested pure functions attached to nothing.

**Why nothing caught it:** the fixtures asserted `amount === bytesTotal`. Both
sides of every comparison used the same wrong unit, which is the "test that
cannot fail" pattern in its purest form — a test can only catch a unit error if
something in it is denominated independently.

Fixed: `storedBytes` added to the payload, `settlementOutcome` wired into both
block creation and validation, and the tests re-expressed through an explicit
`milli(bytes)` helper so the conversion is stated rather than assumed.

**Known limitation, documented not hidden:** a period whose burn exceeds its
mint writes **no block** — `createStorageSettle` returns an error and the
validator rejects `amount ≤ 0`. The burn is charged per settle block, not per
elapsed period, so the refused period's burn is never charged and its receipt
credit carries forward; non-providers never settle and so never burn. The
ledger has no debt primitive, and inventing one silently would be worse than a
stated limitation.

---

## Reverse pass — what drifted after the arguing stopped

Read backwards from the last implementation commits against the decisions above.

### D1 — I shrank the read cap 64× when the decision was to EXPAND it ❌

The decision (38, 14:40) was *diminishing returns **and** expand the cap*. The
shipped constant went the other way:

- `4d9c91e` (14:34) — `PER_READER_EPOCH_CAP_BYTES = 8 GB`
- `67175ab` (17:24) — **128 MB**, a 64× reduction, landing ~3 hours *after* the
  instruction to expand it

Worse, the comment justifying the reduction argues from wash-reading — the
finding Lucian had muted ten minutes earlier (37). So a muted argument was not
merely retained, it was promoted to the rationale for a constant.

**Measured** (`sim/cap-vs-breadth.test.ts` — deleted in `a4d87fb` with the cap
it measured; its surviving findings live in `sim/reader-concentration.test.ts`,
which pins the later 1 GB cap as a literal, `FORMER_FLAT_CAP` — the 1.3% below
was measured against the 128 MB cap): one reader making a single pass over
a provider's 10,000-file catalogue — the exact behaviour 38 calls legitimate —
is credited **1.3%** of what it read. Meanwhile the taper alone already reduces
10,000 re-reads of one file to **2.0** credits. The flat cap is not doing the
security work; it is only destroying breadth.

**Resolved 2026-09-22 (msg 68).** Ceiling raised to **1 GB**, from Lucian's own
arithmetic: at the fixed store/serve rate a credited byte buys a tenth of a byte
of storage, so a 1 GB ceiling makes one fabricated pair worth 0.1 GB — a tenth
of what the free tier gives every human for nothing. 8× the value it replaced.
Residual, stated rather than hidden: a flat number cannot know how much content
legitimately exists, so a 10,000-file catalogue read once still keeps only ~10%.
The fix is a ceiling derived from distinct files held, which needs the catalogue
size committed in the service record so every validator derives the same number.

### D2 — I then wrote a test that locks the reversed decision in ❌

`storage-settlement.test.ts` gained *"keeps the free tier above a year of
wash-reading"*, hard-coupling the 128 MB cap to the 1 GB free tier so that
raising the cap fails CI. That is the muted argument turned into a regression
guard. **Removed.**

### D3 — I offered the muted argument as a reason for the free tier ⚠

The 1 GB tier is right, but I justified it partly by wash-reading. It stands on
its own measurement: at 10B humans, 1 GB is ~1.1% of world storage against
~11.4% for 10 GB. **Rationale corrected; the number is unchanged.**

### D5 — pattern-based credit: built, measured, NOT shipped

Lucian proposed (msg 68) replacing the cap with a pattern measure — watch reads
per hour/day/month, and if a reader reads more and more, taper faster. Built as
`content/read-patterns.ts` and measured in `sim/read-patterns.ts`. **H-R1 is
falsified on three counts**, so the classifier is not wired into credit:

| | measured |
|---|---|
| F1 — burstiness convicts the honest **power user** | mean suspicion **0.67** for a steady heavy reader (CV ~0.26, under any useful floor) |
| F2 — trend convicts the honest **growing** reader | mean **0.71**, and no burstiness floor changes it |
| F3 — a **careful** attacker evades entirely | mean **0.01** while out-claiming the flat pump that is caught at 0.95 |

F3 is the structural one: every number a validator sees about a reader is a
number that reader signed, so shape is fabricable at no cost. The half of
Lucian's idea that *does* work is already shipped — the per-file,
per-cache-window taper in `read-credit.ts` — because the reader knows its own
cache and applies the taper as it reads.

### D6 — the flat per-pair cap is GONE (msg 70)

Three attempts to pick the number — 8 GB, 128 MB, 1 GB — and the third measured
39–50% of honest service unpaid under realistic provider selection. The lesson
is not that the number was wrong; it is that a flat ceiling of C silently
asserts every reader-month spreads over at least `monthlyBytes / C` providers,
which is a topology claim hiding inside a constant.

Lucian's improved rule replaced it: **one paid read per file per cache window,
network-wide.** Most of it was already built, and not by bookkeeping — credit is
gated on *who served the bytes*, so a local cache hit pays nobody
(`lastServedBy = undefined`) and another reader's cache pays nobody (not a
registered provider). No global cache index is needed, because whether the file
is cached in the network is what decides whether the request reaches a provider
at all.

Two bounds replaced the constant, and both are things an attacker must pay for:

| bound | what it stops | measured |
|---|---|---|
| credit window = `period / STORE_SERVE_RATIO` | self-dealing (publish + fake reads) | −590 GB/period for a 100 GB attacker |
| sampled custody on held bytes | replica farming | ceiling is `identities × heldBytes × windows`, zero at zero held |

**Shortening the window breaks the first one.** It is derived, not chosen: at a
1-day window self-dealing mints 3× what it burns.

Also shipped: `retrieve` is now a **two-stage fetch** — cache mesh first under a
1.5 s deadline, registered providers only on miss. The old single
`Promise.any` let a provider win a race the mesh would have satisfied, billing
custody for work the mesh had done.

And two defects found on the way, both pattern repeats: `readsPerCid` was a
**lifetime counter** (a CID paid zero forever after ~11 reads — the same bug
`custody.ts` fixed when demand became a sliding window) and had **no remover**
(the sustained-load harness would have caught it; this map was never a subject).

### D4 — `MIN_DISTINCT_READERS = 3` is mine, not a decision ⚠

Never asked for. Defensible (three readers are an observation, one is a
testimonial) but it is a barrier to a brand-new provider earning anything, which
brushes Principle 1. **Flagged for a decision rather than left as furniture.**

### Verified as NOT drifted ✓

Each checked in the code, not from memory:

- Device class touches capacity and replication, and **nothing in earnings** (33)
- **No manual claim path exists**; settlement is automatic and spread by
  `settlementSlot` at minute granularity (31, 32)
- Two objects: `publishRoot` for uploads, `serviceRoot` for service (30/B5)
- Credit is attested reader-side; the provider's own numbers enter nowhere (38)
- The exchange rate is on **served** bytes, never declared capacity (35)
- Inflationary, no max supply, and **no supply term on the right-hand side** of
  emission at all (34, 35, 36)
- No failure penalty anywhere (30/B4)
- Heartbeat, `storage-reward`, uptime scoring: deleted (29, 40) (remnants finished
  2026-09-23)
- Calibration mandatory at the selection layer, never in `validate()` (24)
- Saturation-driven replication, releasing down to the floor of 10 (21, 23)
- Sub-accounts named `lucian.subaccount1`, consensus weight 0 (31, 32)

---

## The lesson worth keeping

A long session's decisions get summarised, and **a summary is lossy in a
specific direction: it keeps the finding and drops the rebuttal.** Wash-reading
was memorable because I had measured it; "that is muted" was one clause in one
sentence. The measured thing survived compaction and the instruction did not.

Two guards follow. Write the reversal down *where the constant lives*, not only
in prose — and when a constant's comment argues from a finding, check the
finding is still live before trusting the constant.
