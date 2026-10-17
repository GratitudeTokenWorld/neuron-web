# Proposals awaiting Lucian's decision (2026-09-26)

Eight questions from 2026-09-23 (Q1–Q8), researched as Lucian asked: with the
scientific method and the principles in [PRINCIPLES.md](PRINCIPLES.md), and so
that **no option contradicts another**. Nothing here is decided. When Lucian
decides, the decision goes into [DECISIONS.md](DECISIONS.md) and this file keeps
only what is still open.

**How this was done.** Four research streams, each owning linked questions so the
answers could not pull against each other. Each wrote a reproducible model under
`src/engine/sim/`, driving the **shipping** functions rather than copies of them,
with a test file that can fail. The full reports, with every input labelled
MEASURED, ASSUMED or DERIVED, and the sensitivity of each conclusion, are in
[research/2026-09-26/](research/2026-09-26/).

| stream | questions | sim (tests) | report |
|---|---|---|---|
| A: the storage burn | Q1, Q2, Q7 | `sim/storage-burn.ts` (29) | [A-storage-burn.md](research/2026-09-26/A-storage-burn.md) |
| B: mint integrity | Q4, Q5 | `sim/mint-integrity.ts` (21) | [B-mint-integrity.md](research/2026-09-26/B-mint-integrity.md) |
| C: liveness evidence and timestamps | Q3, Q8 | `sim/liveness-evidence.ts` (25) | [C-liveness-timestamps.md](research/2026-09-26/C-liveness-timestamps.md) |
| D: presence and topology | Q6 | `sim/presence-scope.ts` (19) | [D-presence-topology.md](research/2026-09-26/D-presence-topology.md) |

Every number below is from those sims unless marked otherwise. **A projection is
never a measurement here.** Where a number rests on an assumption, the
assumption is named.

---

## Part 1. Security holes found on the way

The research found holes more serious than the questions it was asked. Under the
security gate (PRINCIPLES.md → 4) they come first.

### Fixed on 2026-09-26: fail-closed, and consistent with every option below

| hole | effect before the fix | fix |
|---|---|---|
| **Replace request never checked ownership** | Any keypair could erase any file from **every** node holding it, with one gossip message | Replace and delete now act only for the uploader this node can prove (`provableOwnerOf`: its own tracked CIDs, or the uploader recorded when caching). Unknown owner → refuse |
| **Delete skipped the check without metadata** | Same, for the uploader's staging copy and reader caches | same. Delete's bookkeeping (stop tracking, file index, repair signals, beacon re-broadcast) still ran on a stranger's request until 2026-10-17, when it was gated on the same proof (`711112e`) |
| **Relay announcements could set a relay's signing key and face-verify URL** | An unsigned gossip message naming a real relay's address redirected enrolment, **and the raw face descriptor**, to the attacker | Receivers ignore keys and URLs from gossip (senders still include the fields, `libp2p-network.ts` ~907/918); keys and URLs come only from the relay's own `/relay-info`. **Residual, not fixed:** a self-announced attacker relay (its own address) is still accepted from unsigned gossip, its own `/relay-info` supplies a `signingPub`, and it can be drawn as an attester candidate (`pickRandomRelays` filters only on `signingPub`). Baked/operator-only attesters (research D) are not implemented — ties to D0 |
| **File withdrawals compared timestamps across signers** | Anyone's future-dated tombstone made every holder delete another person's file, permanently. The relay archive had the same flaw, keyed on the CID alone | Per (CID, uploader) everywhere: engine fold, holder sweep, relay archive. Holders delete only on the provable owner's withdrawal. Relay admission refuses records more than 5 min in the future. Serving (`selectFileRecords` / `countLiveFiles`, so `/files`) still folded per CID across signers; completed per uploader 2026-10-17 (`711112e`) |
| **Cross-shard providers never got an address** (regression from the 2026-09-22 heartbeat deletion) | Uploaders could not prove custody against holders on other shards, so **never released their own copy**. Reproduced live: T9 step 3 timed out on "Released own copy" (`0/2 claimed holders could actually serve it`) | A holder's address from its own signed receipt is kept per tracked CID and recorded before a release can fire; presence also applies to discovered providers and is re-applied after each discovery refresh. **T9 steps 3+4 pass again** |
| **Four `sweep()`s had no production caller** | Presence, liveness, receipt ledgers and reader books grew for as long as a tab stayed open (breaks the scale invariant) | Wired into the storage manager's existing 30-min refresh |
| Relay per-IP limits trusted `X-Forwarded-For` from anyone (2026-09-23) | Unlimited rate-limit buckets, including the per-IP attestation cap | Honoured only from loopback or `TRUSTED_PROXIES` |
| `REQUIRED_ATTESTERS` / `LOCAL_ONLY` honoured in a build (fixed 2026-10-17, `711112e`) | Either env var lowered a built bundle's attester quorum to 1 — the `STORAGE_TIMING` shape again | `requiredAttesters()` in `vite.config.ts`: a build never requires fewer than 2; only the dev server may go lower |

### Not fixed: they need decisions (Part 4, decisions D0 and D1)

- **The identity layer does not enforce one-human-one-account at consensus.**
  Verified in code: `EngineLedger.addBlock` does not re-check an `open` block's
  attestation quorum, and no `trustedAttesters` set is configured, so any key's
  attestation counts. Anyone can self-open an account and take the **1,000,000
  UNIT signup grant**. Consensus weight is personhood, so this reaches consensus,
  not just the economy. Stream B also found that an attestation does not bind the
  account key in a way a validator can check, so a real person's attestation can
  be copied onto another key.
- **The settle validator bounds nothing** (stream B, measured). The shipping
  `ProviderLedger.validate` accepted 20 forged settle blocks at one timestamp,
  minting **12.6M UNIT**. The provider was not registered, the "readers" were three
  keys generated on the spot, and no byte moved. One block claiming
  `bytesTotal = 1e300` minted 5.6×10²⁹¹ milli-UNIT. Causes:
  - readers need not be accounts;
  - counters are unbounded;
  - `periodIndex` is not tied to time;
  - registration is not required.
- **Username resolution** picks the newest self-reported `createdAt` across
  *different* accounts (stream C, read from code, not yet attacked). Any relay
  serving a later-dated record could redirect a name. It needs a black-hat check.
- **Delete requests can be replayed** after identical bytes are re-uploaded
  (stream C). Low severity now that ownership is checked.
- **A self-announced attacker relay can be an attester candidate** (residual of
  the relay-announcement fix above). Gossip no longer sets a *real* relay's key,
  but a relay announcing its *own* address is accepted, and its own
  `/relay-info` makes it eligible. Baked/operator-only attesters would close it;
  part of D0.

---

## Part 2. The design, as one mechanism

The eight answers fit together as one design. Each part rests on the ones above it.

```
D0  Identity at consensus    open-block quorum checked in addBlock, a trusted-attester
                             policy, attestation bound to the account key and carrying
                             an issue time
T   Time                     T1 monotone per chain (consensus)
                             T2 at most 5 min in the future, at first sight (admission)
                             T3 timestamps order only ONE signer's own records
                             T4 grace = min(claimed, first seen)
                             T5 open.timestamp >= attested issue time (the floor B needs)
R0  Settle validator         registered provider, safe-integer counters,
                             periodIndex = period of the block's own timestamp
─────────────────────────────────────────────────────────────────────────────────
Q1/Q2/Q7 Burn (A)            storage is ACCOUNT STATE: a storage-commit block declares
                             it, every later block pays for elapsed time, capped at the
                             balance, never debt; custody follows coverage
Q4/Q5    Mint (B)            each human's read credit is capped at B per period and
                             written on the READER's own chain; settle mints only
Q3       Liveness (C)        only the owner's own observations count; receipts are
                             nominations; release after 5 proven assigned domains
Q6       Topology (D)        ask (relays serve signed presence), carry (point to point),
                             tell only the parties; dead topics deleted
```

### Consistency check: every place two streams touch

| shared surface | A | B | C | D | reconciled |
|---|---|---|---|---|---|
| `storage-settle` content | drops `storedBytes`/`publishRoot`; mint only | replaces `receipts` with `credits[]`; mint unchanged | `periodIndex` bound to timestamp | untouched | Settle carries B's `credits[]` and the bound `periodIndex`, and **only mints**. The burn moves to A's per-block `storageCharge`. Compatible, because B assumed the burn was A's. |
| timestamps | needs T1 only; future-dating only overcharges the author | needs T1, T2 **and T5** | gives T1–T4 | beacon skew 60 s, never on-chain | **Gap closed by adding T5**: without a floor, a fresh account backdates its `open` to 1970 and claims ~691 periods of credit at once (B, measured). T5 needs the attestation to carry an issue time, so it belongs to D0. |
| identity | free tier per human; sub-accounts get 0 unless delegated | budget per human on the root chain | none needed | attesters from the baked or operator set | All need D0. Sub-account opens mint no grant (A and B agree). |
| receipts | not read | `ReadReceipt` → `credits[]` (money) | `StorageReceipt` → nominations only (liveness) | both go point-to-point | The two receipt kinds stay separate: money never reads liveness, and liveness never reads money. |
| cache request | carries {commit, leaf, Merkle-sum proof} | — | assigned targets define the holders that count | point-to-point, signed payload covers targets | One message, `cache-v2`: signed {cid, uploader, ts, targets, redundancyTarget, additionalCids} plus A's proof. |
| presence | `storedBytes` display only | not used | never evidence | relays serve it; it rides receipts | Agreed by all four. |
| custody | holders admit only proven files; full target while covered | out of the mint path | owner's own probes only | `/holders` lists only owner-assigned holders | Same notion of "assigned" in C and D. A decides *how many* copies; C decides *which count*. |

No option in the recommended set contradicts another. Alternatives that
**would** conflict are marked in Part 3.

---

## Part 3. The questions

### Q1. The burn is not checked at consensus (A)

**Problem.** A settle block says "I store X bytes", and validators have nothing
to compare X with. There is a deeper layer: even a perfectly checked total is a
total the uploader chose. An uploader can leave a file out of its own record and
still hand it to providers.

**Finding (H-A3).** No placement of the number is honest unless **custody depends
on it**. Under-declaring must mean your files are not held.

| option | verdict |
|---|---|
| (a) validators fetch the record | Fails the gate: a network fetch in `validate()`, a truncated chain on a miss, and omission is still possible |
| (b) record inline in the block | ~77 B per file (measured). 770 KB at 10k files, 15× over a block's budget. Omission still possible |
| (c) a block per file | Chain grows per file; omission still possible |
| **(c′) Merkle-sum commitment + custody gated by an inclusion proof** | **Recommended.** Tested: under-declaring by 1 byte breaks every proof, and a forged tree cannot hide 40 GB under 1 GB. Proofs are ~410 B at 1k files and ~700 B at 100k |

**Unknown:** the cost of refreshing proofs when an owner re-commits often (not
measured; it may need an append-friendly tree).

### Q2. Who pays the burn (A). The problem, in detail

The rule says: storing 1 GB beyond your free gigabyte costs 10 UNIT a month. The
code charges it in **one place only**: the monthly settlement a *provider* writes
to collect its earnings, subtracted from what it is about to be paid. So:

1. **Not a provider → never charged.** Nothing else charges for storage.
2. **Earnings below the charge → block refused.** The charge is not deferred; that month was free.
3. **Settle rarely → pay rarely.** One month's charge per settlement, while earnings accumulate in full.
4. **Declare `storedBytes: 0`** (Q1) and every validator accepts it.

Ten years, measured on the shipping code:

| person | stores | serves/month | should pay | **pays** |
|---|---|---|---|---|
| Alice, not a provider | 50 GB | 0 | 58,800 UNIT | **0** |
| Bob | 20 GB | 1,000 GB | 22,800 | 22,800 (the only case that works) |
| Bob, settling yearly | 20 GB | 1,000 GB | 22,800 | **1,900** |
| Carol | 50 GB | 5 GB | 58,800 | **490** (119 of 120 months refused) |
| Bob, declaring 0 | 20 GB | 1,000 GB | 22,800 | **0** |

**Is the burn binding at all?** At the enforced 1M UNIT grant, 100 GB is
covered for **83 years** and 1 TB for 8. Even with every hole closed, the burn
binds nobody below about 1 TB. That makes the grant the real storage allowance,
which is a policy question for Lucian (decision D5).

**Recommendation:** storage becomes account state, paid on every write (Part 2).
A non-provider pays; a skipped month is still charged, because the charge counts
*time*, not blocks; and no block is ever written just because time passed.

### Q7. What a negative settlement means for users (A)

Dana has 1,000 UNIT and stores 21 GB, which costs 200 UNIT a month.

| month | (i) today | (ii) debt | (iii) cap, drop the rest | (iv) cap + monthly charge block | **(v) lazy accrual** |
|---|---|---|---|---|---|
| 1 | 1,000 / 21 GB kept | 800 | 800 | 800 | 800 |
| 5 | 1,000 / 21 GB | 0, **cannot send** | 0 | 0 | 0, **her first 1 GB kept at 10 copies** |
| 12 | 1,000 / 21 GB | **−1,400 and falling** | 0 / **21 GB free forever** | 0 / 1 GB | 0 / 1 GB |

- **(i) Today.** She never sees a charge.
- **(ii) Debt.** A number that grows with time alone (P3). With one account per human she cannot walk away from it, so a person who stored photos and then became poor is **locked out of sending for good** (P1). Rejected.
- **(iii) Cap and drop.** Spend your grant to zero, then store without limit for free. Rejected.
- **(iv) Monthly charge block.** Right semantics, but 12 blocks per account per year driven by the clock: the heartbeat mistake again. Rejected.
- **(v) Lazy accrual. Recommended.** Same result as (iv) to the milli-UNIT, with zero blocks written for time passing.

What each user sees under (v):
- **Evan, a year offline with 30 GB.** Nothing happens while he is away. His first block on return carries the year's charge, 3,480 UNIT (0.35% of the grant). His files stayed covered throughout.
- **Faye, 500 GB, never serves.** Covered by the grant for 16.7 years, then falls back to her free gigabyte.
- **Gus, a phone with 0.9 GB.** Never charged.
- **Dana after running out.** She keeps sending, receiving, reading and publishing inside her free gigabyte. Her other files are not deleted: holders keep them as uncounted spares (the 2026-09-21 rule) until disk pressure evicts them. If she tops up soon, repair usually finds copies to rebuild from.
- **Nobody is ever locked out.** The UI shows "storage paid until ⟨date⟩".

### Q3. Whose receipts count as evidence a provider is holding (C)

**Problem.** Mallory runs ten fake providers that hold nothing. Whenever a real
holder of Alice's photo drops out, she gossips a signed receipt, "m3 served it",
and Alice's node believes it. Alice's repair loop therefore always sees 10 live
holders and never places a real copy. The real ones leave one by one, and the
photo is gone. Her Storage tab said "10 live holders" the whole time.

**Measured** (40 objects, 90 days, the shipping repair loop): **repair placed zero
real copies**, and 13, 34 and 40 of 40 objects were lost at 0.1, 0.2 and 0.5% hourly
departure. Detection never happened. Counting only the owner's own observations
lost **0**, the same as the no-attack control.

| option | verdict |
|---|---|
| **A. only the owner's own probes, reads and custody proofs count; every receipt is a nomination that triggers a probe** | **Recommended.** A new provider still joins by serving once (P1). Removes a global topic |
| B. k distinct observers | Rejected. Keys are free, so it measured exactly as weak as today |
| C. observers with proven identity | Not needed, since only the owner acts on liveness, and it adds P1 friction for IoT readers |
| D. weight by observer diversity | Rejected. Mallory controls what the metric sees |

**Handoff, on top of A:**
- Count only holders the owner assigned.
- Release the publisher's copy only after **5 proven assigned failure domains** (`RELEASE_AT`), not 2.
- Measured loss per publish falls from 4–100% (on unmeasured latencies) to 0.14% when the attacker holds 10% of selection slots, but it is still 15% at 30%.
- **Cost:** a phone keeps its staging copy longer (decision D6).

### Q4. Wash reading: the mute is falsified, not merely unverified (B)

**Problem.** A provider and colluding readers fabricate reads so that the provider mints.

Even with every code gap closed and the readers real humans, **a receipt is a
signature over numbers**. It names no content and costs no bandwidth. Colluders
sign any total they like. Findings (each a falsified hypothesis in the sim):

- Wiring `distinctHumans` prices **entry** (3 humans), not volume. Yield stays unbounded.
- A held-bytes ceiling plus custody bounds the mint by disk: one human with 1 TB mints **~205×** an honest home server.
- A **per-human read-credit budget `B`, written on the reader's own chain**, bounds the ring at humans × B. This is decision #38 as worded ("the reader updates a chain object the provider can never alter"). A reader who allocates the same budget twice has forked its own chain, and is caught like a double-spend.
- **Bounded, not muted.** The old mute criterion needs B ≤ 842 MB per period, 356× below Lucian's heavy reader. A full mute needs readers or publishers to pay for what they cause, which **reopens #34–35**. A supply cap **reopens #34 and #36**, and is not recommended (P6).

| B per human per month | colluder yield per human | share of a 300 GB heavy month paid | dilution from 1% colluders |
|---|---|---|---|
| 842 MB | 0.8 UNIT | 0.3% | ~0.9% |
| **30 GB** (stream B's suggestion) | 30 UNIT | 10% | 3% |
| 300 GB | 300 UNIT | 100% | 30% |

**Unknown:** the real distribution of reading per human, which sets B. To find
out, log credited bytes per reader for one period on the testnet.

### Q5. Credit window and custody sampling are not enforced at consensus (B)

What that means in practice:
- **(a) The taper is applied only by the reader's own client.** Hana watching one clip 100 times credits about 20 MB; a colluder signs 1 GB, 50× more. `validate()` cannot tell them apart, because a receipt names no file. Enforcing the taper in consensus costs ~700 KB per reader per block and colluders can still invent CIDs. Rejected.
- **(b) Settlement never consults custody.** A provider can be paid while holding nothing. Proofs in the block are ~370 MB with today's 8 MB chunks, or ~290 KB after a content-format change plus a randomness beacon, and even then they bound the mint only by disk. Rejected for the mint.

**Recommendation:** under B's budget both stop mattering for money.
- The taper becomes how an honest reader *spends* its B; a colluder who skips it gains nothing beyond B.
- Custody leaves the mint path and stays a durability and selection question (Q3).
- The 3-reader floor loses its security role, so it drops to 1, which settles D4 in Principle 1's favour.

An honest newcomer's first payable settlement moves from ~6–17 days on average to
~32–46 days. No case goes unpaid within 120 days.

### Q6. Presence and the other global topics (D)

**Problem.** Every provider's beacon goes to every client, and so do eight other
global topics. **Projected** from measured message sizes and cadences, labelled as
a projection:

| users | received per day, per phone |
|---|---|
| 10³ | 2.2 GB |
| 10⁵ | 310 GB |
| 10⁶ | 11 TB |

The 1 GB/day phone budget is exceeded at about 1,000 users (at most 10⁴ under
every input swept). That is a P1 failure, not only a scale problem. Every delete
makes every provider re-broadcast its beacon, which is an N² path. Presence
itself ranks 4th. The largest costs are `peer-addrs` (every client every 15 s)
and the shard topic re-publishing every held block every 20 s.

**Recommendation: "ask, carry, tell only the parties".**
- Relays hold each provider's signed beacon and serve it in `/providers` and `GET /presence`. A relay can withhold a beacon but not forge one; clients ask ≥2 relays.
- Beacons also ride the cache receipt, point to point.
- `GET /holders?cid=` gives readers a route. Only owner-assigned holders are listed.
- Cache requests, receipts, deletes and replaces go point to point.
- Dead or wasteful topics are deleted: `peer-addrs`, `generation`'s 20 s publish, `votes`, `blocks/0..3`, `lockouts`, `snapshots` (deleted 2026-10-17).
- The shard publish becomes incremental.
- The DHT is the named long-term replacement.

**Projected result:** everything except the shard topic stays flat at ~0.8 MB/day
per client from 10⁵ to 10¹⁰ users. **The shard topic is not solved**: ~17 GB/day
at 10¹⁰ even when incremental. Flagged for Phase 4.

Not consensus-visible, so no wipe is needed. The migration order is in D's report.

### Q8. How far block timestamps can be trusted (C)

**Problem.** Timestamps are whatever the author typed, and nothing bounds them.
Found:
- A provider's registration dated a year ahead is treated as live for a year by strangers.
- Twenty future-dated registrations take **all 20 slots** of a relay's discovery page, an eclipse.
- The file-withdrawal hijack (fixed today; Part 1).

**One rule** (T1–T4 from C, T5 from the consistency check):
1. **T1 (consensus):** `timestamp ≥ parent.timestamp`. Honest authors write `max(now, head)`.
2. **T2 (admission, never inside `validate()`):** a record more than 5 minutes in the future is *deferred*, not rejected. Because the check is one-sided, a block admitted once stays admissible at every reload.
3. **T3 (usage):** a timestamp orders only its own signer's records. It never ranks or grants anything across signers.
4. **T4:** a stranger's joining grace starts at `min(claimed, first seen)`. Discovery pages are ranked by an asker-salted hash: measured, the attacker's share falls from 100% to its population share.
5. **T5:** an `open` block's timestamp is at or after its attested issue time. Needs D0.

**Clock drift:** one host was MEASURED at +10 ms. The population figure is
ASSUMED: ~1% of honest devices would be deferred at 5 min (single-board computers
without a battery clock are the P1 case). To measure it, relays log
`received − timestamp` by device class for a week.

---

## Part 4. What Lucian decides

| # | decision | recommendation | alternatives |
|---|---|---|---|
| **D0** | Identity at consensus: who is a trusted attester? | Attester keys of the baked and operator-listed relays, as a *progressive centralisation* (written down, structurally bounded, named replacement: attester federation / the global commitment registry, ARCHITECTURE.md §10) | Keep accepting any attester (fails the gate); an on-chain attester set (needs the unbuilt operator vote). **Needs its own research stream** on nullifier visibility and privacy before the design is final |
| **D1** | Apply R0 (settle validator bounds) and T1/T2 now | Yes. They reopen no decision and every stream relies on them. Consensus-visible → wipe | — |
| **D2** | Storage burn design (Q1/Q2/Q7) | Storage as account state + lazy accrual + custody follows coverage | a per-period charge block (clock-driven); debt (locks people out) |
| **D3** | Mint defence (Q4/Q5) | Per-human read-credit budget on the reader's chain; floor → 1 | reader- or publisher-funded mint (full mute, **reopens #34–35**); supply cap (**reopens #34/#36**) |
| **D4** | The value of B | 30 GB/month to start, re-set from measured reading | 842 MB (the old mute; heavy readers barely paid); 300 GB (30% dilution at 1% colluders) |
| **D5** | Is the signup grant 1,000,000 UNIT (what the ledger enforces, and decision #34) or 1,000 (`block.ts MINT_AMOUNT`, from which `STAKE_CAP` derives)? And should the grant be the storage allowance it effectively is (100 GB for 83 years)? | Align the code on 1M. Decide separately whether the burn should bind sooner | — |
| **D6** | `RELEASE_AT` = 5 proven assigned domains before the publisher deletes its copy | Yes. Phones hold staging a little longer | keep 2 (measured 4–100% loss per publish under attack) |
| **D7** | Liveness evidence (Q3) | Own observations only; receipts become nominations | — |
| **D8** | Topology (Q6) | "Ask, carry, tell only the parties", in D's migration order | shard-scoped beacons (2.5 GB/day per client at 10¹⁰) |
| **D9** | Timestamp rule (Q8) | T1–T5 as above, `MAX_FUTURE_SKEW_MS` = 5 min | 60 s (≈3% of honest devices deferred, ASSUMED) |

## Part 5. What we do not know yet

| unknown | what it decides | how to find out |
|---|---|---|
| Reading per human per month | B, and the real dilution | log credited bytes per reader on the testnet for one period |
| Distinct readers per provider per period | settle block size under B | same logs |
| Clock drift across real devices | the 5 min skew | relays log `received − timestamp` by device class for a week |
| Handoff latencies | the real (not swept) loss per publish | time cache receipts during T9 |
| Proof refresh cost for frequent re-commits | whether A needs an append-friendly tree | a sim of commit rate × holders × proof size |
| Honest departure rate | how fast an unrepaired object is lost | churn telemetry |
| Shard-topic subscription at 10¹⁰ | Phase 4 | open design problem |
| Whether any browser-to-browser libp2p link exists in dev | whether `peer-addrs` can simply go | D's measurement M1 |

## Part 6. Suggested order once decided

1. **D1 now:** R0 + T1/T2. Wipe.
2. **D0:** identity at consensus, after its own research stream. Wipe.
3. **D7 + D6:** liveness and handoff. Client-only, no wipe.
4. **D8:** topology, in D's migration order. Client and relay, no wipe; restart all nodes per step.
5. **D2 + D3 (+ D4, D5):** the economy. Consensus-visible, after D0, because both rest on identity. Wipe.

## Part 7. Surfaced since (2026-10-17)

Found while auditing the docs and code; not researched like Q1–Q8.

| # | decision | recommendation |
|---|---|---|
| **D10** | **Connect app reads to the read economy.** The UI reads through `node.store.retrieveAuto` / `retrieveStream`; `StorageManager.retrieve` — credit, read receipt, demand signal, repair on a failed read — has no app caller in the repo's history. Pay-for-reads (DECISIONS #18/#29) and demand-driven replication are built but not connected. | Wire it after D1 (and D3): connecting it starts real minting while the settle validator bounds nothing (S9). |
| **D11** | **Calibration needs shared probe results.** Every sample carries the local key, so `distinctProbers` is always 1 < `MIN_DISTINCT_PROBERS` (3) and mandatory calibration credits every provider the smallest rung. | Decide whether probers publish signed results (and to whom), or whether one local prober is enough for selection. |
| **D12** | **Close-eyes vs eyes flickering on alternate frames.** Since `9ccd1ae` a blink no longer passes close-eyes, but eyes alternating closed/open on every other frame still do (a 2-open-frame debounce absorbs one noisy frame mid-hold). It needs live eyes, not a photo. | Keep the debounce: resetting the hold on any single open frame would restart ~4–7% of genuine holds at measured noise (earSd 0.009). Revisit with real `[face] eyes … closure=` traces. |
