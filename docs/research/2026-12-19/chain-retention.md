# Chain retention: keep financial history 1 year, or 10+?

> **Status, 2026-12-19.** Research for Lucian. **Nothing here is decided.** Code
> read at `583dc88`. Sim: `src/engine/sim/chain-retention.ts` (+ `.test.ts`, run
> with `npx vitest run src/engine/sim/chain-retention.test.ts --reporter=verbose`
> to see the tables). No production code changed.
>
> **Update, 2026-12-20 — decided and step 1 built.** Lucian decided 10 years,
> binary first, then a yearly checkpoint (DECISIONS.md → *chain retention*). The
> binary block codec is built (`src/engine/core/block-codec.ts`, ARCHITECTURE
> §4.1) and is now what every store and the wire carry. §1–§4 and §7a are
> re-measured with the real codec; the hex-in-JSON numbers they replace are kept
> as the "before" columns. Canonical sizes moved slightly since `583dc88` (D2
> added `storedBytes`/`storageCharge`; attestations are v2), not because of the
> codec — what is hashed and signed did not change.

> **Update, 2026-12-20 — step 2 built.** The checkpoint is a `checkpoint`
> block on the account's own chain, cosigned by the baked attester relays —
> not the off-chain, committee-certified record of §6 (why: HISTORY.md → G2).
> MEASURED 583 B binary with two cosignatures. Pruning and return-to-sender are
> not built. Current design: ARCHITECTURE.md §4.6.

Lucian's idea: don't keep financial transactions forever. Keep each account's
history for 1 year, rotated into "a concatenated record of some kind that
tracks every update/change". Question: what does that buy, can we keep 10 years
or more, and what does pruning break?

**Labels.** MEASURED = bytes or times from running the shipping code. ASSUMED =
an input nobody measured (each is a parameter in the sim). DERIVED = arithmetic
on the two. CODE = read, with file:line.

## 0. Answer

*Figures below are re-measured with the binary codec (2026-12-20); the
hex-in-JSON figures they replace are in parentheses.*

1. **On one device, our own history is not the problem for humans, so 10 years
   is easy.** A typical account (3 tx/day, ASSUMED) costs its device
   **731 KB/yr** (2.5 MB). Ten years is 7.2 MB, under 1% of a 1 GB phone
   budget. A heavy human (100 tx/day) takes 24 MB/yr; ten years (238 MB) fits
   the phone four times over. **25 years or more is fine for humans on a
   phone** (DERIVED, §3).
2. **Machines are what retention has to be designed for.** At 1 tx/min, an
   account writes **343 MB/yr** (1.2 GB) on its device. A 4 MB IoT device holds
   **about four days** of history whatever the window. A phone budget holds
   about 3 years. A 32 GB Pi holds 60. So an IoT-class machine account keeps
   only a checkpoint plus a few days, or leaves its history to the archive tier.
3. **What the window really decides is the archive tier, and the cost is
   linear.** At 10¹⁰ human accounts, each retained year is **~6.6 PB** (16 PB)
   for one full copy. With K = 4 copies that needs about 320,000 archive nodes
   the size of a 100 GB Pi (one per ~31,000 accounts). Ten years is 62 PB and
   **3.0 M such nodes (one per ~3,300 accounts)**. Forever, evaluated at 50
   years, is 309 PB and 15 M nodes, and it keeps growing. Adding a 1% machine
   population triples every figure.
4. **At 10¹⁰, no window lets one machine mirror everything.** One year is
   already 6.6 PB. A full mirror is a single disk only up to about 10⁶ accounts
   (0.7 TB per year retained). Lucian's point holds, and the reason is that
   **the K-of-S archive turns retention into a fleet-size question.** At 10⁶
   accounts it is not a question at all.
5. **The encoding was a bigger lever than the window, and it is now pulled.**
   Every store and the wire carried blocks as hex inside JSON: a 679 B send was
   a 1,559 B IndexedDB row and a 1,382 B gossip message. The binary codec makes
   the send **258 B** (MEASURED; the estimate was 265 B), a 259 B gossip
   message (**5.3×** smaller), a 270 B relay archive record (6.2×) and a 445 B
   IndexedDB row (3.5×; the row keeps `hash`/`accountId` as hex index keys).
6. **Pruning is possible but not free.** With bodies simply dropped, G2 head
   proofs and delta sync fail (MEASURED, §5), and so do several state rules. The
   minimal fix is a signed, committee-certified **yearly checkpoint per
   account**. Its measured size is **981 B**. The chain of checkpoints *is* the
   concatenated record (§6).
7. **Side findings to raise (not caused by retention, but they change the
   numbers):**
   - **(a) Clients persist whole subscribed shards.** The engine-block topic is
     per-shard, and the client saves every block it accepts on its own shard and
     on its senders' shards. That cost is O(N/4096): **3.7 TB/yr per subscribed
     shard at 10¹⁰** (DERIVED, binary; 13 TB in hex-in-JSON). No retention
     window fixes this.
   - **(b) A send that is held can be received twice.** `addBlock` checks that a
     receive matches its source send, but not that the send is unclaimed.
     MEASURED, §5.3. This is not S30/D16, which cover a source that *nobody*
     holds.
   - **(c) The reference accumulator costs O(chain) per block.** It recomputes
     the root from every leaf. At 1 tx/min, ten years means ~20 s of hashing per
     new block on this machine. "Forever" is a CPU leak as well as a disk leak.

## 1. What a block costs (MEASURED)

These are real signed blocks, built with the fields `EngineLedger`'s creators
write (`src/ledger/engine-ledger.ts`). The engine's `AccountStore` accepts every
one (signature, linkage, accumulator root). Settles are accepted by the shipping
`ProviderLedger.validate`. The open block carries 2 attestations
(`REQUIRED_ATTESTERS`). Field contents are ASSUMED: a 12-character username, a
20-character NFT name, a UUID device id, a 12.5 UNIT amount, and for the
charged send 3 GiB stored and one month's charge.

| block | canonical (hashed) | **binary** | IndexedDB row | gossip | relay archive record | *before:* IDB row | *before:* gossip | *before:* relay row |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| open (2 attestations) | 1,432 | **549** | 736 | 550 | 561 | 3,065 | 2,888 | 3,090 |
| update (username) | 591 | **233** | 420 | 234 | 245 | 1,383 | 1,206 | 1,410 |
| **send** | **679** | **258** | 445 | 259 | 270 | 1,559 | 1,382 | 1,665 |
| send (storing, charged) | 730 | **266** | 454 | 267 | 278 | 1,662 | 1,484 | 1,768 |
| **receive** | **760** | **290** | 477 | 291 | 302 | 1,721 | 1,544 | 1,749 |
| nft-mint | 754 | **334** | 521 | 335 | 346 | 1,709 | 1,532 | 1,815 |
| nft-send | 744 | **288** | 475 | 289 | 300 | 1,689 | 1,512 | 1,876 |
| nft-receive | 824 | **320** | 507 | 321 | 332 | 1,849 | 1,672 | 1,958 |
| nft-burn | 632 | **242** | 429 | 243 | 254 | 1,465 | 1,288 | 1,571 |
| storage-register | 642 | **250** | 437 | 251 | 262 | 1,485 | 1,308 | 1,522 |
| storage-commit | 694 | **249** | 436 | 250 | 261 | 1,589 | 1,412 | 1,624 |
| storage-settle, 3 receipts (reader floor) | 1,914 | **680** | 867 | 681 | 692 | 4,029 | 3,852 | 4,065 |
| storage-settle, 16 receipts | 7,167 | **2,552** | 2,739 | 2,553 | 2,564 | 14,535 | 14,358 | 14,571 |
| storage-settle, 256 receipts (cap) | 104,128 | **37,114** | 37,301 | 37,115 | 37,126 | 208,457 | 208,280 | 208,493 |

- **Where each encoding comes from.**
  - canonical = `canonicalJson` of the block, what `computeContentHash` hashes
    and the signature commits to. **Unchanged by the codec.** No store or wire
    carries it any more.
  - binary = `encodeBlock` (`engine/core/block-codec.ts`), what `BlockArchive`
    stores and every row below wraps.
  - IndexedDB row = `saveEngineBlock` (`network/p2p/store.ts`): `{hash,
    accountId, index, block: Uint8Array, _engVersion}`, counted as the JSON of
    the keys plus the bytes (structured-clone overhead unmeasured).
  - gossip = `encodeBlockMessage(generation, bytes)`: a varint generation then
    the block, before libp2p framing.
  - relay archive record = one record of `.relay-engine-blocks.bin`
    (`relay/engine-blocks.ts → encodeArchiveFile`): 1-byte network length, the
    network, a 4-byte length, the block. Index fields are re-derived on load.
  - *before* = the same blocks as hex-of-canonical inside JSON, the format every
    store and the wire used until 2026-12-20.
- **The proof envelope is 128 B of every block** (`accumulatorRoot` + `hash` +
  `signature`, raw), half of a send. It was 302 B in JSON.
- The binary form is 36–40% of the canonical JSON; the stores and the wire
  shrank 3.3–6.2×. The 265 B DERIVED estimate kept no hash; the codec does
  (32 B, so a decode needs no SHA-256 to know the id), and still lands at 258 B.
- A settle at the receipt cap is 144× a send. Twelve of them a year still about
  double a typical account's bytes (§2).
- The candidate checkpoint (§6) is **981 B** canonical, **~369 B** in the
  codec's primitives (DERIVED: raw keys and hashes, varint counters; that record
  type is step 2 and does not exist). One committee vote is **500 B**
  (`castCommitteeVote`). A worst-case certificate is 43 votes (⌈⅔·64⌉ seats),
  **22.5 KB** in total.

### 1.1 Codec time per block (MEASURED, this machine)

Median of 5 rounds × 200 repetitions (`measureCodecTiming`); the content hash
(`computeContentHash`: canonical JSON + SHA-256) is what verifying a block costs
before its signature, for scale.

| block | encode µs | decode µs | content hash µs |
|---|---:|---:|---:|
| open | 7.2 | 9.5 | 13.1 |
| send | 3.9 | 3.7 | 7.1 |
| receive | 4.0 | 3.5 | 8.1 |
| nft-mint | 4.6 | 4.0 | 7.8 |
| storage-commit | 3.9 | 3.4 | 6.9 |
| storage-settle, 16 receipts | 29.5 | 28.6 | 67.0 |
| storage-settle, 256 receipts | 581 | 377 | 936 |

Decoding costs about half of re-hashing, which every verify does anyway; a
P-256 verify is far slower than either. These are one desktop's numbers under
vitest; a Pi will be slower (unmeasured).

## 2. Per account per year (ASSUMED activity, DERIVED bytes)

Profiles are ASSUMED: half the transfers are sends and half are receives; each
transfer is one block on this account's chain. "Device" counts the own IndexedDB
rows **plus the foreign send each receive persists**. Proof-claimed blocks must
be persisted (ARCHITECTURE §4.3; `restoreVerifiedBlock`,
`engine-ledger.ts:723`). The proof packet itself is dropped after use.

| profile (ASSUMED) | blocks/yr | canonical | binary | relay records | **device** | *before:* device | *before:* relay rows | leaf hashes only |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| idle, 1 tx/month | 12 | 8.4 KB | 3.2 KB | 3.4 KB | **8.0 KB** | 28 KB | 20 KB | 384 B |
| typical, 3 tx/day | 1,095 | 769 KB | 293 KB | 306 KB | **731 KB** | 2.5 MB | 1.8 MB | 34 KB |
| heavy, 100 tx/day | 36,500 | 25 MB | 9.5 MB | 10 MB | **24 MB** | 84 MB | 59 MB | 1.1 MB |
| machine, 1 tx/min | 525,600 | 361 MB | 137 MB | 143 MB | **343 MB** | 1.2 GB | 856 MB | 16 MB |
| typical + storage provider (12 settles @256 receipts) | 1,107 | 1.9 MB | 728 KB | 741 KB | **1.1 MB** | 4.9 MB | 4.2 MB | 35 KB |

The device column is IndexedDB rows, own blocks plus the foreign send each
receive persists. 187 B of every row is the hex `hash` and `accountId` index
keys (42% of a send's row). Keeping those keys as bytes would save that; not
done (IndexedDB key paths are strings here, and the win is small next to §7a).

## 3. One device, per retention window

The table shows own history (device column above) for an account aged 50 years.
It includes the open block and, for finite windows, all 50 yearly checkpoints;
that is conservative, since a device needs only the latest one.

| profile | 1 y | 2 y | 5 y | 10 y | 25 y | forever (at 50 y) |
|---|---:|---:|---:|---:|---:|---:|
| idle | 57 KB | 65 KB | 89 KB | 129 KB | 249 KB | 401 KB |
| typical | 780 KB | 1.5 MB | 3.6 MB | **7.2 MB** | 18 MB | 36 MB |
| heavy | 24 MB | 48 MB | 119 MB | **238 MB** | 595 MB | 1.2 GB |
| machine | 343 MB | 685 MB | 1.7 GB | **3.3 GB** | 8.4 GB | 17 GB |
| typical + provider | 1.2 MB | 2.3 MB | 5.8 MB | 11.5 MB | 29 MB | 57 MB |

The next table shows **how many years of own history fit** in each ASSUMED
chain-data budget.

| profile | IoT 4 MB | phone 1 GB | Pi 32 GB card (20 GB usable) | Pi 128 GB card (100 GB usable) |
|---|---:|---:|---:|---:|
| idle | 505 | 130,906 | — | — |
| typical | 5.5 | 1,435 | 28,693 | 143,465 |
| heavy | 0.2 | **43** | 861 | 4,304 |
| machine | **0.012 (~4 days)** | **3.0** | 60 | 299 |

*Before* (hex-in-JSON): typical 10 y was 25 MB, heavy 842 MB, machine 11.8 GB;
a phone held 12 heavy years and 0.84 machine years.

**Verdict for devices.** Ten years or more is easy for any human on a phone,
heavy users included. For a machine, ten years is a Pi-class job; a phone keeps
about three. An IoT-class machine account cannot hold its own history, so it
must run on checkpoint plus head and leave history to archives. Retention only
bounds *time*. The one device term that grows with *N* is the shard
subscription (§7a).

**Falsifiers.**
- H-R1 ("ten typical years fit a phone") is falsified if a real account
  averages more than ~430 tx/day (DERIVED from the heavy row: 43 years at
  100/day; it was ~120 tx/day in hex-in-JSON); the threshold scales linearly.
- H-R2 ("a 1 tx/min machine cannot keep a year on IoT") is falsified only if
  its device bytes per year drop below 4 MB, which is 86× below today. Binary
  encoding (3.5× on the device) did not come close; the rate would also have to
  fall below about one transaction every 1.5 hours.

Both are asserted in the test.

## 4. Archive tier and full mirrors, per window

This reuses `archival.ts`: K holders per account by rendezvous over an open
fleet of S nodes. The max/avg load balance is **MEASURED at 1.16** (8,000
accounts, 128 nodes, K = 4). K = 4 is ASSUMED, as in `archival.test.ts`.
Capacity is ASSUMED at 100 GB per node, a Raspberry Pi with a 128 GB card. Bytes
are relay archive records (binary, §1; they were canonical JSON here before,
and the relay's real hex-in-JSON rows were ~2.4× that). The population mix is
ASSUMED:
- *humans*: 40% idle, 55% typical, 5% heavy. Average 679 KB per account-year
  (1.7 MB canonical).
- *with machines*: the same, plus 1% machine accounts. Average 2.1 MB per
  account-year (5.3 MB canonical).

Each cell is **full mirror / Pi-class archive nodes needed for K = 4**.

*Humans:*

| N | 1 y | 2 y | 5 y | 10 y | 25 y | forever (50 y) |
|---|---|---|---|---|---|---|
| 10⁶ | 694 GB / 33 | 1.3 TB / 63 | 3.2 TB / 150 | 6.4 TB / 300 | 16 TB / 750 | 32 TB / 1.5k |
| 10⁸ | 68 TB / 3.2k | 131 TB / 6.2k | 321 TB / 15k | 637 TB / 30k | 1.5 PB / 75k | 3.1 PB / 150k |
| 10¹⁰ | **6.6 PB / 320k** | 13 PB / 620k | 31 PB / 1.5M | **62 PB / 3.0M** | 155 PB / 7.5M | 309 PB / 15M |

*With 1% machines:* every cell is about 3.1× larger. At 10¹⁰, 1 year is 20 PB
(970k nodes) and 10 years is 195 PB (9.5M nodes).

*Before* (canonical bytes): 10¹⁰ humans was 16 PB / 780k for 1 year and
156 PB / 7.6M for 10.

**Verdict for archives.**
- Per-node bytes are fixed by declared capacity. The window sets how many nodes
  the network needs, linearly (H-R3, asserted).
- At 10¹⁰ humans, 1 year needs one 100 GB archive node per ~31,000 accounts.
  Ten years needs one per ~3,300 (0.03% of accounts).
- **We do not know** what fraction of accounts will volunteer an archive node,
  so whether 10 years is "easy" at 10¹⁰ is unmeasured. It is a participation
  question, not a protocol limit.
- At 10⁶–10⁸ any window up to 25 years is unremarkable.
- *Falsifier:* if fleet size were not ∝ window at fixed N, H-R3 fails. The test
  asserts 10 y / 1 y = 10.0.

## 5. What pruning breaks in this codebase

### 5.1 Demonstrated (MEASURED, `probePruning`, shipping verifiers)

The probe uses a 256-block chain with a send at index 220, and the holder keeps
only the last 56 blocks.

| holder keeps | G2 packet (`verifyPacket`) | fresh `AccountStore` takes the tail |
|---|---|---|
| everything (control) | ✓ | — |
| open block + in-window bodies (prefix bodies **and leaves** dropped) | ✗ "open block is not committed by the head accumulator root" | ✗ "missing prior chain (genesis not seen yet)" |
| open block + **every 32-byte leaf hash** + in-window bodies | ✓ | ✗ (still needs genesis-forward replay) |

Keeping only the leaf hashes (34 KB/yr typical, 16 MB/yr machine) saves G2. It
does not save bootstrap, and it still grows forever.

### 5.2 Read from the code

| what | why it needs old history today | under pruning it needs |
|---|---|---|
| **Balance** | Every block carries its post-state `balance` (`block.ts:89`). Send and receive check only against the head (`block-rules.ts:47`, `:51`), so *new* blocks never need history. Conservation from genesis (`block-rules.ts:26`) can only be audited by replaying the full chain. `verifyAccountHead` returns the head balance as *claimed* (`light-verify.ts:26`, `:68`). | Checkpoint restates the balance at its cut. Whoever certifies it must have replayed the segment, because after pruning nobody can. |
| **G2 head proofs** | Relay `buildHeadProof` refuses unless it holds a contiguous chain from index 0 (`relay/block-queries.ts:25`, `:41`). `verifyAccountHead` proves the open as leaf 0 under the head root (`light-verify.ts:55-66`). | Either keep leaf hashes forever, or rebase: leaf 0 of a new segment = the checkpoint, and the head proof becomes {open, certified checkpoint, head}. |
| **Pending sends** | `/pending-sends` lists every send ever addressed to `pub` (`relay/block-queries.ts:88-89`). The client keeps `claimedSends` forever (`engine-ledger.ts:63`, `:592`). | A claim window. A send is receivable only while the sender's segment holding it is still provable. After that, no packet can be built, so it cannot be claimed (**burned**, or returned; Lucian to decide). The recipient's claimed set then needs to remember only ~2 segments. This avoids any cross-signer timestamp (PROPOSALS T3). |
| **Double-claim guard** | See §5.3: it is already missing at consensus. | The checkpoint commits to sends claimed in the live segments (`claimedSendsRoot`). The rule is checked by whoever validates the recipient's chain. |
| **Fraud / equivocation** | `CHALLENGE_WINDOW_MS` is 5 s (`ledger/engine/types.ts:59`). Freezes are memory-only (`engine-ledger.ts:70`). The relay height index grows forever (`relay/engine-blocks.ts:27`). | A 1-year window is far wider than 5 s, so fraud proofs are untouched. A segment may be pruned only **after its checkpoint is final** plus the challenge window. A frozen account gets no checkpoint. Two checkpoints at one `seq` are equivocation evidence (same shape as `fraud.ts`). The height index becomes bounded. |
| **NFT custody and provenance** | Ownership is derived from per-token custody, the latest own-chain block touching the token (`nft-state.ts:43`). `nft-send` and `nft-burn` check `nftOwner` (`block-rules.ts:80`, `:96`). A token's content lives only in the minter's `nft-mint`, served by `buildTokenProof` from a contiguous minter chain (`relay/block-queries.ts:66`). | Lucian scoped pruning to *financial* transfers. Still, a pruned custody block or mint orphans a live token. The checkpoint must carry the held tokens: (tokenId, minter, mint hash, contentRef), with a custody root. |
| **Storage settlement** | `lastSettledPeriod` and per-reader `settledBytes` baselines are rebuilt by replay (`provider-ledger.ts:141`, `:144`, `:268`, `:373`). | The checkpoint carries `lastSettledPeriod` plus the baseline root. Settles already commit `serviceRoot` over exactly those baselines (`network/storage/economy.ts:287`). |
| **Delta sync and bootstrap** | `serveDelta` slices from `haveIndex + 1` (`node/delta-sync.ts:22`). `AccountStore`, `ArchivingStore` and `EngineLedger` all refuse a chain without its genesis (`account-store.ts:76`, `archiving-store.ts:57`, `engine-ledger.ts:566`). | A new entry point, "apply from a certified checkpoint", for all three. |
| **Snapshots** | `snapshot.ts` ships {open, head, open-inclusion} per account. | Works unchanged if the head proof is checkpoint-rooted. |
| **Identity** | The open block holds the commitment and attestation quorum, the Sybil anchor (`light-verify.ts:40-46`). | **Never pruned.** It is 1.3 KB per account for life. |
| **`ArchivingStore`** | Its archived-ref map grows forever (`archiving-store.ts:74`). | Bounded by the window. |

### 5.3 Found on the way: a held send can be received twice (MEASURED)

Steps: one ledger, with Alice → Bob send 100, and Bob receives it (balance +100).
A validator holding both chains replays them. Then Bob hand-signs a **second**
`receive` naming the same `sourceHash`.
- Result: `addBlock` returns `{success: true}` and Bob's balance at the
  validator is +200.
- Cause: `checkLinkedBlock` checks that the source *matches*
  (`block-rules.ts:54-56`) but never that it is *unclaimed*. `claimedSends` is
  written (`engine-ledger.ts:592`) but never read by a rule.
- `counterparty-claim.test.ts:100` covers only the local creator path
  (`createReceive`).
- This is distinct from **S30/D16** (a source nobody holds). D16's fix ("credit
  once the source is held") does not close it.
- The probe is a ~40-line tsx script driving `EngineLedger`. It was not
  committed (the engine sim cannot import the app ledger). It should become an
  `it.fails` in `src/ledger/` next to S30's.

## 6. The minimal mechanism: a yearly checkpoint (the concatenated record)

This is proposed, not built. It is measured only for size (`CheckpointCandidate`,
981 B).

**Shape.** One per account per rotation. It is signed by the account and
certified by the account's shard committee (`consensus/finality.ts`, the same
votes that finalize blocks). Its fields:

```
{ accountId, seq, prevCheckpoint,            ← the chain of these is the concatenated record
  openHash,                                  ← identity anchor (open never pruned)
  throughIndex, throughHash, accumulatorRoot, balance, timestamp,   ← the cut
  lastSettledPeriod, serviceRoot,            ← storage baselines
  nftCustodyRoot, profileRoot,               ← held tokens, username/pqPub/…
  claimedSendsRoot,                          ← double-claim guard for live segments
  signature }
```

**What consensus must check** before certifying:
1. `throughHash`, `accumulatorRoot` and `balance` equal the signed block at
   `throughIndex`.
2. `seq = prev.seq + 1` and `prevCheckpoint` links. One checkpoint per `seq`;
   two is equivocation evidence and freezes the account.
3. Every root is re-derived by replaying the segment. Only holders of the
   segment can do this (the account's K archive holders and the committee), so
   **certification must happen before pruning**.
4. The account is not frozen.

**Rotation rule.** Keep the previous segment until its checkpoint is final, plus
the fraud-proof window, plus one rotation (so pending sends get a full window).
Then drop bodies and leaves. The next segment's accumulator starts with the
checkpoint as leaf 0, so per-block accumulator work and every proof are bounded
by the window, not the account's age. That fixes §7c without an MMR.

**Cost.**
- Each checkpoint is 981 B. One account for 50 years carries 49 KB of them, and
  a device needs only the latest.
- At 10¹⁰ accounts that is ~9.8 TB of new checkpoints per rotation, network-wide
  (×K across holders).
- A worst-case committee certificate (43 × 500 B) would make it ~225 TB per
  rotation. Signature aggregation would shrink that, but it is not in the
  codebase.
- The certificate is the expensive part, not the record.

**Choices for Lucian.**
- Window length. 1 year is sufficient; the numbers say humans afford 10+.
- What happens to a send nobody claims within its window: burn it or return it.
- Whether the checkpoint chain is itself kept forever, or only the latest plus
  archive copies.
- Whether non-financial blocks (NFT, update, storage-register) are pruned with
  the rest. That is simpler, with the checkpoint carrying their state, but it
  goes beyond the "financial only" scope.

## 7. Two shipping costs no window fixes

**(a) Shard subscription (CODE + DERIVED).**
- The client subscribes to its own account's shard (`network/node.ts:239`) and
  to each sender's shard (`network/node/claims.ts:140`).
- It persists every block the ledger accepts there
  (`network/node.ts:315-317`), which is every account in the shard whose genesis
  it has seen.
- At 10¹⁰ with 4,096 shards, one shard is 2.4M accounts. For the human mix
  that is ~188 blocks/s, **~55 KB/s of gossip** and **~3.7 TB/yr persisted, per
  subscribed shard** (binary, DERIVED; ~275 KB/s and ~13 TB/yr in hex-in-JSON).
  At 10⁸ it is 38 GB/yr.
- ARCHITECTURE §6.1 marks `engine-blocks/{shard}` "✓ interest-scoped" and §12.1
  calls O(N/shards) a committee-only residual. For persistence and inbound
  gossip, every client pays it.

**(b) Accumulator work (MEASURED + DERIVED).**
- `AccountAccumulator` keeps every leaf and recomputes the RFC-6962 root from
  all of them on every check (`accumulator.ts:97`, `:119`). Its own header calls
  it a reference implementation.
- MEASURED on this machine: 4.4 ms per block check at 1,024 leaves and 64 ms at
  16,384 (~2 µs per hash).
- DERIVED: a heavy account at 10 years takes **1.4 s per block**; a 1 tx/min
  machine at 10 years takes **~21 s per block**.
- The relay's `buildHeadProof` rebuilds the whole accumulator *per request*.
- A checkpoint-rooted segment (§6), or an MMR frontier, bounds all of this.
  "Forever" does not.

## 8. Reproduce

```
npx vitest run src/engine/sim/chain-retention.test.ts --reporter=verbose
```

Every ASSUMED input is an exported constant in `chain-retention.ts`
(`PROFILES`, `MIXES`, `DEVICE_BUDGETS`, K, node capacity,
`FOREVER_HORIZON_YEARS`). Change one and re-run. Timings in §7b are this
machine's; a Pi will be slower (unmeasured).
