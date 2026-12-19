# Chain retention: keep financial history 1 year, or 10+?

> **Status, 2026-12-19.** Research for Lucian. **Nothing here is decided.** Code
> read at `583dc88`. Sim: `src/engine/sim/chain-retention.ts` (+ `.test.ts`, run
> with `npx vitest run src/engine/sim/chain-retention.test.ts --reporter=verbose`
> to see the tables). No production code changed.

Lucian's idea: don't keep financial transactions forever. Keep each account's
history for 1 year, rotated into "a concatenated record of some kind that
tracks every update/change". Question: what does that buy, can we keep 10 years
or more, and what does pruning break?

**Labels.** MEASURED = bytes or times from running the shipping code. ASSUMED =
an input nobody measured (each is a parameter in the sim). DERIVED = arithmetic
on the two. CODE = read, with file:line.

## 0. Answer

1. **On one device, our own history is not the problem for humans, so 10 years
   is easy.** A typical account (3 tx/day, ASSUMED) costs its device
   **2.5 MB/yr**. Ten years is 25 MB, under 3% of a 1 GB phone budget. A heavy
   human (100 tx/day) takes 84 MB/yr; ten years (842 MB) just fits the phone and
   is small on a Raspberry Pi. **25 years or more is fine for humans on a Pi**
   (DERIVED, §3).
2. **Machines are what retention has to be designed for.** At 1 tx/min, an
   account writes **1.2 GB/yr** on its device. A 4 MB IoT device holds **about a
   day** of history whatever the window. A phone budget holds less than a year.
   A 32 GB Pi holds 17 years. So a machine account either keeps only a
   checkpoint plus a few days, or leaves its history to the archive tier.
3. **What the window really decides is the archive tier, and the cost is
   linear.** At 10¹⁰ human accounts, each retained year is **~16 PB** for one
   full copy. With K = 4 copies that needs about 780,000 archive nodes the size
   of a 100 GB Pi (one per ~13,000 accounts). Ten years is 156 PB and **7.6 M
   such nodes (one per ~1,300 accounts)**. Forever, evaluated at 50 years, is
   777 PB and 38 M nodes, and it keeps growing. Adding a 1% machine population
   triples every figure.
4. **At 10¹⁰, no window lets one machine mirror everything.** One year is
   already 16 PB. A full mirror is a single disk only up to about 10⁶ accounts
   (1.6 TB per year retained). Lucian's point holds, and the reason is that
   **the K-of-S archive turns retention into a fleet-size question.** At 10⁶
   accounts it is not a question at all.
5. **The encoding is a bigger lever than the window.** Every shipping store and
   the wire carry blocks as hex inside JSON: a 679 B send becomes a 1,559 B
   IndexedDB row. A schema-positional binary encoding is about 265 B (DERIVED,
   not built), **5.9× smaller**. That buys roughly 6 years of history for the
   price of 1.
6. **Pruning is possible but not free.** With bodies simply dropped, G2 head
   proofs and delta sync fail (MEASURED, §5), and so do several state rules. The
   minimal fix is a signed, committee-certified **yearly checkpoint per
   account**. Its measured size is **981 B**. The chain of checkpoints *is* the
   concatenated record (§6).
7. **Side findings to raise (not caused by retention, but they change the
   numbers):**
   - **(a) Clients persist whole subscribed shards.** The engine-block topic is
     per-shard, and the client saves every block it accepts on its own shard and
     on its senders' shards. That cost is O(N/4096): **13 TB/yr per subscribed
     shard at 10¹⁰** (DERIVED). No retention window fixes this.
   - **(b) A send that is held can be received twice.** `addBlock` checks that a
     receive matches its source send, but not that the send is unclaimed.
     MEASURED, §5.3. This is not S30/D16, which cover a source that *nobody*
     holds.
   - **(c) The reference accumulator costs O(chain) per block.** It recomputes
     the root from every leaf. At 1 tx/min, ten years means ~20 s of hashing per
     new block on this machine. "Forever" is a CPU leak as well as a disk leak.

## 1. What a block costs (MEASURED)

These are real signed blocks, built with the fields `EngineLedger`'s creators
write (`src/ledger/engine-ledger.ts:229-530`). The engine's `AccountStore`
accepts every one (signature, linkage, accumulator root). Settles are accepted
by the shipping `ProviderLedger.validate`. The open block carries 2 attestations
(`REQUIRED_ATTESTERS`). Field contents are ASSUMED: a 12-character username, a
20-character NFT name, a UUID device id and a 12.5 UNIT amount.

| block | canonical (archive / CID) | IndexedDB row (client) | gossip `{blockHex,_gen}` | relay row | binary (DERIVED) |
|---|---:|---:|---:|---:|---:|
| open | 1,298 | 2,797 | 2,620 | 2,822 | 519 |
| update (username) | 591 | 1,383 | 1,206 | 1,410 | 226 |
| **send** | **679** | **1,559** | **1,382** | **1,665** | **265** |
| **receive** | **760** | **1,721** | **1,544** | **1,749** | **297** |
| nft-mint | 754 | 1,709 | 1,532 | 1,815 | 294 |
| nft-send | 744 | 1,689 | 1,512 | 1,876 | 281 |
| nft-receive | 824 | 1,849 | 1,672 | 1,958 | 313 |
| nft-burn | 632 | 1,465 | 1,288 | 1,571 | 235 |
| storage-register | 642 | 1,485 | 1,308 | 1,522 | 249 |
| storage-settle, 3 receipts (reader floor) | 2,020 | 4,241 | 4,064 | 4,277 | 818 |
| storage-settle, 16 receipts | 7,273 | 14,747 | 14,570 | 14,783 | 3,054 |
| storage-settle, 256 receipts (cap) | 104,234 | 208,669 | 208,492 | 208,705 | 44,334 |

- **Where each encoding comes from.**
  - canonical = `encodeBlock` (`engine/core/block.ts:213`), what `BlockArchive`
    stores.
  - IndexedDB row = `saveEngineBlock` (`network/p2p/store.ts:289-298`), with
    `blockHex` holding the hex of the canonical bytes.
  - gossip = `publishEngineBlock` (`network/libp2p-network.ts:699-703`), before
    libp2p framing.
  - relay row = `EngineRow` (`relay/engine-row-store.ts:21`), which the relay
    keeps in RAM and rewrites as one JSON file (`relay/engine-blocks.ts:93`).
- **The proof envelope is 302 B of every block**: `accumulatorRoot` + `hash` +
  `signature` with their JSON keys. That is 44% of a send.
- Hex-in-JSON more than doubles every stored and gossiped block. The binary
  column is an estimate (hex as raw bytes, field names dropped, `hash` omitted
  because it can be recomputed). It is not an encoding that exists.
- A settle at the receipt cap is 150× a send. Twelve of them a year double a
  typical account's bytes (§2).
- The candidate checkpoint (§6) is **981 B**. One committee vote is **500 B**
  (`castCommitteeVote`). A worst-case certificate is 43 votes (⌈⅔·64⌉ seats),
  **22.5 KB** in total.

## 2. Per account per year (ASSUMED activity, DERIVED bytes)

Profiles are ASSUMED: half the transfers are sends and half are receives; each
transfer is one block on this account's chain. "Device" counts the own IndexedDB
rows **plus the foreign send each receive persists**. Proof-claimed blocks must
be persisted (ARCHITECTURE §4.3; `restoreVerifiedBlock`,
`engine-ledger.ts:723`). The proof packet itself is dropped after use.

| profile (ASSUMED) | blocks/yr | canonical | relay rows | **device** | leaf hashes only | binary |
|---|---:|---:|---:|---:|---:|---:|
| idle, 1 tx/month | 12 | 8.4 KB | 20 KB | **28 KB** | 384 B | 3.3 KB |
| typical, 3 tx/day | 1,095 | 769 KB | 1.8 MB | **2.5 MB** | 34 KB | 301 KB |
| heavy, 100 tx/day | 36,500 | 25 MB | 59 MB | **84 MB** | 1.1 MB | 9.8 MB |
| machine, 1 tx/min | 525,600 | 361 MB | 856 MB | **1.2 GB** | 16 MB | 141 MB |
| typical + storage provider (12 settles @256 receipts) | 1,107 | 1.9 MB | 4.2 MB | **4.9 MB** | 35 KB | 820 KB |

## 3. One device, per retention window

The table shows own history (device column above) for an account aged 50 years.
It includes the open block and, for finite windows, all 50 yearly checkpoints;
that is conservative, since a device needs only the latest one.

| profile | 1 y | 2 y | 5 y | 10 y | 25 y | forever (at 50 y) |
|---|---:|---:|---:|---:|---:|---:|
| idle | 79 KB | 107 KB | 192 KB | 334 KB | 760 KB | 1.4 MB |
| typical | 2.6 MB | 5.1 MB | 12.7 MB | **25 MB** | 63 MB | 126 MB |
| heavy | 84 MB | 169 MB | 421 MB | **842 MB** | 2.1 GB | 4.1 GB |
| machine | 1.2 GB | 2.4 GB | 5.9 GB | **11.8 GB** | 30 GB | 59 GB |
| typical + provider | 5.0 MB | 9.9 MB | 25 MB | 49 MB | 123 MB | 246 MB |

The next table shows **how many years of own history fit** in each ASSUMED
chain-data budget.

| profile | IoT 4 MB | phone 1 GB | Pi 32 GB card (20 GB usable) | Pi 128 GB card (100 GB usable) |
|---|---:|---:|---:|---:|
| idle | 143 | 36,980 | — | — |
| typical | 1.6 | 405 | 8,106 | 40,528 |
| heavy | 0.0 | **12** | 243 | 1,216 |
| machine | **0.003 (~1 day)** | **0.84** | 17 | 84 |

**Verdict for devices.** Ten years or more is easy for any human on a phone,
heavy users included (just). For a machine, it is a Pi-class job. An IoT-class
machine account cannot hold its own history, so it must run on checkpoint plus
head and leave history to archives. Retention only bounds *time*. The one device
term that grows with *N* is the shard subscription (§7a).

**Falsifiers.**
- H-R1 ("ten typical years fit a phone") is falsified if a real account
  averages more than ~120 tx/day (DERIVED from the heavy row: 12.2 years at
  100/day); the threshold scales linearly.
- H-R2 ("a 1 tx/min machine cannot keep a year on IoT") is falsified only if
  its device bytes per year drop below 4 MB, which is 300× below today. Binary
  encoding (5.9×) does not come close; the rate would also have to fall below
  about one transaction an hour.

Both are asserted in the test.

## 4. Archive tier and full mirrors, per window

This reuses `archival.ts`: K holders per account by rendezvous over an open
fleet of S nodes. The max/avg load balance is **MEASURED at 1.16** (8,000
accounts, 128 nodes, K = 4). K = 4 is ASSUMED, as in `archival.test.ts`.
Capacity is ASSUMED at 100 GB per node, a Raspberry Pi with a 128 GB card. Bytes
are canonical (a relay row costs ~2.4× more, §1). The population mix is
ASSUMED:
- *humans*: 40% idle, 55% typical, 5% heavy. Average 1.7 MB per account-year.
- *with machines*: the same, plus 1% machine accounts. Average 5.3 MB per
  account-year.

Each cell is **full mirror / Pi-class archive nodes needed for K = 4**.

*Humans:*

| N | 1 y | 2 y | 5 y | 10 y | 25 y | forever (50 y) |
|---|---|---|---|---|---|---|
| 10⁶ | 1.6 TB / 78 | 3.2 TB / 150 | 8.0 TB / 380 | 16 TB / 760 | 40 TB / 1.9k | 80 TB / 3.8k |
| 10⁸ | 164 TB / 7.8k | 323 TB / 15k | 800 TB / 38k | 1.6 PB / 76k | 3.9 PB / 190k | 7.8 PB / 380k |
| 10¹⁰ | **16 PB / 780k** | 32 PB / 1.5M | 78 PB / 3.8M | **156 PB / 7.6M** | 389 PB / 19M | 777 PB / 38M |

*With 1% machines:* every cell is about 3.1× larger. At 10¹⁰, 1 year is 49 PB
(2.4M nodes) and 10 years is 490 PB (24M nodes).

**Verdict for archives.**
- Per-node bytes are fixed by declared capacity. The window sets how many nodes
  the network needs, linearly (H-R3, asserted).
- At 10¹⁰ humans, 1 year needs one 100 GB archive node per ~13,000 accounts.
  Ten years needs one per ~1,300 (0.08% of accounts).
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
  that is ~188 blocks/s, **~275 KB/s of gossip** and **~13 TB/yr persisted, per
  subscribed shard**. At 10⁸ it is 134 GB/yr.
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
