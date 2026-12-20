# D22 — Paying providers for holding

> **Status, 2026-12-21.** Research for Lucian. **Nothing here is decided and
> nothing is built.** Code read at `ebe6823`. No production path, consensus rule
> or relay file was changed. Sims (pure, one file + test each):
>
> | sim | tests | what it measures |
> |---|---|---|
> | `src/engine/sim/holding-pay.ts` | 26 | soundness of every option, supply, free tier, absent owner |
> | `src/engine/sim/holder-audit.ts` | 12 | co-holder audits: detection, deadline, cost, load, durability |
> | `src/engine/sim/holding-chain-weight.ts` | 7 | what a payroll and a claim weigh on chain, to 10¹⁰ |
>
> Run any of them with `npx vitest run src/engine/sim/<name>.test.ts
> --reporter=verbose` to print the tables quoted below.

**Labels.** MEASURED = bytes or times from running the shipping code on this
machine. CODE = read in the repo, with the file. ASSUMED = an input nobody has
measured (each is a parameter in the sim). DERIVED = arithmetic on those.
Every hypothesis (H-22a … H-22o) is stated with its falsifier at the top of
its sim file and pinned by a test that can fail.

**The question** (Lucian, 2026-12-20): providers should be rewarded for
*holding* data, not only for the reads they serve; it must stay trustless,
simple (GB and UNIT), give no advantage to whales, and stay open to small
devices. "We need to work on this more."

---

## 0. The short answer

1. **Pay holders out of what the storer already pays — a transfer, not a new
   mint — and pay it in arrears.** It is the only option in the table that no
   group of 1–30 colluding humans can turn into a profit, whatever they store
   and wherever they place it (MEASURED over every combination, §2). A mint
   per GB held is profitable for 12 friends at today's price, and for 2 friends
   on free-tier bytes.
2. **How much of the fee is burned is a free choice.** Soundness does not
   depend on it. Under the ASSUMED population a burn share of **3.1 %** already
   destroys as much as reads create (§9).
3. **Co-holder audits (Lucian's idea) are worth building as an alarm, not as
   the proof of storage.** They catch a holder with no bytes and no source in
   **5.3 hours**; they never catch one that fetches the piece from a real
   holder when asked (§4). No deadline, IP rule or zero-knowledge proof changes
   that without excluding phones. What a hollow copy costs is durability, and
   that is measured: at 30 % hollow holders a file has 6.5 real copies while
   its owner counts 9.9.
4. **The cost that decides the design is chain weight, and it follows how an
   owner's files are spread**, not how many bytes there are (§6). One claim per
   owner per holder per month is +15 % on today's chain if an owner's files sit
   together on the same holders, and +1,475 % if every 3 MiB photo sits on
   different ones. Placement today is per file (CODE), so a pay rule needs
   grouped placement, a claim threshold, or both.

The proposal is in §3, the recommendation in §10, the things not known in §11,
and the choices for Lucian in §12.

---

## 1. What exists today (CODE)

- **Storing costs the storer**: 10 UNIT per GiB per 30 days past the free
  1 GiB, burned on the storer's own chain, accrued lazily and capped at the
  parent block's written balance — never a debt (`content/storage-charge.ts`,
  D2). 10 = `STORE_SERVE_RATIO` = `REDUNDANCY_TARGET`: the price of ten copies.
- **Serving reads pays the provider**: 1 UNIT per GiB served, minted from
  reader-signed cumulative receipts, one settle per 30-day period
  (`content/storage-settlement.ts`, `provider-ledger.ts`).
- **Holding pays nothing.** A file nobody reads earns its ten holders zero.
- **Who holds is the owner's observation** (D7): the owner spot-checks its
  holders and repairs; only its own observations count toward failure domains.
  Holders do not yet check the owner's commitment (ARCHITECTURE §13 S36).
- **A known, accepted hole**: a ring of ≥ 4 humans reading each other's files
  already mints (PROPOSALS Q4; D3/D4 rejected — "one human one account is the
  cap"). Every table below shows that column separately so it is not confused
  with what a holding rule adds.

---

## 2. Which options are sound

**Method.** `holding-pay.ts` is one exact-integer ledger (bigint milli-UNIT)
driven by the shipping charge and mint functions. A coalition of k humans
stores junk, names only itself as holders, and is asked one question: *does it
end the period with more UNIT than it started with, from holding alone?* Swept
over k = 1 … 30, six sizes from 0.5 GiB to 2 TiB, free tier on and off, an
outside attacker and an insider. A rule is **sound** when the answer is never
yes.

| rule | sound | first profitable k | worst case, per member per 30 days |
|---|---|---|---|
| today (burn 100 %) | yes | — | 0 |
| mint 1 UNIT per GiB held, paid bytes only | **no** | **12** | +38,912 UNIT (k = 30, 2 TiB) |
| mint 1 UNIT per GiB held, all bytes | **no** | **2** | +38,922 UNIT |
| mint ⅓ UNIT per GiB held, paid bytes only | yes | — | 0 |
| quota: hold 10 GiB to store 1 | yes | — | 0 |
| quota: hold 2 GiB to store 1 | yes (in UNIT) | — | 0 — but see below |
| transfer 100 % of the fee to holders | yes | — | 0 |
| transfer 75 / burn 25 | yes | — | 0 |
| transfer 50 / burn 50 | yes | — | 0 |
| transfer 25 / burn 75 | yes | — | 0 |
| transfer 100 % **+ a minted payment for free-tier bytes** | **no** | **2** | **+10 UNIT** (bounded) |

All MEASURED on the sim's ledger (DERIVED from CODE constants; no population
assumption enters this table).

What the rows mean:

- **Mint per GB held (H-22b).** The storer pays 10 per GiB; up to 30 holders
  may be counted (`MAX_REPLICA_TARGET`, attacker-written). At 1 UNIT per holder
  the ring collects up to 30 and pays 10. It is sound only at ≤ ⅓ UNIT per GiB
  held with the payee count capped at consensus — and then it *is* a transfer
  with a burn share, written less directly. On free-tier bytes nothing is paid
  in, so any rate is a mint from nothing.
- **Quota in kind (H-22c).** "Hold 10, store 1" creates no UNIT, but it is not
  a payment either — it removes the price instead of rewarding holders, and a
  phone that offers 16 GiB could store 1.6. At "hold 2, store 1" a ring of 11
  friends that holds only each other's junk takes 4 GiB of honest disk for
  every GiB of its own (sim ledger). It also needs "holds 10" to be *proven*,
  which is the same unsolved problem as §4.
- **Transfer (H-22a).** Whatever the holders receive, the storer paid. A ring
  that is both gets its own money back, minus the burn share. No k, size or
  placement makes it positive.
- **Transfer + minted free tier.** Bounded, not sound: two humans storing
  1 GiB of junk with each other collect 10 UNIT a period each, for ever. It is
  an honest way to *describe* that option: a small basic income for sharing
  your free gigabyte (§8).

**What a transfer does to the existing wash-reading hole (H-22d).** Per member
per 30 days, 2 GiB of junk each (holding only │ ring reads within the rules │
modified client):

| k | today (burn 100 %) | transfer 100 % | transfer 50 / burn 50 |
|---|---|---|---|
| 1–3 | −10 │ −10 │ −10 | ≈ 0 │ ≈ 0 │ ≈ 0 (k = 1: −10) | −5 │ −5 │ −5 (k = 1: −10) |
| 4 | −10 │ **+50** │ +170 | 0 │ **+60** │ +180 | −5 │ **+55** │ +175 |
| 10 | −10 │ +170 │ +1,610 | 0 │ +180 │ +1,620 | −5 │ +175 │ +1,615 |
| 30 | −10 │ +570 │ +5,790 | 0 │ +580 │ +5,800 | −5 │ +575 │ +5,795 |

The ring keeps exactly the fee it no longer burns (+10 at 100 %, +5 at 50/50)
on top of a profit that already exists today. The transfer does not open the
hole and does not close it.

---

## 3. The mechanism proposed: a payroll, in arrears

**Why in arrears (H-22f, MEASURED).** A timestamp orders only its own signer's
records (T1/T3) and nothing at consensus knows "now" (S37). If a holder could
claim "30 days of rate × bytes" before the owner's chain has written the
charge, the owner can write its next block at its parent's timestamp and
realise nothing: the sim pays out 480,000 milli-UNIT against 0 paid in. So a
holder is paid **only from charges the owner's chain has already realised**
(`storageCharge` is a written field on every linked block).

**The shape.**

1. The owner's `storage-commit` (it already exists, 252 B MEASURED) also
   carries a *payroll*: the amount paid out — at most the transfer share of the
   charges realised on its own chain since its previous payroll — and the list
   of holders with the bytes each is paid for. +41 B with a Merkle-sum root,
   +38 B per holder if the list is written in the block (MEASURED/DERIVED, §6).
2. Each named holder claims its share with one block on its own chain,
   pointing at that payroll. A share is `payout × its bytes ÷ (10 × the owner's
   stored bytes)` — a **fixed** denominator, so the owner cannot dilute an
   honest holder by adding names, and the list may not sum past it (so claims
   can never exceed the payout: H-22o, MEASURED against duplicate leaves, a
   holder listed twice and giant weights — `verifySumProof` bounds every set).
3. Each payroll pays for its own span only. Cumulative totals per holder would
   be unsound: the owner could move a total from one holder to another after
   the first had claimed.
4. A holder that finds itself missing or short in a payroll stops holding that
   owner's bytes. This is the same shape as "custody follows coverage"
   (ARCHITECTURE §8.7) and needs the same missing piece: holders reading the
   owner's commitment (S36).
5. **Live earnings cost nothing.** What a holder has accrued since the owner's
   last payroll is `rate × bytes × time`, computed locally from numbers it
   already has. Showing it streams; landing it is the payroll (D23).

**Who decides who is paid: the owner's list.** It is the only party with a
reason to pay real holders — it is the one whose file is lost — and it is
D7-consistent. An owner that names its own second device is paying itself,
which is the transfer back to the payer and mints nothing. Co-holder audits
(§4) then serve as the alarm and as the evidence when the owner is away, not as
the authority that moves UNIT.

**Three ways to carry the claim** (sizes in §6):

| | soundness | holder's chain | owner's chain |
|---|---|---|---|
| (a) payroll root + inclusion proof | by construction | 222–450 B per claim | +41 B per payroll |
| (a′) payee list written in the owner's block | by construction | 35 B per claim | +38 B per holder per payroll (≤ ~107 holders in a 4,096 B field) |
| (c) optimistic: one root + total per holder per period, challenged if wrong | only if somebody checks | 248 B per period, flat | nothing |

(b) — every claim also carrying co-holder signatures — doubles (a) (101 B per
signature) and adds no soundness, since a ring signs for itself.

---

## 4. Hollow copies and co-holder audits

**Lucian's idea**: every holder of a file asks the other nine for the hash of a
random piece every 24 hours, "not close by IP location", perhaps with a
zero-knowledge proof.

**What it is, concretely.** The checker holds the bytes. It sends
`(cid, ranges, nonce)` and compares `H(nonce ‖ bytes)` with its own answer:
58 B out for one piece (114 B for eight), 32 B back (MEASURED). **No
zero-knowledge is needed**: ZK hides the data from the checker, and the checker
already has the data. What is missing is not privacy but *uniqueness* — proof
that the answer came from this holder's own disk. The known way to get that is
sealing (a slow, per-holder encoding of the data, as proof-of-replication
systems use), and its cost is exactly what excludes phones and single-board
computers (PRINCIPLES 1; CUSTODY-PROOFS.md, Attack 1).

**A hollow holder** is listed and paid but keeps no bytes; when challenged it
fetches the piece from a real holder and hashes it.

### 4.1 The finding that bounds everything else (CODE)

`GET /block/<cid>` (`src/network/smoke/block-server.ts`) serves any peer, with
`Range`, and takes no requester identity. So a rule "do not serve a co-holder"
cannot be enforced today — the borrower asks from a second peer identity — and
borrowing needs **no accomplice human** while reads are open. Closing that
means authenticated reads, and then a borrower needs one accomplice account
(a second human under one-human-one-account, or a sub-account: S4).

### 4.2 Detection time (H-22g, DERIVED from `FAILURES_BEFORE_EVICTION` = 2)

One copy challenged 9× a day (each co-holder once); mean time to two
consecutive failures, by how much the holder really keeps and where it
borrows, for s pieces per challenge:

| holds | source | s = 1 | s = 4 | s = 16 |
|---|---|---|---|---|
| 0 % | none | **5.3 h** | 5.3 h | 5.3 h |
| 0 % | one phone accomplice (60 % up) | 23.3 h | 6.6 h | 5.3 h |
| 0 % | one desktop accomplice (95 % up) | 46.7 d | 3.8 d | 13.3 h |
| 0 % | one server accomplice (99.9 % up) | > 100 y | 19 y | 1.2 y |
| 0 % | open reads (any of 9 phones up) | > 100 y | > 100 y | 17 y |
| 90 % | none | 12.2 d | 1.3 d | 7.3 h |
| 90 % | one desktop accomplice | 12 y | 288 d | 20.1 d |
| 90 % | open reads | > 100 y | > 100 y | > 100 y |

Audits find a holder that has neither the bytes nor a source within hours, and
one that has a reliable source never. More pieces per challenge shortens the
first kind and barely moves the second.

### 4.3 The deadline cannot tell them apart (H-22h)

Deadline 8,000 ms (CODE, `spot-checks.ts`). ASSUMED: a single-board computer
reads 20 MiB/s and hashes at a tenth of this machine; 150 ms round trip.

| challenge | honest SBC | borrower ← 10 Mbit/s | ← 20 Mbit/s | ← 100 Mbit/s | ← 1 Gbit/s |
|---|---|---|---|---|---|
| 1 MiB | 249 ms | 1,044 ms | 624 ms | 289 ms | 213 ms |
| 8 MiB | 939 ms | 6,950 ms | 3,594 ms | 910 ms | 306 ms |
| 32 MiB | 3,305 ms | 27,199 ms | 13,777 ms | 3,040 ms | 624 ms |
| 64 MiB | 6,460 ms | 54,198 ms | 27,355 ms | 5,880 ms | 1,048 ms |

A borrower on a 100 Mbit/s link answers *faster* than the honest small device
at every size. Any deadline tight enough to fail the borrower fails the SBC
first. The deadline only selects how fast the source must be.

### 4.4 What borrowing costs (H-22i, ASSUMED prices in `DEVICE_CLASSES`)

Nine challenges a day, one piece of ≤ 1 MiB each: 270 MiB fetched a month per
file, whatever its size (90× a 3 MiB photo, 0.26× a 1 GiB video).

- **Flat-rate links** (wifi phone, SBC, laptop, desktop, cloud ingress):
  borrowing is free, so every file is cheaper to borrow than to hold. The
  saving is also tiny: a 200 GiB laptop saves about $0.34 a month of disk.
- **Metered mobile data** ($1/GiB ASSUMED): holding wins for every file under
  27.2 GiB.
- **One 100 Mbit/s downlink can answer for 100,583 GiB it does not hold** when
  1 % of claimed bytes are challenged a day (28,738 GiB at 3.5 %). That is the
  case to worry about: not a phone saving cents, a hollow whale.

What already limits the whale (CODE, not simulated here): placement weight is
`min(capacityGB, 100) × score` (`network/storage/selection.ts`), so one account
declaring 25 TB is offered no more than one declaring 100 GB; and an account is
one human.

### 4.5 What the source looks like, and co-failure (H-22k)

- Per real holder, per shared file, per day: **one extra ranged read**. On a
  cold file that is 100 % of its reads; on a file read 100× a day, 1 %.
- With authenticated reads and one accomplice: the accomplice serves all nine
  challenges a day and nobody else sees anything.
- The shipping `FailureCorrelation` (4-hour buckets, 7-day window, ≥ 3 joint
  failures, φ ≥ 0.8) **merges the hollow holder with its accomplice** — they
  fail together — within 90 days in 100 % of runs for a phone accomplice
  (median 1.3 d), a laptop (2.5 d) and a desktop (15 d); **never** for a
  99.9 %-uptime server. Control: two independent honest phones are falsely
  merged in 3 % of runs, other classes 0 %. (MEASURED on the shipping class,
  ASSUMED uptimes.)

So "not close by IP location" is better expressed as the rule the code already
has: two holders that fail together are one copy. An IP or geo rule adds a
database dependency, is defeated by a VPN, and still does not stop borrowing
from a far-away real holder.

### 4.6 What hollow copies cost: durability (H-22l, MEASURED on `planRepair`)

150 objects, 300 nodes, 30 days, churn 2 %/h, return 10 %/h (ASSUMED), repair
ample, shipping lease and repair plan:

| hollow share of holders | copies the owner counts | real copies (mean) | minimum | hours under 5 real | objects ever at 0 real |
|---|---|---|---|---|---|
| 0 % | 10.0 | 10.0 | 10 | 0 % | 0 |
| 10 % | 10.0 | 8.7 | 3 | 0.3 % | 0 |
| 30 % | 9.9 | 6.5 | 0 | 8.7 % | 1 |
| 50 % | 9.3 | 4.7 | 0 | 43.3 % | 10 |
| 70 % | 6.7 | 2.6 | 0 | 86.7 % | 48 |
| 90 % | 0.8 | 0.6 | 0 | 100 % | 138 |

Real copies fall in proportion to the hollow share while the counted stock
still reads ten — the stock is being judged by its ratio, which is the thing
"durability is a flow" warns against. Past about half hollow, the sources run
out, the hollow fail their own audits and the count finally drops.

**What this section establishes.** An audit proves *retrievable through this
holder within the deadline*, not *stored on this holder's disk*. That is the
same statement the owner's own spot checks make today. Paying for holding
raises the reward for being hollow from zero to the holder rate; the audit
does not remove it, and nothing known does without excluding small devices.

---

## 5. Audit load per node (H-22j)

Fleet of 1,000,000 providers, one piece of ≤ 1 MiB per challenge. SHA-256 on
this machine: 150–206 MiB/s between runs (MEASURED); device speed factors
ASSUMED. Per node per day:

| device, holding | file mix | cadence | challenges | dials | wire | hashed | CPU s | one copy audited every |
|---|---|---|---|---|---|---|---|---|
| phone, 10 GiB | photos (3 MiB) | every pair daily | 30,717 | 60,500 | 5.3 MiB | 60 GiB | ~1,000–1,400 | 2.7 h |
| phone, 10 GiB | photos | **budget 48/day** | 48 | 96 | 8.4 KiB | 96 MiB | ~2 | **71 d** |
| phone, 10 GiB | mixed (64 MiB) | every pair daily | 1,440 | 2,878 | 253 KiB | 2.8 GiB | ~47 | 2.7 h |
| phone, 10 GiB | mixed | budget 48/day | 48 | 96 | 8.4 KiB | 96 MiB | ~2 | 3.3 d |
| phone, 10 GiB | video (1 GiB) | every pair daily | 90 | 180 | 15.8 KiB | 180 MiB | ~3 | 2.7 h |
| SBC, 32 GiB | photos | every pair daily | 98,307 | 187,259 | 16.9 MiB | 192 GiB | ~9,500 | 2.7 h |
| SBC, 32 GiB | photos | budget 48/day | 48 | 96 | 8.4 KiB | 96 MiB | ~5–6 | 228 d |
| desktop, 1 TB | photos | every pair daily | 3,071,997 | 1,907,341 | 527 MiB | 6,000 GiB | ~30,000 | 2.7 h |
| desktop, 1 TB | photos | budget 48/day | 48 | 96 | 8.4 KiB | 96 MiB | ~0.5 | 19 y |

- **"Every pair, every day" breaks the scale invariant in spirit**: it is
  `O(files held)` connections a day — 60,500 dials for a phone holding 10 GiB
  of photos, and a desktop holding 1 TB of photos would talk to about 950,000
  of the million providers every day. It is `O(own + followed)` on paper and unusable on a
  phone in practice.
- **A fixed budget** (48 challenges a day: 96 dials, 8.4 KiB, ~2 CPU-seconds
  on a phone) is constant for every device. The price is coverage: a given
  copy of a small file is audited once in 71 days on a phone and once in 19
  years on a 1 TB desktop of photos. It still finds a *mostly* hollow holder
  quickly — any challenge hits a missing file — and it does not find a holder
  that dropped one file in a thousand.
- Wire bytes are irrelevant at either cadence; dials (WebRTC or relay-proxied
  connection set-up — cost NOT measured here) and hashing are what count.

---

## 6. Chain weight

Every block below is a real signed engine block through the shipping codec.
There is no payroll or claim block type, so they are **mocked on the nearest
shipping shapes** and only their bytes are used (a claim as a `recall`-shaped
block, a batch as a `checkpoint`-shaped one).

**Sizes (MEASURED / DERIVED).** `storage-commit` 252 B; a payroll adds 41 B
(root) or 38 B per listed holder. One claim alone: 434 B (10 holders, proof
depth 4), 473 B (30), 662 B (1,000). In a batch: 222 / 261 / 450 B per claim,
18 / 15 / 9 claims per block. With the list in the owner's block: 35 B per
claim, 246 B alone. A co-holder signature: 101 B. Optimistic: 248 B per holder
per period + 67 B per owner kept off chain. For scale: send 258 B, receive
290 B, so "the owner just sends each holder a payment" is 548 B per holder per
payroll. Verifying a payee proof: 20–45 µs; one P-256 signature ≈ 2.7–2.8 ms
(MEASURED, this machine).

**Per holder per year** (transfer 100 %, monthly payroll, shares under 0.1 UNIT
wait for the next payroll, 10 holders per owner):

| holds | of one owner on this holder | owners | earns | (a) root + proof | (a′) inline list | (b) + 2 signatures | (c) optimistic | owner sends, holder receives |
|---|---|---|---|---|---|---|---|---|
| 10 GiB | 10 GiB | 1 | 120 UNIT | 2.8 KB | 633 B | 5.4 KB | 2.9 KB | 3.4 KB |
| 100 GiB | 10 GiB | 10 | 1,200 | 27.5 KB | 4.5 KB | 52.6 KB | 2.9 KB | 34.0 KB |
| 100 GiB | 1 GiB | 100 | 1,200 | 274 KB | 43.3 KB | 525 KB | 2.9 KB (+6.5 KB off chain) | 340 KB |
| 100 GiB | 64 MiB | 1,600 | 1,200 | 2.7 MB | 432 KB | 5.1 MB | 2.9 KB (+105 KB) | 3.3 MB |
| 100 GiB | 3 MiB | 34,133 | 1,200 | 2.7 MB | 432 KB | 5.1 MB | 2.9 KB (+2.2 MB) | 3.3 MB |
| 1,000 GiB | 3 MiB | 341,333 | 12,000 | 26.8 MB | 4.2 MB | 51.2 MB | 2.9 KB (+21.8 MB) | 33.2 MB |

**The claim threshold is the lever (H-22m).** 100 GiB held as 3 MiB shares of
34,133 owners:

| a share is claimed once it reaches | claims / yr | (a) bytes / yr | per UNIT | (a′) bytes / yr | per UNIT | a 3 MiB share waits |
|---|---|---|---|---|---|---|
| anything | 409,596 | 91.3 MB | 79,815 B | 14.4 MB | 12,568 B | 1 month |
| 0.01 UNIT | 119,999 | 26.8 MB | 23,383 B | 4.2 MB | 3,682 B | 4 months |
| 0.1 UNIT | 12,000 | 2.7 MB | 2,338 B | 432 KB | 368 B | 2.8 years |
| 1 UNIT | 1,200 | 274 KB | 234 B | 43.3 KB | 37 B | 28 years |

Claims per year are bounded by `earned ÷ threshold` whatever the layout; what
the layout decides is **how long a small share waits**. A 3 MiB photo earns its
holder 0.003 UNIT a month, so under any threshold worth its bytes it is in
practice never claimed.

**At 10¹⁰ accounts** (ASSUMED: 40 % pay for storage, 50 % hold, mean 701 GiB
held), network bytes per year, one copy, against today's payments chain of
**5.92 PB/yr** (chain-retention human mix, MEASURED sizes × ASSUMED activity):

| threshold | of one owner per holder | (a) root + proof | (a′) inline list | (b) + 2 signatures | (c) optimistic | send + receive |
|---|---|---|---|---|---|---|
| 0.1 UNIT | 3 MiB | 87.3 PB (+1,475 %) | 13.8 PB (+233 %) | 167 PB | 13.5 TB (+0 %) | 108 PB |
| 0.1 UNIT | 1 GiB | 8.75 PB (+148 %) | 1.40 PB (+24 %) | 16.7 PB | 13.5 TB | 10.9 PB |
| 0.1 UNIT | 10 GiB | 906 TB (+15 %) | 171 TB (+3 %) | 1.68 PB | 13.5 TB | 1.19 PB |
| 1 UNIT | 3 MiB or 1 GiB | 8.75 PB (+148 %) | 1.40 PB (+24 %) | 16.7 PB | 13.5 TB | 10.9 PB |
| 10 UNIT | any | 907 TB (+15 %) | 171 TB (+3 %) | 1.69 PB | 13.5 TB | 1.19 PB |

**What follows.**

- Pay-by-proof is affordable only where a holder's share from one owner is
  worth a claim: **≥ ~10 GiB of one owner per holder, or a threshold of
  ~10 UNIT** (+3 % to +15 %).
- Placement today is a weighted-random pick **per file**
  (`pickAcrossRegions`, CODE), which is the worst row. Paying for holding
  therefore wants **grouped placement**: an owner's files kept together on the
  same ten-or-so holders, so that one holder's share is the owner's whole set.
  That is also what makes the inline list (a′) fit in a block. Its effect on
  durability and on failure-domain spread was **not measured here**.
- The optimistic claim (c) is flat — 13.5 TB at 10¹⁰ — but its soundness is by
  challenge: somebody must fetch the off-chain list and object within a
  window, and a window needs a clock no chain has (T3/S37). It is the cheapest
  and the weakest; it is listed, not recommended.

---

## 7. Absent owners

A holder is paid from what the owner's chain *realised*, so an owner that
stops writing blocks stops paying — and stops being charged (lazy accrual).
MEASURED with the shipping `storageChargeAt` / `coveredUntil`:

- 5 GiB, owner away 360 days, then one block: 480 UNIT realised at once,
  48 per holder — paid, a year late.
- 2 TiB with a 100,000 UNIT balance: 245,640 UNIT accrues over the year, the
  cap realises 100,000; the balance covered 146 days. For the rest the holders
  held for nothing.

This is already how custody works: past `coveredUntil` nothing is owed and
nothing is deleted (ARCHITECTURE §8.7). The pay rule adds a reason for holders
to read `coveredUntil` (S36) — and co-holder audits are the natural repair
signal while the owner is away, which the owner-only observation rule (D7)
does not provide today. Whether an owner returns at all is an input nobody has
(P(return) — §11).

---

## 8. Free-tier files

The first GiB is free, so under a pure transfer it earns its holders nothing.

- **How much is at stake (ASSUMED `SUPPLY_MIX`)**: free-only accounts are 60 %
  of humans and **0.86 % of stored bytes**.
- **What a holder earns per GiB held per 30 days** (transfer 100 %, DERIVED):
  owner stores ≤ 1 GiB → 0; 2 GiB → 0.500 UNIT; 5 GiB → 0.800; 50 GiB → 0.980;
  2 TiB → 0.999. Small storers' files pay less per byte than large storers'.
- **Do holders then prefer paying files?** Mean copies kept, by how full the
  fleet is (demand ÷ capacity), if holders choose by pay ("rational") or not:

| demand ÷ capacity | holders do not choose | rational holders | carry-in-proportion rule | rational + minted free tier |
|---|---|---|---|---|
| ≤ 1.000 | 10.0 free / 10.0 paying | 10.0 / 10.0 | 10.0 / 10.0 | 10.0 / 10.0 |
| 1.005 | 10.0 / 10.0 | **4.2** / 10.0 | 10.0 / 9.9 | 10.0 / 10.0 |
| 1.02 | 9.8 / 9.8 | **0.0** / 9.9 | 10.0 / 9.8 | 9.8 / 9.8 |
| 1.25 | 8.0 / 8.0 | 0.0 / 8.1 | 10.0 / 8.0 | 8.0 / 8.0 |

While there is spare disk, nothing changes. The moment demand passes capacity
by 2 %, holders that choose by pay keep no free files at all. The shipping
client does not choose by pay; a modified one would. How many would is not
known.

**Options.**

| | what it is | cost | soundness |
|---|---|---|---|
| F0 | free files earn holders reads only (as today) | none | sound; free files go first under scarcity if holders choose |
| F1 carry-in-proportion | a holder's paid share counts only while it carries its share of free bytes | needs a checker of "carries free bytes" — the §4 problem again | sound |
| F2 minted free tier | holders of free bytes are paid the same rate, newly minted | ≤ 10 UNIT per human per 30 days (84 UNIT per human per year under the ASSUMED mix; 120 if everyone fills the gigabyte) | bounded leak: any 2 humans collect it with junk |
| F3 pot-funded | the UBI pot pays for free bytes | needs someone to total free bytes across the network — an `O(N)` aggregator | sound |

F2 is the only one that makes every byte pay the same (1.000 UNIT per GiB held
at transfer 100 %) with no new checker. It is honest to call it what it is: a
basic income of at most 10 UNIT a period for any human who shares a gigabyte.

---

## 9. Supply: created against destroyed

10,000 humans joining together (grants: 10¹⁰ UNIT), ASSUMED `SUPPLY_MIX` ×
`HOLDER_MIX`, driven through the shipping charge rule and the built UBI pot
(`core/ubi.ts`). Per year, UNIT:

| split | year | read mint | burned | to holders | destroyed ÷ created | largest balance |
|---|---|---|---|---|---|---|
| burn 100 % (today) | 1 | 1,260,000 | 41,196,053 | 0 | 32.7 | 1,008,229 |
| | 10 | 1,260,000 | 16,644,652 | 0 | 13.2 | 1,082,288 |
| transfer 50 / burn 50 | 1 | 1,260,000 | 20,598,023 | 20,598,000 | 16.4 | 1,142,751 |
| | 10 | 1,260,000 | 8,364,133 | 8,364,121 | 6.6 | 1,956,690 |
| transfer 90 / burn 10 | 1 | 1,260,000 | 4,119,641 | 37,076,400 | 3.3 | 1,250,368 |
| | 10 | 1,260,000 | 1,693,518 | 15,241,397 | 1.3 | 2,661,368 |
| transfer 100 % | 1 | 1,260,000 | 46 (dust) | 41,196,000 | 0.0 | 1,277,273 |
| | 10 | 1,260,000 | 26 | 16,940,781 | 0.0 | 2,837,429 |
| transfer 100 % + idle charge | 10 | 1,260,000 | 26 | 17,054,372 | 0.0 | 2,119,887 |
| transfer 100 % + minted free tier | 10 | 1,260,000 + 840,000 | 12 | 16,943,706 | 0.0 | 2,892,478 |

- **The burn falls over time on its own**: the 2 TiB class spends its grant
  down (41.2 M → 16.6 M UNIT a year), under every split.
- **Break-even burn share: 3.06 %** (H-22e) — above it, storage destroys more
  than reads create under this mix. Created supply is small in any case:
  126 UNIT per human per year against a 1,000,000 UNIT grant.
- **Where it concentrates**: with a transfer, the fee moves from large storers
  to large holders. The largest balance after ten years is 1.08 M UNIT today,
  1.96 M at 50/50, 2.84 M at 100 %.
- **The idle-balance charge is NOT decided and not built** (DECISIONS
  2026-12-21: "needs more work"). It is modelled here as a simplification of
  Lucian's draft — once a year, 50 % of the part above 2M to the UBI pot — and
  labelled ASSUMED. With it the largest balance settles near 2.12 M and the
  pot pays out 11.6 M UNIT in year 10 (median balance 1,005,873). Nothing is
  destroyed by it; it moves.
- **"10 UNIT per GiB per day"** (30× the price; 1,000 humans, transfer 100 %,
  idle charge on): 60.3 M UNIT moves to holders in year 1, 34.0 M in year 2,
  22.5 M in year 3, as storers run out 30× faster.

---

## 10. Recommendation

Nothing here is decided. If Lucian wants the lowest-risk version:

1. **Transfer the storer's fee to its holders, in arrears, by an owner
   payroll** (§3). Mint nothing for holding paid bytes.
2. **Burn a small share — 10 %** — so the storage loop destroys more than
   reads create with a 3× margin under the assumed mix, and holders get 90 %
   (0.9 UNIT per GiB held per 30 days). 100 % and 50/50 are equally sound; the
   split is a choice about supply and concentration, not about safety.
3. **Free tier: start unpaid (F0)** and measure whether disk is ever scarce.
   If free files must be as safe as paid ones under scarcity, F2 (minted, ≤ 10
   UNIT per human per period) is the simple one and its leak is bounded.
4. **Build co-holder audits on a fixed daily budget (≈ 48 challenges)** as an
   alarm and as the repair signal when the owner is away. Salted hash, no ZK.
   Do not make them the authority that pays, and do not describe them as proof
   of storage. No IP or location rule: keep "holders that fail together are one
   copy".
5. **Before any of it: group placement and a claim threshold** (§6), or the
   chain cost is many times today's whole chain. This is the part most likely
   to change the design, and the part least measured.
6. **Show accrued holding pay live** (free); land it at the owner's payroll.

What this does **not** give: a proof that a holder keeps the bytes on its own
disk. A holder that fetches from a real holder when asked is paid, and the
measured cost is durability (§4.6). The limits on it are the placement cap per
account, one human per account, metered links, and co-failure merging — none
of them a proof.

---

## 11. What we do not know

| unknown | why it could not be measured | what it changes |
|---|---|---|
| The real population: who stores how much, who offers what disk | no testnet population (`SUPPLY_MIX`, `HOLDER_MIX` are ASSUMED) | every supply figure, the break-even burn share, the free-tier share |
| How many holders run a modified client | a behaviour, not a constant | whether free files are dropped (§8) and how many copies are hollow (§4.6) |
| Honest churn and uptime per device class | ASSUMED; the testnet has two relays | detection times, false merges (3 % for phones), repair headroom |
| Cost of a dial (WebRTC / relay-proxied set-up) on a phone | needs real devices on real networks | whether 96 dials a day is cheap (§5) |
| SHA-256 and P-256 speed on a phone or SBC | measured on one desktop only; device factors ASSUMED | CPU columns, the honest SBC's deadline margin |
| Whether an absent owner returns | no data | how much holding goes unpaid (§7) |
| Grouped placement's effect on durability and failure-domain spread | not simulated here | whether §6's cheap rows are reachable |
| A sound challenge window for optimistic claims | needs a clock no chain has (T3/S37) | whether (c) can ever be used |
| A per-human cap on paid holding (anti-whale) | not designed: the holder's total across owners is only visible on its own chain, by its own clock | concentration (§9) |
| The idle-balance charge | not decided; modelled from a draft | the "largest balance" column |

---

## 12. Decisions for Lucian

Each is independent unless it says otherwise.

1. **Where should the storage fee go?**
   (a) burned, as today — holders earn only from reads;
   (b) all of it to the holders;
   (c) split — e.g. 90 % to holders and 10 % burned (recommended), or 50/50.
   *All three are safe. (b) and (c) make holding pay about 1 UNIT per GiB per
   month; (a) keeps things as they are.*
2. **Should holding a free-gigabyte file pay anything?**
   (a) no — it earns only when read (recommended to start);
   (b) yes, with newly created UNIT, at most 10 per person per month — simple,
   and in effect a small income for anyone who shares a gigabyte;
   (c) holders must carry free files to be paid for paying ones — fair, but
   needs a checker we do not have.
3. **Who says who is holding?**
   (a) the owner's list, with other holders' checks as the alarm (recommended);
   (b) the other holders' checks decide the payment — heavier on chain, and a
   group of friends signs for itself.
4. **Is "can produce the bytes within 8 seconds" good enough as evidence?**
   It is the most any check can show without shutting out phones. If it is not
   good enough, the alternative is sealing, which only large machines can do.
5. **Group an owner's files on the same holders?** It is what makes paying for
   holding affordable on chain (§6). It changes placement, so it needs its own
   durability measurement first.
6. **The smallest amount worth collecting**: 0.1, 1 or 10 UNIT? Smaller means
   more chain per UNIT; larger means small files wait longer (or forever).
7. **When an owner's balance runs out, holders are not paid for the gap** — as
   custody already works. Confirm, or ask for something else.
