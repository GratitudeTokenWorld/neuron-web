# Stream A — the storage burn (Q1, Q2, Q7)

> **Status, 2026-12-15** (the report below is unchanged; check the code first).
> Nothing in it has been built or decided (PROPOSALS D2, D5): the burn is still
> charged only inside a provider's settle block, `storedBytes` is still taken
> as given, and the two grant constants still disagree. File references moved
> in the 2026-10-17 splits: `MINT` is now `src/ledger/engine/types.ts` (not
> engine-ledger.ts:76), the genesis rule is `ledger/engine/block-rules.ts`
> `checkGenesis`, and `settleIfDue` lives in `src/network/storage/economy.ts`.
> "Relays don't validate" timestamps is now true only of engine blocks: file
> records are refused more than 5 min ahead (`relay/files.ts`).

Sim: `src/engine/sim/storage-burn.ts` and `storage-burn.test.ts` (29 tests, all passing; engine typecheck clean). The sim drives the SHIPPING `settlementOutcome`, `settlementDue`, `verifyManifest` and `chunkContent`. Every number below comes from those files unless it is marked ASSUMED.

**The finding in one line:** the burn has no payer (Q2), no check (Q1) and no floor that means anything (Q7). The reason is the same for all three: the charge for *storing* sits inside the block for *serving*. The fix is to separate them. Storage becomes on-chain account state that every block the account writes pays for, and custody depends on that state.

---

## Verified facts the analysis rests on

| fact | where |
|---|---|
| The burn is computed only in `createStorageSettle`, which requires a **registered provider** and **≥1 receipt** | engine-ledger.ts `createStorageSettle` |
| net ≤ 0 → **refused, no block**. Baselines don't move, so credit carries forward | same; read-receipts.ts (receipts cumulative) |
| The burn is **one period's worth per settle block**, whatever number of periods has passed | storage-settlement.ts `settlementOutcome` (no Δt term) |
| `storedBytes` is taken as given | provider-ledger.ts `validate` ("⚠ Taken as given") |
| `periodIndex` only has to increase. It is **never checked against `timestamp`** | provider-ledger.ts `validate` |
| **Nothing** bounds `block.timestamp`: no monotonicity rule, no skew bound, and relays don't validate | engine-ledger.ts `addBlock`, which reads timestamps only to sort |
| Grant actually enforced: `MINT = VERIFICATION_MINT_AMOUNT` = 1,000,000,000 milli = **1M UNIT** | engine-ledger.ts:76, dag-block.ts:27 |
| ⚠ `block.ts MINT_AMOUNT = 1_000_000n` = **1,000 UNIT**, 1,000× smaller. `STAKE_CAP` is derived from it | block.ts:25, consensus/weight.ts:22 |
| The manifest CID commits to the file size | chunking.ts `chunkContent` / `verifyManifest` |

---

## Q2 — uploaders who never serve may never pay (the problem, in plain words)

The design says that storing 1 GB beyond your free gigabyte costs 10 UNIT a month. The code only charges that inside one block type: the monthly **settlement a storage provider writes to collect its earnings**. The charge is subtracted from what the provider is about to be paid. Four consequences follow:

1. **If you are not a provider, you never write that block, so you never pay.** Nothing else in the system charges for storage.
2. **If your earnings don't exceed the charge, the block is refused.** The charge is not deferred. It disappears, and that month's storage was free.
3. **If you settle rarely, you pay rarely.** The charge is one month's worth per settlement. Your earnings meanwhile accumulate in full, because receipts are cumulative and never expire.
4. **You can write `storedBytes: 0`** (Q1), and every validator accepts it.

### Worked scenarios (10 years = 120 periods; `simulateToday`)

| person | stores | serves / month | intended burn | **collected** | what happens |
|---|---|---|---|---|---|
| **Alice** | 50 GB | 0, not a provider | 58,800 UNIT | **0 (0%)** | Never settles, so never charged. Her 50 GB is held at 10 copies for ever. |
| **Bob** | 20 GB | 1,000 GB | 22,800 | 22,800 (100%) | Earns 1,000/month, pays 190/month. The only case that works as designed. |
| **Bob, modified client** | 20 GB | 1,000 GB | 22,800 | **1,900 (8.3%)** | Settles yearly. Same mint to the milli, 1/12 of the burn. |
| **Carol** | 50 GB | 5 GB | 58,800 | **490 (0.83%)** | Months 1–98 are refused (5 < 490). She settles once, in month 99, when 495 > 490, and nets 5 UNIT. 119 of 120 months' burns were forgiven. |
| **Bob, lying** | 20 GB, declares 0 | 1,000 GB | 22,800 | **0** | Accepted by every validator. |

**When does the burn bite?** An honest provider pays `1/k` of its burn, where k is the fewest months whose credit *strictly exceeds* one month's burn (the test measured this; my first hypothesis was `min(1, served/burn)`, which was slightly wrong). It pays in full only if it serves more than **10 × (stored − 1 GB) every month**. A non-provider pays 0. The burn can also never touch the grant: it only ever reduces a mint that has not been paid out yet. `MIN_SETTLE_BYTES` (64 MB, worth 62 milli) only adds more refusals and has no economic weight.

### Is the burn binding at all? (H-A2)

| stored | years the 1M UNIT grant covers | periods the 1,000 UNIT `MINT_AMOUNT` covers |
|---|---|---|
| 10 GB | 913 | 11 |
| 100 GB | **83** | 1 |
| 500 GB | 16.5 | 0.2 |
| 1 TB | **8** | 0.1 |

**Finding:** at the enforced grant, the burn doesn't bind anyone below about 1 TB, even after every Q2 hole is closed. The conclusion flips on the grant's unit: at the engine constant's 1,000 UNIT, 10 GB would bind within a year. **Which figure is the intended one has to be settled first.** Decision #34 says "1M UNITS", which matches the ledger, so `MINT_AMOUNT`/`STAKE_CAP` look like the stale ones. That is not my call; a test pins the discrepancy.

---

## Q1 — the burn is not checked at consensus

**The problem in plain words.** The block states "I store X bytes", and validators have nothing to compare X with. The list of files is off-chain. There is a deeper point that applies to every option: **even a perfectly checked total would be a total the uploader chose.** The uploader can leave a file out of its own record and still hand the file to providers. Today nothing links what the network holds for you to what you declared. So the lie has two layers: the number in the block, and which files the number covers.

**H-A3:** no placement of the figure is honest unless **custody depends on it**. Once the network holds only what you declared, at the size you declared, under-declaring means your files are not held, so the lie defeats itself.

| option | security | performance | decentralisation / P3 | verdict |
|---|---|---|---|---|
| **(a)** validators fetch the record by `publishRoot` | **Fails the gate.** `validate()` would need a network fetch. The record may be missing at replay, and a rejection truncates the chain. It also does nothing about omitted files | 77 KB fetched per settle per validator at 1k files, 770 KB at 10k | makes archives a required party | reject |
| **(b)** record inline in the block | Decidable, but omission is still possible | **~77 B per file** (measured): 7.7 KB at 100 files, 77 KB at 1k, 770 KB at 10k, 7.7 MB at 100k, which is 15× over the ~50 KB block budget at 10k | chain grows with file count on every settle | reject |
| **(b′)** Merkle proof in the block | A plain Merkle proof shows that a file is in the record. It says nothing about the total | small | fine | doesn't answer the question |
| **(c)** per-file publish/unpublish blocks with a running sum | Decidable. Omission is still possible unless custody is gated | one block per file, which contradicts #30/B5 ("one updateable object") | chain grows per file | reject as stated |
| **(c′)** ★ **Merkle-SUM commitment on-chain + custody gated by inclusion proof** | Validators check only arithmetic. Holders refuse any file without a proof against the owner's committed root and total. Sizes are checked against the manifest the holder must keep anyway. **Tested:** under-declaring the total by 1 byte makes every proof fail; a forged tree cannot hide a 40 GB leaf under a 1 GB total; disjoint proofs never sum past the total | ~41 B × log₂(files) per proof, measured at 410 B for 1k files and 697 B for 100k. One small block per publish *session* | O(own) for the owner, O(held) for holders. No new party | **recommend** |
| **(d)** derive from NFT mints | covers NFTs only, and a mint carries no size | — | — | reject |
| **(e)** self-report bounded by something else | Every available bound (the presence beacon, what one holder sees) is also self-reported or partial. Summing across holders is O(network) | — | — | reject, except as (c′), where the "bound" is custody itself |

In (c′), order in the tree is meaningful. The owner lists files in priority order, and a leaf's cumulative offset, which one proof reveals, decides whether it falls inside the **free prefix** (the first 1 GB). The owner chooses what "my free gigabyte" holds, and a holder can check that without seeing the rest of the record (tested).

---

## Q7 — negative settlements floor at zero (what users see)

Stories are over months, from `runStory`. Dana has 1,000 UNIT left and stores 21 GB, so the burn is 200 UNIT a month.

| month | (i) today | (ii) debt | (iii) cap, drop remainder | (iv) cap + withdraw custody | (v) ★ lazy accrual (below) |
|---|---|---|---|---|---|
| 1 | 1,000 / 21 GB held | 800 | 800 | 800 | 800 |
| 5 | 1,000 / 21 GB | 0, **can't send** | 0 | 0 | 0, **1 GB held at 10 copies** |
| 6 | 1,000 / 21 GB | **−200** | 0 / 21 GB still held | 0 / 1 GB | 0 / 1 GB |
| 12 | 1,000 / 21 GB | **−1,400**, still growing | 0 / **21 GB free for ever** | 0 / 1 GB | 0 / 1 GB |

- **(i) Today.** Dana never sees a charge, because she is not a provider. The Q2 hole *is* the floor, and the floor only ever shows up as refused settlements for providers like Carol.
- **(ii) Debt.** The balance goes negative and keeps falling while she is away, so a number grows with time alone (P3). With one account per human she cannot walk away from it, so a person who stored photos and then became poor is **locked out of sending, permanently**. That is an eligibility barrier (P1). **Reject.**
- **(iii) Cap and drop.** No lockout, but anyone can spend their grant to zero and then store unlimited data for nothing (tested: 21 GB held at month 120). **Reject**, because it is Q2 again.
- **(iv) Cap and withdraw, per period.** The semantics are right, but someone has to write a charge block every month for every account over the free tier: **12 blocks per account per year, driven by time alone** (the heartbeat mistake, 2,555 blocks per provider per year). Offline users can't write their own blocks.
- **(v) ★ Lazy accrual.** The same semantics as (iv), with **zero blocks for time passing** (tested: equal balance to the milli, 13 time-driven blocks versus 0).

**Other users under (v):**
- **Evan** (30 GB, offline for a year). No blocks are written while he is away. His effective balance falls by 290 UNIT a month, and his 30 GB stays fully covered because his balance covers it. When he returns, his first block carries a charge of 3,480 UNIT (0.35% of the grant), identical to the per-period charge (tested). Today he would pay 0.
- **Faye** (500 GB, never serves). Covered for 200 months (16.7 years) from the grant, then falls back to her free gigabyte. Today she pays nothing for ever.
- **Gus** (phone, 0.9 GB). No charge, full coverage, balance untouched for 10 years (tested). At 1.2 GB he would pay 2 UNIT a month.
- **Recovery (Dana).** She receives or earns anything, and her next block charges **nothing for the lapsed time** (not debt). Coverage restarts from that block (tested). Her above-free files were not deleted: under the 2026-09-21 reversal, holders keep lapsed copies as uncounted spares until disk pressure evicts them. So if she tops up soon, repair usually finds copies to rebuild from. The longer she waits, the more risk she carries, and she can see that risk.

**What a lapsed user can still do:** send (whatever balance they have), receive, read, publish inside the free prefix, and commit more files. Those files are held best-effort until paid for. Nobody is locked out (P1).

---

## Recommendation: one mechanism, "storage is account state, paid on every write"

1. **Declare.** A new `storage-commit` block sets `publishRoot` (the Merkle-sum root) and `storedBytes` (its total). One block per publish session, which replaces the value (#18).
2. **Charge continuously, collect lazily.** Every block after `open` carries `storageCharge = min(prevBalance, accrued)`, where accrued = ⌈(stored − free) × 10 UNIT/GiB/30 d × Δt⌉ since the previous block. Validators hold the chain, so this is decidable.
3. **No debt.** When the charge is capped, the unpaid remainder is dropped. The account just stops being *covered*.
4. **Custody follows coverage.** `coverageEnd = lastTs + balance / rate`, computable from the owner's head. Holders keep **full replica target** for (a) the free prefix always and (b) every committed file while `now < coverageEnd`. Uncovered files become uncounted spares; they are not deleted.
5. **Settle only mints.** Remove the burn from `settlementOutcome` in the settle path, so a settlement never nets negative and the refusal disappears. The 1:10 exchange still holds, because serving 10 GB mints what storing 1 GB costs.

**Why this works:** a non-provider pays (Q2). A skipped month is still charged, because Δt counts time rather than blocks. Under-declaring means the file isn't held (Q1). Nobody is locked out and nothing grows with time (Q7). The price per GB-month is the same for a late joiner (P6).

**What would change my mind:** (1) if Lucian means the grant to be 1,000 UNIT, the free tier dominates the UX and the lapse path becomes common, so the recovery story needs a UI before anything else. (2) If proof refresh turns out heavy: an owner with 10k files re-committing daily changes every proof, so holders need a fresh one on admission and repair. I have **not measured** this; it needs a sim of commit frequency × holders × proof size, and an append-friendly sum tree (an MMR) may be needed. (3) If Stream C finds that timestamps cannot even be made monotonic.

**Screen:** Security: it closes S2 and the skip-period hole; the one remaining leak is below. Performance: O(1) per block, one proof per admission, 0 time-driven blocks. Decentralisation: no fetch in `validate()` and no required party. P1 ✓, P3 ✓ (state per account is the latest commit plus the head), P6 ✓. **Consensus-visible, so it needs a wipe.**

**Residual risk (dependent on Stream C):** backdating. Moving a charge-only block's timestamp back buys **no coverage** (tested: `coverageEnd` is invariant). Backdating a *send* leaks at most the unmaterialised accrual since the owner's last block: the value leaves the storage sink and goes to the recipient. It also ends the sender's coverage immediately (tested), so it can't be repeated for gain. Future-dating only overcharges the author.

---

## Interfaces (for cross-stream conflict checks)

**Block fields**
- `BlockContent.storageCharge?: bigint`: milli-UNIT burned by this block. Allowed on every type except `open` (absent = 0) and **inside the signed canonical content for every type**.
- New type **`storage-commit`**, `StoragePayload { publishRoot: hex64 (Merkle-sum root, leaves `(cid, sizeBytes)` in owner priority order), storedBytes: safe int ≥ 0, fileCount: int ≥ 0 }`.
- `storage-settle`: **drops** `storedBytes` and `publishRoot`, keeps `serviceRoot`, `receipts` and `periodIndex`. `amount = floor(credited × 1000 / GiB)`, with no burn term.

**validate() rules** (all decidable from the account's own chain plus the block)
- R1 `timestamp ≥ prev.timestamp`.
- R2 `storageCharge === min(prev.balance, ceil(max(0, committedStored − freeBytes(account)) × 10,000 × (ts − prev.ts) / (GiB × PERIOD_MS)))`, where `committedStored` comes from the latest `storage-commit` ≤ prev.
- R3 balance: `balance = prev.balance − storageCharge ± amount` (send / receive / settle). A send requires `prev.balance − storageCharge ≥ amount`.
- R4 `storage-commit`: well-formed, balance moves only by the charge, and a new `storedBytes` takes effect *after* this block.
- R5 (recommended, small) `settle.periodIndex === floor(timestamp / PERIOD_MS)`.

**Client**
- The owner builds the sum tree, writes a commit per publish session, and sends `CacheRequest` with `{owner, commit block hash, leaf, proof}`.
- A holder admits only if the proof verifies against the owner's head (via the existing `GET /head-proof`, off-consensus) and `manifest.size === leaf.sizeBytes`.
- Replica target is `REDUNDANCY_TARGET` if in the free prefix or `now < coverageEnd`, otherwise spare.
- The UI shows effective balance and "storage paid until <date>".

**Network:** no new topics. The CacheRequest gains the proof (~0.4–0.7 KB).

**Timestamps (assumptions for Stream C):** block timestamps are author-set. I rely **only** on R1 (monotonic within a chain). Future-dating is self-harm, so no upper bound is needed. I need no global clock, and `validate()` must not read `Date.now()` for the charge. Holders compare `coverageEnd` against their *local* clock, which is off-consensus, so skew there only shifts repair timing. Any lower bound Stream C can make decidable (for example, timestamp ≥ max of the in-block receipt `ts`, or ≥ a held source send's ts) narrows the backdated-send leak.

**Identity (assumptions for Stream B):**
- **The charge is per key/chain**: each chain pays for its own commit from its own balance.
- **The free tier is per human.** A root account gets `FREE_TIER_BYTES`. A sub-account gets `freeBytes = 0` unless the root's delegation allocates part of the root's tier, with allocations summing to ≤ 1 GB, checked on the root's chain. `freeBytes(account)` in R2 must be derivable from the chain being validated, so a sub-account's genesis must carry its delegation.
- Without this, 50 sub-accounts reach 51 GB free (tested).
- I assume sub-account `open` blocks mint no grant.
