# D23 — Paying providers faster ("streaming" settlement)

> **Status, 2026-12-21.** Research for Lucian. **Nothing here is decided and
> nothing is built.** Code read at `ebe6823`. No production path, consensus rule
> or relay file was changed. Sim: `src/engine/sim/settlement-cadence.ts`
> (+ `.test.ts`, 15 tests). Print the tables with
> `npx vitest run src/engine/sim/settlement-cadence.test.ts --reporter=verbose`.

**Labels.** MEASURED = bytes or times from running the shipping code on this
machine. CODE = read in the repo, with the file. ASSUMED = an input nobody has
measured (each is a parameter in the sim). DERIVED = arithmetic on those.
Hypotheses H-23a … H-23h are stated with their falsifiers at the top of the sim
file; each is pinned by a test that can fail.

**The question** (Lucian, 2026-12-20): pay storage "as fast as possible (like
streaming payments)". "It must scientifically project and calculate bandwidth
necessary, type of connections or protocols, the overhead, the long term
storage across different devices or computers, if it slows the blockchain in
considerable ways maybe not worth it?"

---

## 0. The short answer

1. **The streaming half already exists, off chain, and costs nothing to
   show.** Every read ends with the reader signing a new *cumulative* receipt
   for the provider. That is exactly a payment-channel update; the monthly
   settle is the channel's close. What a provider has earned so far can be
   shown live from the receipts it already holds, with the validator's own
   functions, to the milli-UNIT (MEASURED: live 1,464 = settled 1,464, one more
   refused, 0 chain bytes). **Do this first.**
2. **Settling daily on chain is not worth it.** At 10¹⁰ accounts it writes
   3.17 PB a year of settle blocks against 0.42 PB today — **+54 %** on the
   whole payments chain instead of +7 % — and 7.5× the signature checks, to
   bring the average wait from about two weeks to under two days. And the
   minted UNIT still cannot be spent to a light verifier until a checkpoint
   vouches for it (MEASURED), so read → *spend* does not shrink with it.
3. **Weekly-when-earned is affordable** (+24 %, wait ≈ 3 days) if a real wait
   matters. It is a choice, not a need.
4. **Do not get there by shortening the period constant.** One constant sets
   the settle period, the price period, the read-credit window and the receipt
   sweep. Set to one day it makes storage **30× dearer** and pays **300**
   re-reads of a file a month instead of 10 (MEASURED on the shipping
   functions). Cadence must be its own number.
5. **Found on the way, and more important than the cadence:** a settle carries
   at most 256 receipts and there is one settle per 30 days. A provider with
   more than ~256 paying readers a month cannot be paid for the rest — in the
   ASSUMED busy-server profile only **32 %** of what it earned is settled in
   the first year, and readers that do not return are never paid for.
   Popularity does not add capacity here (the fan-in rule).
6. **What the chain weighs is receipts, not settles**: 248 B per settle +
   **144 B per receipt** (MEASURED). So the real lever is how much credit a
   receipt holds when it is carried — letting receipts ripen — not the spacing.

Recommendation in §8, unknowns in §9, choices for Lucian in §10.

---

## 1. What exists today (CODE)

- A reader signs a cumulative `ReadReceipt` per (reader, provider) after each
  read; the provider keeps the newest (`content/read-receipts.ts`).
- A `storage-settle` block carries ≤ 256 receipts
  (`MAX_RECEIPTS_PER_SETTLEMENT`), needs ≥ 3 distinct readers
  (`MIN_DISTINCT_READERS`) and ≥ 64 MiB of credit (`MIN_SETTLE_BYTES`), and
  mints 1 UNIT per credited GiB, rounded down. Validators keep a baseline per
  (provider, reader), so a byte is never paid twice.
- **One settle per 30-day period**: the block's `periodIndex` must be the
  period of its own timestamp and after the last one settled
  (`provider-ledger.ts`, R0).
- The provider keeps ≤ 1,024 pending receipts; past that a newcomer must owe
  more than the cheapest one held (`network/storage/economy.ts`). A receipt
  quiet for a whole period and owing under a settle's worth is swept.
- A light verifier counts **every balance rise since the sender's last
  checkpoint as unshown** — "a receive, a settle, anything"
  (`core/checkpoint.ts`, `lightBackingError`).

---

## 2. The one constant (H-23d)

`settlementPeriodMs(STORAGE_EPOCH_MS)` (30 days) is used for four things:

| use | where | what it sets |
|---|---|---|
| the settle period | `provider-ledger.ts` (R0) | one settle per period |
| the price period | `storage-charge.ts` `storageChargePeriodMs` | 10 UNIT per GiB **per period** |
| the read-credit window | `economy.ts` → `readCreditWindowMs(period, 10)` | one paid read of a file per reader per period ÷ 10 = 3 days |
| the receipt sweep | `economy.ts` `sweep` | a quiet receipt is dropped after one period |

What follows if that constant is shortened (shipping functions, the period
passed in; production constants untouched):

| period | read window | 1 GiB stored for 30 days | paid reads of one file in 30 days | self-dealing margin per GiB per 30 days |
|---|---|---|---|---|
| 30 d | 72 h | 10 UNIT | 10 | 0 |
| 7 d | 16.8 h | 43 UNIT | 42.9 | −0.9 UNIT (42 whole windows) |
| 1 d | 2.4 h | **300 UNIT** | **300** | 0 |

The *ratio* that makes self-dealing unprofitable survives (ten windows per
price period), so a one-day period is not unsound — it is a different
economy: 30× the price, 30× the mint per re-reader, and receipts swept after
one quiet day.

**Decoupled, the cadence is in neither side of the bound** (H-23c, MEASURED):
with the price period at 30 days and the read window at 3 days, the
self-dealing margin is identical at a settle spacing of 30 days, 7 days, 1 day
or 1 hour, and a faster cadence never mints more per byte settled — each settle
rounds down, so more settles can only mint less (by under one milli-UNIT each).
What mints is the receipts' total; how often it is written down is
bookkeeping.

So the first step toward any faster cadence is three named numbers instead of
one: **price period** (30 d), **read-credit window** (price period ÷ 10, a
security parameter), **settle spacing** (the cadence). The spacing rule can be
checked on the provider's own chain — "at least S after my previous settle" —
which compares one signer's own timestamps (T1/T3-safe).

---

## 3. What one settle costs

**Size (H-23a, MEASURED — real signed blocks the shipping `ProviderLedger`
accepted, shipping binary codec):**

| receipts | block (binary) | relay archive record | device row | gossip message |
|---|---|---|---|---|
| 3 | 680 B | 692 | 867 | 681 |
| 8 | 1,400 B | 1,412 | 1,587 | 1,401 |
| 16 | 2,552 B | 2,564 | 2,739 | 2,553 |
| 64 | 9,465 B | 9,477 | 9,652 | 9,466 |
| 128 | 18,682 B | 18,694 | 18,869 | 18,683 |
| 256 | 37,114 B | 37,126 | 37,301 | 37,115 |

**248 B + 144.0 B per receipt** (worst miss of the fit 0.01 %). For scale: a
send is 258 B, a checkpoint 586 B.

**Validation (MEASURED, this machine):** one P-256 signature check per receipt,
≈ 2.8 ms. `ProviderLedger.validate`: 8 ms for 3 receipts, 179 ms for 64,
**716 ms for a full block of 256**. On a single-board computer at an ASSUMED
tenth of this speed a full block is ~7 seconds. Every node that holds the
provider's chain pays this once per settle; a light verifier does not re-check
receipts.

**Connections and protocols.** A settle is one block: one gossip message on
the provider's shard topic and one relay archive record, over the connections
a node already has (WebSocket/WebRTC to relays and peers). No new connection
type, protocol or message is needed for any cadence. Bandwidth is not the
constraint: a busy server settling daily publishes 12.9 MB a year of settles —
77 MB at an ASSUMED gossip fan-out of 6 — while serving 8,237 GiB.

**Literal per-read streaming is not expressible on chain.** A settle needs
three readers' receipts and 64 MiB of credit, so its floor is 680 B for
0.0625 UNIT — 10.9 KB of chain per UNIT — and a rule that paid one reader's
read at a time would remove the three-reader floor that stands between one
colluding reader and the mint (S4).

---

## 4. One provider, one year, by cadence (H-23e, H-23f, H-23h)

**ASSUMED profiles.** Disk offered per class from `HOLDER_MIX` (phone 16 GiB,
laptop 200, desktop 2,000, server 25,000), 91.5 % used; reads of 0.360 GiB per
GiB held per year (DERIVED from `SUPPLY_MIX`: 126 GiB read per human per year
over ten copies); a reader takes 32 MiB from a provider on a day it uses it and
returns one day in ten. The server is also run with 1 GiB readers (few, large)
as a sensitivity row. Seeded, deterministic, daily steps; receipts are
cumulative, the pending cap and "most credit first" selection are the shipping
ones. Readers that never return, and the sweep, are **not** modelled.

"paid" = credit settled ÷ credit earned within the year. "wait" = mean days
from a read to the settle that pays it.

| provider (readers) | earns / yr | cadence | settles | receipts | chain / yr | B per UNIT | paid | wait |
|---|---|---|---|---|---|---|---|---|
| **phone** (5) | 6.9 UNIT | today: one per 30 d | 13 | 63 | 12.0 KB | 1,792 | 100 % | 14.1 d |
| | | ≥ 7 d apart | 46 | 162 | 33.9 KB | 5,094 | 100 % | 2.9 d |
| | | ≥ 1 d apart | 55 | 176 | 38.1 KB | 5,721 | 100 % | 1.7 d |
| | | ≥ 7 d, receipts ≥ ¼ UNIT | 6 | 18 | 4.0 KB | 661 | 90 % | 41.7 d |
| **laptop** (58) | 66 UNIT | today | 13 | 683 | 99.2 KB | 1,550 | 99 % | 14.2 d |
| | | ≥ 7 d apart | 53 | 1,565 | 233 KB | 3,613 | 100 % | 3.0 d |
| | | ≥ 1 d apart | 316 | 2,122 | 375 KB | 5,828 | 100 % | < 1 d |
| | | ≥ 7 d, receipts ≥ ¼ UNIT | 48 | 206 | 40.6 KB | 705 | 89 % | 36.8 d |
| **desktop** (577) | 661 UNIT | today | 13 | 3,256 | 461 KB | 744 | 96 % | 25.3 d |
| | | ≥ 7 d apart | 53 | 13,375 | 1.8 MB | 2,935 | 100 % | 3.2 d |
| | | ≥ 1 d apart | 365 | 21,095 | 3.0 MB | 4,734 | 100 % | < 1 d |
| | | 30 d, or a full block | 69 | 16,188 | 2.2 MB | 3,576 | 99 % | 2.4 d |
| | | ≥ 7 d or full, receipts ≥ ¼ UNIT | 51 | 2,032 | 298 KB | 518 | 89 % | 35.0 d |
| **server** (7,214) | 8,237 UNIT | today | 13 | 3,328 | 471 KB | 183 | **32 %** | 97.5 d |
| | | ≥ 7 d apart | 53 | 13,568 | 1.9 MB | 312 | 77 % | 66.1 d |
| | | ≥ 1 d apart | 365 | 93,440 | 12.9 MB | 1,671 | 98 % | 5.4 d |
| | | 30 d, or a full block | 1,010 | 258,560 | 35.7 MB | 4,551 | 100 % | < 1 d |
| | | ≥ 7 d or full, receipts ≥ ¼ UNIT | 116 | 26,023 | 3.6 MB | 508 | 90 % | 34.4 d |
| server, 1 GiB readers (225) | 8,319 UNIT | today | 13 | 2,654 | 376 KB | 47 | 99 % | 14.7 d |
| | | ≥ 1 d apart | 365 | 8,203 | 1.2 MB | 153 | 100 % | < 1 d |

(The full 40-row table, with relay and device bytes, is the test's output.
"Fixed daily period" writes what "≥ 1 d apart" writes, to within a block. The
89–90 % rows are credit still ripening at the year's end, not credit lost.)

What it shows:

- **A phone is paced by the thresholds, not by the spacing (H-23e).** Three
  readers and 64 MiB take it about a week to gather, so "daily" gives 55
  settles a year, not 365, and under 40 KB of chain at any cadence. Faster
  cadence takes its wait from 14 days to 2–3.
- **Device storage is not the limit.** Own settles are 12 KB to 36 MB a year;
  ten years of them (the decided retention; settles are pruned with payments,
  DECISIONS 2026-12-21) is 0.1–360 MB, the top of that range on a server.
- **The receipt cap is (H-23f).** The busy server has 7,214 readers and 256
  receipt slots a month. In year one 32 % of its credit is settled; over five
  years 77 %, with a mean wait of **353 days** — cumulative receipts turn the
  backlog into a wait for readers who keep returning, and into a loss for
  those who do not. The same volume from 225 large readers settles 99 %. The
  desktop class is already at the edge (96 %, 25-day wait).
- **Letting a full block be written early fixes the cap and is the heaviest
  row**: every reader is carried as it appears — 258,560 receipts, 35.7 MB,
  4.5 KB of chain per UNIT.
- **Ripening is the lever (H-23h).** Carrying a receipt only once it holds
  ¼ UNIT brings every class to 500–700 B per UNIT and pays everyone, at the
  price of a 35–42 day wait for small readers' credit. That is lighter than
  today for the phone, laptop and desktop; the capped server is cheaper per
  UNIT today only because most of its credit is not written at all. Bytes per
  UNIT ≈ 144 B ÷ the UNIT a carried receipt holds.

---

## 5. The network at 10¹⁰ accounts

ASSUMED: 10¹⁰ accounts, half of them providing in the `HOLDER_MIX` proportions,
the profiles of §4. Against today's payments chain of **5.92 PB a year** (one
copy, binary; chain-retention human mix). "Cores busy" = receipt signature
checks at 2.8 ms each (this machine), for one validating copy of every settle.
"Per shard" = 1/4,096 of the network: what a client subscribed to one shard
receives and checks under the shipping shard subscription.

| cadence | settle blocks / yr | settle bytes / yr | vs payments chain | receipt checks / yr | cores busy, one full copy | per shard: bytes / yr | cores | paid |
|---|---|---|---|---|---|---|---|---|
| today: one per 30 d | 6.5 × 10¹⁰ | **421.5 TB** | +7 % | 3.1 × 10¹² | ~275 | 105 GB | 0.07 | 55 % |
| when earned, ≥ 7 d apart | 2.4 × 10¹¹ | 1.43 PB | +24 % | 1.1 × 10¹³ | ~950 | 365 GB | 0.23 | 85 % |
| when earned, ≥ 1 d apart | 8.3 × 10¹¹ | **3.17 PB** | **+54 %** | 2.3 × 10¹³ | ~2,070 | 813 GB | 0.50 | 99 % |
| fixed daily period | 8.3 × 10¹¹ | 3.17 PB | +54 % | 2.3 × 10¹³ | ~2,070 | 813 GB | 0.51 | 99 % |
| ≥ 1 d apart, settle ≥ 1 UNIT | 3.2 × 10¹¹ | 2.91 PB | +49 % | 2.2 × 10¹³ | ~1,970 | 746 GB | 0.48 | 99 % |
| one per 30 d, or a full block | 1.9 × 10¹¹ | 4.53 PB | +77 % | 3.5 × 10¹³ | ~3,100 | 1.1 TB | 0.76 | 100 % |
| ≥ 7 d apart, or a full block | 3.6 × 10¹¹ | 4.81 PB | +81 % | 3.7 × 10¹³ | ~3,270 | 1.2 TB | 0.80 | 100 % |
| ≥ 7 d or full, receipts ≥ ¼ UNIT | 1.2 × 10¹¹ | **546 TB** | **+9 %** | 4.0 × 10¹² | ~350 | 137 GB | 0.09 | 90 % |

- **Relay archive growth** is the settle bytes times the archive redundancy:
  at an ASSUMED 4 copies, 1.65 PB a year today, 5.7 PB weekly, 12.7 PB daily,
  2.1 PB with ripening — kept for the ten-year window.
- **The per-shard column is the one a phone feels.** The shipping client
  persists and validates every block of every shard it subscribes to
  (`sim/chain-retention.ts` → `shardSubscriptionBytesPerYear`): one shard's settles are 105 GB a year today and 813 GB
  daily, and checking them keeps half a core busy all year. That path is
  already `O(N / 4,096)` and already an open finding; a daily cadence makes it
  7.7× worse.
- The "paid 55 %" for today's rule is the receipt cap of §4 weighted by where
  the bytes are (the server class holds most of them under `HOLDER_MIX`). It
  depends entirely on the ASSUMED reader distribution.

---

## 6. What a settle drags behind it (H-23g)

**G2 packets.** A recipient verifying one send is served every block since the
sender's last checkpoint. Each settle since then rides along (MEASURED,
shipping `buildPacketFromChain`):

| settles since the checkpoint | receipts each | packet (binary blocks) | packet (canonical JSON) |
|---|---|---|---|
| 1 | 3 | 2.5 KB | 7.0 KB |
| 1 | 16 | 4.3 KB | 12.1 KB |
| 12 | 16 | 31.7 KB | 89.3 KB |
| 30 | 16 | 76.6 KB | 215 KB |
| 30 | 64 | 279 KB | 783 KB |
| 4 | 256 | 147 KB | 412 KB |

**Fresh mint is not light-spendable.** In every row, a send of credit the
anchor vouched for passes the light rule and a send touching the settle's mint
does not — "needs a checkpoint" (MEASURED on `lightBackingError`). An honest
client therefore writes a checkpoint (586 B, cosigned by k = 2 of the baked
relays after they replay the chain since the anchor) before it spends what it
just earned.

So **read → mint** shortens with the cadence; **read → spend** is read → mint
→ checkpoint, and the checkpoint is the expensive, least decentralised step.
If every provider spent each day's earnings the day it settled them, the
cosigners would see 5 × 10⁹ × 365 ≈ **58,000 cosign requests a second** at
10¹⁰ (DERIVED upper bound), against ~1,900 a second monthly. Checkpoint
cosigning is the piece already marked as not scaling past the testnet.

Settles also count toward the 256-block soft limit that triggers a checkpoint:
a daily settler adds about 1.4 checkpoints a year from length alone — 0.8 KB,
negligible.

---

## 7. Hypotheses — where each stands

| | hypothesis | result |
|---|---|---|
| H-23a | a settle is linear in its receipts | holds: 248 + 144 r, miss ≤ 0.01 % |
| H-23b | live earnings = what the settle mints, for no chain bytes | holds: 1,464 = 1,464 milli-UNIT, +1 refused; 0 below three readers |
| H-23c | cadence carries no soundness | holds: no cadence mints more per settled byte |
| H-23d | shortening the period constant is a price change | holds: 30× price, 30× paid re-reads at 1 day |
| H-23e | a phone is paced by thresholds, not spacing | holds: 55 vs 46 settles a year |
| H-23f | the receipt cap binds a popular provider | holds: 32 % paid (ASSUMED readers); 99 % with few large readers |
| H-23g | a fresh mint needs a checkpoint to be light-spendable | holds in every row |
| H-23h | chain weight follows receipts carried | holds to 0.1 %; a full-block rule is the heaviest, ripening the lightest |

One prediction made while writing the sim was **wrong** and is kept as a
finding: "allowing a full block early is lighter than settling daily". It is
heavier (4.53 PB against 3.17 PB), because it carries every reader as it
arrives.

---

## 8. Recommendation

Nothing here is decided. In order of cost:

1. **Show earnings live in the app** — receipts in hand, through the
   validator's functions; and for holding pay (D22), `rate × bytes × time`.
   No chain bytes, no new message, no consensus change. This is the streaming
   a user sees.
2. **Split the one constant into three** (price period, read-credit window,
   settle spacing) with today's values. It changes no behaviour and makes
   every later cadence change safe to make.
3. **Do not move to a daily settle.** +54 % of chain and 7.5× the validation
   for a wait that the live display already hides, and with read → spend still
   gated by a checkpoint.
4. **Treat the 256-receipt cap as the real problem** and measure it before
   choosing a fix: how many distinct paying readers a real provider has in a
   month is the one number that decides between "today's rule is fine" (99 %)
   and "it loses two thirds" (32 %). The testnet can measure it once reads are
   real (D10 is built).
5. **If a shorter real wait is wanted, "≥ 7 days after my previous settle"**
   (+24 %, wait ≈ 3 days) is the fastest row that stays a modest fraction of
   the chain. If chain weight matters more than the wait, carry receipts only
   once they hold ¼ UNIT (+9 %, everyone paid, small credit waits 5–6 weeks).
   These pull in opposite directions; the choice is Lucian's.

Any change to the settle rule is consensus-visible (R0): it ships with a wipe.

---

## 9. What we do not know

| unknown | why it could not be measured | what it changes |
|---|---|---|
| How many distinct paying readers a provider has per month, and how much each reads | no real reads on the testnet yet; ASSUMED 32 MiB per reader-day, return 1 day in 10 | whether the receipt cap binds at all (§4), every "paid" column, bytes per UNIT |
| How many readers never return | not modelled | credit lost rather than delayed under the cap and under ripening |
| Reads per human, disk per class | `SUPPLY_MIX`, `HOLDER_MIX` ASSUMED | every per-year and 10¹⁰ figure |
| P-256 speed on a phone or SBC | measured on one desktop; ÷10 ASSUMED | the cores column, the 7-second full block |
| Gossip fan-out and relay-side cost per block | not measured here (fan-out 6 ASSUMED) | upload per provider |
| How often providers spend what they earn | a behaviour | checkpoint and cosigner load (§6) |
| Whether future-dated timestamps let a provider write settles faster than any spacing rule | nothing at consensus knows "now" (S37); the same exposure exists under today's period rule; mint is unaffected (baselines), chain weight is | the worst-case blocks per provider |
| The receipt sweep under a faster cadence | app-layer rule, not simulated | small readers' credit |

---

## 10. Decisions for Lucian

1. **Show live earnings in the app?** Free, no chain change. (Recommended:
   yes.)
2. **How often should earnings land on chain?**
   (a) monthly, as today — lightest; the display shows them live anyway;
   (b) weekly, when enough is earned — about a quarter more chain, a wait of
   about 3 days;
   (c) daily — about half more chain and seven times the checking, a wait of
   1–2 days. (Recommended: (a) now, (b) if a real wait turns out to matter.)
3. **A popular provider can be paid for only 256 readers a month.** Fix it
   now, or measure real reader counts on the testnet first? (Recommended:
   measure first — the fix that pays everyone immediately is also the heaviest
   option in the table.)
4. **Smallest credit worth writing down**: keep 64 MiB (0.06 UNIT) per settle,
   or wait until a reader's receipt holds ¼ UNIT? The second cuts chain weight
   per UNIT several-fold for phones, laptops and desktops (5–8× against a
   weekly settle) and makes small earnings wait 5–6 weeks.
5. **May the constant be split into three** (price period, read window, settle
   spacing) at today's values, as groundwork? It changes nothing a user sees.
