# Stream B — Mint integrity (Q4 wash-reading, Q5 credit window + custody)

> **Status, 2026-12-15** (the report below is unchanged; check the code first).
> Still open, undecided (PROPOSALS D0, D1, D3): `ProviderLedger.validate`
> bounds nothing but receipts per block, and `addBlock` still does not check
> an open block's attestation quorum — that check is now
> `ledger/engine/block-rules.ts` `checkGenesis` (balance only), not
> "engine-ledger.ts ~786–797". Changed since: the *provider's own* pending
> receipts are keyed per (provider, reader), capped and selected by credit
> (`92b8a68`), which stops settlement starvation and does nothing for the
> forged-settle result below; weight-0 keys hold no committee seat
> (`934cdca`); clients send biometrics only to baked relays (`301da89`),
> which is not a validator rule. `creditServingPeer` is now in
> `src/network/storage/economy.ts`, and no app read reaches it (PROPOSALS D10).

Model and assertions: `src/engine/sim/mint-integrity.ts` + `mint-integrity.test.ts`
(21 tests, green; `npm run typecheck` clean). Forged blocks in the sim are real
P-256-signed objects run through the **shipping** `ProviderLedger.validate`/`apply`.
No existing file was edited.

## 0. Headline: the mute is not "unverified". It is falsified, and much worse than wash-reading

Before the question can be about colluding *humans*, the settle validator has to
bound the mint at all. It doesn't. Verified in code (working tree, 2026-09-26):

| gap | where | effect |
|---|---|---|
| G-a: reader need not be an account | `creditFromSignedReceipts` only checks `verify(sig, payload, reader)`; `reader` is any P-256 key | 3 `generateKeyPair()` calls satisfy `MIN_DISTINCT_READERS` |
| G-b: `bytesTotal` unbounded | only `delta = max(0, bytesTotal − baseline)`; there is no cap (`NO_FLAT_PER_PAIR_CAP = ∞`) | one receipt can claim 1e300 bytes |
| G-c: `periodIndex` not tied to time | `validate` checks only `periodIndex > last` | any number of settles per real period |
| G-d: settle does not require registration | the `storage-settle` case never reads `this.providers` (only `createStorageSettle` checks, on the issuer side) | any account can settle |
| G-e: burn self-reported (S2, **stream A**) | `storedBytes` taken as given | attacker writes 0 |

**MEASURED** (`forgeSettlements`): one account, 3 bare keys, no bytes transferred and no
registration. 20 settle blocks at one timestamp were all accepted, minting **12.6 M UNIT**
(12.6× the signup grant), each block under 2 KB. A single block with
`bytesTotal = 1e300` minted **5.6e291 milli-UNIT**. The only rule that ever
refused anything was the floor (2 keys → "only 2 distinct reader(s)").

**Adjacent, outside my stream but it blocks every "count humans" defence** (for the
identity owner):
- `EngineLedger.addBlock` does **not** re-check the open block's attestation quorum
  (engine-ledger.ts `addBlock` ~786; its index-0 branch, ~793–797, checks only `balance === MINT`). So a
  self-made open block with no attestations is accepted, and it carries the
  **1,000,000 UNIT signup grant**. That is a larger mint hole than wash-reading.
- `identityPolicy` has **no `trustedAttesters`**, so any key can act as a
  "personhood" attester that `checkQuorum` accepts (`verifyAccountHead` / `verifyPacket` included).
- An attestation signs `claimHash = commitment = H(nullifier, pub)`. Without the
  nullifier a validator cannot check that binding, so a real human's
  commitment and attestations can be **copied into an open block for another key**.

## Q4. Wash reading

### The problem in plain language
Mallory runs a provider account on her laptop. She never serves anyone. Her
client signs three receipts, each from a key it generated a moment earlier, saying
"Mallory served me 8 PB", and puts them in a settle block with `storedBytes: 0`.
Every node re-derives the payout from those receipts, gets the same enormous
number, and accepts it. Then she does it again with `periodIndex + 1` a second
later. Honest Hana's home server holds 2 TB, serves 100 GB a month, and earns
**100 UNIT/period** (ASSUMED volume, `DEFAULT_FLEET`). Mallory's earnings are
limited only by floating-point range.

Suppose every code gap is fixed and the three readers must be real humans:
Mallory, Bob and Carol. They can still sign any `bytesTotal` they like. **A
receipt is a signature over numbers. It references no content, so nobody spends
bandwidth:** the colluders sign without transferring a byte. Even a
"proof-of-retrieval" hash in the receipt would not change that, because
colluders who hold the content compute it locally.

### What the attacker's cost really is
| layer | today | if humans were enforced |
|---|---|---|
| identity | 0 humans (keys are free; even the account can be self-opened, see above) | 3 humans on mainnet; **1 face on testnet** (FACE_MAX 3) |
| bandwidth | none, not even in principle | none |
| disk | none | none (unless a held-bytes ceiling is added) |
| time | none (G-c) | periods, if they are anchored |

### Hypotheses → results
| # | hypothesis | result |
|---|---|---|
| H-B1 | without the cap, mint is still bounded by something paid for | **Falsified** (above) |
| H-B2 | wiring `distinctHumans` restores the mute | **Falsified.** The floor prices *entry*, not *volume*: yield stays ∞. Also `distinctHumans` only collapses *delegated* sub-accounts. An undelegated bare key is its own "human" (`rootOf` returns the key), so wiring it alone changes nothing against G-a |
| H-B3 | held-bytes derived ceiling + sampled custody restores it | **Falsified.** Bound = humans × heldBytes × 2 (geometric-0.5 taper ceiling) × 10 windows. One human with 1 TB mints **20,480 UNIT/period, ~205× Hana**. Profitable at any UNIT price above **$0.00006** (disk ASSUMED $15/TB/yr; 10× dearer disk still under $0.001) |
| H-B4 | a per-human budget B spent on the reader's own chain bounds the ring by humans × B | **Holds by construction** (a double allocation is an equivocation on the reader's chain, the same thing as a double-spend). Independent of keys, disk and provider count. Carried only inside receipts, it multiplies by the ring's provider count (×10 in the test) |
| H-B5 | the old mute criterion (a year of wash yield < 1 GB free tier) can coexist with paying honest heavy reading | **Falsified.** The criterion needs B ≤ **842 MB/period** (`capForWashYieldBelowFreeTier`, 1-year horizon; 84 MB at 10 years). Lucian's heavy reader reads 300 GB/month, **356× more** |

**Sensitivity.** Every per-period bound is multiplied by the number of periods the
attacker can claim per real period. With `periodIndex` tied to a self-reported
timestamp, a fresh account can backdate its open block to 1970 and claim
**691 periods at once** (MEASURED, `backdatingMultiplier`). So everything below
assumes stream C supplies an anchor (see Interfaces).

**Budget trade-off (DERIVED, B is the knob):**

| B per human per period | colluder's yield per human | share of a 300 GB heavy month paid | a year of wash vs free tier | dilution from 1% colluders (honest mean ASSUMED 10 GB/human) |
|---|---|---|---|---|
| 842 MB (old mute) | 0.8 UNIT | 0.3% | 1× | ~0.9% |
| 30 GB | 30 UNIT | 10% | 36× | 3% |
| 300 GB | 300 UNIT | 100% | 365× | 30% (5% colluders → 158%) |

What this shows: while honest service is paid by an issuer-side mint that the
*reader* triggers at no cost to itself, a colluding human can always cause what
an honest human is allowed to cause. The mute can therefore be **bounded**, at
humans × B. It can be **restored in full** only by making the reader, or the
publisher, bear a cost equal to the mint. That reopens decisions #34–35.

## Q5a. The credit window and taper are reader-side

**Plain language.** Hana watches one 10 MB clip 100 times. Her client applies the
geometric taper and credits the provider about **20 MB** in total. Bob, colluding,
signs a receipt for **1 GB** (50× more, MEASURED `taperBypass`), or for 8 PB. Nothing
in a receipt names a file, so `validate()` cannot tell the two apart. The
self-dealing proof in `read-credit.ts` ("−590 GB per period") assumes the
attacker obeys the window. A colluder doesn't have to.

**Options.**
1. *Enforce the taper in validate() with a per-file log per receipt:* ~71 B per file
   (MEASURED), so a 10,000-file reader adds ~700 KB **per reader**. That destroys
   the O(counterparties) compression, and colluders can still list fabricated
   CIDs. **Rejected** on performance and on security.
2. *Enforce its consensus residue, a per-reader ceiling of heldBytes × 2 × windows:*
   O(1) data, but it is only as good as heldBytes (Q5b), and H-B3 shows it is
   loose. **Rejected** as the primary defence.
3. *Demote the taper to an honest allocation rule and put the security in B* (recommended).
   Once each human's credit is capped at B, the taper decides only how an honest
   reader *spends* B across providers. A colluder who skips it gains nothing
   beyond B, so reader-side-only application stops being a hole.

## Q5b. Custody is not consulted by settlement

**Plain language.** Mallory's provider claims to hold 50 TB. It holds nothing.
`selectChallenges` has no runtime caller, and `validate` never asks whether she
registered or holds anything (G-d). Honest readers only credit CID-verified
bytes, so honest *receipts* do imply custody. Colluding receipts imply nothing.

**Options.**
1. *Custody proofs in validate():* 44 challenges are needed to catch a provider
   holding 90% of its data at 99% confidence (MEASURED `challengesForConfidence`).
   Chunks today are whole 8 MB CIDs, so a settle block would carry **~370 MB**
   (infeasible). With a sub-chunk Merkle leaf (a content-format change) plus an
   unbiasable seed (a VRF or beacon, which is another time/randomness dependency),
   the proof shrinks to ~290 KB. Even then it bounds the mint only by disk (H-B3).
   **Rejected** for the mint.
2. *Custody at a different layer* (sampling feeds `CustodyLiveness` and
   selection, not money): this is right for durability. It belongs to stream C.
3. *Take custody out of the mint path* (recommended). Under B, a provider holding
   nothing can be paid at most the B of humans who collude with it, the same as
   one holding everything. Custody stays a durability and selection question.

## Options for the one coherent defence (Q4 + Q5 together)

| option | security (gate) | performance | decentralisation / P1 / P3 / P6 | verdict |
|---|---|---|---|---|
| **O0 as-is** | unbounded mint, 0 humans | 105 KB/settle | — | fails the gate |
| **O1 R0 fixes + reader personhood** | entry costs 3 humans (1 face on testnet); volume ∞ | +1.3 KB/reader (≈540 KB/block; ≈210 KB if opens are amortised on the provider's own chain) | ok | necessary, not sufficient |
| **O2 O1 + derived ceiling + custody** | bounded by disk; ~205× honest per TB | 370 MB (today's chunks) / ~290 KB (sub-chunk) | needs a content-format change + randomness beacon | fails the gate |
| **O3 O1 + per-human budget B on the reader's root chain** | humans × B, fixed; sub-accounts collapse automatically (the budget lives on the root chain) | reader writes ≤1 block per period, only when it read something; settle ≈ 430–760 KB at 256 readers (lower `MAX_RECEIPTS_PER_SETTLEMENT` or amortise opens) | P1: machines (IoT) earn credit only via a human's delegation; a newcomer's first pay moves ~+25 days later; P3: O(own) per reader, no global state; P6: activity-tied, no supply cap | **recommended** |
| **O3′ budget as an interval in receipts** | humans × B × providers until an archive spots the overlap | no reader write | detection needs a party holding both settles | fails the gate |
| **O4 reader/publisher-funded mint** | net 0: full mute | a payment per read | **reopens #34–35**; readers or publishers pay (P1 tension with "read free") | only full restore; Lucian's call |
| **O5 cap total supply** | bounds dilution, not per-attacker theft | — | **reopens #34 and #36** (Principle 6) | not recommended |

### Principle 1: honest newcomer, days to first payable settlement
Shipping `settlementDue`/`settlementSlot`, averaged over 8 provider ids × 6 join phases;
read volumes ASSUMED from `DEFAULT_FLEET` (20 MB per read):

| newcomer | today (floor 3) | today (floor 1) | O3 (floor 1) | O3 (floor 3) |
|---|---|---|---|---|
| laptop, 8.5 reads/day | 6.2 mean / 24 max | 6.2 / 24 | 31.9 / 54 | 31.9 / 54 |
| phone, 1 read / 3 days | 16.9 / 34 | 16.9 / 34 | 45.7 / 64 | 45.7 / 64 |
| 200 MB reads, 1 per 5 days | 20.9 / 39 | 10.9 / 29 | 38.0 / 59 | 51.1 / 69 |

No case goes unpaid inside 120 days. `MIN_SETTLE_BYTES` usually decides the
timing; the 3-reader floor only binds for large, sparse reads (+10 days). Under O3
the floor no longer has any security role (one colluder yields B regardless),
so **drop it to 1**. That settles D4 in Principle 1's favour.

## Recommendation

Adopt **O3**, in three layers.

- **R0: validator fixes.** These reopen no decision. Consensus-visible, so wipe.
  In `ProviderLedger.validate` for `storage-settle`:
  - the account must be a registered provider;
  - `bytesTotal` and `counter` must be integers ≤ `Number.MAX_SAFE_INTEGER`;
  - `periodIndex === periodIndexAt(block.timestamp, PERIOD)`;
  - `block.timestamp ≥` the previous own-chain block's timestamp.

  All four are decidable from the block plus its own chain. They don't bound the
  economics, but they end "unbounded in one block" and "unbounded blocks per period".
- **R1: identity prerequisites** (identity owner; flagged, not designed here).
  Quorum checked in `addBlock` for `open` blocks; a `trustedAttesters` policy; the
  attestation binds the account pub; and an attester-signed issue time (stream C).
- **R2: per-human read-credit budget B** (Lucian chooses B; my suggestion is
  30 GB, from the table above). This is literally decision #38's "reader updates
  a chain object the provider can never alter, even though it mints for him".
  - Each root account writes at most one `read-credit` block per period on its
    OWN chain. It allocates ≤ B across the providers that served it (taper and
    window applied here, as an honest allocation policy), committing a Merkle
    root of the allocations.
  - The provider's settle carries, per reader, that block plus an inclusion path
    to the reader's attested open block, and the leaf for itself.
  - Double allocation is a fork on the reader's chain, caught by the existing
    fork detection and freeze.
  - `creditFromSignedReceipts` is replaced by a verify-allocations function.
    `settlementOutcome` is unchanged.
  - Floor → 1. Custody leaves the mint path.

**What it buys:** the wash yield per colluding human falls from ∞ to B per
period. That is **bounded, not muted**: with 1% colluders at B = 30 GB, fake mint
is ~3% of honest mint.

**What would change my mind:**
- A cheap unbiasable beacon *plus* sub-chunk CIDs arriving anyway would make O2 a
  useful second fence. It would still not be sufficient.
- Lucian accepting O4 (full mute).
- A measured honest-reader distribution showing that a small B (≤1 GB) covers most
  reading. Then O3 at that B nearly restores the old mute criterion.

**Unknowns (findings, not guesses):**
- The real distribution of reading per human. It sets B and the dilution. To find
  out: log credited bytes per reader per period on testnet (T8–T10 fleet) for
  one period.
- Settle size in practice. To find out: the number of distinct readers per
  provider per period from the same logs.

## Interfaces (for conflict-checking across streams)

**ADDS (R0), settle validate():**
- the provider must be registered on its own chain;
- `bytesTotal` and `counter` must be safe integers;
- `periodIndex === periodIndexAt(timestamp, 30·STORAGE_EPOCH_MS)`;
- `timestamp` must be monotone within the chain.

**ADDS (R2):**
- A new block type `read-credit` on the reader's root chain: `{periodIndex, allocRoot, totalCredited ≤ B}`, at most one per period, and only when the reader has something to credit.
- A new `StoragePayload.credits[]` on `storage-settle` (per reader: the credit block, the accumulator path to its open block, and the allocation leaf with its Merkle path). It replaces `receipts` as the mint evidence.
- A new constant `READ_CREDIT_BUDGET_BYTES` (Lucian's call).
- `MIN_DISTINCT_READERS` → 1.

**UNCHANGED:**
- `settlementOutcome`, the `MINT_MILLI_PER_GB_SERVED` rate, and the rule that `amount ≤ max(0, net)`.
- The burn side: `storedBytes` is **stream A's**. I assume A makes it validator-derived; my design neither reads nor constrains it.
- One settle per period per account.

**ASSUMES from stream C (timestamps):**
- (T1) chain-monotone timestamps;
- (T2) a not-in-the-future bound at acceptance, which is monotone-safe on replay;
- (T3) an attester-anchored lower bound on account age, e.g. `issuedAt` inside the attestation, with `open.timestamp ≥ issuedAt`.

Without T3, every per-period bound here is multiplied by ~691.

**ASSUMES from stream C (liveness):**
- The gossip `StorageReceipt` stays liveness-only and never prices the mint.
- My design needs no liveness evidence, and removes custody from the mint path.

**ASSUMES from identity (R1):**
- open-block quorum is enforced in `addBlock`;
- a trusted-attester policy exists;
- the attestation binds the account pub.

Without these, "human" in every row above means "key".

**Wipe:** R0 and R2 are both consensus-visible.
