# CLAUDE.md

Guidance for Claude Code when working in this repository.

## Core principles — read first, and judge every change against them

The project's constitution lives in [docs/PRINCIPLES.md](docs/PRINCIPLES.md).
Read it before anything else here; the short form:

1. **For humanity, no discrimination — chiefly about ACCESS.** To the
   technology, to the licence, and to running it: cross-OS, cross-platform,
   down to single-board computers, expanding into Web3 IoT (which is why the
   target is tens of billions of users, human *and machine*). A platform that
   cannot run a node is a population that cannot participate.
   One-human-one-account is a *counting* rule, never an eligibility one.
2. **Free and open source, forever.** No paid tier, no proprietary component a
   node needs, no dependency that can later charge rent or vanish.
3. **Absolute decentralisation, reached progressively.** No required party in
   any role; runs on as many kinds of device as possible; `O(own + followed)`
   at tens of billions of users, human *and* machine; adaptable enough to
   assimilate new technology; code evolves and syncs across nodes, with
   **changes voted on by a majority of node operators** (the vote and the
   upgrade path are both still unbuilt — do not assume them away).
4. **Screen every idea through the trinity — SECURITY → PERFORMANCE →
   DECENTRALISATION, in that order** — then self-review after a batch of
   meaningful changes, and test proportionately (see *Testing cadence* below).
   Security first is a gate, not a weighting: a faster or more decentralised
   design that weakens security is rejected, not traded. What to screen for and
   what to stress-test: [docs/SCREENING.md](docs/SCREENING.md) — every entry
   is a defect that actually shipped. **When the work is security, ATTACK it:**
   the `black-hat-review` skill is the posture and the target list. Dev mode is
   the window — find it before the real ones do on mainnet.
5. **Scientific method for every estimation, calculation and projection.**
   State the hypothesis and what would disprove it; label each input MEASURED,
   ASSUMED or DERIVED; never present a projection as a measurement; show the
   sensitivity; make it reproducible (put it in `src/engine/sim/`, not in a
   message). "We do not know yet" is a finding.
6. **The principles evolve with Lucian.** Ask for his input, propose changes,
   and treat a principle that keeps needing an exception as the thing that is
   wrong.

A change can pass every test and still fail this filter — by adding a required
party, a paid dependency, an `O(N)` path, or a new barrier to joining. When that
happens, raise it rather than fixing it silently.

## Testing cadence — proportionate, not reflexive

- **Per change:** `npx vitest run path/to/changed.test.ts`. This is the default.
- **Full `npm test`:** before a commit series lands, before a deploy, and when a
  change reaches across subsystems — not after every edit.
- **`npm run typecheck`** when engine or storage types move; **`npm run build`**
  before claiming anything about the bundle.
- **Playwright for anything a browser has to answer** — UX, usability,
  rendering, end-to-end confirmation (`.claude/skills/e2e-browser-test/SKILL.md`).
  Every display defect of 2026-08-16 passed the unit suite.
- **Prefer a logical assertion to a screenshot.** Whether data was wiped or a
  record exists is decidable in code; keep images for genuinely visual things
  (layout, overlay alignment, a banner covering a control).

## What this is

`neuron-web` is a decentralised social dApp: a browser-first P2P network with its own
block-lattice ledger, face+PIN post-quantum identity, and a content-addressed media
store. It is the **re-platformed** successor to `../neuronchain` — the same app shell
(UI, libp2p transport, face identity, relay) being moved onto a new sharded engine
designed to hold the *scale invariant*:

> For any node, memory/storage/bandwidth/CPU must be `O(own data + followed data)` —
> never `O(total network)`, **and nothing may grow monotonically over time** —
> every keyed structure outliving a request names what removes an entry, because
> state whose size an outsider chooses is an attack surface rather than a
> capacity question (ARCHITECTURE.md → *The invariant has two dimensions*).
> Any `O(N)` subsystem fails at 10B users (the target,
> decided 2026-08-09). No role is *required* to hold everything — archival
> super-nodes included; full mirrors are an opt-in bonus, never load-bearing.

Weigh that invariant on **every** change. Zero common-path overhead, interest-scoped
propagation, no global indexes.

The two known `O(N)` violations — **G1** (global `accounts` gossip topic) and
**G2** (counterparty verification pulling whole chains) — are **closed as of
2026-08-10**; ARCHITECTURE.md → *Scale-invariant gaps G1 + G2* records what
shipped for each. Don't re-derive them as new discoveries, and don't
reintroduce a global topic or a whole-chain pull to make something easier: the
replacements are on-demand, verified archive queries (see *Where to pick up*).

The full design, threat model, and consensus rationale live in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — read it before touching the engine,
consensus, or identity code. Relay/super-node operations: [docs/SUPERNODE.md](docs/SUPERNODE.md).
Cloud provisioning: [docs/CLOUD.md](docs/CLOUD.md).

## Commands

```sh
npm run dev          # Vite dev server + auto-spawned relay
# ⚠ dev only: 2-min heartbeat / 12-min epoch / 6-min lease, so the storage
# lease/repair/reward cycle is testable in a sitting. Wipe first (epoch
# numbering changes); restart for BOTH devices. PowerShell is the primary shell
# here, and `VAR=x cmd` is bash-only — it silently sets nothing in PowerShell:
#   PowerShell:  $env:STORAGE_TIMING = 'fast'; npm run dev
#   Git Bash:    STORAGE_TIMING=fast npm run dev
# `$env:` persists for that window — `Remove-Item Env:STORAGE_TIMING` to undo.
# The app logs the active profile on startup, so it is never a guess.
npm run relay        # standalone relay (tsx relay/server.ts) — production entry
npm run build        # → dist/ (static bundle)
npm test             # vitest, all of src/**/*.test.ts
npm run typecheck    # engine + src/storage; NOT the app layer — see below
```

Current baseline: **837 tests / 95 files passing**, `npm run build` clean.
E2E lives in `e2e/` (Playwright, `npm run e2e`) and has its own skill —
`.claude/skills/e2e-browser-test/SKILL.md`. Reach for it when a change needs
verifying in the app rather than in a unit test: every display defect of
2026-08-16 passed the unit suite, because each half was individually correct and
only the rendered combination was wrong.
Keep both green; add tests next to the code (`foo.ts` → `foo.test.ts`).

## Where to pick up (as of 2026-08-15)

**Phase 3 has STARTED — do not rebuild the seam.** `ede2dd8` landed the
storage backend split: `BlockBackend` + `MemoryBackend`
(`src/engine/content/backend.ts`), `ContentStore` now composes a backend and is
**async** (with `release()` for lease cleanup and `open()` to adopt an existing
disk), and `src/storage/fs-backend.ts` is the filesystem adapter (own
`tsconfig.storage.json`, inside `npm run typecheck`).

**Step 1 (parity) is DONE — 2026-08-15.** The four `createStorage*` methods are
real: storage blocks are engine block types (`storage-register` /
`-deregister` / `-heartbeat` / `-reward`, payload in `block.storage`), and the
provider registry, lease liveness and reward evidence live in the pure
`src/engine/content/provider-ledger.ts`. `storage-manager.ts` is **off the
legacy `DAGLedger`** — it takes an `EngineLedger` and gossips storage blocks on
the engine topic. Three things there are load-bearing and were decided, not
inherited:

- **The heartbeat is GONE (deleted 2026-09-22)** — block type, scheduling,
  epoch counters, uptime scoring and UI. It did three jobs and all three moved:
  payment to reader-signed receipts (`content/read-receipts.ts`), the lease to
  observed service (`content/custody-sampling.ts` → `CustodyLiveness`, fed by
  spot checks and reads), and routing to a signed **off-chain presence beacon**
  (`content/presence.ts`). The beacon carries what an address needs and never
  touches the chain, because an address is ephemeral and was costing 2,555
  blocks per provider per year to distribute a string that changes. A newly
  registered provider is live for one window so joining works (Principle 1),
  and not after. Provider discovery now serves the durable half — who
  registered, with how much capacity — and a caller merges presence over it.
  ⚠ Consensus-visible: wipe before running against an old chain.
- **An early heartbeat is accepted and not counted; only a flood is rejected.**
  Rejecting a validly-signed block mid-chain truncates it and strands every later
  block as non-sequential — the failure that made NFTs vanish on reload — so
  honest jitter must never be refused. `MAX_HEARTBEATS_PER_EPOCH_HARD` (24/epoch,
  4× honest) is the sole mid-chain rejection, set where only a padding chain
  reaches it. Uptime credit comes only from counted renewals.
- **Providers are DISCOVERED by asking, not by broadcast** (`GET /providers`,
  `engine/content/provider-discovery.ts`). Storage blocks gossip on their
  account's shard topic, so on a 4096-shard network a node only ever sees its
  own providers — two devices could not see each other at all. Re-broadcasting
  globally is the `O(N)` firehose the legacy path used, so clients ask the
  archives and verify the answer: relays serve the PROVIDER's own signed
  register + heartbeat blocks, so a relay can choose what to show but cannot
  invent, inflate or forge, and asking several relays takes the union. Bounded
  by `limit` (default 20, cap 50) — an unbounded answer is the firehose over
  HTTP. Discovered records are held **separately** from chains we hold: they are
  verified signatures, not verified chain state, so they feed selection and
  never reward validation (`isAuthoritative`).
- **Storage rewards are GONE (deleted 2026-09-22).** The `storage-reward`
  block type, `rewardTerms`, `BASE_STORAGE_RATE_MILLI`, `createStorageReward`,
  the issuance timer, `lastRewardEpoch`/`totalEarned`/`earningRate` and their UI
  are all removed, from both the engine and the legacy `dag-ledger`. Storage
  minted from numbers the payee supplied; the replacement meters service on
  reader-signed receipts (`content/read-receipts.ts`), settles through
  `content/storage-settlement.ts`, and proves custody by sampled reads
  (`content/custody-sampling.ts`). **The heartbeat remains, as the LEASE only** —
  it renews custody and no longer touches money. ⚠ Deleting a block type is
  consensus-visible: wipe before running against an old chain.

**Phase 3's build list is DONE as of 2026-08-15** — all six remaining items
shipped this session. What is NOT done is verifying them on the live network.

- **Lease + repair** → `src/engine/content/custody.ts` (pure, 30 tests), called
  by `storage-manager.ts`. `liveHolders`/`planRepair` make live leases the only
  count that may satisfy a target; lapsed holders are *dropped*, not merely
  uncounted, or the set grows without bound as the fleet churns. `planRejoin`
  discards everything foreign past `MAX_OFFLINE_MS` and keeps everything inside
  it (a reboot costs no re-transfer). Repair fires on USE
  (`repairOnReadFailure` — a read is the cheapest liveness check there is,
  because it was going to happen anyway) and on **two consecutive** spot-check
  failures: one flaky WebRTC dial is not evidence, and evicting on it made every
  relay hiccup start a repair round against holders that were fine.
  `deregisterStaleLocalProviders` is GONE — `reclaimLapsedLeases` replaces it,
  because the lease already stops a silent node counting and deregistering left
  the real problem (a disk of re-homed bytes) entirely in place.
- **Publish handoff** → `MIN_REPLICAS` + `awaitHandoff`/`isHandedOff`/
  `stagingCids`. Staging is **persisted**, so closing the tab no longer destroys
  content the network has not taken custody of yet. (The old in-memory
  `pendingCids` note did not survive a reload — precisely the failure the
  handoff exists to prevent.)
- **File index** → off the global topic. Clients keep own-file records only and
  ask `GET /files` (`engine/content/file-index.ts`, `node.lookupFiles`);
  `pruneForeignFileIndex()` is the one-time IDB migration, and it has to run
  after keys are registered because "ours" is undecidable before that. **Done by
  verified archive query, not DHT** — same call G1 and G3 made; rationale in
  ARCHITECTURE.md → Subsystem 4. DHT stays the long-term form for *provider*
  records.
- **Repair vs churn** → `src/engine/sim/repair.ts` + tests, driving the SHIPPING
  `planRepair`/`planRejoin` rather than a model of them. Break-even table in
  ARCHITECTURE.md. Read its first row: `churn=1.48` vs `repair=0.98` looks like a
  near-miss and 39/40 objects were destroyed — **a collapsed network loses very
  little per tick**, so the rate ratio reads healthy at the bottom of the death
  spiral. Judge the stock, never the ratio.
- **S3 adapter** → `src/storage/s3-backend.ts` + `sigv4.ts`, zero dependencies.
  The signer is pinned to AWS's own published vectors, because a signer tested
  against itself passes while signing garbage. `s3BackendFromEnv` returns
  `undefined` with no config and there is no default endpoint, bucket or
  discovery anywhere in the tree — that is the load-bearing test in the file.
- **TESTPLAN**: T8 unchanged (step 5 still blocked on the day-boundary
  decision); **T9** (handoff + repair) and **T10** (file index) are new and unrun.

**Pick up here** (full handoff in [docs/HANDOFF.md](docs/HANDOFF.md)):

0. **Relays are deployed at `890e047`** (2026-09-21) with the archive backfill
   live and the smoke probe 55/55. Anything relay-side after that commit needs
   a deploy before it does anything: `git pull && pm2 restart neuron-relay` per
   box, then check restart counts **after** 60 s, then run the probe.
1. **Phase 4 — scale hardening.** This is where the remaining engineering is:
   archive backfill between relays (**demand-driven on a miss, never a
   sync-on-rejoin**, which would be `O(archive)`), the storage incentive
   decision (current direction: **remove payment**, throttle on locally-metered
   reciprocity — CUSTODY-PROOFS.md, measured in `sim/reciprocity.ts`), adaptive
   limits, security bounds, and the sustained load test.
2. **Multi-device custody** (decided, unbuilt): per-device chains with an
   account-signed delegation. Settle the pseudonymous device-group tag first.
3. **T8–T10 all run unattended now** (`npm run e2e`). T9 and T10 pass in full;
   T8 steps 1–4 pass. Keep them green — they found three product defects and
   three assertions that could not fail.
4. **The migration seam**, per caller — 121 app-layer type errors.

`storage-manager.ts` (~1500 lines) has more callers than the ledger did —
enumerate them before changing what it broadcasts (see the free-rider trap
below).

### Storage custody rules (decided; they constrain Phase 3)

> **`docs/DECISIONS.md` is the authority on what Lucian decided**, in order,
> with supersessions marked and a decision→implementation map. If your memory of
> a decision disagrees with that file, the file wins. It exists because a
> compacted summary keeps the finding and drops the rebuttal — which cost a
> constant being moved 64× in the wrong direction (D1) and a 10⁶ unit error in
> the money path surviving a full test suite (D7).


- **Durability is a FLOW property.** Content survives because the network
  re-distributes the minimum replica count faster than holders are lost
  (repair ≥ churn) — not because many copies exist.
- **Replicas are held under a liveness LEASE, not owned** — but a lapsed lease
  stops a copy COUNTING, not existing. **Reversed 2026-09-21:** a returning node
  KEEPS its foreign bytes as uncounted spare redundancy and goes on serving
  them; only content its owner released is dropped. Space is reclaimed under
  real pressure (`planEviction`), never on a clock. Discarding on lapse was
  tidiness beating durability — it deleted redundancy the network had already
  paid bandwidth to create. Over-replication is cheap; under-replication is the
  risk (PRINCIPLES.md → 3, CUSTODY-PROOFS.md → Reframe).
- **Provider capacity is MEASURED, and calibration is mandatory**
  (`engine/content/calibration.ts`). A provider declares a device class; probers
  then walk a concurrency ladder against it using content it already holds, and
  the knee is its capacity. Mandatory is enforced at the SELECTION layer, not in
  `validate()`: an uncalibrated provider is credited the smallest rung whatever
  it declared, so it can still register, hold replicas and count toward the
  durability floor (Principle 1) while the network refuses to plan bandwidth
  against an unverified number. Putting it in consensus would reject existing
  register blocks mid-chain. Results carry `confident`, `lowerBoundOnly` (the
  ladder ran out — a lower bound, never a maximum) and `proberBound` (the knee
  was the prober's own ceiling, so it measured us, not them).
- **Replication above the floor is driven by measured SATURATION, not a read
  count** (Lucian, 2026-09-22; `engine/content/device-capacity.ts`). Nodes
  declare a device class with a concurrent-read limit, so ten phones and ten
  servers are not the same fleet; a CID gets another holder when reader-observed
  concurrency passes `HIGH_WATER` of its holders' aggregate capacity, and sheds
  back to the floor below `LOW_WATER`. **The trigger is reader-observed** — a
  holder that could declare itself full would be able to conscript storage on
  other people's disks from one message. The band is wide and release is
  forbidden when it would re-saturate, because releasing raises the ratio and a
  narrow band oscillates forever.
- **Every file keeps at least `REDUNDANCY_TARGET` (10) copies, and popular
  files get more — then give them back.** Demand is a **sliding-window read
  rate**, never a lifetime counter (fixed 2026-09-22: a lifetime counter only
  rises, so the target could never come down). `planRepair` returns `release`
  for the surplus; a released holder keeps the bytes as an **uncounted spare**,
  so re-leasing costs no transfer. Never releases below 10. Growth is capped
  (`MAX_REPLICA_TARGET` 30) because the target rides in an attacker-written
  `CacheRequest` — measured comparison of the growth curves in
  `sim/demand-replication.ts`, and the finding there is that the **cap and the
  cache hit rate decide performance, not the curve**.
- **A copy means a distinct FAILURE DOMAIN, not a distinct key.** Two accounts
  on one machine are one replica (Lucian, 2026-09-22). `planRepair` takes
  `domainOf`, `selectProviders` will not offer two keys sharing a `deviceId`,
  and `liveHolderCount` counts domains — all three must agree or the health
  number reports redundancy the placement rule knows is fictional.
  **`deviceId` is a HINT, never the control**: it is a `crypto.randomUUID()` in
  localStorage, so "we are different machines" is a free assertion. Domains are
  inferred from **observed co-failure** (`engine/content/failure-domain.ts`) —
  co-failure, never co-availability, since a healthy fleet is perfectly
  correlated and unrelated — and `deviceId` may only MERGE holders, never split
  them. Below `MIN_JOINT_FAILURES` the statistic returns nothing rather than a
  confident guess, and unknown means *possibly independent* (Principle 1: a new
  holder must be able to join).
- **Authorship is not custody.** Published content is handed to the network;
  the publisher keeps no copy by default and is not automatically a replica
  (except while the network finishes replicating it). Ownership is on-chain,
  custody is a network assignment — no authorship exemption from lease rules.
- **Backends are pluggable and OPERATOR-CONFIGURED.** Filesystem is the
  zero-dependency bottom layer and the CI target. Nothing in the core may
  require an object store, and no default config may point at one. We do not
  implement an S3 *server* (commodity work; it competes with the lease/repair
  logic that is the actual novelty).
- **No role is required to hold everything** — archival super-nodes included.
  Full mirrors are an opt-in bonus, never load-bearing.

The custody repair loop in `src/network/recovery-share.ts` is the same shape as
Phase 3's content repair and was debugged the hard way (see *Key custody*
below): expand-only, generation-aware, never trust a partial write. Reuse that
shape rather than rediscovering it.

### Already closed — don't re-derive these

**Both scale gaps are closed, deployed and manually re-tested.** The
`src/engine/sim` baseline ran first (incl. a 10B projection — ARCHITECTURE.md →
*Measured baseline*), then:

- **G1** — no client ingests the global `accounts` topic. Relays archive
  engine-verified account records and answer `GET /resolve`; clients resolve
  counterparties on demand and verify the record's self-signature
  (`src/network/account-resolver.ts`, `node.resolveAccount`). Offline inbound
  transfers are found via `GET /pending-sends`, explorer TX search falls back to
  `GET /block`.
- **G2** — payments claim from a `GET /head-proof` proof packet
  (`engine/core/counterparty-proof.ts` → `EngineLedger.registerVerifiedSend`)
  and register only the send block; no sender chain is held, and the startup
  foreign-chain refresh burst is gone. Fraud safety moved with it: relays
  height-index the archive, detect same-height forks and gossip the evidence.
  NFTs claim the same way, verifying a second proof for the token's mint
  record (`GET /token`) against the **minter's** chain — so no counterparty
  chain is held at all.

- **G3** (found + closed 2026-08-15) — the global `keyblobs` topic, same shape
  as G1 and missed by its sweep because it hid behind a security rationale
  ("gossiped for peer-independent recovery"). Every client received every
  account's encrypted-key blob. Blobs now move over targeted HTTP only
  (`POST`/`GET /keyblob`, per-IP limited).

**Identity/custody was reworked on 2026-08-15** (see *Key custody* under
Security-critical areas — read it before touching `face-store.ts`,
`recovery-share.ts` or the relay's recovery endpoints). Short version:
`pinVersion=3` seals the keys under `XOR(face, PIN, relay-held share)`, the
share is Shamir 2-of-n across the attesters, and release is gated by a
relay-verified action sequence under server-side backoff.

TESTPLAN T1–T7 green; T1, T5 and T5.3 re-verified on v3 (2026-08-15) with all
four T5 sub-checks including photo-refusal and lockout-survives-a-wipe. Run the
live probe `npx tsx scripts/g1-resolve-smoke.mts` (55 checks) after every relay
deploy.

Lessons from these rounds worth carrying into Phase 3:

- Removing an `O(N)` crutch breaks whatever was quietly free-riding on it
  (offline discovery, TX search, a wiped device's own-chain sync, NFT mint
  records all were). **Enumerate the readers before you stop broadcasting.**
- "Everyone should hold this so nobody depends on anyone" always decays into
  "everyone holds everything" — three times now (`accounts`, `keyblobs`, and
  the reflex to gossip the file index). **Redundancy must be a bounded
  assignment (k named holders), never a broadcast.**
- Any epoch/authority state must be read as an aggregate **across relays** —
  reading only the same-origin relay split the brain twice (SUPERNODE.md →
  *Resets*).
- A rule worth writing in a comment is worth a test. The share-refresh
  ordering was described correctly in a comment, shipped without the guard, and
  destroyed a live account's redundancy within the hour.
- `relay/` edits need a **relay restart**, not just a Vite reload — the plugin
  spawns it once. A stale local relay silently rejected its share and left
  accounts at reduced redundancy.

`vitest.config.ts` is deliberately separate from `vite.config.ts` so the test run does
not load the libp2p plugin (which spawns a relay).

## Layout

```
src/
  main.ts          app entry + UI logic (large; still on legacy ledger types)
  api/             neuronchain-api.ts — the app-facing API surface
  core/            legacy app core carried from neuronchain (dag-ledger, vote,
                   face-store, face-verify, pin-crypto, snapshot, tab-lock, …)
  network/         libp2p-network, node.ts (the node orchestrator), smoke-store CDN,
                   storage-manager, account-resolver (archive queries: /resolve,
                   /pending-sends, /head-proof, /token, /block, /providers,
                   /files — every response verified client-side)
  ledger/          EngineLedger — the app↔engine bridge, and where the integration
                   tests live (fraud-safety, committee-finality, multi-attester,
                   nft, counterparty-claim, …)
  engine/          the scalable core, a self-contained tested library:
    core/          hash, P-256 keys, partition, Merkle accumulator, attestations,
                   identity/nullifier dedup, blocks, light-verify,
                   counterparty-proof (G2 transfer + mint proofs)
    node/          partial replication, delta sync, archival tiering, snapshots
    consensus/     VRF (RFC 9381), sortition, committees, weight, slashing, fraud
    content/       CIDs, chunking, provider DHT, replication, block backends,
                   provider-ledger (storage registry + custody LEASE + rewards),
                   custody (repair policy: live-only counting, rejoin discard,
                   demand-scaled targets, jittered cadences), file-index (the
                   own-files-only index + `GET /files` folding)
    economy/       capped reward inflation
    net/           relay federation (rendezvous hashing)
    sim/           scale-invariant harness: scenario (interest routing),
                   directory (G1), counterparty (G2), archival, repair
                   (durability-as-a-flow, measured), projection (10B)
  storage/         Node-side block backends behind the engine's `BlockBackend`:
                   filesystem (the default and the CI target) plus an
                   S3-compatible client that is opt-in and OPERATOR-CONFIGURED —
                   never a default, no endpoint to discover (`sigv4.ts` signs it,
                   zero deps, pinned to AWS vectors). Own tsconfig, in
                   `npm run typecheck`.
relay/             relay / super-node: server.ts (PORT 9090 ws, +1 tcp, +2 HTTP
                   API — see docs/SUPERNODE.md), vite-plugin.ts (dev auto-spawn),
                   ecosystem.config.cjs (pm2). Runtime state (identity keys,
                   face DB, archives) lives in gitignored .relay-data/
scripts/           os.sh / os-setup.ps1 (OpenStack), setup-relay-box.sh,
                   g1-resolve-smoke.mts (live archive-API probe, run per deploy)
```

## The migration seam — read before editing app code

The engine **is** wired into the app: `node.ts` constructs an `EngineLedger`
([node.ts:121](src/network/node.ts#L121)). But the migration is unfinished, and this is
the single most important thing to know about the codebase:

- `npm run typecheck` covers **`src/engine` + `src/storage`** (two configs;
  `src/storage` is the one place `node:*` imports are legitimate, so it has its
  own `tsconfig.storage.json` with node types). It does NOT cover the app layer:
  running `tsc -p tsconfig.json`
  surfaces ~123 errors in `main.ts`, `node.ts`, `neuronchain-api.ts` — the app layer
  still speaks the legacy `AccountBlock`/`Account` shapes while the engine speaks
  `Block`/`LedgerAccount` (`accountPub` vs `accountId` + `shard` + `accumulatorRoot`).
  Vite does not typecheck, so this builds and runs anyway. **Type errors in app files
  are not proof your change is wrong — but never add new ones.** (Take a per-file
  count before and after: the total dropping does not prove your file didn't gain
  errors. Storage parity cut it 182 → 123 while adding four in `storage-manager`.)
- Contracts remain deliberate `deferred()` stubs and are **out of scope by
  design** (no general VM — see ARCHITECTURE.md). Storage no longer is:
  `storage-manager.ts` runs on `EngineLedger` as of 2026-08-15.
- `EngineLedger` carries a "DAGLedger compatibility surface" (`allBlocks`, `accounts`,
  `votes`, no-op `castVote`, …) so app code can treat it like the old ledger. When you
  migrate a caller, prefer deleting its use of that surface over extending it.
- Known bug, do not replicate: `switchNetwork()` reassigns `this.ledger = new DAGLedger(...)`
  onto an `EngineLedger`-typed field ([node.ts:1082](src/network/node.ts#L1082)).

## Security-critical areas

Changes here need adversarial tests, not just happy-path ones.

- **Identity / Sybil resistance.** Consensus weight is age-weighted *personhood*, so
  breaking one-human-one-account breaks consensus. A nullifier (`nid#index`) is issued
  per human by an attester; `src/engine/core/identity.ts` dedups it permanently.
  `REQUIRED_ATTESTERS` is build-aware (1 for `LOCAL_ONLY` dev, 2 for production).
  The single-attester SPOF is a **known, deferred** risk — quorum + federation is the
  fix (ARCHITECTURE.md → Subsystem 5).
- **Face capture / liveness** (`src/core/face-verify.ts`). Every threshold there is
  derived from measured `neuron_debug` traces, not geometry — the numbers and the
  reasoning are in the comments beside each one. **Do not retune from intuition:**
  get a trace (`localStorage.neuron_debug = '1'`, run an enrollment, read the
  `[face]` lines), compute rest-vs-action separation, and set the threshold from
  the data. Three traps that have each bitten more than once:
  - *Bar and test measuring different things.* A progress bar that divides by a
    different reference than the pass condition — or that is scaled by only SOME
    of the terms the pass depends on — reads "nearly there" while the check can
    never fire. Fixed three times (close-eyes twice, head turn). Scale the bar by
    every term, or it lies.
  - *A rolling reference fed by frames that are part of the action.* It chases the
    action, the threshold runs away, and the check becomes unpassable. Feed a
    reference only from frames that are clearly NOT the action.
  - *Time-based windows assume ~16 fps* (60 ms poll). On slow hardware a "400 ms
    window" holds one frame and the √n noise averaging silently stops working.
    **Never let a time-boxed window carry a minimum sample count** — "4 frames
    inside 500 ms" is "at least 8 fps" written so it cannot be seen, and a phone
    at 3-5 fps could not pass close-eyes at all while the bar showed 100%
    (reported 2026-08-15, pre-dating the square-frame work). Sustained-for and
    measured-enough are separate requirements: judge duration on the whole
    buffer, and let the averaged window reach further back when frames are
    scarce. `src/core/eye-hold.ts` is that decision, pure and tested **at a frame
    rate** — the variable no earlier test varied.
  Detection uses `detectAllFaces` everywhere and aborts on >1 face:
  `detectSingleFace` does **not** fail on two faces, it returns the highest-scoring
  one — which let a photo held beside a real head supply the enrolled descriptor.
- **Face MATCHING is a separate subsystem from liveness — keep its three gates
  in agreement.** "Is this the same human?" is decided in three places, all on
  **RAW** descriptors at `MATCH_THRESHOLD` 0.45: `compareFaces` (recovery),
  `findMatchingFace` in `relay/server.ts` (Sybil), and
  `dag-ledger.countMatchingFaceAccounts`. **Never quantize before comparing.**
  `quantizeDescriptor` (QUANT_BIN 0.1) exists only so *key derivation* from the
  stored canonical reproduces its bins; on a unit-norm 128-D descriptor those
  bins are a large fraction of the per-component RMS (~0.088), so quantizing
  amplifies distance by roughly a square root (raw 0.35 → 0.55). Recovery did
  this, which enforced ~0.21 raw — half the intended gate — and made an account
  enrolled in dim light unrecoverable in daylight *by its own owner*, while the
  relay simultaneously refused them a second account for being the same face.
  Pinned by `src/core/face-match.test.ts`, which is also the only place the
  realistic 0.25–0.45 "same person, different session" band is tested; the older
  face tests only ever compare a descriptor to itself or to an obvious stranger.
  Note the live scan does **not** feed key derivation for `pinVersion` ≥ 1 (the
  canonical comes out of the blob), so it is purely a gate — and **nothing else
  may key off a live scan either**, because a fresh camera frame cannot
  reproduce a 128-D bin vector. (`pinAttemptState` did exactly that and its
  counter never decrypted once; fixed 2026-08-15 — read per-branch under the
  key each blob version was written with.)
- **Key custody (pinVersion=3, 2026-08-15) — the blob alone must never be
  enough.** v2 sealed `encryptedCanonical` under the PIN key alone, so the PIN
  unlocked the face descriptor and the descriptor was the other half of the
  "combined" key: anyone holding the public blob was one 4-digit offline
  brute-force (~50 min of PBKDF2) away from the account keys AND the biometric.
  Proven by running the attack (`face-match.test.ts` keeps it as the v2 control).
  The general lesson: **N factors sealed inside one public object are worth
  exactly the weakest factor** — a second encryption layer in the same blob
  changes nothing. v3 splits custody instead: keys under
  `XOR(faceBytes, pinBytes, shareBytes)`, canonical under `XOR(pin, share)`,
  where the 32-byte **recovery share** lives ONLY on the relays
  (`.relay-recovery-shares.json`, nid-bound), released by
  `POST /recovery-share/release` to a live face the relay itself matches, under
  server-side exponential backoff — the one rate limit a client wipe cannot
  reset. Devices cache the share after proving themselves (pin-crypto IDB), so
  relays are needed for *fresh-device recovery only*, not daily use. The keyblobs
  gossip topic is REMOVED (it broadcast every blob to every node — O(N) and a
  harvesting surface); blobs move via `POST/GET /keyblob` only. Never put the
  biometric in the public account record under any single factor, and never
  create new v2 blobs.
- **The share is Shamir 2-of-n across the attesters** (`src/core/shamir.ts`), so
  no single relay holds the third factor at all — a rogue/compromised/subpoenaed
  relay learns nothing from its own disk, and an attacker must pass TWO
  face-gated, backoff-limited releases. Any 2 of n reconstruct, so one-relay-down
  recovery still works (dev has 3 attesters: 2 cloud + the auto-spawned local
  dev relay — which is also why account creation logs 3 attestations). The
  x-coordinate is inside the signed store payload; shares from different splits
  combine into silent garbage, hence the same-`ts` guard client-side. A single
  reachable relay falls back to a legacy full-secret record.
- **Release requires a trajectory proof, not a descriptor** (`recovery-challenge.ts`,
  pure + vitest-pinned because relay/server.ts is covered by nothing). The relay
  draws an ordered 3-of-5 action sequence per attempt; the client submits its
  detector's own peak ratios, timestamps and a per-action descriptor, and the
  relay checks order, ratio floor, human pacing, and that EVERY descriptor
  matches the account's nid. This kills the still-photo attack and stolen-session
  replay. **Documented ceiling:** the numbers are client-computed, so custom
  tooling around a photo-derived descriptor can still fabricate them — closing
  that needs the verifier to see trusted sensor data (heavy). Do not describe
  this gate as liveness-proof; it raises cost, it does not prove personhood.
- **Neither descriptor spread nor luma separates good lighting from bad — the
  cross-session distance is the only number that decides recoverability.**
  Measured 2026-08-15, same face and camera: a dim room lit by a phone flashlight
  gave `spread max=0.150, luma=147`; decent natural light gave `max=0.154,
  luma=172`. The *worse* light scored the *lower* spread (steady flashlight →
  three near-identical samples; diffuse daylight → shading shifts between them),
  so spread measures capture **stability**, not fidelity. And luma read 147 in a
  room lit only by a phone, which is the auto-gain effect that rules out a
  luminance floor, measured rather than argued. `ENROLL_SPREAD_LIMIT`
  (= `MATCH_THRESHOLD`) is therefore a backstop against captures that cannot work
  at all — three shots of one face further apart than two different people may
  be — **not** a lighting gate, and tightening it toward `ENROLL_SPREAD_WARN`
  would reject the good enrollment before the bad one. `DARK_LUMA` remains
  wording-only. The number to reason from is `matchOrLog`'s
  `[face] recovery match distance=… margin=… PASS/FAIL`, logged on passes too —
  a threshold cannot be judged without the distribution of real successes.
- **Consensus.** Fraud-proof safety + ECVRF committee finality. Don't weaken the
  challenge window, slashing, or equivocation freezing.
- **Cross-account replay order.** Persisted blocks are replayed sorted
  accountId-then-index, so a recipient's chain may load before the sender's.
  Anything that validates against another account's block must tolerate arriving
  first (see the NFT mint/receive guards in `engine-ledger.ts`), or a reload
  silently drops state and truncates the chain behind it. Two rules follow, both
  learned from live failures — do not regress them:
  - **Never derive cross-account state last-write-wins.** Replay order is not
    causal order. NFT ownership is derived from per-token *custody* (for each
    account, the index of the latest block in ITS OWN chain touching the token,
    and whether that left it holding). A round trip broke the naive rule: the
    previous owner's older receive replayed last and took the token back.
  - **Anything a proof claim registers must be persisted.** `registerVerified*`
    puts foreign blocks in `allBlocks`, but a proof claim holds none of the
    counterparty's chain, so nothing else rebuilds them. They are saved and
    re-seated on start via `restoreVerifiedBlock` (which re-checks hash +
    signature; `addBlock` rejects them for want of chain context). Lose the
    `nft-mint` and the token renders as nothing; lose the `nft-send` and the
    sender looks like they still hold it.
- **Secrets.** `.relay-*` files (attester key, signing key, face DB, operator list) and
  `*.openrc` are gitignored and contain live secrets/biometrics. Never commit, print,
  or copy them into docs or logs.

## Cloud / infrastructure

Super-nodes run on **cloudify.ro (Acvile)**, an OpenStack platform, region
`eu-east-1`, authenticated with an application credential in `lucian.openrc`
(gitignored — see Secrets above; `open stack app credentials.txt` is the same
credential, also gitignored).

```powershell
powershell -File scripts/os-setup.ps1     # one-time: .openstack-venv + python-openstackclient
.\scripts\os.ps1 flavor list              # any openstack command, credentials pre-loaded
.\scripts\os.ps1 server list
```

**Use `os.ps1` from PowerShell, `os.sh` from Git Bash — the wrong one fails
SILENTLY.** PowerShell has no handler for a `.sh` file, so `./scripts/os.sh …`
runs nothing and prints nothing; `bash scripts/os.sh …` resolves to WSL's bash,
which has no distro here. Three security-group rules were silently not created
that way (2026-08-16). If an openstack command prints no table, it did not run.

**Status 2026-08-08: cloudify compute provisioning is DOWN platform-wide** —
server builds fail from their own panel too (user-reproduced), so don't debug our
API usage when `server create` errors; check whether the platform is healthy first
(one probe boot, then stop). Two standing rules: **Ubuntu 26 images only**
(`base-ubuntu-26.04` = `e321df69-…`), and **create SSH keys in the panel, never
via the API** (API-created keypairs get silently deleted; the panel-created
`neuron-ops` persists — local private key `~/.ssh/neuron-ops`). Relay boxes:
2× `b2i.2c-2g`, ports 22/9090–9092; software via `scripts/setup-relay-box.sh`.
Full runbook: [docs/CLOUD.md](docs/CLOUD.md).

Existing (persisted) resources: `neuron-net` (10.10.0.0/24) + `neuron-router` →
`public`, and security group `neuron-relay` (TCP 22/9090/9091/9092). Quota: 20
instances / 128 vCPU / 160 GB RAM. Cheapest flavor: `b2i.2c-2g`.

**Confirm with the user before creating, resizing, or deleting any cloud resource** —
they are billable and outward-facing. Read-only commands (`list`, `show`, `token issue`)
are fine unprompted.

## ⚠ Remove before production — including testnet

Deliberate, temporary workarounds that **must not ship in any built bundle**.
Check this list before any deploy that is not a dev server.

- **Compressed storage timing** (`STORAGE_TIMING=fast`, added 2026-08-16,
  Lucian's call). Divides every storage duration by 120: a 2-minute heartbeat, a
  12-minute reward epoch, a 6-minute lease. Every ratio is unchanged, so the
  rules under test are the rules that ship — only the clock moves.

  **Why it exists:** at production timing one storage cycle is a DAY, so
  lease/repair/reward behaviour was being verified by reading the code. That is
  how "deregistering resets the heartbeat clock" survived until someone ran it.

  **Why it cannot ship:** a 6-minute lease would re-home every replica of every
  provider that closed a laptop lid. It is also a CONSENSUS input — `validate()`
  reads `REWARD_EPOCH_MS` — so a node on a different profile rejects a
  correctly-signed reward block mid-chain and strands everything after it.
  Relays do not validate storage blocks, so agreement is client-side only.

  Structurally dev-only: `vite.config.ts` bakes `__STORAGE_TIMING__` as
  `'normal'` with no env var, and the guarded call is then dead-code eliminated
  (verified: the `fast` bundle is 440 bytes larger). The active profile is shown
  as a ⚠ chip on the Storage tab so a two-device mismatch is visible rather than
  silent. **Switching profiles requires a wipe** — `epochDay` is
  `floor(ts / REWARD_EPOCH_MS)`, so existing epoch numbering becomes meaningless.

- **Synthetic face** (`src/core/test-face.ts`, added 2026-09-20, Lucian's call).
  `TEST_FACE=1` on the dev server lets a browser profile set
  `localStorage.neuron_test_face` and create accounts from a **seeded 128-float
  descriptor**, with no camera and no liveness check. Each seed is a distinct
  human to every match gate (independent unit vectors in 128-D sit ~1.41 apart,
  far above `MATCH_THRESHOLD` 0.45), so one machine can hold several accounts.

  **Why it exists:** account creation needed a human per account, so a spec
  needing three accounts needed three enrolments. E2E accounts now cost ~4
  seconds each and the captured-session fixture is gone.

  **What it does NOT bypass:** only the camera. `quantizeDescriptor` and
  `hashDescriptor` build the FaceMap, the relay attests it, the nullifier is
  issued, the v3 blob seals under `XOR(face, PIN, share)`, and the Shamir share
  is split — so a test exercises the path that ships. It also cannot produce a
  trajectory proof (`detectChallenge` returns before `onPass` fires), so
  **recovery-share release stays manual**.

  **It needed no relay change, and that is worth knowing:**
  `/face-verify/verify` has always taken a client-supplied descriptor over HTTP
  and never seen a camera — liveness is enforced entirely client-side. The
  relay's Sybil defence is the per-IP cap and `FACE_MAX`, not the descriptor's
  provenance. This feature does not weaken that; it stops tests pretending
  otherwise.

  **Why it cannot ship:** it is the liveness gate, which is the whole of
  one-human-one-account, and therefore of consensus weight.

  Structurally dev-only: `vite.config.ts` bakes `__TEST_FACE__` as `false`
  unless `command === 'serve'` **and** `TEST_FACE=1`, and the seed is ignored
  without it. Verified: after `npm run build`, `grep -r "neuron_test_face" dist/`
  and `grep -r "SYNTHETIC FACE" dist/` both find nothing — the PRNG, the
  descriptor generator, the guards and the warning strings are all eliminated.
  A red banner is pinned to the page whenever it is active, because an account
  made this way is indistinguishable from a real one afterwards. **Delete it
  before any shipped build.**

- **Dev relay proxy** (`src/network/dev-relay-proxy.ts`, added 2026-08-15,
  Lucian's call). The Vite dev server proxies each raw-IP bootstrap relay under
  `/dev-relay/<n>`. Needed because face capture requires a secure context, so a
  phone can only reach the app over the tunnel, and an HTTPS page may not fetch
  the relays' plain-`http://` endpoints — mixed content silently reduced account
  creation to *"1 of 2 attesters responded"*.

  It fronts the **whole relay HTTP API**, not just attestation: the archive
  queries (`/resolve`, `/pending-sends`, `/head-proof`, `/token`, `/block`,
  `/providers`, `/files`) hit the same wall, so on the tunnel a phone was falling back to
  the single same-origin dev relay and silently losing every other archive — no
  cross-shard provider discovery, no counterparty proofs, no directory lookups
  beyond one node's view. `node.relayResolveBases()` adds the proxied bases;
  `withDevRelayBases()` does the attester half.

  **Why it cannot ship:** it routes attestation through the page's own origin.
  An attester is supposed to be an INDEPENDENT party, so this makes 2-of-N
  collapse to trusting one server — exactly the property k-of-N exists to
  provide. It also bakes dev topology into the client.

  **The real fix:** TLS in front of the relays and a real `faceVerifyUrl` in
  `/relay-info` (the field exists and is empty today). Production needs that
  regardless, and it fixes every HTTPS origin at once.

  Structurally dev-only already: `vite.config.ts` derives it only when
  `command === 'serve'`, so a build bakes `__DEV_ATTESTER_BASES__` as `{}` and
  the client lookup is inert — verified by grepping `dist/` for `dev-attester`.
  `dev-relay-proxy.test.ts` pins the empty-input contract. **Delete it
  anyway** rather than relying on the guard.

## Development mode — data is disposable

**The network is in development mode until Lucian explicitly says otherwise.**
The three cloud relays are **DELETED as of 2026-09-23** (Lucian, to stop them
billing overnight) — their identities are backed up in `.relay-backups/*.tgz`
and their floating IPs are still held, so a restore needs no code change. See
docs/HANDOFF.md → *Infrastructure*. They are the only relays that exist
(old neuronweb.org /
akashicrecords.dev deployments are dead — never account for them), and all
blockchain/relay data is disposable: don't preserve chain state, write migration
shims, or fear resets when a change calls for wiping `.relay-data/` and client
storage. What must still survive any wipe: the relay **peer-id and attester key**
files (identity — the baked bootstrap addrs embed the peerIds) and, as always,
never commit secrets. Leaving dev mode is an explicit user call, not inferred.

**Wipe freely — restated 2026-09-21 because it keeps being treated as a last
resort.** Wiping the testnet is *cheap and expected*: do it as often as it makes
the work easier, and do not spend effort preserving state, engineering around a
stale chain, or designing a test to tiptoe past bad data. If a wipe would make a
question decidable, wipe. The only things to carry across are the relay peer-id
and attester keys, and any captured E2E sessions (which the synthetic face has
now made disposable too — accounts are created on demand).

## Two-relay dev network & manual testing

The dev/test topology is 3 cloud relays (each = archive super-node + attester) +
the local dev relay. The manual E2E matrix (face flows can't be automated —
account creation with 2-of-2 attesters, cross-relay sync, transfers, NFTs,
recovery-after-wipe, operator reset) lives in [docs/TESTPLAN.md](docs/TESTPLAN.md).
Point the dev stack at the relays with `PEER_RELAYS` + `BOOTSTRAP_ADDRS` env vars
(no code edit needed); test from `http://localhost:5173`, never the https tunnel
(mixed content blocks `ws://`/`http://` to raw-IP relays).

There is **no contract VM** — "smart contract" testing means the native-NFT surface
(`createDeploy`/`createCall` are deliberate deferred stubs).

## Conventions

- TypeScript, ESM (`"type": "module"`), 2-space indent, single quotes, semicolons.
- Comments explain *why* — the existing code is heavily commented with rationale and
  invariants. Match that density; don't strip it.
- Engine modules are pure and dependency-light (`@noble/*` crypto only) so they stay
  testable in Node without a browser. Keep browser/libp2p concerns in `src/network`.
- The relay is `.ts` run via `tsx`; there is no separate build step for it.
  ⚠ `relay/` is covered by **neither** `npm run typecheck` (engine + storage) nor any
  test — an undefined variable in a 60 s timer once crash-looped both cloud boxes
  47 times before anyone noticed. Re-read relay edits carefully, and after
  deploying check `pm2 jlist` restart counts **after** the interval has fired
  (>60 s), not immediately.
