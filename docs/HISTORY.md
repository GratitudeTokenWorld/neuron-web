# NeuronWeb history — the dated trail behind the architecture

> **What this file is.** [ARCHITECTURE.md](ARCHITECTURE.md) describes the system
> as it is now. This file holds how it got there: superseded designs, bug
> post-mortems, test-run tables, "where this stands" status logs, the original
> neuronchain survey, the step-by-step G1/G2/G3 narratives, and screening
> write-ups that ended in a verdict. It was split out of ARCHITECTURE.md on
> 2026-09-26 (Lucian's call); the text below was moved, not rewritten, so each
> passage still speaks in the tense of the day it was written.
>
> **It is not the authority on decisions.** [DECISIONS.md](DECISIONS.md) is —
> this file links to its entries rather than restating them. The storage-payment
> reasoning trail is [CUSTODY-PROOFS.md](CUSTODY-PROOFS.md); defects that shipped
> are catalogued as screening rules in [SCREENING.md](SCREENING.md).
>
> Organised by subsystem, oldest first within each. Where the code has since
> moved, a dated note says so; the rule is that a superseded passage is marked,
> never silently edited.

---

## 1. Origins and plan

### 1.1 The neuronchain survey (the original "Context")

*Written at the start of the re-platforming; describes `../neuronchain`, the app
this repo succeeded.*

NeuronChain today is a **full-replication, browser-as-full-node** P2P blockchain:
every node stores all blocks/accounts/file-index in RAM + IndexedDB and receives
every write via gossip. A code-grounded audit (this session) put its realistic
ceiling in the **low thousands of concurrent users** — ~5–6 orders of magnitude
short of 1B. The current feature set is otherwise strong: an optimistic
conflict-only DAG ledger with payments, libp2p networking, a content-addressed
distributed media store, and a cryptographically sound face+PIN+post-quantum
identity/recovery layer.

**Goal of this document** (as first written): a *reference architecture* showing
how the **current features** can be re-expressed so the core scales to 10B
users. Success = a credible, benchmarkable architecture where **per-node cost is
bounded by the data a node actually cares about, not by total network size.**

The document was originally written as a roadmap for a separate build; the
design held verbatim, and was then implemented in this very repo.

**What the survey found already sound** — the parts of neuronchain carried over:

- Optimistic + conflict-only DAG voting model (`core/vote.ts` — *since deleted with the legacy vote path*)
- Independent per-account chains + IDB `byAccount`/version indexes + incremental sync
- Snapshot bootstrap pipeline (`core/snapshot.ts` — *deleted 2026-10-17, ARCHITECTURE.md §13 S23*)
- Content-addressed chunked media store + HTTP-over-WebRTC CDN ([smoke-store.ts](../src/network/smoke-store.ts))
- Face+PIN+relay-share recovery (the v3 custody split — **not** the v2 combined key, which was PIN-strength only; see §6.2 below), attempt-state, post-quantum keys ([face-store.ts](../src/core/face-store.ts), [account.ts](../src/core/account.ts))
- Generalizable signed-credential quorum (`TypedAttestation` + `checkQuorum`, `engine/core/attestation.ts`)
- Spot-check/receipt repair ([storage-manager.ts](../src/network/storage-manager.ts)). *(The storage-reward economics once listed here were self-metered and are deleted — §5.1 below.)*

### 1.2 The browser-only goal, dropped (2026-06)

The participation model (ARCHITECTURE.md → §2) superseded the earlier "runs
entirely in the browser" framing. That goal was **explicitly dropped**: a
browser physically cannot accept inbound connections (NAT), stay online past
tab-close, or escape its storage quota, so a durable, reachable network *always*
needs some always-on component (the relay was already that). The real goal is
**decentralization, achieved through diversity of hardware/software**, not
browser-purity.

### 1.3 Target raised 1B → 10B (2026-08-09)

The design was written against 1B. The measured baseline (§2.1) projected it at
10B and it held. Where "1B" appears in the older prose in this file, read it as
the era the text was written in, not the ceiling.

### 1.4 The migration plan (phases 0–4, as written)

*The plan each phase was built against. Status is in §1.5 and in
ARCHITECTURE.md → Build status.*

Each phase is independently benchmarkable; do not advance until its invariant holds.

- **Phase 0 — Foundations.** Large synapse space + partition keys; per-account
  Merkle accumulator in block header; light-client verification protocol;
  identity-commitment registry schema; typed-attestation credential format.
  *Validate:* a light client verifies a followed account's head from a proof
  alone.
- **Phase 1 — Partial replication + discovery.** Selective shard/follow
  subscription; DHT server-mode + content routing; account-scoped delta sync;
  per-shard snapshots. *Validate:* per-node memory/bandwidth flat as simulated N
  grows 10×→100×→1000×.
- **Phase 2 — Sharded consensus + identity.** Per-shard vote topics + shard
  committees; pluggable attestation quorum; global dedup via commitments.
  *Validate:* fork resolution stays shard-local; same identity cannot mint a 2nd
  account across many attesters.
- **Phase 3 — Storage CDN + tiered nodes.** Provider + file discovery that no
  node holds globally (shipped as verified archive queries, `GET /providers` and
  `GET /files`; DHT provider records remain the long-term form — ARCHITECTURE.md
  → §8.5); interest-scoped file announcements; quota-guarded chunked media;
  super-node archival pinning + GC; **replica leases + rejoin cleanup**.
  *Validate:* 100MB+ media works; file discovery `O(log N)`; index size
  independent of total files; and the flow property — under continuous churn,
  every CID keeps `REDUNDANCY_TARGET` *verified-live* replicas, a node returning
  after `MAX_OFFLINE` stops counting toward redundancy (it keeps its bytes as
  uncounted spares since the 2026-09-21 reversal), and per-node storage stays
  bounded by declared capacity through `planEviction` rather than by everything
  it ever held.
- **Phase 4 — Scale hardening.** Relay federation/directory — including
  **archive backfill between relays**, which does not exist today: the
  peer-relay poll syncs only the reset *generation*, so a relay that was down
  when a block was gossiped never learns it. That is general (sends, mints,
  account records, storage departures — anything from the outage window), not a
  storage problem, and it is bounded rather than dangerous: every archive answer
  is client-verified, clients take the UNION across relays, and a client's next
  full publish re-seeds whatever a relay missed. *(Built 2026-09-21 —
  ARCHITECTURE.md → §6.3.)*

  **Build it demand-driven, never as a rejoin sync.** A relay that syncs its
  whole archive on restart is `O(archive)` — the invariant violated on the
  answering side, which is the mistake this document exists to stop. Instead, a
  relay asked for something it does not hold (`/resolve` miss, `/head-proof`
  miss) asks its PEERS at that moment: `O(actual queries)`. It reuses
  `engine-delta-req`, which relays already serve but never make, and every block
  is hash+signature checked on ingest so a lying peer cannot inject anything.
  Same "verify and repair on use, not by watching" shape as the storage repair
  loop (ARCHITECTURE.md → §11, principle 3).

  Also: incentive payouts to
  super-nodes/relays — paid for **proven, current custody only**, so an offline
  node earns nothing for bytes the network has re-homed and stale parked copies
  cannot farm rewards; adaptive limits/compression; security
  bounds. *Validate:* sustained load test at target write rates with the
  invariant intact, and a storage node that goes offline stops earning within
  `MAX_OFFLINE`. *(As built for storage: payment is per byte served, so an
  offline node stops earning the moment nobody can read from it, and stops
  counting toward redundancy within `MAX_OFFLINE`.)*

### 1.5 Where this stood (status log, 2026-08-15, amended to 2026-09-23)

Phase status against the plan above, as last maintained in ARCHITECTURE.md.

| Phase | State | Evidence |
|---|---|---|
| 0 — Foundations | **done** | `src/engine/core` — accumulator, light-verify, identity/nullifier, attestations, partition |
| 1 — Partial replication + discovery | **done** | `src/engine/node` — delta sync, archival tiering, snapshots; was live on the cloud relays until they were deleted 2026-09-23 |
| 2 — Sharded consensus + identity | **done** | `src/engine/consensus` (11 modules / 12 test files); 2-of-2 attester quorum exercised in TESTPLAN T1 |
| 3 — Storage CDN + tiered nodes | **STARTED 2026-08-10; parity 2026-08-15; repair, handoff, file index and S3 2026-08-15** | backend seam: `BlockBackend` + `MemoryBackend` (engine), a filesystem adapter and an **opt-in S3-compatible** one (`src/storage`, zero-dependency SigV4 pinned to AWS's published vectors). Provider economy on-chain: `storage-*` engine block types (four then; since 2026-09-22 register/deregister/settle), `provider-ledger.ts` (registry + **lease liveness** + settlement validation), provider **discovery** by verified archive query (`GET /providers`). Custody policy in `content/custody.ts` — live-only replica counting, lapsed-holder repair, rejoin handling (discard then; keep-as-spare since 2026-09-21), population-scaled jittered cadences, demand-scaled serving capacity. Publish **handoff** (`awaitHandoff`/`stagingCids`, staging persisted). File index off the global topic → `GET /files` + `file-index.ts`. Repair-vs-churn **measured** in `sim/repair.ts`. Remaining: none of the Phase-3 list |
| 4 — Scale hardening | **in progress 2026-09-21** | relay federation (`engine/net`), capped inflation (`engine/economy` — since superseded; no production caller, sims only), and **archive backfill for every store** — demand-driven, rate-limited, never a sync-on-rejoin, verified healing in production. Chains heal over gossip (`engine-delta-req` on a `/head-proof` miss); the account directory and file index heal over HTTP from peers (both already expose verified, self-signed records); inbound-transfer discovery heals by asking a peer WHICH SENDERS have sends for a recipient, then backfilling those chains. The self-metered payout was fixed 2026-09-22 (receipt-priced settlement); what was still exploitable is listed in ARCHITECTURE.md §13 (then among them the unbounded settle validator and identity unenforced at consensus, both fixed 2026-12-19: R0 and D0). Still missing: **provider-record backfill**, adaptive limits/compression, security bounds, and a live sustained load test (`sim/sustained-load.ts` is the simulation) |
| Verification | **RUN 2026-08-09** | full measured baseline + 10B projection — §2.1 |
| G1 / G2 (the two live `O(N)` violations) | **CLOSED 2026-08-10** | on-demand `/resolve` + `/pending-sends` + `/block`; proof-packet claims via `/head-proof` + `/token` (payments **and** NFTs); archive-side fork detection. Was deployed on the cloud relays (last deploy `bf5dbce`; relays deleted 2026-09-23), manual matrix green, live probe 55/55 |
| G3 (a third `O(N)` violation, found later) | **CLOSED 2026-08-15** | the global `keyblobs` topic broadcast every account's encrypted-key blob to every node — G1's shape, hidden behind a security rationale. Replaced by targeted `POST`/`GET /keyblob`. §2.4 |
| Key custody (identity, not a numbered phase) | **REWORKED 2026-08-15** | `pinVersion=3`: keys under `XOR(face, PIN, relay-held share)`, share Shamir 2-of-n across attesters, release gated by a relay-verified action sequence under server-side backoff, custody self-heals. Replaced a scheme that was PIN-strength only. §6.2 + SUPERNODE.md |

The simulation baseline has been run and extended (§2.1): the engine's block
layer holds the invariant exactly, and the harness also measures the **fix
designs** for G1 (DHT directory), G2 (counterparty proof packets) and
decentralized archival, plus a 10B projection from the measured constants — so
each fix shipped against a before/after number.

**Both gaps are now implemented, deployed and manually re-tested** (§2.2–2.3 for
the per-gap change lists). The manual E2E matrix (TESTPLAN T1–T6) passed again on
2026-08-10 through the new paths; T7 (operator reset) is exercised routinely in
dev rather than as a matrix row.

What the manual runs surfaced — all fixed, and all instructive, because each
was a *consequence* of removing an O(N) crutch rather than a bug in the new
mechanism:

| Symptom | Cause | Fix |
|---|---|---|
| Offline transfer never claimed | offline discovery had been free-riding on the O(N) accounts firehose (a recovered device learned every account, so the startup refresh pulled every chain) | `GET /pending-sends` — interest-scoped inbound discovery |
| Search returned nothing | interest-scoped views rarely hold a searched block | `GET /block` archive fallback, verified client-side |
| Recovered account froze itself | claimed before its own chain finished syncing → self-fork = double-spend evidence | `ownChainIsCurrent` interlock on every claim path |
| Transfer routed to a destroyed account | stale pre-reset record survived locally and outranked the live one | generation filter at the cache boundary + relay-first username resolution + newest-registration ranking |
| "Reset testnet" did nothing to the network | operator gate read only the same-origin relay | epoch/operator aggregation across relays + relay generation follower |

Next — **Phase 3's build list has been complete since 2026-08-15**, and as of
2026-09-21 it is **partly verified on the live network**. T9 and T10 now run
unattended (the specs create their own accounts via the dev-only synthetic
face), which is what turned three latent defects into findings:

| Row | State |
|---|---|
| T8 steps 1–4 — provider lifecycle | **passed (heartbeat era — superseded)**. Capacity earns nothing until bytes are held; discovery is by archive query and renders `—` for what the observer cannot know; an immediate second heartbeat is refused; and a deregister does **not** reset the heartbeat clock. The heartbeat rows no longer describe the code |
| T8 step 5 — the reward | **passed (heartbeat era — superseded)**. The `storage-reward` block it tested is deleted; settlement replaces it and needs its own row (TESTPLAN.md) |
| T9 — all steps | **pass**: handoff on two live leases, durable staging, release-then-repair, rejoin discard (since reversed to keep-as-spare), and lapsed holders not counting |
| T10 — all steps | **pass**: archives answer with their own `total`, clients hold only their own files, the migration runs once, the chip reads `—`, and a withdrawal lands as a tombstone |

Three defects and three false greens came out of running them. The defects:
the publisher never released its copy, an account record could regress to a
stale unsigned balance, and a file's first announcement could be lost with only
a 5-minute re-announce behind it. The false greens are the more instructive
half, because every one of them was a test that could not fail:

- the harness scraped CIDs from a log line that **truncates to 20 characters**,
  so every lookup keyed on one silently missed — which is what made T9 step 3
  look like broken repair and two T10 rows look like lost announcements;
- a provider lookup ran with an **empty prefix**, and `includes('')` matches
  every row, so a discovery test went green against someone else's provider;
- "the rate is 0" was asserted against the whole row, where it is satisfied by
  the 0 in "5.0 GB".

And two silent rejections were made to speak, both found the same way — by a
test waiting on a log line no code path could emit: `repairOnReadFailure` now
says why it declined, and `issueRewardsIfEligible` said why a provider was not
paid (its comment said "log and continue" and it logged nothing, while polling
every 15 s under the compressed clock). *(`issueRewardsIfEligible` was deleted
with the reward block, 2026-09-22.)*

`GET /files` was never blocked on a relay deploy — it shipped in `2f66a4c`, an
ancestor of every later deploy (the last was `bf5dbce`, before the relays were
deleted on 2026-09-23). T8 step 5's day-boundary question was closed by
`STORAGE_TIMING=fast`.

Then **Phase 4**, which is where the remaining engineering is. The migration
seam (app-layer type errors; current count in CLAUDE.md) can be paid down
alongside, per caller, as each is moved off `EngineLedger`'s DAGLedger
compatibility surface — `storage-manager.ts` was moved this way and took the
count from 182 to 123. (The `DAGLedger` class itself was deleted on 2026-09-23.)

### 1.6 The cloud relay boxes

- **2026-10-17** — three boxes rebuilt from zero, no floating IPs (`c650d7f`),
  then deleted the same day when work paused (`faf53d5`). Their addresses, for
  reference only:

  | Box | IP | peerId |
  |---|---|---|
  | `neuron-relay-1` | 81.181.166.215 | `12D3KooWA72kZDiP46qWmggSmwbm4PSFcou36uGzRPkyRePgg8dn` |
  | `neuron-relay-2` | 80.97.27.220 | `12D3KooWF1y2FfHpkhs4samCdtWFV2RfiZjvAuJ4oV3pUvkwUPbC` |
  | `neuron-relay-3` | 80.97.27.187 | `12D3KooWKE1LeYgrwDq2FtNuAcdVRH3QyoNsquE2BCntKpgk1tZV` |

- **2026-12-19** — rebuilt from zero as **two** boxes, the cheapest flavour, at
  Lucian's instruction (DECISIONS.md → 2026-10-17 table), from local
  `main` at `18c4803`; addresses in CLOUD.md → *Relay boxes*. With two instead
  of three, a production client needs both for account creation and
  fresh-device recovery. TLS the same day (Caddy on 443, nip.io hostnames, wss
  `/relay-ws`), verified: `/relay-info` ready, valid certificates on both
  hostnames, a libp2p dial over wss to each, STUN/TURN answering from outside,
  both probes passing over https.
- **2026-12-19 → 2026-12-21, updates in place** (relay and served app together;
  both probes green and restart counts steady after 60 s each time): `cae5dbe`,
  `583dc88` (D1), `d72b5df` (D0, wipe to generation 2), `a6771a4` (TLS; relay-2
  rebooted for OS updates); on 2026-12-20 `bab0f69`, `cf9dd11` (T1 presence and
  framing), `22e227c` (S40 presence gate), `be87feb` (D11), `03e3c89` at 13:24 UTC
  (D14 recovery step, no wipe; g1 73/73), `a3977b1` at 14:30 UTC (D19 checkpoints,
  wipe to generation 7, relay-1 by hand and relay-2 by the follower; g1 77/77),
  `d50ba19`, `81a25e8`, `901e852` at 20:33 UTC (sign-up retry reuses its key).
- **2026-12-20 22:35 UTC** — `da6caea` (D21 recall and UBI pot, sub-accounts,
  binary manifests) deployed to both boxes and apps with a manual wipe on both to
  generation 8 (face descriptors and nids kept, counts and bindings zeroed); 0
  unstable restarts after 60 s; g1-resolve-smoke (86 checks) and backfill-smoke
  passed.
- **2026-12-21** — both boxes removed at Lucian's instruction (`eb2e589`).
- **2026-12-26** — rebuilt as two boxes on a fresh network at generation 9
  (`47ca823`, updated in place the same day, last to `f593cc6`).
- **2026-12-28** — both boxes removed at Lucian's instruction (relay `f593cc6` plus the log lines of `701eedb`, app `9529318`),
  and rebuilt the same evening with his permission on a fresh network at generation 10 (`2add68b`).
- **2027-01-01** — three boxes twice: generation 12 (deleted 14:33) and generation 13 (16:25 to 19:42), both by the two-hour rule. The addresses
  of generation 13, for reference only: 185.104.183.48, 185.104.181.133, 185.104.181.67 (the first came back on relay-2 of generation 14).
- **2027-01-02** — three boxes again, generation 14: the price by what others keep, slices, the free-space rule, refusing a file. 10:10 to 12:10, by the two-hour rule;
  their addresses, for reference only: 185.104.183.235, 185.104.183.48, 185.104.181.19 (the first two came back as relay-2 and relay-1 of generation 15).
  The same day 13:20 to 14:58, generation 15, by the same rule: 185.104.183.48, 185.104.183.235, 185.104.181.42.

**Relay state and wipes.**
- Until 2026-12-15 only the three relay key files and the share store were
  written 0o600; the face DB, username registry and key blobs were 0o644. Since
  then `atomicWrite` defaults every state file to 0o600.
- Until 2026-12-24 the manual relay wipe kept face descriptors and nids (counts
  and bindings zeroed); since the faces-erased-by-reset decision it erases
  testnet faces like `performNetworkWipe`.
- Testnet wipes to generations 2–8: the per-generation run-log entries were
  condensed out of TESTPLAN (full text in git history at `e806414`).

### 1.7 The 2026-09-26 research as one design

*From PROPOSALS.md Part 2, where it stood until every option in it was decided
(2026-12-19). Reports: [research/2026-09-26/](research/2026-09-26/).*

Lucian asked that the options not contradict each other. Where two streams
touched, they were reconciled like this:

| shared surface | reconciled |
|---|---|
| `storage-settle` content | the settle carries the bound `periodIndex` and **only mints**; the burn moved to a per-block `storageCharge` (A) |
| timestamps | A needed T1 only, B needed T1, T2 **and T5**, C gave T1–T4. Without T5 a fresh account backdates its `open` to 1970 and claims ~691 periods of credit at once (B, measured); T5 needs the attestation to carry an issue time, so it joined D0 |
| identity | everything rests on D0; sub-account opens mint no grant (A and B agree) |
| receipts | money (`ReadReceipt`) and liveness (`StorageReceipt`, nominations only) stay separate kinds |
| custody | A decides *how many* copies; C decides *which count* (only owner-assigned holders) |

---

## 2. Scale-invariant gaps

### 2.1 Measured baseline (2026-08-09, `src/engine/sim`)

*The run that preceded G1/G2. The sim index and the decentralization law are in
ARCHITECTURE.md → §12.*

The harness was run and then **extended to cover what the original scenario was
structurally blind to**: the original `scenario.ts` routes only engine *blocks*
(no account directory → G1 invisible; no receive/counterparty path → G2
invisible). Four modules now measure each mechanism with real crypto at feasible
N, plus a projection to target scale. All are asserted in tests (`npm test`).

**1. Interest-routed blocks (`scenario.ts`) — invariants 1, 2, 4.** Per-node
cost is *exactly* the follow bound, flat across a 256× sweep
(follow=25, blocks/account=5):

| N | recv/node | store/node | KB/node | broadcast baseline | saving |
|---|---|---|---|---|---|
| 50 | 130 | 130 | 82.3 | 250 | 1.9× |
| 800 | 130 | 130 | 82.3 | 4,000 | 30.8× |
| 12,800 | 130 | 130 | 82.3 | 64,000 | 492.3× |

**2. G1 fix measured (`directory.ts`) — username directory as DHT records.**
One signed record = **328 B**; a client pays only for names it resolves (flat
16 KB for 50 names at any N), a server holds ≈ k/M of the directory, lookups
are O(log M) hops. Control: today's global `accounts` topic costs every node
the whole directory — and the *live* record is **4,889 B** (dominated by
`pqPub`/`pqKemPub`, which don't belong in a directory), re-published by every
node for every account it holds on a 20 s tick with an unconditional IDB write
per receipt. G1 is worse than "O(N) once"; it is O(N) per tick.

| N / servers | client KB | gossip baseline KB | server share | hops avg/max |
|---|---|---|---|---|
| 4,000 / 32 | 16.0 | 1,281 | 34.2% | 2.4 / 4 |
| 16,000 / 128 | 16.0 | 5,125 | 12.0% | 3.2 / 6 |
| 64,000 / 512 | 16.0 | 20,500 | 3.6% | 4.3 / 7 |

**3. G2 fix measured (`counterparty.ts`) — verify by proof, drop the chain.**
Real signed chains, real RFC-6962 proofs: the compact packet
`{open, head, open-proof, send, send-proof}` verifies a payment **and** the
sender's verified-human genesis in O(log n); tampering (wrong recipient, altered
amount, foreign block, truncated proof) is rejected.

| sender chain | full-chain pull (today) | proof packet (fix) | saving |
|---|---|---|---|
| 16 | 9.3 KB | 2.66 KB | 3.5× |
| 256 | 143.0 KB | 3.19 KB | 44.8× |
| 1,024 | 571.3 KB | 3.45 KB | 165.5× |

**4. Decentralized archival (`archival.ts`) — no required full replica.**
Each account's history gets exactly **K rendezvous-assigned holders** (HRW, same
math as the relay federation) out of an open fleet S — per-account granularity,
so there is no O(N/4096) per-shard floor. Sweeping N and S together 16×
(K=4): per-node load stays flat (≈ K·N·bytes/S), losing any node costs at most
that one holder, a joiner takes ≈ K/S of slots, and the largest node's share of
the archive shrinks 52% → 14% → 3.6%. **Full replicas remain opt-in** — an
operator may mirror everything (the dev relays did exactly that until their
deletion on 2026-09-23) as a
durability bonus, but the required redundancy is met without them, so they are
never load-bearing.

**5. Projection to 1B/10B (`projection.ts`) — from measured constants.**
Constants measured from real objects (block 569 B canonical, packet 2,993 B,
directory record 328 B), assumptions: chain length 200, follows 200, 2
posts/day, K=4, k=8, 2 TB archive nodes, 50M-record directory servers, 5,000-peer
relays, 5% concurrent:

| | 1B users | 10B users |
|---|---|---|
| Light client | 0.8 MB stored, 0.23 MB/day | **identical** (N-independent) |
| Archive total | 0.11 PB | 1.14 PB |
| Archive fleet (2 TB nodes) | 228 · share 0.44% | 2,276 · share 0.04% |
| Directory fleet | 160 · 16.4 GB each | 1,600 · share 0.06% |
| Relay fleet | 20,000 | 200,000 |
| Committee residual | 5.7 blk/s/shard | 56.5 blk/s/shard |

### 2.2 G1 — the global `accounts` topic (shipped 2026-08-09, verified 2026-08-10)

> **Status (2026-08-10): BOTH G1 and G2 are fully implemented, deployed and
> manually re-tested green** (TESTPLAN T1–T7 on the two-relay dev network,
> including the NFT round trip through the proof path).
> Payments **and NFTs** now claim via proof packets — no counterparty chain is
> held at all. Automated live probe: `scripts/g1-resolve-smoke.mts` (55 checks
> — run it after every relay deploy).

**G1 — The global `accounts` topic is `O(N)`. CLOSED.** What shipped:
- **Clients no longer subscribe** to the global `accounts` topic
  ([`libp2p-network.ts`](../src/network/libp2p-network.ts) `start()`), and
  `publishLocalData` no longer echoes foreign records (which also kills the
  stale-anchor reversion risk outright). Owners still publish their OWN records
  on the topic (create/update/20 s tick) — O(own), invariant-clean.
- **Relays are the directory tier**: they archive engine-verified records from
  the topic (`.relay-accounts.json`) and serve them via **GET `/resolve`**
  (`?username=` or `?pub=`, plain CORS, no preflight). Forged records are
  dropped at the relay (signature check) and again at the client.
- **On-demand resolution**: `node.resolveAccount(identifier)` → local ledger →
  relay `/resolve` → signature-verify (`network/account-resolver.ts`, records
  self-sign `account:{pub}:{username}:{createdAt}:{faceMapHash}` with the
  engine key) → register + cache. Wired into the send flow, NFT transfer, token
  transfer, explorer search, the API surface (`api.send`, `api.resolveAccount`)
  and the recovery integrity check (which on a wiped device previously skipped
  silently). Create-path records are now engine-signed from the start
  (previously app-JWK-signed until the first 20 s tick re-signed them).
- Per-client directory cost is now O(contacts resolved), measured shape in
  `sim/directory.ts` (328 B record, flat per client). *At scale* the relay
  `/resolve` call is replaced by DHT `findProviders` — the call site
  (`account-resolver.ts`) is the seam; the record format doesn't change.
- **Explorer search follows the same rule.** A node's view is interest-scoped,
  so a searched TX is routinely not held locally and search returned "no
  results". `GET /block?hash=` serves it from the archive; the client verifies
  content hash + signature and renders it display-only (never applied to the
  ledger, which has no chain context for it).
- **Follow-up fix (same day): offline-transfer discovery.** The offline-claim
  path had been free-riding on the removed firehose — a recovered device
  learned every account that existed, and the startup refresh then pulled
  every chain, which is how sends made while the recipient was offline (or
  wiped) were found *by accident*. Interest-scoped replacement: relays answer
  **`GET /pending-sends?pub=`** from the engine-block archive (rows carry
  denormalized `type`+`recipient`); the client asks on startup, on recovery,
  and on a 60 s backstop, then pulls each unknown sender's chain through the
  existing verified delta path. O(own inbound) for the client; the relay's
  answer is a hint, never trusted state. *(The relay side is not bounded:
  `/pending-sends` scans the whole archive per request — ARCHITECTURE.md →
  §13, S5.)*

### 2.3 G2 — counterparty verification replicated whole chains (payments 2026-08-09, NFTs 2026-08-10)

**G2 — CLOSED** (both manually verified). What shipped:
- **Proof packets replace chain pulls for payments.** On an inbox signal or a
  `/pending-sends` hint, the recipient fetches **`GET /head-proof`** from a
  relay archive — `{open, head, send}` blocks + two RFC-6962 audit paths —
  verifies everything against the sender's own signatures
  (`engine/core/counterparty-proof.ts`, promoted from the sim harness:
  verified-human genesis, signed head, send inclusion), registers **exactly
  one block** (the send) via `EngineLedger.registerVerifiedSend`, and claims
  through the unchanged receive path. ~3.4 KB flat vs the O(chain) pull —
  the measured `sim/counterparty.ts` curve, now live. Falls back to the old
  chain pull if no relay can serve a packet.
- **The startup foreign-chain refresh burst is gone** — offline sends are
  found by `/pending-sends` (O(own inbound)), so per-node cost no longer
  grows with how many accounts ever paid this node (the merchant case).
- **Fraud safety moved with it, not weakened:** recipients no longer hold
  sender chains, so the ARCHIVE tier now notices same-height forks (height
  index in `relay/server.ts`) and gossips both blocks on the shard's conflict
  topic; every client freezes the equivocator through the existing
  self-verifying evidence path (`fraud.ts`), and the recipient subscribes to
  the sender's shard for the challenge window. Adversarial tests cover
  tampered amounts, mis-addressed claims, foreign-chain sends, truncated
  proofs, double-claims and frozen senders
  (`src/ledger/counterparty-claim.test.ts`).
- **Claim safety interlock (`ownChainIsCurrent`).** Every claim path — the
  pending-inbound check, the unclaimed sweep, the challenge-window claim, and
  the proof path — first confirms our local head is at least as fresh as the
  archive's view of *our own* chain (`headIndex` from `/pending-sends`). A
  receive built on a stale head forks the claimant's own chain, which is
  indistinguishable from a deliberate double-spend: on 2026-08-09 a
  wiped-device recovery claimed at +1.5 s, before its own chain had synced,
  and the new fork detector (correctly) froze it network-wide. When behind, the
  node resyncs and lets the 20 s/60 s backstops claim once current. If no relay
  answers at all it stays permissive — there is no archive view to be behind of,
  and blocking claims forever would deadlock an isolated dev network.
- **NFTs claim from proofs too** (2026-08-10). A transfer packet proves the
  *send* but cannot say what the token **is**: `contentRef` + metadata live in
  the `nft-mint` block on the **minter's** chain — a different account once the
  token has moved — and without it a claimed NFT renders as nothing. So an NFT
  claim verifies **two** independent proofs: the transfer packet, plus a
  **mint proof** (`GET /token?id=`) checked against the minter's own chain
  (`verifyMintProof`). The mint is fetched *before* the transfer is registered,
  so a token the node cannot describe never enters the unclaimed set. Both
  proofs share one `verifyChainInclusion` core, so neither shape can skip the
  head/inclusion check. No sender chain and no minter chain is held.
- **Two follow-ups the first live NFT round trip exposed** (both fixed the same
  day, both consequences of no longer holding counterparty chains):
  *(a)* ownership could not stay last-write-wins — replay is
  accountId-then-index, so on an A→B→A round trip B's older receive replayed
  after A's newer one and took the token back, permanently. Ownership is now
  derived from per-token **custody** (per account: the index of the latest
  block in its OWN chain touching the token, and whether that left it
  holding), which is order-independent because per-account chains are totally
  ordered. *(b)* proof-registered foreign blocks were memory-only, so a reload
  lost both the mint (token renders as nothing) and the sender's `nft-send`
  (the sender looks like the holder again). They are persisted and re-seated
  by `restoreVerifiedBlock`. Also: `nft-send` now signals the recipient's
  inbox like a payment — without it an NFT had no direct wake-up and appeared
  only on the 60 s poll or the next startup.

The consequence — node views are partial by design — is current and lives in
ARCHITECTURE.md → §4.4; the two replay rules are ARCHITECTURE.md → §4.3.

**The flat packet, given up for soundness (2026-12-20, D19).** From 2026-08-09
a packet was {open, head, send} + two audit paths, ~3.4 KB flat; D15 added the
send's parent (4,554 B at 1,024 blocks). It trusted the sender's balance before
the parent, so a forged credit earlier in the chain was light-claimable
(S34, MEASURED 1,000 × MINT). Since D19 the packet carries every block since
the sender's latest k-cosigned checkpoint (or its open) — O(log n) + O(blocks
since the checkpoint), bounded in practice by the client checkpointing every
256 blocks (ARCHITECTURE §4.6).

**The checkpoint as first proposed (research 2026-12-19 §6), superseded by
what was built.** The research sketched an account-signed record outside the
chain, certified by the shard committee's finality votes (a worst case of
43 × 500 B votes, 22.5 KB per certificate) and carrying roots of storage
baselines, NFT custody, the profile and claimed sends so that every block type
could be pruned. Built instead (2026-12-20): a `checkpoint` BLOCK on the
account's own chain — so every holder sees it in one total order, T1 bounds
everything after it, equivocation is ordinary fork evidence and replay order
cannot matter — cosigned by the k baked attester relays (no validator
population exists to vote), stating the balance and D16 pending credit only;
only payments are to be pruned (Lucian, 2026-12-19), so the other roots are not
needed. 583 B instead of ~1 KB + certificate.

### 2.4 G3 — the global `keyblobs` topic (found and closed 2026-08-15)

Found and closed with the v3 custody rework. Same shape as G1 and missed by the
G1 sweep because it hid behind a security rationale ("gossiped for
peer-independent recovery"): every client subscribed to every account's
encrypted-key blob — O(total users) per node, re-broadcast on every
create/recovery/PIN-change/face-change — and, once the v2 crypto flaw made blobs
PIN-strength, it doubled as a passive harvesting surface for the most sensitive
object in the system. Closed exactly like G1: the topic is gone in both
directions (`libp2p-network.ts`, `relay/server.ts`); owners `POST /keyblob` to
the relays they know, recovery `GET`s it on demand, per-IP limited. Peer-held
blob redundancy was not lost — it never really existed (browsers evict IDB; the
relay archive was already the tested recovery path in T5). The recurring lesson,
third time now: **"everyone should hold this so nobody depends on anyone" always
decays into "everyone holds everything" — redundancy must be a bounded
assignment (k named holders), never a broadcast.** Phase 3's leased replication
is the general mechanism; key blobs should become ordinary leased content with a
replication target instead of a relay-only special case (ARCHITECTURE.md →
§14.5).

### 2.5 The global file index (closed 2026-08-15)

The global gossiped file index used to head Subsystem 4's list of limits: it was
replicated to every node — `O(total files)`. It was closed 2026-08-15 the way G1
and G3 were, by holding your own and asking about everyone else's
(ARCHITECTURE.md → §8.5). This document originally specified the DHT for it;
the reasons the archive query won are kept beside the current design.

### 2.6 The sustained dimension, found (2026-09-21)

Two leaks found on the same day satisfied `O(own + followed)` perfectly at every
instant and still exhausted the box, because they grew **over time** and never
shrank:

- `BackfillLimiter` deleted keys that HEALED and kept forever the ones nothing
  ever answered — `O(distinct keys ever asked)`.
- The relay's three per-IP rate-limit maps (`ipVerifyLog`, `ipReleaseLog`,
  `ipBlobLog`) were never pruned at all. One entry per distinct source address,
  for the life of the process. With IPv6 a single /64 is 2^64 keys.

That produced the two-dimensional statement of the invariant (ARCHITECTURE.md →
§1.1, *The invariant has two dimensions*) and SCREENING.md's entry for it.

### 2.7 Archive backfill: principle self-review (2026-09-21)

*Updated after the record stores landed.* Two things the second half changed:

- **The mechanism is per-STORE, not universal.** Chains ride
  `engine-delta-req` because relays already served it; the record stores use
  plain HTTP GET against a peer, because they already expose verified
  endpoints and every record is self-signed. Adding a gossip request type for
  them would have been new trust surface for no gain.
- **`pending-sends` was written off too early, and that was wrong.** The first
  pass recorded it as unbackfillable because its answer is assembled from
  arbitrary senders' blocks, so "there is no key to ask a peer by". The
  RECIPIENT is the key: a peer answers "what is addressed to X?" perfectly
  well, and its answer NAMES the senders — which is exactly what the chain
  backfill needs and could not otherwise discover. The peer's list is a hint
  about where to look, never data that is stored, so it cannot make this relay
  archive anything a sender did not sign. Guarded on the recipient being an
  account this relay already knows, because an empty `pending-sends` is the
  correct and common answer and firing on every one would ask peers about
  every stranger anyone probes.
- **A shared helper was NOT widened to fit.** `relayHttpBase` ignores tcp
  multiaddrs deliberately — it feeds the client's archive fan-out, where each
  base is another request per lookup (Fan-IN). Relays need the opposite, so
  they got their own `peerRelayHttpBase`. Making one function serve both would
  have quietly grown every client's query set to satisfy a relay's need.

Run per PRINCIPLES.md → 4 (trigger list in SCREENING.md → Using this), because a subsystem's behaviour changed in a way
other nodes can observe: relays now PUT something on the wire that they never
did before.

- **Scale invariant (3d) — the one that mattered.** The request is made only
  for what a client actually asked for and the archive could not serve:
  `O(actual queries)`, never `O(archive)`. The real hazard was not the healing,
  it was amplification — the common miss is a query for something that exists
  nowhere, so an unbounded version turns any stranger's URL scan into
  federation-wide gossip. Capped at 60/min per relay, which is `O(1)` traffic
  per relay regardless of network size, with per-key backoff and abandonment.
- **No required party (3a) — improved.** A relay no longer permanently lacks
  what a peer holds, so no single relay is the required one for a given
  account's proof.
- **Free and open (2).** Pure module, no new dependency.
- **Access (1).** Slightly positive: a client on a poor link gets an answer
  from whichever relay it can reach rather than needing the one that happens to
  hold the data.
- **Operator vote (3e).** Not consensus-visible — no block validity changes —
  but it IS federation-visible, and under the eventual upgrade/vote machinery
  a change to what relays broadcast is exactly the kind of thing operators
  would ratify. Recorded here so it is not forgotten when that exists.

**Remaining gap:** provider records. Everything else now heals. Also worth
stating plainly, because it was found by applying this section's own lens: the
limiter kept ABANDONED keys forever while deleting healed ones, so the module
whose job is to bound `O(queries)` cost was itself growing `O(distinct keys
ever asked)` — with a remote trigger. Bounded state over TIME is a different
property from bounded state at an instant, and the invariant as usually stated
only covers the second.

### 2.8 D8: the last global topics removed (2026-12-19)

*From PROPOSALS.md Q6, where it stood until 2026-12-26; decision: DECISIONS.md →
2026-12-19, D8.* Lucian's condition was that no new user may lose a way to
request anything. So every remaining global topic was checked for who reads it
on a client, and each replacement was an HTTP ask of a relay, built first:
build the ask, move the readers, then unsubscribe.

| topic | read on a client by | replaced by |
|---|---|---|
| `lockouts` | nobody | deleted (`3f867ab`) |
| `files` | the account's own records only (a second device) | publish-only; own records from `/files?owner=` (`c0fd560`) |
| `generation` (every 20 s) | the reset reload | published only on a reset; clients poll the `/relay-info` aggregate (`ba488e2`) |
| `peer-addrs` | `node.ts` dialled **every** peer it heard of | deleted with its relay cache (`145b2aa`); no reader needed a given peer's libp2p address, so no `/peer-addrs` endpoint was built |
| `storage/receipts` | receipts, and presence beacons → provider addresses (a publisher needs these) | `POST`/`GET /presence` on the relays (`218ba35`, `e5cfbea`); receipts to the named owner (`d4aa3c1`) |
| `storage/cache-`, `delete-`, `replace-requests` | the providers each request names | point to point (`d4aa3c1`), on the smoke signalling channel (`1ac267b`) |
| `relays` | `KnownRelayTable` (how a new user finds relays) | kept: `O(relays)`, not `O(users)` |

**A reader the table missed.** The smoke WebRTC signal topic crossed only on
the direct links `peer-addrs` made every client dial; deleting `peer-addrs`
broke every smoke dial between browsers. The custody spec caught it, the unit
suite did not; relays now mirror the topic (`0115feb`). Three more followed:
signals through a relay arrive in a burst and every ICE candidate beat its
description (`ff78a74`); an owner learned of a provider that came up after its
last ask only at the 10-min poll (`1699b08`); and requests sent as HTTP over a
WebRTC dial lost holders when a dial failed and stayed failed, so they moved to
the signalling channel (`1ac267b`). Each removal has a test that its reader
still gets the data with no topic (`topics.test.ts`, `own-files.test.ts`,
`libp2p-network.test.ts`, `storage-manager.test.ts`, `delete-replace.test.ts`,
`relay/presence.test.ts`).

With `peer-addrs` (`145b2aa`) went the client's `O(N)` peer dials, `dialPeer`'s
"simplified circuit address first" workaround, the relay's `PeerAddrCache` and
the client-side peer-addrs sanitising (part of S32).

---

## 3. Ledger, consensus and networking — the original surveys

*Each subsystem section of ARCHITECTURE.md once opened with the limits of the
legacy code and a "reused / new" plan. They are kept here as written; the
current design is in ARCHITECTURE.md §4–§6.*

### 3.1 Ledger: the legacy survey (Subsystem 1)

**Current limits** *(as surveyed at the start of this work; counterparty
replication since fixed — G2)***:**
`allBlocks`/`accountChains`/`accounts` were global in-RAM Maps in the legacy
`DAGLedger`, whose `MAX_CHAIN_MEMORY=5000` prune **destructively deleted** old
blocks, and startup replayed the whole chain. (The `DAGLedger` class was deleted
on 2026-09-23; `src/core/dag-ledger.ts` now only exports `NetworkType` and the
`StorageProvider` alias. The engine's answers to each limit are the Phase 0–1
modules in `src/engine/core` and `src/engine/node`.)

**Target design, as written:**
- **Partition key = synapse**, generalized from 4 → a large fixed space (e.g.
  4096) via the existing `getSynapseIndex(accountPub)` (`libp2p-network.ts`). A node holds
  only: its own accounts' shards + shards of accounts it follows + (super-nodes)
  assigned shards.
- **Per-account chains are the unit of sharding.** They're already independent
  append-only chains with a `byAccount` IDB index and `loadAccountChain()`
  (`libp2p-network.ts`) — sync one account without touching others.
- **Light-client verification:** add a per-account **Merkle accumulator** (root
  in each block header, or a running root) so a client can verify a followed
  account's head with an `O(log n)` proof from a super-node instead of replaying
  the chain. Reuse existing block hash-chaining (`dag-block.ts`) as the leaf
  basis.
- **History without data loss:** replace destructive `pruneAccountChain` with
  **archival tiering** — cold blocks move to content-addressed storage held by
  super-nodes; the account header retains the Merkle root so history stays
  provable. Hot RAM stays bounded.
- **Bootstrap via sharded snapshots:** reuse the snapshot pipeline
  (`core/snapshot.ts` `createSnapshot/parseSnapshot`,
  `topicSnapshots`, `applySnapshot` in node.ts — *all deleted 2026-10-17, S23;
  the engine's `engine/node/snapshot.ts` is what was built*) but make snapshots **per-shard**,
  so a node fetches only the shards it needs.
- **Incremental, account-scoped sync:** reuse `byBlockVersion`/`byVersion`
  indexes, `loadBlocksSince`/`loadChangedAccounts`, and the version watermarks in
  `resyncFromNet` (`node.ts`); add `loadAccountChainSince(pub, ver)`
  (combine `byAccount` + version filter) so a client pulls only deltas for
  accounts it follows. *(Not built as of 2026-09-23: no
  `loadAccountChainSince` exists. Engine-side delta sync is in
  `src/engine/node`, over the per-shard `engine-delta-req` topic.)*

**Reused:** synapse routing, per-account chains, snapshot pipeline, incremental
sync indexes, version counters. **New:** large synapse space + selective hold,
Merkle accumulators, archival tiering, account-scoped delta sync.

### 3.2 Consensus: the legacy vote path and the roadmap (Subsystem 2)

*Written as a roadmap over the legacy `src/core/vote.ts` conflict-vote path
(since deleted — engine consensus is ARCHITECTURE.md §5); read its "current
model" and "current limit" as the pre-engine survey.*

**Current model (keep it — it's good):** optimistic confirmation + **conflict-only**
stake-weighted voting; voting fires only on a same-parent fork
(`vote.ts`, `VoteManager`). This is already high-throughput.

**Current limit:** conflict votes go to a **global** `topicVotes`
(`topicVotes`, `libp2p-network.ts`) and weighing
them needs global balances. Forks, however, are strictly per-account.

**Target design, as written:**
- **Shard-local conflict resolution.** A fork on `accountPub:previousHash` only
  concerns nodes holding that account's shard. Move votes from one global topic
  to **per-shard vote topics** (`votes/{synapse}`). Only shard members vote and
  tally. This is a localization of the existing `VoteManager`, not a rewrite.
- **Shard-scoped stake.** Verify voter stake from the shard's replicated state
  (`chainHeadHash` already lets a receiver check balance —
  `vote.ts`); super-nodes assigned to a shard
  form its quorum, with light clients able to submit/observe.
- **Fraud proofs for cross-shard trust.** A light client trusts a followed
  account's head because a super-node's Merkle proof + the shard quorum's
  signatures attest it; mismatches are challengeable.
- **Finality stays local & fast:** the 2/3 threshold / 10s timeout
  (`vote.ts`) now resolves within a small shard
  committee instead of waiting on a 10B-node broadcast.

**Reused:** entire `VoteManager`, optimistic path, abstain logic, `chainHeadHash`
balance proof. **New:** per-shard vote topics, shard committee membership, Merkle
fraud proofs for cross-shard reads.

### 3.3 Networking: the original survey (Subsystem 3)

**Current limits** *(as surveyed at the start of this work — the `accounts`
topic since fixed by G1; the rest still stand)*
**:** every node subscribes to all block synapses + global
`votes`/`accounts`/`files` topics (`Libp2pNetwork.start`); relay
`maxReservations=1024` (`relay/server.ts`); per-peer rate cap 10 msg/s
(`BUCKET_REFILL_PER_SEC`, `libp2p-network.ts`); kadDHT present but
**client-mode only and unused for content** in the browser (`kadDHT({ clientMode:
true })`; relays run it in server mode, still unused for content). As of
2026-09-23 the `accounts` and `keyblobs` topics are gone, but the block synapses,
`votes`, `files` and several storage topics are still global — ARCHITECTURE.md →
§13, S5. *(2026-10-17: the block synapses and `votes` were still subscribed, their
messages dropped unread, S24. 2026-12-15: both are unsubscribed on clients and
relays and their helpers deleted. The files named here have since been split —
current pointers are in ARCHITECTURE.md §6.)*

The target design once read "Turn on the DHT … (currently unused — not built as
of 2026-09-23)" and "the existing `PEER_RELAYS` mesh (`relay/server.ts`) becomes
a registered, discoverable federation rather than an env-var list".

**Reused:** synapse topics, inbox sharding, peer-addr gossip, circuit relay v2,
token-bucket limiter, `PEER_RELAYS` mesh. **New:** selective subscription, DHT
server-mode + content routing, deterministic relay federation/directory.

### 3.4 Later ledger notes (2026-12)

- **2026-12-20, superseded the same evening:** a return-to-sender plan with a
  claim window — a send's window would close at the sender's k-th checkpoint
  after it, and the return would be a cosigned `send-return` block. Replaced by
  D21 (recall after 360 days, pool after 10 years).
- **2026-12-24:** browser runs for start-from-checkpoint (statement v4) and
  D24/D25/D27: smoke 5/5, transfer 4/4 with a checkpoint, a recall and an NFT
  round trip; local-only.

---

## 4. Content storage — custody and replication

### 4.1 Content storage: the original survey and target list (Subsystem 4)

**Current limits** (as last written): 100MB uploads crash on IDB quota
([smoke-store.ts store/cache paths]); DHT unused for content. The provider
**economy**, the **custody/repair** loop and the **file index** were no longer
limits by 2026-08-15. (The global gossiped file index that used to head this
list — §2.5.)

Target-list items as written, beyond those now described in ARCHITECTURE.md §8:
- **Durable replication via super-nodes.** Keep `REDUNDANCY_TARGET`, spot-checks,
  receipts, and exponential-backoff repair (`storage-manager.ts`);
  pin durable copies on storage super-nodes, with light clients caching
  opportunistically — a cache is never counted toward `REDUNDANCY_TARGET`
  unless that node is assigned and proving possession.
- **Leased foreign replicas + rejoin cleanup (DECIDED — 2026-08-10).** "This is
  the rule that makes the storage tier *dynamic* rather than an ever-growing pile
  of stale copies." (Now ARCHITECTURE.md → §8.2.)

**Reused:** content addressing, chunking, smoke HTTP CDN, provider selection,
spot-check/receipt/repair machinery. (The storage-reward economics once listed
here were deleted 2026-09-22 — replaced by receipt-priced settlement.)
**New:** DHT content routing (not built), interest-scoped announcements, quota
guard, archival pinning, GC, replica leases + rejoin handling, pluggable
operator-configured backends.

The rewards layer, as first specified with the flow property (2026-08-10): *pay
for proven, current custody, so an offline node earns nothing for bytes the
network has already re-homed, and cannot park stale copies to farm storage
rewards.* (As built since 2026-09-22 there is no custody reward at all:
providers are paid per byte served, on reader-signed receipts, so an offline
node earns nothing because nobody reads from it — `content/storage-settlement.ts`.)

### 4.2 What of the flow design was implemented (2026-08-15)

**Both halves, as of 2026-08-15.** The on-chain half had four engine block types
until 2026-09-22 — `-register`, `-deregister`, `-heartbeat` and `-reward` — and
the repair half was `custody.ts`, as now. The lease was first renewed by
heartbeats; since 2026-09-22 only observed service renews it (`CustodyLiveness`).
`deregisterStaleLocalProviders` was replaced by `reclaimLapsedLeases`: it was an
auto-deregister on a private 24 h rule — the wrong verb, since the lease already
stops a silent node counting and deregistering left the disk untouched. (The
pre-existing in-memory `pendingCids` note did not survive a reload, which is
precisely the failure the persisted publish handoff exists to prevent.)

### 4.3 Rejoin discard, and its reversal (2026-08-10 → reversed 2026-09-21)

The original consequence 2 of *Durability is a FLOW property*, kept as the
record of what was reversed:

> **On rejoin past `MAX_OFFLINE`, discard the held content and start fresh
> from declared capacity.** Those bytes were re-homed while the node was away;
> keeping them means holding copies of things the node is no longer assigned,
> which (a) consumes the capacity it just advertised for *current*
> assignments, (b) inflates apparent redundancy with copies nobody is counting
> on, and (c) grows without bound as a node accumulates everything it ever
> touched — the storage-tier version of the `O(N)` violation this whole
> document exists to remove. Below `MAX_OFFLINE`, a returning node keeps
> whatever it is *still assigned* (re-verified by CID) and drops the rest, so
> a quick restart costs no re-transfer.

**Reversed 2026-09-21** (DECISIONS #18): a returning node now KEEPS its foreign
bytes as uncounted spare redundancy and goes on serving them; only content its
owner released is dropped, and space is reclaimed under real pressure by
`planEviction`, never on a clock. Discarding on lapse was tidiness beating
durability — it deleted redundancy the network had already paid bandwidth to
create. `planRejoin` originally discarded every foreign byte on lapse, and
before that was an auto-deregister on a private 24 h rule. Measured before the
change landed (`sim/repair.ts`, commit `629ed0d`).

### 4.4 The heartbeat and storage-reward era (2026-08-15 → deleted 2026-09-22)

> **Superseded 2026-09-22/23 — the five bullets below describe the heartbeat
> and storage-reward design, which is deleted** (DECISIONS #29, #40). The lease
> is now *observed service*: `CustodyLiveness` (`content/custody-sampling.ts`)
> records successful reads and spot checks, and `ProviderLedger.leaseClock(pub)`
> is the one lease clock (`MAX_OFFLINE_MS` is still 12 h, now
> `3 × STORAGE_TICK_MS`). Payment is the `storage-settle` block, priced from
> reader-signed receipts (`content/read-receipts.ts`,
> `content/storage-settlement.ts`). Routing moved to the off-chain presence
> beacon (`content/presence.ts`). `rewardTerms`, `claimableEpochDay`,
> `earningRate`, `MAX_HEARTBEATS_PER_EPOCH_HARD`, `lastHeartbeat` and the
> `storage-reward` mint no longer exist. The bullets are kept for their
> reasoning, which still applies — above all the last one: *an anti-abuse clock
> an account can reset by destroying its own record is not a clock*, which is
> why first registration is still held durably per account. The chain cost that
> motivated deleting them is measured in `sim/storage-accounting.ts`.

- **The heartbeat IS the lease renewal.** `MAX_OFFLINE_MS` = 3 heartbeat
  intervals = 12h: two missed renewals of slack, so a reboot or a flaky hour
  costs nothing, while a departed node stops counting within half a day. Before
  the first heartbeat the lease runs from registration. `isLive()` /
  `liveProviders()` answer every custody question; the unfiltered
  `getStorageProviders()` answers routing ones (an address worth trying is not
  the same claim as a holder worth counting).
- **Reward = f(on-chain evidence), one function.** `rewardTerms()` is used both
  to issue a reward and to validate someone else's, so the two cannot drift —
  the legacy code kept two copies in sync by comment. Capacity is priced as
  declared at **epoch start** (a bump minutes before claiming pays nothing),
  metered on bytes actually reported held, capped by that declaration, scaled by
  counted heartbeats / 6. **Holding nothing earns nothing** — declared capacity
  is self-asserted, so paying for it pays for a claim rather than for custody.
  (This originally fell back to declared capacity when no bytes were reported, a
  backward-compatibility rule inherited from the legacy ledger whose premise —
  heartbeats predating the `storedBytes` field — does not exist for a block type
  that has always carried it. Since the field is optional, the fallback paid a
  full-capacity reward to anyone who simply omitted it. Reported by Lucian,
  2026-08-15.) The projected `earningRate` shown in the UI is computed by the
  same rule, so the displayed rate cannot promise what the reward will refuse.
- **A reward bills the day before its own block, and only that day**
  (`claimableEpochDay`, enforced in `validate`). Two problems collapse into one
  rule. Pricing the *running* day paid whatever fraction had elapsed, and since
  a claim closes the epoch permanently, a provider polling every 30 min locked
  in 1/6 of what it earned. And a claim for an *old* day would find its
  heartbeat evidence pruned past `RETAIN_EPOCHS` — so the same block was valid
  on a node still holding the history and rejected by one that had pruned it,
  mid-chain, stranding everything after it. Pinning the claim to the block's own
  timestamp keeps the evidence exactly one day old, so the retention window can
  never be reached and no second constant has to be kept below it. The rule is
  decidable from the block alone: a violating block is *malformed*, not merely
  unverifiable, so every node agrees without holding any state. (Issuance must
  therefore read the clock **once** for both the claim and the timestamp — twice
  across midnight builds a block that fails its own validation.)
- **An early heartbeat is accepted and not counted; only a flood is rejected.**
  Rejecting a validly-signed, correctly-linked block mid-chain truncates it, and
  every later block then fails as non-sequential (the failure that made NFTs
  vanish on reload) — so honest jitter must never be refused. But
  accept-and-ignore alone left chain growth unbounded, free to the spammer and
  paid for by every peer holding that shard. `MAX_HEARTBEATS_PER_EPOCH_HARD`
  (24/epoch, 4× the honest rate) is the one mid-chain rejection in the storage
  path, set far enough above any real provider that only a padding chain reaches
  it. Uptime credit still comes only from counted renewals.
- **Two independent guards on the mint.** A `storage-reward` is the only block
  type that creates UNIT, and its chain stays single and valid — so neither
  fraud proofs nor committees ever look at it. `addBlock` enforces balance
  conservation (`balance == head.balance + amount`) *and* the evidence ceiling;
  either alone is bypassable, and both are tested adversarially.
- **Leaving releases the LEASE; it does not launder the account's history.**
  The heartbeat interval is the whole reason 6 heartbeats prove 24 hours, and it
  was held on the live provider profile — which `storage-deregister` deletes. So
  `register → heartbeat → deregister → register → …` reset the clock every
  cycle, and a provider could bank a full day's uptime in **under a minute** and
  claim the entire reward for capacity it never held (measured before the fix:
  6/6 counted heartbeats in 60 s, paying exactly what an honest day pays). Found
  by Lucian, 2026-08-15. The interval clock and the first-registration time are
  now durable per account, so deregistering costs the lease and gains nothing.
  The general shape to watch for: **any anti-abuse clock an account can reset by
  destroying its own record is not a clock.**

### 4.5 One uptime number (fixed 2026-08-16, superseded 2026-09-22)

> **Superseded 2026-09-22:** uptime scoring is deleted along with the
> heartbeat it counted. `ProviderLedger.uptimeFraction` no longer exists; the
> score is `latency × spot-check` (`ProviderLedger.updateScore`), and the Storage
> tab shows only a score average over providers this node has measured, with the
> sample size. The lesson below — never divide by a denominator the numerator
> does not share, and never average a sample of one — still holds.

"How much of the time is this provider up?" was computed in three places with
two different denominators. `updateScore` divided counted heartbeats by the
heartbeats due *since registration*; `StorageManager.getUptimePct` and both UI
call sites divided by a flat six. So the UPTIME column and the SCORE column
beside it described the same provider differently, and a freshly-rejoined
device read 17% next to a score that had priced it far higher. Reported by
Lucian, 2026-08-16. `ProviderLedger.uptimeFraction` is now the only definition,
and it returns `undefined` — rendered `—` — for a provider whose chain we do not
hold, because that is unknown rather than zero.

The same report exposed a second, larger problem: the Storage tab's **"Avg
Uptime"** and **"Avg Score"** were averages over providers whose chain the node
holds, which is its own accounts. On a two-device network each device averaged
exactly one sample — its own — so one showed 67%, the other 17%, and neither was
an average of anything. The sample size now travels with the figure, and none
reads `—`. This is not incidental: a node *cannot* know a stranger's uptime
history, by the Fan-IN decision (ARCHITECTURE.md → §11). What it can honestly
show about a discovered provider is the freshness of its latest signed
heartbeat, and now does.

A second round of the same fault, found the next day by watching the number
move: a provider that never missed a renewal **oscillated between 100% and 83%**.
Both halves of the fraction were right and dividing one by the other was not.
The numerator counted renewals in a trailing window exactly one epoch wide; the
denominator was `epoch ÷ interval`. But a real timer fires at
`interval + jitter` — one-sided LATE, deliberately, because an early renewal
risks being refused as too-early and burning a chain block for nothing — so six
intervals span slightly MORE than one epoch. The oldest renewal aged out of the
window a few seconds before its replacement landed. Measured on the compressed
dev profile: 83% for 6.3% of samples.

The counting window now carries **half a heartbeat interval** of slack. Half,
not a whole one: a whole interval would also absorb a genuinely MISSED renewal
(a gap of two intervals) and hide the thing the metric exists to show. Pinned by
a test driven at an actual cadence rather than from hand-placed timestamps —
the variable no earlier test varied, and the one the bug lived in, exactly as
`eye-hold.ts` had to be tested at a frame RATE. Sustained lateness beyond the
slack still degrades the reading, which is signal: a provider renewing 20%
slower than the protocol asks is closer to losing its lease.

### 4.6 Fan-IN's first implementation (2026-08-15)

Fan-IN (ARCHITECTURE.md → §11) was decided 2026-08-15 and implemented the same
day in the repair loop and the publish handoff. Its failed recommendation — the
worked example still quoted there — originally read "subscribe to its shard and
watch its heartbeats arrive"; the liveness half "carried the latest signed
heartbeat until the heartbeat was deleted, 2026-09-22". `replicaTarget(reads)`
shipped **logarithmic** on 2026-08-15 and was switched to linear on 2026-09-22
(§4.7). Point 5 cited "the (since deleted) heartbeat's `±5 min` jitter" as the
same reasoning applied to queries.

### 4.7 Demand-scaled replication: the lifetime counter (2026-09-22)

The first half of Lucian's rule (DECISIONS #21 — more copies for hot files)
already shipped. **The second half did not, and could not**: the input to
`replicaTarget` was a lifetime read counter, so it only ever rose. A CID that
went viral once held conscripted capacity for the rest of its existence. It was
also the sustained half of the invariant failing inside a cache — a value
growing with history that nothing ever reduced. Fixed with the sliding window
now described in ARCHITECTURE.md → §8.3.

**How fast should the copy count rise?** Lucian proposed one more copy per 10
reads an hour — linear, which is the textbook control law because it holds
reads-per-holder constant. Measured over a Zipf workload
(`sim/demand-replication.ts`), the comparison was not what either of us
expected; the table and the three findings are kept in ARCHITECTURE.md → §8.3
because they justify the constant that ships.

The same defect recurred in the payment layer: `readsPerCid` was a lifetime
counter with no remover (DECISIONS → D6).

### 4.8 Compressing manifests, screened (proposed by Lucian 2026-09-22)

*DECISIONS #25. Verdict: do not compress; the binary encoding it recommended is,
since 2026-12-20, the only stored and wire form (`network/smoke/manifest-codec.ts`).*

**Verdict: do not compress. Fix the encoding instead** — it is smaller than the
compressed form *and* free to read, so compression is a worse version of a
change worth making anyway. Measured in `sim/manifest-encoding.ts`.

Measured, for a 4 GB file at the 8 MB chunk size (512 chunks):

| Encoding | Bytes | Share of file | Cost to read |
|---|---|---|---|
| Hex-JSON (ships today) | 46,130 | 0.00107% | `JSON.parse` 0.12 ms |
| gzip -9 of that JSON | 18,895 | 0.00044% | gunzip 0.16 ms |
| brotli | 17,020 | 0.00040% | 0.25 ms |
| **Raw 32-byte hashes, sizes derived** | **16,400** | **0.00038%** | **decode 0.06 ms** |
| Information-theoretic floor | 16,384 | — | — |

**Lucian's question — does decompression cost more than downloading what it
saves?** Against today's JSON, no: gunzip is 0.16 ms and the 27 KB saved takes
21.8 ms at 10 Mbit/s, 2.2 ms at 100 Mbit/s. Break-even is around **1.4 Gbit/s**,
so compressing *would* win on every consumer link.

That comparison is the wrong one, and this is the finding: **the binary encoding
is smaller than the gzip and costs nothing to decompress**, so it dominates on
both axes at every link speed and there is no crossover to reason about.

**Why compression gains so little.** A SHA-256 is incompressible by
construction — gzipping raw digests makes them *larger*. Everything gzip
recovers is the hex expansion (64 characters to carry 32 bytes) and the repeated
JSON scaffolding. Both are encoding defects with a direct fix, and the second
one is pure redundancy: every chunk's `size` is derivable from `size` and
`chunkSize`, so the field never needed to be sent at all.

#### The trinity, on compression specifically

- **Security — the decisive objection.** The manifest CID is
  `hashJson({size, chunkSize, chunks})` and `verifyManifest` recomputes it. If
  the compressed bytes were what got hashed, **the CID would depend on the
  compressor's version, level and implementation**, so the same file would
  address differently on different clients and content addressing would break.
  Any compression must therefore sit strictly below the canonical form, at
  transport only. A compressor also adds a decoder to a path that parses
  untrusted input, and with it decompression bombs — bounded here by the fact
  that `size` and `chunkSize` predict the chunk count before decoding, so the
  output length can be checked first. All of that is real work for 0.0004% of a file.
- **Performance.** ~27 KB saved on a 4 GB transfer. The binary encoding saves
  more, for less.
- **Decentralisation.** A compression format is a compatibility surface every
  node must agree on — effectively consensus-visible, needing the operator vote
  that does not exist yet. The binary encoding has the same property, which is
  why it is worth doing **once**, deliberately, rather than adding a format now
  and a second one later.

#### Scaling: where manifests actually matter

A manifest is one hash per chunk, so it is a **fixed share of the content it
describes** — flat within 2× from 100 MB to 1 TB. No file size makes a manifest
significant relative to its own file.

It bites in exactly one place: a node that holds **manifests without chunks** —
an index, a browser, a search tier. At a million 4 GB files that is 43 GB as
JSON against 15 GB binary, and there the 2.8× is the whole cost rather than a
rounding error on a transfer. That is the case to encode for, and it is also the
case to check the invariant against: `file-index.ts` keeps own-file records only,
so a heavy user with 10,000 large files pays ~160 MB of manifest against ~39 TB
of content — `O(own)`, as required.

**Not scheduled.** Nothing here is urgent at 0.001%; it is recorded so that when
the file-record format is next opened, it is opened once and with the numbers
already known. *(Status 2026-09-23: the binary codec exists as
`encodeManifest`/`decodeManifest` in `content/chunking.ts`, tested but unwired —
nothing in `src/network` uses it. Since 2026-12-20 the app's manifests
use their own binary codec, `network/smoke/manifest-codec.ts`; the engine pair
is still unused.)*

### 4.9 Saturation-driven replication, screened (proposed by Lucian 2026-09-22)

*DECISIONS #23. Verdict: adopt, with two changes. The rules as built are in
ARCHITECTURE.md → §8.3; this is the screen that produced them.*

**The proposal.** Give each node a concurrent-read limit set by what kind of
device it is — a phone cannot take what a server can, detected or declared.
When a CID's holders reach that limit, place another permanent copy; when demand
falls, shed back to `REDUNDANCY_TARGET`. "This will ensure the network is never
over capacity and makes it performant."

**Verdict: adopt, with two changes.** It replaces an open loop with a closed
one, which is the right move — `replicaTarget` maps a read rate to a holder
count through a curve calibrated on nothing, unable to know the object's size,
the holders' speed, or whether caches already absorbed the spike. Saturation is
the quantity we actually care about, measured instead of inferred. It also
retires the largest unmeasured input in `sim/demand-replication.ts`: holder
serving capacity stops being an assumption and becomes an observation.
Implemented in `engine/content/device-capacity.ts`.

#### SECURITY — the gate, and it is where the design changes

1. **The saturation signal must be observed by READERS, never self-reported by
   holders.** A holder that can say "I am full" and thereby cause a new copy
   has turned one cheap message into real storage on someone else's disk. That
   is capacity conscription, and it is the self-metered reward finding
   (SCREENING.md → 11) pointed at storage instead of money. `planBySaturation`
   therefore takes reader-observed concurrency; a holder's declaration is used
   only to *interpret* it.
2. **Under-declaring is the attack, not over-declaring** — the direction that is
   easy to miss. Claiming to be a phone wins a smaller share of the work while
   still counting toward the replica floor: a lazy holder, paid in redundancy
   credit for doing less. Over-declaring is self-punishing, since failing to
   serve is exactly what readers measure. The answer is the one the reciprocity
   work already reached: credit follows *observed service*, so declaring little
   earns little.
3. **The cap stays, and this is why the loop cannot be fully closed.** Demand is
   ultimately a number an attacker can generate, so an uncapped loop converts
   fake reads into real storage on strangers' disks. `MAX_REPLICA_TARGET` is
   what bounds that.
4. **New minor surface:** a device class is a fingerprinting signal. The ladder
   is coarse (six values) partly for that reason.

#### PERFORMANCE — clearly better, with a control-theory caveat

Closed-loop on measured utilisation beats open-loop on a guessed rate, and it
handles heterogeneity that a read count cannot express at all: ten phones and
ten servers holding the same CID under the same demand now produce opposite
decisions, correctly.

The caveat is **lag**: placing a copy takes a transfer, so the loop always reacts
one replication delay late. Two mitigations, both tested:

- `HIGH_WATER` is 0.75, not 1.0 — react before saturation, not at it.
- A saturated CID closes the **whole** capacity gap at once rather than adding
  one holder per cycle, which would cost a replication delay per increment.

And **oscillation**, which is the failure mode a naive version would ship with:
releasing a holder RAISES the utilisation ratio, so a narrow band would release,
re-saturate, re-place, forever — paying a transfer per cycle to hold the same
number of copies. Hence a wide hysteresis band (0.35–0.75) and an explicit rule
that nothing is released if releasing it would push the ratio back above
`HIGH_WATER`. `device-capacity.test.ts` drives the loop to a fixed point in both
directions rather than asserting that it should reach one.

#### DECENTRALISATION — a direct gain, and it is the Principle 1 argument

A uniform read limit is a **resource floor in disguise**: it either excludes
small devices or assigns them work they cannot do. Declaring capacity lets a
phone participate honestly at a phone's scale, which is what "runs on as many
kinds of device as possible" has to mean operationally. No required party, no
coordination, all local observation.

#### What the proposal does NOT do, stated against its own claim

"Never over capacity" holds **per CID, for honest demand**. Three limits:

- The loop allocates shares of capacity; it cannot create capacity. When the
  whole fleet is saturated, every CID asking for more holders finds none, and
  the answer there is admission control and throttling, not more copies.
- Saturation is only measurable where there is traffic, so cold content is still
  governed by the durability floor alone — which is correct, and is why
  `REDUNDANCY_TARGET` is untouched by any of this.
- The default per-class concurrency numbers are **ASSUMED** (PRINCIPLES.md → 5).
  They are starting points for `calibratedCapacity` to correct, not findings,
  and they are labelled that way in the source.

The failure-domain rule decided the same day ("a copy means a new NODE") is
current and lives in ARCHITECTURE.md → §8.2.

### 4.10 T9's flakiness (2026-12-20)

T9 was flaky because of six product defects plus a harness race: signals
arrived out of order, a dead RTCPeerConnection was kept, the push body had the
wrong type, push and pull wrote one block, the discovery page churned, and the
mesh stage gave up too early (SCREENING.md §22). After the fixes it passed 4/4
twice in a row.

---

## 5. Storage economy

The decision sequence (heartbeat deletion, service-only reward, inflationary
UNIT, the 10× ratio, the free tier, the read-cap drift and its reversal, the
unit error) is in [DECISIONS.md](DECISIONS.md) — forward pass #18–#70, and
D1–D7 for what drifted. The option space and the attacks are in
[CUSTODY-PROOFS.md](CUSTODY-PROOFS.md). Only the post-mortem that ARCHITECTURE.md
itself carried is kept here.

### 5.1 Storage rewards were self-metered (found 2026-09-21 → fixed 2026-09-22)

*Formerly ARCHITECTURE.md's "Open security finding: storage rewards are
self-metered", then "CLOSED: storage rewards were self-metered".*

The payout was `BASE_RATE × min(storedGB, capacityAtStart) × uptime`, and both
volume terms came from the provider being paid — `storedBytes` rode in its own
heartbeat, `capacityGB` was whatever it declared — while `validate` checked the
claim against terms computed from that same self-report. The verification was
circular: a provider storing nothing out-earned an honest 4 GB one by 2500×, so
the rational strategy was to store nothing.

**Fixed by inverting who reports.** Volume is now attested by the readers who
were served (`content/read-receipts.ts`), the receipts travel inside the
settlement block so every node re-derives the payout from the same bytes
(`content/storage-settlement.ts`), and custody is proven by sampled reads
rather than announced (`content/custody-sampling.ts`). The heartbeat and reward
block types are deleted. The adversarial control in `provider-ledger.test.ts`
was rewritten as the guarantee, exactly as its own comment predicted.

What replaced it is priced rather than proven, and that is stated where it
lives: collusion is bounded by the credit window, sampled custody on held
bytes, a distinct-reader floor and the identity gate, not made impossible
(CUSTODY-PROOFS.md → 2b–2d). The per-reader cap this sentence first listed is
gone (`NO_FLAT_PER_PAIR_CAP` is +∞ — DECISIONS → D6), and three of the remaining
bounds are weaker in the code than on paper — ARCHITECTURE.md → §13 (S2, S4).

### 5.2 Pay per read (2026-09-22 → removed 2026-12-29)

A reader signed a cumulative receipt for the bytes it was served, and once in 30 days the provider wrote a
`storage-settle` block that carried up to 256 of them and minted 1 UNIT per GB. What was wrong with it, all measured
at the time: files nobody reads earned nothing, so rational providers would drop them (`sim/incentive-coverage.ts`);
readers did not have to be accounts, so three fresh keys could attest anything (S4, S9); a settle was the largest block
by far (248 B and 144 B a receipt); and its per-reader baselines could never be forgotten, so settles could not be
pruned (D26). Lucian decided on 2026-12-27 that holding is paid and reads are not. Removed with the escrow
(ARCHITECTURE §9): the block type, `read-receipts.ts`, `read-credit.ts`, `storage-settlement.ts` (its prices are now
`storage-price.ts`), `network/storage/economy.ts`, the server's forwarding of earnings to its owner (D33.1: pay now goes
to the person's main account by itself), the capped-inflation model in `economy/rewards.ts`, and the simulations that
measured only this: `mint-integrity`, `settlement-cadence`, `reader-concentration`, `read-patterns`, `token-economy`,
`cache-gated-credit`, `reward-formula`, `storage-burn`, `holding-pay`, `accrued-charge`. The last commit that has them
is `bf1e9f4`. The record of those numbers stays in CUSTODY-PROOFS.md and `docs/research/`.

---

## 6. Identity

### 6.1 The single-attester SPOF (current build until 2026-09)

Account creation originally rested on one attester, which was both an
availability and a trust single point of failure — the "identity is
consensus-critical" risk. The engine-side k-of-N quorum (`checkQuorum` against
an `identityPolicy`) was built first; the policy became
`{ min: REQUIRED_ATTESTERS }` (2 outside `LOCAL_ONLY`), exercised as 2-of-2 on
the cloudify relays in TESTPLAN T1 — "partly closed", as updated 2026-09-23.
Then the one-domain finding (ARCHITECTURE.md → §10.5) showed the quorum is only
as independent as the attesters are. Current state: ARCHITECTURE.md → §10.2.

### 6.2 The v2 combined key (superseded 2026-08-15)

The v2 "face+PIN combined key" this document once called sound was NOT: the blob
sealed the face descriptor under the PIN alone, so the public blob + a
~50-minute offline brute-force of 4 digits yielded the account keys and the
biometric (proven by running the attack; kept as the v2-control test in
`src/core/face-match.test.ts`). v3 seals keys under
`XOR(faceBytes, pinBytes, shareBytes)` with the 32-byte share held ONLY by the
attester relays (ARCHITECTURE.md → §10.3). The legacy `RelayCredential`
(`dag-block.ts`) signed only a claim hash; it was generalized into the engine's
`TypedAttestation`.

### 6.3 The identity plan as first written (Subsystem 5)

**Reused:** account/key model, face+PIN+PQ recovery, liveness, IP limiting,
credential-quorum verification. **Replace:** per-relay face DB + hash-only ledger
count → global commitment registry + pluggable attestation quorum. (The
hash-only ledger count went with `DAGLedger`, 2026-09-23; typed attestations and
the quorum are built; the global registry is not — ARCHITECTURE.md → §10.4.
With it went `dag-ledger.countMatchingFaceAccounts`, a third "same human?"
gate.)

### 6.4 Multi-device custody: the original mint premise (2026-08-16)

The open question under ARCHITECTURE.md → §14.3 was first argued against the
heartbeat-era mint: with **no** delegation, a device identity is an unlinked
keypair with no personhood — and personhood was what gated minting
(attestation → account → registration → `storage-reward`). Rewards metered on
`storedBytes`, which was self-reported; spot-checks moved *score*, not the
on-chain ceiling. So unlimited unlinked provider identities could mint. The
premise changed 2026-09-22 when `storage-reward` was deleted; the conclusion
survives in the form stated there.

### 6.5 Face-check and recovery fixes (2026-12)

- **2026-12-20:** the T1 presence failures on real cameras (an absence guard
  based only on the clock and tuned to the browser frame rate; a sweep that drove
  faces too close) were fixed in `922f824` (deployed at `cf9dd11`; SCREENING.md §24).
- **2026-12-20:** T1 hanging on "Captured" (model warm-up) was fixed by giving
  every phase a deadline (`4c2f9aa`, deployed at `db565c2`; SCREENING.md §27).
- **2026-12-20:** Lucian's stuck face slot was released by hand; slots are now
  given back automatically, at most one per face per day (`424e36b`,
  `relay/face-slots.ts`).
- **2026-12-20:** the relay's recovery challenge sessions (`relay/challenges.ts`:
  ≤ 10,000 open, single use, 15-min TTL, 400 "Invalid, used or expired
  challengeId") were deleted with the D14 recovery step (`fd0669b`).
- **2026-12-26:** the judge's second look for a turned face in poor light, on a
  copy with its contrast evened out (`core/face/contrast.ts`), was removed
  before it was ever deployed (`f593cc6`); a face too dark to find is a miss again.
