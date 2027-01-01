# D28 — The idle-balance charge ("the 2M rule")

> **Ended 2027-01-01: there will be no such charge** ("I want the tax system gone", DECISIONS). The model is no longer in the code; it was last at `1e5d49e`.
>
> **Status, 2026-12-21.** Research for Lucian. **Nothing here is decided and
> nothing is built.** Code read at `228ec46`. No production path, consensus rule
> or relay file was changed. Sim: `src/engine/sim/idle-charge.ts`
> (+ `.test.ts`, 20 tests). Print the tables with
> `npx vitest run src/engine/sim/idle-charge.test.ts --reporter=verbose`.
> Companion notes: [D29 — counting humans](D29-counting-humans.md),
> [D30 — governance](D30-governance.md).

> **Earning rates are not settled.** Lucian deferred the storage and reward
> decisions (D22, D23, D26, the read mint) to the end: "we may need way more
> copies for big demand files and it needs refactoring". Every place below
> that uses the storage price (10 UNIT/GiB/month) or the read mint (1 UNIT/GiB)
> uses *today's code value as a parameter* (`storeUnitPerGiBMonth`,
> `mintUnitPerGiB` in `runDynamics`), not a decided rate. §6 shows what moves
> when they change; §7's provider table scales with them.

**Labels.** CODE = read in the repo. ASSUMED = an input nobody has measured
(each is a parameter in the sim). DERIVED = arithmetic on those, exact integers
where the rule is concerned. **Nothing in this note is MEASURED on a network:
no population exists**, so every distribution figure is a model result under
stated assumptions. Hypotheses H-28a … H-28h, each with its falsifier, are at
the top of the sim file; each is pinned by a test that can fail. One was
falsified and is reported as such (§6).

**Lucian's draft** (2026-12-21): "a 50% tax starting with accounts that have
more than 2M units (double than that of anyone else) … Charged one time every
time when it reaches more than 2M units and only once the 50% tax passes a
minimum of 1 UNIT per receiving account - built-into the claim system … Only
the part above 2M is taxed … 1 or more UNITS are added to every account, that
includes the … donating account … It does not count sub accounts at all, one
main account is a receiver … Heavy providers should not exist ideally, but much
bigger ones still should exist … halving the distance with every new step".
His verdict: "needs more work, for 1B or 10B users this might be problematic".

---

## 0. The short answer

1. **The scale problem is not the charge, it is the pot.** The charge can be
   a rule on the payer's own chain — decided from one block and its parent,
   like the storage charge — and costs nothing at any N. What does not scale
   is *collecting* it: a global pot is a sum over every chain, and today's pot
   is summed by each cosigner replaying its whole archive (O(N), testnet only).
   Sampling cannot do it either (§4). **Burned, the charge needs no global
   state at all.**
2. **"≥ 1 UNIT per receiving account" does not get harder with N.** It is a
   per-head bar: it is met within a year whenever the charge collected is ≥ 1
   UNIT per human per year, at 10⁹ and 10¹⁰ alike (§5). What grows with N is
   the pot (10¹⁰ UNIT — one millionth of the granted supply) and the cost of
   knowing it.
3. **The draft has three readings, and two of them break.** "Once each time it
   crosses" is evaded by never dipping back under the line. "Halve the whole
   excess at every step" depends on how the holder batches its income (12M in
   one credit keeps 6M; in twelve it keeps 1M). **"Half of what lands above
   the line"** is the one that reads no clock and no step size — and it does
   *not* converge for one account: it is a 50 % marginal rate above 2M (§2).
4. **As drafted, the rule is evaded for free, by one person, with the stock
   app.** Since D21 a send waits until claimed — so money in an unclaimed send
   is on *nobody's* balance for up to ten years. Send the excess to your own
   device sub-account, never claim it there: all 10M of income kept, 0 charged, where the honest path pays 4.5M (§3). The
   fix is one more cosigner-stated number: **an account's own unresolved
   sends count toward its level** until a checkpoint shows them claimed. With
   it every limbo variant pays exactly what the honest path pays, and an
   honest recall becomes free.
5. **Sub-accounts need their own, small line**, or one human shelters 34M
   (17 chains × 2M). With a sub line of 62,500 UNIT the shelter is exactly one
   extra grant (§3).
6. **What the rule does to the economy depends almost entirely on things we
   have not measured** — who sells how much, and how fast money turns over
   (§6). Under every assumption tried it halves the top 1 %'s share. It does
   **not** lower the number of accounts above 2M when the charge is shared out
   (the share lifts people sitting just under the line over it — a guess of
   mine, falsified). Burned, it drains supply for decades.

Recommendation in §8, what could not be measured in §9, choices for Lucian in §10.

---

## 1. What exists today (CODE)

- The grant is 1,000,000 UNIT (`MINT_AMOUNT`), minted once per attested open.
- A balance moves only in a block on the account's **own** chain. A credit
  lands when the recipient writes a `receive` (or a `recall`, a
  `storage-settle`, a `sub-revoke` sweep, a checkpoint's UBI share).
- The storage charge is the model for a per-chain rule: every block carries
  `storageCharge` = exactly the accrual since its parent, decided from the
  block and its parent alone (`engine/core/chain-step.ts`), so a held chain and
  a light (G2) claim apply the same rule in every replay order.
- D21: a send waits until claimed; the sender may recall it after 360 days;
  at 10 years it goes to the UBI pot. The pot is summed by the checkpoint
  cosigners from their whole replay (`ubi.ts → potEventsFromChains`,
  O(archive)), and a share is one field of the account's yearly checkpoint.
- Sub-accounts: ≤ 16 per human (`MAX_SUBS_PER_PARENT`), each its own chain,
  no mint, no UBI share.
- There is no consensus clock: a timestamp orders only its own signer's
  records (T3). The only cross-signer dates are cosigner-dated: an open (T5)
  and a checkpoint (T6).
- **O(N) and testnet-only today**, as far as this rule touches them: the UBI
  pot and its human count (`potEventsFromChains` walks every held chain), the
  cosigners' `pending` statement (each relay replays its whole archive), and
  the D21 referee table (one entry per archived send). All three work only
  because two relays hold everything (D29 §1). The charge itself, burned,
  touches none of them; a pot touches all three.

---

## 2. The exact rule: three readings of the draft (H-28a, H-28b, H-28g)

With no consensus clock, "when is crossing evaluated" has one sound answer:
**on a block of the account's own chain that raises its balance**, in that
block, by a rule every holder can recompute from the block and its parent.
The charge is written in the block (`idleCharge`, like `storageCharge`); the
balance the block states is already net of it.

| reading | rule on a credit `c` landing on level `L` (line `T` = 2M) | verdict |
|---|---|---|
| `cross` — "one time every time it reaches" | if `L ≤ T < L + c`: half of `L + c − T`; else nothing | **broken**: cross once by 1 milli and stay above — the next 100 grants land untaxed (test) |
| `land` — "only the part above 2M is taxed" | half of the part of `c` that lands above `T`: `⌊(max(0, L+c−T) − max(0, L−T)) / 2⌋` | **sound**: no clock, no step; splitting a credit into n changes the total by < n milli (200 random trials) |
| `level` — "halving the distance with every step" | half of the *whole* excess after the credit: `⌊max(0, L+c−T) / 2⌋` | **step-dependent**: 12M in one credit keeps 6,000,000 above the line; the same 12M in twelve credits keeps 999,755. The holder chooses the step |
| `decay` — the clocked form of "halving the distance" | no charge on credits; the excess halves every H of the account's own clock (lazy, like storage) | well-defined, but it **reads the account's own clock**: a clock that does not advance pays nothing (the S37 residual, here on every block), bounded only by cosigner-dated checkpoints |

DERIVED (exact integers, one account, a credit of 100,000 UNIT a month on
top of a balance already at the line) — the excess above 2M:

| rule | 12 months | 60 | 120 | 600 |
|---|---|---|---|---|
| none | 1,200,000 | 6,000,000 | 12,000,000 | 60,000,000 |
| `cross` | 1,150,000 | 5,950,000 | 11,950,000 | 59,950,000 |
| `land` | 600,000 | 3,000,000 | 6,000,000 | 30,000,000 |
| `level` (monthly step) | 99,975 | 100,000 | 100,000 | 100,000 |
| `decay` (1-year half-life) | 894,263 | 1,746,580 | 1,803,814 | 1,805,753 |

**Does "halving the distance" converge?** For one account with a steady
income: under `land`, **no** — the excess grows for ever at half speed (it is
a 50 % marginal rate, not a cap). Under `level` it converges to the line plus
*one step's income* — whatever a step is. Under `decay` it converges to
income × 18.06 steps at a one-year half-life (1 / (1 − 2^(−30/365))). So the
sentence in the draft describes `level` or `decay`; "only the part above 2M is
taxed" and "much bigger ones still should exist" describe `land`. **They are
different rules; Lucian has to pick one** (§10, choice 1).

Rounding: down (floor), in the holder's favour, so splitting can never
overcharge. Bytes: one varint on blocks that are charged (0 B otherwise).

---

## 3. Evasion — attacked (H-28c, H-28d, H-28e)

A small exact ledger (`RuleLedger`: send / claim / recall / checkpoint, main
and sub-accounts) runs each strategy against `land`. Everyone starts with the
grant and is paid ten payments of 1M UNIT; "controls" is what the earner can
still spend.

**The rule as drafted — the level is the balance:**

| strategy | humans | controls | charged | of it in limbo |
|---|---|---|---|---|
| honest (claim as paid) | 1 | 6,500,000 | 4,500,000 | 0 |
| **limbo: send to own device, never claim** | **1** | **11,000,000** | **0** | 10,000,000 |
| limbo: send to a friend who never claims | 2 | 11,000,000 | 0 | 10,000,000 |
| limbo, then recall everything at day 365 | 1 | 6,500,000 | 4,500,000 | 0 |
| round trip through a friend | 2 | 4,250,000 | 6,750,000 | 0 |
| many humans (each holds up to its own line) | 10 | 11,000,000 | 0 | 0 |
| sub-account wallets (16 devices, 62,500 line) | 1 | 7,000,000 | 4,000,000 | 0 |
| defer: claim nothing for 359 days, then all | 1 | 6,500,000 | 4,500,000 | 0 |
| spend first (circulation) | 1 | 1,000,000 | 0 | 0 |

**With the fix — the level is balance + the account's own unresolved sends:**
every limbo row becomes 6,500,000 / 4,500,000, identical to the honest row.

What each one means:

- **Parking in unclaimed sends — needs a rule.** D21 made a third place for
  money to be: not on the sender's balance, not on the recipient's. It stays
  claimable for ten years, and the sender can take it back from day 360. A
  person who sends their excess to their own second device and never opens
  the app there holds it untaxed, indefinitely, with no accomplice and no
  modified client. **Fix:** the level a credit lands on is `balance +
  outstanding`, where `outstanding` is the account's own sends not yet
  resolved — every send since its last checkpoint, plus what that checkpoint's
  cosigners stated was still unresolved (they are the D21 referees and already
  keep the outcome of every send; it is the mirror of `pending`). One varint
  in the checkpoint statement. Then:
  - a send does not lower the level until a checkpoint shows it claimed;
  - a **recall is free** (the money never left the level) — without the fix an
    honest recall of a mis-sent 500k onto a 1.6M balance is charged 50,000
    (test);
  - cost to honest users: someone near the line who has sent a lot since their
    last checkpoint must checkpoint before a large receive (the client can do
    it; it is the same on-demand trigger the light-claim cadence already has).
    A payment to a dead address keeps counting until recalled.
- **Never writing a block — a deferral, not an evasion.** Leaving customers'
  payments unclaimed postpones the charge by at most 360 days, after which
  each customer may recall. With the fix the unclaimed money sits on the
  *payers'* levels meanwhile.
- **Round-tripping between friends — self-defeating.** Each hop is a credit
  on somebody's level: 6.75M charged instead of 4.5M.
- **Many humans — acceptable.** Nine more people each holding 1M under their
  own line is redistribution of *holdings* in every sense the ledger can see,
  and each of them holds the key (face + PIN) to their share. This is the cap
  the project already relies on everywhere ("it's hard to convince many
  humans"). No rule.
- **Sub-accounts — need a rule.** If a device chain had the main's 2M line,
  one human would shelter 17 × 2M = 34M (test). A rule on a sub's chain must
  be decidable from that chain alone, so the lines cannot be pooled
  dynamically; a **fixed, small sub line** works: at 62,500 UNIT (ASSUMED:
  one grant ÷ 16) the most one human shelters through devices is exactly
  1,000,000 UNIT more (test, both levels). It also matches "a device should
  hold little" (ARCHITECTURE §10.7). So: sub-accounts do not *receive* a
  share (the draft), and they *do* count — each by its own small line.
- **NFTs as stores of value — no rule possible, none needed.** An NFT is not
  UNIT. Buying one moves UNIT to the seller, on the seller's level. What a
  token is "worth" off the ledger is outside the rule.
- **Storage prepayment — nothing to evade with today.** The storage charge is
  lazy accrual; there is no deposit. Keep it that way: D22's payroll must not
  become a refundable prepayment, or it is a wallet.
- **A validator bond** (≤ 1M, `ValidatorRegistry`) is not an on-chain balance
  move today; if it becomes one, it must count toward the level — the hole
  would be at most one grant.

A consequence worth knowing: **a credit that is charged and then never backed**
(D16: its source is never shown, or was recalled first) must be accounted net —
the pending amount is the landed amount, so the spendable balance is unchanged.
And a charge on such a credit is why the charge **cannot simply be paid into a
pot**: a forged `receive` of 1,000 grants (S30's shape, harmless today because
it stays pending) would *fund the pot* with real, payable shares unless the pot
counted only released credits — which is each node's own D16 view, so the
cosigners would have to state it. Burned, a charge on a forged credit destroys
nothing real.

---

## 4. Where the money goes at scale

| option | what a node must know | at 10¹⁰ | trust | verdict |
|---|---|---|---|---|
| **(a) the cosigner-summed pot** (built for D21) | Σ over every chain of what was charged, and the count of humans | each cosigner replays every chain: **O(N), testnet only**. Scale-correct form: per-period totals kept incrementally — still one party that sees every checkpoint | the k cosigners can state any share (they can already attest Sybils); a share cannot be checked by the client | works on the testnet; does not survive the cosigners becoming "each account's own k holders", because then nobody sees everything |
| **(b) burn, and mint the basic income by a formula** | nothing global: the burn is on the payer's chain; the income is a number fixed in the release, claimed in the yearly checkpoint (the field exists) | O(own) for every node, exact | none beyond the checkpoint itself | **sound at any N.** Not conserving: what is paid out is set, not collected — set it from a *measured* burn (below) |
| **(c) no pot: half lands, half burns** | nothing | O(own), exact | none | **sound, and the smallest thing that works.** No redistribution; the grant to each new human is the redistribution |
| **(d) per-shard pots** | the shard committee sums its 2.4 M accounts (10¹⁰ ÷ 4,096) and counts its humans | O(N / shards) for a committee that validates that shard anyway | a shard's committee majority | exact *within* a shard; needs the validator population §5 does not have yet. Shares differ by shard (DERIVED from the sampling error law, ASSUMED α = 1.5: ~0.5 % typically, ~15 % in a bad shard); shard placement is a key hash, so it can be ground |
| (e1) lottery: pay the charge straight to m randomly chosen humans | an index of humans (D29's logs) and a draw the payer cannot grind | O(m) per charge | the draw's seed | rejected: the payer picks its block hash, so the draw is grindable without a beacon; and it is a lottery, not "added to every account" |
| (e2) sample the charges to estimate the pot | a sample | cheap | — | **rejected**: MEASURED in `sim/human-count.ts` — a 16,590-account sample of Pareto(1.5) charges misses the total by 2.9 % (median), 6.6 % (90th percentile), 80 % (worst of 300); any miss is minted or destroyed |

**Why (b)/(c) and not a better pot.** An exact pot is a sum over everyone.
Something must see every contribution: a fixed small set of parties (today's
two relays — a required party, Principle 3) or a hierarchy of committees (not
populated). There is no third way to add 10¹⁰ numbers exactly. A burn asks
nobody anything.

**Making (b) honest about conservation.** "Watch created vs consumed"
(Principle 6) can be done by *measurement* without a ledger: once a period, a
verified sample (D29) estimates the idle charge burned per human, with its
interval; the basic income for the next period is set **at or below the lower
bound**, as a release parameter (D30). Created ≤ destroyed with stated
confidence, one period late, and no node ever sums the network. Until that
exists, (c).

**The D21 pot has the same shape.** The 10-year pooled sends are summed the
same O(N) way. It is decided and built, and the first pooled send is ten
years away; before any scale it needs the same answer (shard committees, or
"pooled sends burn and the income is the formula"). Recorded for Lucian, not
re-opened here.

---

## 5. "Paid only once a share is ≥ 1 UNIT per receiving account" (H-28f)

DERIVED:

| humans | pot needed for 1 UNIT each | = whole grants | = share of the granted supply | excess credit that fills it (at 50 %) |
|---|---|---|---|---|
| 10⁹ | 10⁹ UNIT | 1,000 | one millionth | 2 × 10⁹ UNIT |
| 10¹⁰ | 10¹⁰ UNIT | 10,000 | one millionth | 2 × 10¹⁰ UNIT |

How often it pays depends on **per-human** inflow, which N cancels out of
(ASSUMED inputs: the share of humans who land credit above the line in a
year, and how much each):

| share crossing | excess each, UNIT/yr | UNIT per human per year into the pot | first payout of 1 UNIT each |
|---|---|---|---|
| 0.001 % | 10,000 | 0.05 | 20 years |
| 0.01 % | 100,000 | 5 | 73 days |
| 0.1 % | 100,000 | 50 | 7.3 days |
| 1 % | 1,000,000 | 5,000 | 1.8 hours |

So: the bar is met within a year iff *crossers × excess ≥ 2 UNIT per human
per year*; the same at 10⁹ and 10¹⁰ (test). What the shares look like: 1 UNIT
is one millionth of a grant — what serving 1 GiB earns. In the dynamics model
(§6) the share is 400–88,000 UNIT per human per year depending on the ASSUMED
economy; the bar never binds there.

**What is problematic at 10¹⁰ is the event, not the bar.** "Add 1 UNIT to
every account" as an event is 10¹⁰ credits: 2.58 TB if each were its own
258-byte block. Folded into the yearly checkpoint — as D21's share already is
(4–5 B a year) — it is free, and the bar becomes "a period whose share is
under 1 UNIT pays nothing and rolls over", which `ubi.ts` already does for
remainders. So the payout threshold needs no new mechanism — *if* there is a
pot at all (§4).

---

## 6. Dynamics over 50 years (H-28h) — ASSUMED commerce

**Model** (`runDynamics`, 5,000 humans, monthly steps, deterministic — Pareto
quantiles, no random draw). Each human pays its storage fee and is minted its
read credit (CODE rates; `SUPPLY_MIX` / `HOLDER_MIX`, themselves ASSUMED),
spends a fixed share of its balance per year on other humans, and receives in
proportion to a fixed "selling weight" drawn from a Pareto(α) law. 1 % of
payments are never claimed; half of those are recalled at 360 days, the rest
pooled at 10 years (D21). **α and the spending rate are the whole result, and
nobody has measured either**: there is no commerce on the network.

At α = 1.5, 10 % of a balance spent per year (UNIT; "charged" and "UBI" are
per human per year):

| variant | year | Gini | top 1 % | above 2M | largest | median | charged | UBI | supply / human |
|---|---|---|---|---|---|---|---|---|---|
| no rule | 10 | 0.316 | 12.6 % | 4.56 % | 98.0 M | 692,911 | 0 | 0 | 969,266 |
| | 50 | 0.497 | 19.5 % | 5.86 % | 140.8 M | 479,257 | 0 | 449 | 879,010 |
| `land`, burned | 10 | 0.249 | 7.2 % | 4.14 % | 46.4 M | 672,915 | 12,803 | 0 | 856,015 |
| | 50 | 0.437 | 11.2 % | 2.10 % | 41.3 M | 281,732 | 4,855 | 263 | 451,205 |
| `land`, pot shared yearly | 10 | 0.229 | 6.8 % | 4.90 % | 49.1 M | 778,711 | 15,421 | 15,421 | 968,292 |
| | 50 | 0.336 | 9.9 % | **6.28 %** | 69.6 M | 620,821 | 13,702 | 14,145 | 872,383 |
| `land`, burned, fully evaded (§3) | 50 | 0.497 | 19.5 % | 5.86 % | 140.8 M | 479,257 | 0 | 449 | 879,010 |
| `level` (monthly step), pot | 50 | 0.251 | 2.5 % | 6.56 % | 3.1 M | 693,674 | 20,682 | 21,122 | 868,884 |
| `decay` (1-year half-life), pot | 50 | 0.280 | 4.4 % | 6.54 % | 18.4 M | 669,369 | 18,353 | 18,793 | 870,220 |
| no rule + D22 fee 90 % to holders | 50 | 0.496 | 19.1 % | 7.28 % | 155.6 M | 541,243 | 0 | 494 | 993,239 |
| `land`, pot + D22 fee 90 % to holders | 50 | 0.326 | 9.7 % | 8.74 % | 77.2 M | 717,428 | 17,299 | 17,789 | 992,465 |
| `land`, burned, +5 % humans a year | 50 | 0.304 | 6.9 % | 3.43 % | 62.4 M | 658,536 | 9,448 | 238 | 762,877 |

What it shows (and only under these assumptions):

- **The rule halves the top 1 %'s share** (19.5 % → 9.9 % shared, 11.2 %
  burned) and roughly halves the largest balance. `level` and `decay` cap far
  harder (3.1 M and 18.4 M against 69.6 M).
- **FALSIFIED GUESS: "the rule lowers the number of accounts above 2M".**
  Shared out, it *raises* it (5.86 % → 6.28 %): the yearly share (≈ 14,000
  UNIT here) lifts people sitting just under the line over it. The rule
  compresses the top; it does not empty the band above the line. Pinned as a
  finding in the test.
- **Burned, supply drains**: 879,010 → 451,205 UNIT per human at year 50 and
  still falling (the count above the line falls only because everything
  falls). With 5 % more humans a year the new grants hold it at 762,877.
  Abundance (Principle 6) says an unbounded supply is fine; a supply that
  halves in 50 years with fixed nominal prices (10 UNIT per GiB) is the other
  direction, and worth watching.
- **Evaded, it does nothing** — the row is identical to "no rule".
- **D22's fee-to-holders** barely moves the distribution (holders are many);
  it keeps supply near 993,000 per human because the storage fee is no longer
  destroyed, and puts slightly more accounts above the line (8.74 %).
- **The D21 pot alone** (no rule) pays ≈ 500 UNIT per human per year from
  year 11, on the ASSUMED 1 % unclaimed.

**Sensitivity** (year 50, `land` + pot against no rule):

| α (who sells) | spent per year | above 2M: none → rule | top 1 %: none → rule | charged per human per year |
|---|---|---|---|---|
| 1.2 | 2 % | 4.18 % → 4.64 % | 23.3 % → 12.2 % | 4,449 |
| 1.2 | 10 % | 5.50 % → 6.06 % | 35.7 % → 17.9 % | 21,489 |
| 1.2 | 50 % | 4.96 % → 5.10 % | 35.4 % → 17.0 % | 88,404 |
| 1.5 | 2 % | 4.24 % → 4.50 % | 12.9 % → 7.0 % | 2,820 |
| 1.5 | 10 % | 5.86 % → 6.28 % | 19.5 % → 9.9 % | 13,702 |
| 1.5 | 50 % | 4.98 % → 5.16 % | 19.3 % → 9.5 % | 55,138 |
| 2.0 | 10 % | 4.84 % → 4.94 % | 9.7 % → 4.9 % | 6,897 |
| 3.0 | 2 % | 1.32 % → 1.34 % | 3.4 % → 2.4 % | 398 |
| 3.0 | 10 % | 2.50 % → 2.38 % | 4.6 % → 2.7 % | 2,029 |
| 3.0 | 50 % | 1.72 % → 1.70 % | 4.6 % → 2.9 % | 7,118 |

The flow into the pot spans **two hundred-fold** (398 to 88,404 UNIT per human
per year) across assumptions that are each defensible. That is the honest
size of what we do not know.

**Sensitivity to the (unsettled) earning rates** (year 50, α = 1.5, 10 % spent
a year, `land` + pot against no rule; DERIVED, ASSUMED commerce):

| storage, UNIT/GiB/month | read mint, UNIT/GiB | above 2M: none → rule | top 1 %: none → rule | charged per human per year | supply per human (rule) |
|---|---|---|---|---|---|
| 0 | 0 (no storage economy) | 6.98 % → 7.94 % | 19.1 % → 9.6 % | 17,157 | 1,000,000 |
| **10** | **1** (code today) | 5.86 % → 6.28 % | 19.5 % → 9.9 % | 13,702 | 872,383 |
| 10 | 10 | 6.38 % → 7.08 % | 19.3 % → 9.8 % | 15,186 | 927,204 |
| 100 | 1 | 2.96 % → 2.32 % | 21.3 % → 10.8 % | 5,401 | 491,013 |
| 100 | 10 | 3.26 % → 2.68 % | 20.9 % → 10.6 % | 6,196 | 533,572 |

The one result that holds at every rate tried: **the rule halves the top 1 %'s
share** (test: below 70 % of the no-rule share in every row). Everything else
moves with the rates: the flow into the pot (×3), whether the count above the
line rises or falls (it *falls* once storage is ten times dearer, because the
storage burn drains everyone), and supply. So the rule's effect on the top is
robust; its size as a source of basic income is not knowable until D22/D23
and the read mint are settled. Re-run this table when they are.

---

## 7. Fairness to big providers

Under `land` a provider keeps the first million of room and half of the rest
(DERIVED, from a 1M balance, over 10 years):

| income, UNIT / year | what that is | kept | charged | effective rate |
|---|---|---|---|---|
| 50,000 | serving ≈ 137 GiB a day | 500,000 | 0 | 0 % |
| 100,000 | | 1,000,000 | 0 | 0 % |
| 304,000 | holding 25,000 GiB under D22's transfer (ASSUMED 1 UNIT per GiB per period per holder) | 2,020,000 | 1,020,000 | 33.6 % |
| 1,000,000 | holding ≈ 82,000 GiB, or serving 2.7 TiB a day | 5,500,000 | 4,500,000 | 45.0 % |
| 10,000,000 | | 50,500,000 | 49,500,000 | 49.5 % |
| 25,000,000 | serving ≈ 2 PiB a month | 125,500,000 | 124,500,000 | 49.8 % |

- The GiB column assumes today's rates (CODE read mint, ASSUMED D22 pay); the
  income column does not, and is the one to read once rates are settled.
- A phone, a laptop or a desktop provider never meets the rule from serving
  alone: read mint is 1 UNIT per GiB served (CODE, not settled), so reaching the line from
  the grant takes 1,000,000 GiB served.
- A big provider that **spends** what it earns (its own storage, other
  services) is never charged: the rule taxes what *accumulates*.
- A big operator that is really many people (each with their own devices and
  account) gets one line per person. The rule pushes large operations toward
  being many humans — which is the decentralisation Principle 3 wants, and is
  the same "many humans" case as §3.
- Whether keeping half is enough to keep a datacentre-class provider serving
  is **not knowable now**: its costs are in money, and what a UNIT buys is
  unmeasured.

---

## 8. Recommendation

Nothing here is decided. If Lucian wants the version that is sound at any N:

1. **Rule:** `land` — half of the part of each credit that lands above the
   line, written in that block, burned. No clock, no step, no global state.
2. **Level:** balance **plus the account's own unresolved sends** (one
   cosigner-stated field in the checkpoint). Without this the rule only
   charges people who do not know the trick, and should not ship.
3. **Sub-accounts:** each its own small fixed line (62,500 UNIT suggested);
   no share.
4. **Sink:** burn (option c). Keep the D21 pot as built on the testnet.
   Redistribution, if wanted, as a basic income fixed per period in the
   release and set from a *measured* burn — after D29 and D30 exist.
5. **Do not build it yet.** It changes the block format and the checkpoint
   statement (a wipe), and its whole effect rests on §6's unmeasured inputs.
   Measure first: once the testnet has payments between people, the
   distribution of balances and of credits is one bounded archive query away.

---

## 9. What could not be measured, and why

| unknown | why | what would settle it |
|---|---|---|
| Who sells how much (α), how fast balances turn over | there is no commerce on the network | a testnet with real payments: the histogram of credits per account per month |
| How many accounts would ever be above 2M | follows from the above | the same |
| The share of sends never claimed, and of those recalled | D21 deployed 2026-12-20; no send is 360 days old | time |
| Whether half is enough for a large provider | a UNIT has no measured purchasing power | a market, or at least D22 decided |
| What a consensus-safe `decay` costs | a float exponent cannot be a consensus rule; the integer table was not designed | only if Lucian picks `decay` |
| How often an honest user near the line would need an extra checkpoint | depends on the same distribution | the same testnet data |
| The storage price and the read mint the rule will live with | deferred by Lucian to the end (D22, D23, D26; more copies for high-demand files) | those decisions; then re-run the §6 rate table |

---

## 10. Choices for Lucian

1. **Which rule did you mean?**
   (a) *Half of what lands above 2M* — a big earner keeps growing, at half
   speed, for ever. Simple, cannot be gamed by timing. **Recommended.**
   (b) *The part above 2M halves every year* — nobody stays far above 2M for
   long; needs each account's own clock, which a modified app can freeze
   between checkpoints.
   (c) *Half of everything above 2M, each time money arrives* — caps hardest,
   but people who receive money in one lump keep far more than people paid
   monthly.
2. **Where does the charge go?**
   (a) *Destroyed.* Works at any size with no one in charge of a pot.
   **Recommended to start.**
   (b) *Destroyed, and everyone gets a fixed yearly amount set from what was
   measured as destroyed.* Redistribution without a pot; needs D29 and D30.
   (c) *A real pot, shared equally.* Exact, but someone has to add up the
   whole network — today the two relays; later, committees that do not exist
   yet.
3. **Close the "send it to myself and never claim" loophole?** It costs one
   more number in the yearly checkpoint, and it makes taking back a mis-sent
   payment free. Without it the rule is voluntary. **Recommended: yes.**
4. **Sub-accounts (devices):** a small line each (62,500 UNIT, so 16 devices
   add up to one extra grant)? Or forbid devices from holding more than that
   at all? **Recommended: the small line.**
5. **Should the 10-year pot (D21) go the same way** — burned, with the income
   a fixed amount — before the network is large? Or wait for committees?
6. **Build now, or measure first?** **Recommended: measure first** — the rule
   needs a wipe, and whether 2M is the right line depends on a distribution
   nobody has seen.

---

## 11. Run again with the rates in force (2027-01-01)

Lucian decided on 2026-12-24: `land`, own unresolved sends count, 62,500 UNIT per
sub-account, **burned**, and build it once the earning rates are set and the model
is run again. The rates are set since 2026-12-29: the storer's fee goes to those
who keep the files, and a read creates nothing. §6 tried the burned charge
with one economy only; the sensitivity tables there are all for the shared one.

Year 50, UNIT, `land`. DERIVED, commerce ASSUMED as in §6
(`idle-charge.test.ts`, *under the rates in force*):

| α (who sells) | spent per year | more humans per year | top 1 %: no rule / burned / shared | median: no rule / burned / shared | UNIT per human: no rule / burned / shared |
|---|---|---|---|---|---|
| 3.0 | 2 % | 0 | 5.1 / 3.1 / 3.0 % | 891,299 / 878,528 / 924,937 | 1,000,000 / 952,458 / 1,000,000 |
| 3.0 | 10 % | 0 | 4.6 / 2.7 / 2.5 % | 836,070 / 747,346 / 875,101 | 1,000,000 / 866,749 / 1,000,000 |
| 1.5 | 10 % | 0 | 19.1 / 10.9 / 9.7 % | 544,633 / 322,438 / 724,254 | 1,000,000 / 515,345 / 1,000,000 |
| 1.5 | 10 % | 5 % | 13.0 / 6.9 / 6.8 % | 760,095 / 682,499 / 853,968 | 1,000,000 / 795,396 / 1,000,000 |
| 1.5 | 50 % | 0 | 19.2 / 14.8 / 9.4 % | 533,727 / 70,573 / 708,346 | 1,000,000 / 126,420 / 1,000,000 |
| 1.5 | 50 % | 5 % | 16.8 / 8.8 / 8.3 % | 593,792 / 315,725 / 745,420 | 1,000,000 / 482,458 / 1,000,000 |
| 1.2 | 50 % | 0 | 35.1 / 29.3 / 16.8 % | 353,315 / 13,050 / 624,510 | 1,000,000 / 35,510 / 1,000,000 |

- **Burned, the charge can empty the network.** The faster money moves and the more
  unequally it is earned, the more of it is destroyed: up to 19 of 20 UNIT here,
  and the median person ends with a hundredth of the grant. Storage keeps its price of 10 UNIT, so
  it gets dearer for everybody as money runs out.
- **Burned, the charge also does less of what it is for** in those cases: the top 1 % keeps
  29.3 % instead of 16.8 %.
- **Shared out equally once a year, nothing is destroyed**, and the median person has more
  than with no rule in every row.

So it was not built. What sharing costs is §4's: somebody must add it up. The relays do so for
the 10-year pot (`relay/ubi-pot.ts`), O(people) and for the testnet only.

Two things the code has now that this note did not know of:

- **The storage lock is a place to hide money** (`content/escrow.ts`, 2026-12-29). A checkpoint moves UNIT
  from the balance into it and back, with no upper limit. What is locked must count
  towards the level, as the account's own unresolved sends do.
- **Unresolved sends count every send since the last checkpoint, claimed or not.** A person with 1M
  who receives and spends 1M within a year would be charged without ever having had 2M. The app must
  write a checkpoint before any receive that would be charged for that reason alone.
