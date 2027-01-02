# CLAUDE.md

Rules for working in this repository. This file holds what outlasts a session;
the reasons behind each rule live in the linked docs. What awaits Lucian:
[docs/PROPOSALS.md](docs/PROPOSALS.md) (status table at its top; nothing in it
is decided until it is in DECISIONS.md — partial code is not a decision). Open findings: ARCHITECTURE.md §13. If
a doc and [docs/DECISIONS.md](docs/DECISIONS.md) disagree about a *decision*,
DECISIONS wins; if either disagrees with the code, the code wins — fix the doc.

## Core principles — judge every change against them

The constitution is [docs/PRINCIPLES.md](docs/PRINCIPLES.md). Short form:

1. **For humanity, no discrimination — chiefly about ACCESS**: cross-OS, down
   to single-board computers and IoT (tens of billions of users, human *and*
   machine). One-human-one-account is a *counting* rule, never an eligibility one.
2. **Free and open source, forever.** No paid tier, no proprietary component a
   node needs, no dependency that can later charge rent or vanish.
3. **Absolute decentralisation, reached progressively.** No required party in
   any role; `O(own + followed)` at 10¹⁰ users; code changes ratified by a
   majority of node operators (the vote is advice only, the upgrade path **unbuilt** — do not
   assume them away).
4. **Screen through SECURITY → PERFORMANCE → DECENTRALISATION, in that order.**
   Security is a gate, not a weighting. What to screen for:
   [docs/SCREENING.md](docs/SCREENING.md) (every entry is a defect that shipped).
   When the work is security, attack it — the `black-hat-review` skill.
5. **Scientific method for every estimate.** Hypothesis + falsifier; label
   inputs MEASURED / ASSUMED / DERIVED; never present a projection as a
   measurement; make it reproducible in `src/engine/sim/`. "We do not know yet"
   is a finding.
6. **Abundance, not scarcity.** A unit is earned by serving and destroyed by
   consuming; unbounded supply is fine — watch created vs consumed.
7. **The principles evolve with Lucian.** Ask him; a principle that keeps
   needing an exception is the thing that is wrong.

A change can pass every test and still fail this filter (a required party, a
paid dependency, an `O(N)` path, a barrier to joining). Raise it; don't fix it
silently.

## The scale invariant

> Per node, memory/storage/bandwidth/CPU are `O(own data + followed data)` —
> never `O(total network)` — **and nothing grows monotonically over time**:
> every keyed structure that outlives a request names what removes an entry.
> No role is *required* to hold everything; full mirrors are opt-in, never
> load-bearing. (ARCHITECTURE.md §1.1)

- No global gossip topics, no whole-chain pulls, no global indexes. The `O(N)`
  gaps G1 (accounts), G2 (counterparty chains), G3 (keyblobs) and the global
  file index are **closed** by bounded, client-verified archive queries — don't
  re-derive them, don't reintroduce them (HISTORY.md → *Scale-invariant gaps*).
- **Enumerate the readers before you stop broadcasting** — every `O(N)` path
  removed so far broke something free-riding on it.
- **Redundancy is a bounded assignment (k named holders), never a broadcast.**
- **Epoch/authority state is read as an aggregate across relays**, never from
  the same-origin relay (SUPERNODE.md → *Resets*).
- A counter that outlives a request needs a reset AND a remover; a lifetime
  counter can never come down.

## Commands and testing

```sh
npm run dev          # Vite dev server + auto-spawned relay
npm run relay        # standalone relay (tsx relay/server.ts)
npm run storage-node # a Linux storage node: init | join | run | status (docs/STORAGE-NODE.md; Node 24+)
npm run build        # → dist/
npm test             # vitest: src/**/*.test.ts and relay/**/*.test.ts
npm run api-docs     # docs/API.md and the API part of the Docs tab, from the comments in src/api and src/app (a test fails when they are behind)
npm run typecheck    # engine, storage, relay, app (with examples/), app-in-Node and the package — all must stay at 0
npm run devnet       # a network on this computer for app builders, with examples/ (scripts/devnet.mts)
npm run build:lib    # the API as a package → dist-lib/; npm run lib-smoke loads it in Node
npm run e2e          # Playwright (e2e/), see .claude/skills/e2e-browser-test
```

PowerShell is the primary shell: `VAR=x cmd` is bash-only and silently sets
nothing there — use `$env:VAR='x'; npm run dev` (and `Remove-Item Env:VAR` to
undo). Headless accounts: `$env:TEST_FACE='1'; npm run dev` (add
`$env:LOCAL_ONLY='1'` for a standalone stack, and E2E with
`E2E_RELAYS=http://localhost:9092`). Fast storage clock for lease/repair tests:
`$env:STORAGE_TIMING='fast'` (wipe first; restart both devices).

Baseline (2027-01-02): **4,738 tests, ten of them skipped on Windows: Linux-only or opt-in (a server, its program with and without an S3-style server, and two copies of one server, on a live local relay: `NEURON_LIVE_RELAY=1`, the copies `NEURON_LIVE_TWIN=1` too), no expected-fail holes / 403 files**, typecheck clean (all six configs), build clean. `sim/manifest-encoding`, `sim/holder-audit` and `storage/pack-backend` depend on wall-clock time and can miss a threshold under full-suite load; they pass alone.

- **Per change:** `npx vitest run path/to/changed.test.ts`.
- **Full `npm test`:** before a commit series, a deploy, or a cross-subsystem change.
- **`npm run build`** before claiming anything about the bundle.
- **Playwright** for anything a browser must answer — every display defect of
  2026-08-16 passed the unit suite. Prefer a logical assertion to a screenshot.
  Scale it to the change (the full suite is ~20 min — T9/T10 wait out real
  leases even on the fast clock):

  | change | run |
  |---|---|
  | touches the UI at all | `npx playwright test e2e/smoke.spec.ts` (~5 s) |
  | one area (storage tab, custody, file index, provider lifecycle) | that spec (2–3 min) |
  | before a deploy, a release, or an app-wide refactor | `npm run e2e` (~20 min) |
- A rule worth a comment is worth a test. A test can only catch a unit error if
  something in it is denominated independently (DECISIONS.md → D7). Check a
  "grep for absence" can actually match (SCREENING.md).
- `git grep` for callers before believing a module is wired — several complete,
  tested modules were connected to nothing. `engine/content/custody.ts`
  and `file-index.ts` contain NUL bytes, so plain grep treats
  them as binary; use `git grep -a` or `grep -a`.
- The machine is fragile under load: don't run several `tsc`/vitest/build
  processes at once.

## Docs map

| doc | holds |
|---|---|
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | the design as it is now, threat model, §13 open security findings — read before touching engine, consensus, identity or storage |
| [HISTORY.md](docs/HISTORY.md) | the dated trail: superseded designs, post-mortems, test-run tables |
| [DECISIONS.md](docs/DECISIONS.md) | what Lucian decided, in order, with supersessions — the authority |
| [PROPOSALS.md](docs/PROPOSALS.md) | researched options awaiting Lucian (evidence in `docs/research/<date>/`) |
| [SCREENING.md](docs/SCREENING.md) | defect classes to screen and stress-test for |
| [CUSTODY-PROOFS.md](docs/CUSTODY-PROOFS.md) | storage custody and proof design |
| [STORAGE-NODE.md](docs/STORAGE-NODE.md) | running a storage node on a Linux server, for its operator |
| [SUPERNODE.md](docs/SUPERNODE.md) / [CLOUD.md](docs/CLOUD.md) | relay operations / cloudify provisioning |
| [UI-ACTIONS-AND-API.md](docs/UI-ACTIONS-AND-API.md) | every action of the UI, what an outside app can do of it today, and the changes that would open the rest (a proposal) |
| [TESTPLAN.md](docs/TESTPLAN.md) | the manual + automated E2E matrix (T1–T10) |

A compacted summary keeps the finding and drops the rebuttal. When memory of a
decision disagrees with DECISIONS.md, the file wins; when a constant's comment
argues from a finding, check the finding is still live.

## Layout

```
src/main.ts       small entry: boots, then wires the UI modules in order
src/ui/           the browser UI, one module per area; it uses `api` and `wallet` from ui/state.ts and nothing below (boundary.test.ts)
src/api/          the API: neuronchain-api.ts (any app), wallet-api.ts (a program trusted with the keys), events.ts, examples.ts
src/app/          what the API does, without a DOM: session, wallet, pins, signup, recovery, security, devices, device-link (QR), payments,
                  files, votes, errors (fixed codes), person.ts (the callbacks that need a human)
src/connect/      the signer: what another app may ask (protocol, client) and the window that asks the person (connect.html; ARCHITECTURE §10.8)
src/lib/          the entries of the package: api, wallet, connect, node (+ the loopback program neuron-node)
examples/         two example apps, served by `npm run devnet`; never in a build
src/core/         legacy app core + identity: face-verify (I/O) + face/ (pure liveness and
                  matching decisions, tested at frame rates; sface.ts = the face model), face-store,
                  judge-protocol (D14 tickets/receipts), camera-status-text (D34), pin-crypto,
                  shamir, eye-hold, test-face (dev only)
src/network/      node.ts (orchestrator) + node/, libp2p-network + p2p/, smoke-store + smoke/,
                  storage-manager (façade) +
                  storage/ (selection, ownership, owner-lines / line-book / pay-relays (pay), filler-* (fills and shows empty space), spot checks, … — one owner per state),
                  storage-signing (signer + verifier together), account-resolver
                  (archive queries, every response verified), recovery-share, judge-client
src/ledger/       EngineLedger — app↔engine bridge (+ engine/ pure rules) + integration tests
src/engine/       pure, tested core (`@noble/*` only, no browser):
  core/           hashing, keys, blocks, accumulator, attestations, identity,
                  open-identity, open-log (who was judged, counted), vote (on new versions; advice, §14.1), label (what people say of accounts and public files, §14.4), trusted-attesters, counterparty-proof, key-blob-sig, nft, sub-accounts,
                  sub-cut, checkpoint, anchor-state, send-outcome, ubi, pruning (rule only), stale-source
  node/           partial replication, delta sync, archival, snapshots
  consensus/      VRF, sortition, committees, weight, slashing, fraud
  content/        CIDs, chunking, provider-ledger (+ lease clock), custody,
                  custody-sampling, presence, storage-price / storage-charge / escrow (the fee), checker-draw /
                  day-check / shelf-root / line-names (the daily checks), filler (shows empty space), slices (parts of a part; their names: network/smoke/slice-list.ts; who gets which: slice-plan, network/storage/slice-files.ts; reading: smoke/slice-reads.ts; checking: storage/slice-checks.ts; old files: storage/change-over.ts), day-pay (statement, close, collecting), calibration,
                  device-capacity, failure-domain, file-index
  net/            relay-directory, archive-backfill, window-limiter
  sim/            reproducible measurements, one file + test each (index: ARCHITECTURE §12.2)
src/storage/      Node block backends: filesystem (default, CI), packed files (used by nothing yet), opt-in client for the operator's own S3-style server,
                  disk in front of an account + its spending limit (§8.6)
src/storage-node/ the Linux storage node (§8.6; docs/STORAGE-NODE.md): headless-program (init, join, run, status)
                  + program-* (settings, directories, offer, the operator's own S3-style server and the key its nodes share, pause, status, how it ends), rtc-adapter (node-datachannel for smoke),
                  block-store (names, ranges, 503) + space (operator's limit, eviction, leases on disk) behind
                  SmokeStore via block-store-served, journal + file-records + data-dir (what the browser keeps in
                  IndexedDB and localStorage), headless-node (the app's node in plain Node; its key joins only once
                  the relays confirm its chain; never reset by the network, only by its operator)
relay/            server.ts (entry; 9090 ws, 9091 tcp, 9092 HTTP; TURN 3478) + one module
                  per area (rate-limit, face, recovery, accounts, files, p2p, …) with tests;
                  judge/ = D14 liveness judge + spot-check (detector workers, tickets, sessions)
scripts/          os.ps1/os.sh (OpenStack), setup-relay-box.sh, smoke probes
```

## The migration seam — read before editing app code

- `npm run typecheck` covers everything — engine, storage, relay and the app
  layer, plus the network code run in Node (`tsconfig.headless.json`) and the package (`tsconfig.lib.json`) — and all six are at **0 errors** (2026-12-30). Vite doesn't
  typecheck, so run it; never add an error, `@ts-ignore` or blanket `any`.
- The legacy block and vote path is deleted (types, topics, IndexedDB readers);
  the app speaks engine `Block`/`LedgerAccount`. `core/dag-block.ts` now holds
  only UNIT constants and formatters.
- `relay/` is typechecked (`tsconfig.relay.json`) and unit-tested (`relay/*.test.ts`),
  but nothing tests it end to end except the live probes — run
  `scripts/g1-resolve-smoke.mts` and `scripts/backfill-smoke.mts` after a
  deploy. `relay/` edits need a **relay restart**, not a Vite reload; after a
  deploy check `pm2 jlist` restart counts **after 60 s**.
- `EngineLedger` carries a DAGLedger compatibility surface (`allBlocks`,
  `accounts`, …). When migrating a caller, delete its use of that surface
  rather than extending it. Never swap the ledger in place (network switch =
  save + reload).
- There are no contracts and no VM, by design (§4.2); the stubs went 2026-12-29.
  "Smart contract" testing means native NFTs.
- `vitest.config.ts` is separate from `vite.config.ts` so tests don't spawn a relay.

## Security-critical rules

Changes here need adversarial tests, not just happy paths. Reasons: ARCHITECTURE
§5 (consensus), §8 (storage), §10 (identity and key custody), §13 (open findings).

**Identity**
- Consensus weight is personhood: breaking one-human-one-account breaks
  consensus. Enforced since D0 by ONE open rule (`engine/core/open-identity.ts`
  → `checkOpenBlock`) in `addBlock`, light verification and relay admission:
  k = 2 distinct attesters from the BAKED set (`engine/core/trusted-attesters.ts`
  — never operator-listed or learned at runtime: different sets fork consensus),
  by type since D14: one `personhood-judged` + k − 1 `personhood-spotcheck`,
  attestation v2 bound to account key, network and a ≤ 15-min window holding
  the open's timestamp (T5). A new open check joins that function, not a copy.
  A rebuilt relay box has a new attester key: rebake + wipe (CLOUD.md).
- **Liveness thresholds come from measured `neuron_debug` traces, never
  intuition** (`localStorage.neuron_debug='1'`, read the `[face]` lines). Three
  recurring traps: a progress bar scaled by different terms than the pass
  condition; a rolling reference fed by frames that are part of the action; a
  time-boxed window that silently needs a minimum frame rate (`eye-hold.ts` is
  tested *at a frame rate*).
- Use `detectAllFaces` and abort on >1 face — `detectSingleFace` returns the
  best of two, which let a photo beside a real head enrol.
- **"Same human?" is decided on RAW descriptors at `MATCH_THRESHOLD` 0.90**
  (provisional; averages are scaled back to length 1), in these gates kept in
  agreement — a new gate joins this list:
  - `compareFaces` (`core/face/matching.ts`): the device's check against the
    sealed canonical (`matchOrLog`, `face-store.ts`); on judge and checker, the
    sweep frames vs the sampled canonical, and the checker's drawn rest frames
    (`relay/judge/session.ts`, `spot.ts`).
  - `findMatchingFace` (`relay/face.ts`, 1:N): the Sybil gate of every
    attestation, judge and checker (`relay/attest.ts`), and the rebind
    (`relay/face-rebind.ts`, beside a 1:1 check against the bound face; it only
    ever ADDS a face).
  - `matchesHuman` (1:1): the recovery release (`relay/recovery.ts` →
    `releaseOnJudgement`), the judge's and the checker's OWN descriptors vs the
    share's bound nid — a 1:N answer there lets a nearer look-alike lock the
    owner out (S56).

  Never quantize before comparing (`quantizeDescriptor` is for key derivation only).
- **Liveness is judged on the relays (D14, `relay/judge/`)**: no endpoint may
  attest — or release a recovery share on — a client-supplied descriptor. The checker's evidence stays independent
  — its own draw after the receipt is fixed, own detector, own descriptor, own
  1:N gate — never a countersignature or a detector-only sample (both collapse
  2-of-N to 1-of-N). Identity is checked on the frames that proved liveness
  (SCREENING §23).
- The face model is `src/core/face/sface.ts` (`FACE_MODEL`, D0b.1). Its name is stored with every face and sealed
  canonical; two models' vectors are never compared. New weights or alignment = a new name, and after launch both models run.
- **Public text never names the face model or gives its specs, statistics or test results** (D0b.9), and this
  repository is public: not the README, `docs/`, code comments, commit messages, PR text, the app's UI and help
  pages, release notes or a website. They go in the private repo `GratitudeTokenWorld/neuron-web-private` (cloned
  beside this one). Stays because it must: the code and weights the app runs, and the licence notice beside them.
- Faces are erased by a testnet reset only, never by an update or restart
  (DECISIONS 2026-12-24). A relay loader uses `readStored`: no file = empty,
  anything unreadable stops the relay — never start empty and overwrite (S61).
- Nothing may key off a live scan — a fresh frame can't reproduce a bin vector.
- **Key custody v3:** keys under `XOR(face, PIN, relay-held share)`; the share is
  Shamir 2-of-n across attesters; each custodian releases its share only on
  its OWN judgement of a live session (judge or checker, `purpose` 'recovery'
  signed into tickets and receipts), sealed to the one-time key in its own
  ticket (stored shares are sealed on their way too, both with ML-KEM and P-256 together: `core/sealed-box.ts`), under server-side backoff. N factors sealed in one public object are worth the
  weakest one — never put the biometric in a public record under one factor,
  never create v2 blobs. Shares from different splits combine into silent
  garbage (same-`ts` guard).
- Custody repair loops (`recovery-share.ts`, and content repair after it) are
  expand-only, generation-aware, and never trust a partial write — reuse that shape.
- A rogue custodian picked as judge can sign a receipt over frames it kept
  from the victim's earlier session; the honest checker re-judges frames, not
  their liveness (ARCHITECTURE §13 S41 (a)). Don't describe the recovery step
  as proof against a hostile relay.
- Enrollment spread measures stability, not fidelity; neither spread nor luma
  gates lighting. Reason from `matchOrLog`'s logged distances.

**Ledger and consensus**
- Don't weaken the fraud-proof challenge window, slashing or equivocation freezing.
- **Never refuse honest jitter mid-chain** — rejecting a validly-signed block
  mid-chain truncates the chain behind it.
- Replay is sorted accountId-then-index, so a recipient may load before the
  sender: cross-account validation must tolerate arriving first; never derive
  cross-account state last-write-wins (NFT ownership is per-token custody);
  anything a proof claim registers must be persisted (`restoreVerifiedBlock`).
- A credit counts only once its source is shown (D16, `pending-credits.ts`):
  a receive whose send is not held-and-backed or G2-proven stays in the chain
  but pending (so does one that does not match its source), and a send spending
  pending credit is kept, not offered. Keep
  every such rule monotone so all replay orders reach the same fixpoint; a G2
  check runs the holder's step rule (`chain-step.ts`), never a weaker copy.
- A send credits once per CHAIN, as a credit rule: only a chain's first
  receive of a send releases; a repeat joins the chain and stays pending.
  Never key a "claimed" flag by the send alone (a stranger's receive then
  denies the recipient — SCREENING §28), and never refuse the repeat (a
  holder that pruned the first could not — §29). A receive first seen past its
  source's recall horizon waits for k referees' signed `claim` (S42).
- NFT custody has the same shape (D24, `nft-state.ts`, §4.2): an `nft-receive`
  is pending until its send is shown, never refused; what rests on it joins the
  chain without effect; claims are per chain; a mint is valid only at its
  derived id (`engine/core/nft.ts`).
- A credit the recipient's own checkpoint covers and does not list as pending is
  final (D27, `isBaked`), whatever happens to its source. Test it before any
  other release rule, never after.
- A from-scratch re-derivation files everything before it judges anything
  (`PendingCredits.rebuild`, SCREENING §32).
- Only blocks a replay VALIDATED count under a signature: the archive stores
  what is signed, not what is valid (SCREENING §30). Relay stores persist with
  `durableSaver` (it rejects): what an answer rests on is awaited before the answer leaves.
- A client holds its own and followed chains only, never its shard's (`network/node/interest.ts`, asked before the
  signature check). A foreign device's chain needs its main's attested open shown, at BOTH doors (gossip, checkpoint
  start), and is counted again in the step that holds it: any free key can sign itself a device. A rule of the node,
  never of `addBlock`. A stranger's shard is heard for a while (`watchEngineShard`), only our own and our devices' for good.
- A timestamp orders only its own signer's records — never rank or grant
  anything across signers by it (T3; the audit of what remains: ARCHITECTURE §4.5).
- A checkpoint (ARCHITECTURE §4.6) is valid on the block, its parent, the
  chain's previous checkpoint and the STATIC cosigner set alone — never on a
  node's own D16 view; its record is hashed and signed as bytes, so the codec
  accepts one encoding. A light claim counts every balance rise since the
  anchor as unshown. Cosigners state only what their own replay computes.
- D21 (§4.6): a recalled or pooled send is a static fact of a HELD chain
  (stratum 1); D16 runs over it and keeps that send's receive pending forever
  — never refused. A referee commits to one outcome per send and persists it
  before signing; recall and pool need 2k > n (`refereeQuorumError`).
- Sub-accounts (§10.7): a `sub-revoke` on the MAIN's chain cuts the sub at an
  index; blocks past the cut back nothing (stratum 1, like D21), the cut is
  never ranked by time across signers. The revoke carries k referees' cosigned
  cut (D25, `core/sub-cut.ts`), never below what they checkpointed or saw
  claimed or an NFT received; never check that against a node's own view (it
  forks by arrival, §31). The main collects the device's NFTs by `nft-receive` of
  the revoke. A sub has no attested open, so no
  face slot and no UBI share; anything else counted per human (storage
  failure domains) goes through the attested human (`rootOf` on held chains, `humanOf` in storage), never the pub.
- Pruning (`core/pruning.ts`) is a selection only: every store replays
  genesis-forward, so no store may delete on it until §4.6's prerequisites
  hold (they are built) and the deleting step is written;
  `dropSends` also needs the claim COVERED by the recipient's checkpoint.
  Before any state may be forgotten, replay every rule that reads it on the
  node that forgot; age and staleness are read between cosigner-dated
  PERMANENT checkpoints (`core/stale-source.ts`), never a payment's own time.
- A holder may start a chain it follows — never its own — at a PERMANENT checkpoint (`startFromCheckpoint`,
  §4.6): held chains are sparse below it, so read blocks with `blockAt`, never
  `chain[index]`. Whatever a later rule needs from the prefix goes in the anchor
  state (`core/anchor-state.ts`), or a server can withhold it. Cosigning relays
  always replay in full.
- The accumulator restarts at each permanent checkpoint; a proof across one goes
  through the checkpoint that closed the segment, never a longer tree.
- Forgetting a fact is an input to every later judgement (SCREENING §33): a
  referee drops an outcome only when final on both chains, and keeps the index
  below which it signs nothing (`forgetFinalSends`).
- The UBI pot counts cosigned records, each once, never this relay's own replay
  (`PotTable`): cosigners whose views differ would state different shares.
- A valid signature proves who signed, not that they may act: ownership,
  attester status and relay identity need their own proof.
- Storage is paid on the storer's own chain (§9): every linked block carries `storedBytes`, which is what OTHERS KEEP (ten times a file in copies, five in slices: `storage/kept.ts`), changed only by a
  `storage-commit`, which burns three days of what it adds. The fee is locked and drained by fields of the
  checkpoint, in the cosigners' days; no new block type or transaction for it (smallest chain, DECISIONS 2026-12-29).
  A relay writes down what it signs about a lock BEFORE it signs (`relay/unseen-locks.ts`), or a hidden checkpoint pays twice.
- Nothing is paid for a read and storage mints nothing: the storer's fee pays whoever keeps the files, per day two drawn checkers
  (below 20 people: the relays) passed. Paid is only what EVERY referee's statement names with the same person and shelf root.
  Pay is collected with a checkpoint written anyway; never add a block for it.
- The fee does not rise when space is short (decided 2027-01-01): new files are refused, by the app (`upload-room.ts`) and, on their own count, by the relays (`noteFull`).
- A block type with no rule of its own is refused (`checkLinkedBlock`, `isBlockType`): it could name any balance.

**Storage** — the decided rules are in ARCHITECTURE §8 and DECISIONS.md; the ones
most often broken:
- Durability is a flow (repair ≥ churn): judge the stock, never the ratio.
- A lapsed lease stops a copy *counting*, not existing; returning nodes keep
  foreign bytes as uncounted spares. Space is reclaimed under pressure, never on a clock.
- A copy = a distinct failure domain, inferred from observed co-failure and PROVEN hints (one
  human, one backing key: `engine/content/holder-proof.ts`). A holder whose human is not shown
  counts for nothing (D33.2); a stated `deviceId` decides nothing about others.
- ≥ `REDUNDANCY_TARGET` (10) copies; demand is a sliding window; growth capped
  at `MAX_REPLICA_TARGET` (30) because the target is attacker-written.
- New files stop while there is still room to repair (`storage/upload-room.ts`, §8.2): asked before anything is stored or signed, by the person in
  the middle, never by a sum of offers or each device's own reserve (SCREENING §41). Making a lost copy again is never refused by it.
- Custody follows coverage: past `coveredUntil` the owner repairs only its free
  prefix; nothing is deleted, nothing is owed (ARCHITECTURE §8.7).
- Every owner gives lines, for what is free too; free ones are on a second shelf, walked one drawn day a week (`kind` in `day-check.ts`): it never counts for the paid day. Empty space is shown too, every day, on a third: filler made from the device's key (`engine/content/filler.ts`, §9), which gives way to files and is believed false only with the block that proves it. Who shows too little of it has 100 MB of files free, not 1 GB, by ALL relays' word, in what they list and never on the chain (`relay/gives.ts`). An offer of space is a word: placing believes it only as far as passed shelves show (`believedBytes`). A file on no line is a spare: uncounted, first to go, a tenth of the offer at most
  (`storage/room.ts`, §13 S36), and only once EVERY referee has kept lines 30 days.
  What pays needs ALL relays; what deletes must not rest on one that is short: a line only some show ages a file ten times slower.
- Money is taken only for wrong answers; hanging up proves nothing and costs new files, on every referee's word (§9).
- While an owner is away its files' holders watch each other and call the stand-ins its signed list names
  (`storage/watch.ts`, `stand-in.ts`; §8.2 item 0): nobody puts a holder out or picks a replacement, a stand-in takes nothing on a
  caller's word, and no call goes out unless EVERY known relay answered: a deletion looks like a loss. Private files' lists never reach a relay.
- Triggers that move storage onto other people's disks must be reader-observed,
  never self-declared. Calibration is enforced at selection, never in `validate()`.
- `@sinclair/smoke` is patched (`patches/`, version pinned; §13 S70): on a server its uncaught rejection ends the
  process, so whatever a peer can trigger there needs a `catch`.
- Backends are operator-configured: nothing in core may require an object
  store, and no default may point at one. Rented storage is refused (`ownNetwork`): only the operator's own server.
- `storage-manager.ts` is the façade over `network/storage/`; it has many
  callers through `node.storage` — enumerate them before changing what it broadcasts.

**Secrets** — `.relay-*` files and `*.openrc` hold live keys and biometrics.
Never commit, print, or copy them into docs or logs.

## Cloud

cloudify.ro (OpenStack, `eu-east-1`); runbook [docs/CLOUD.md](docs/CLOUD.md).
**Confirm with Lucian before creating, resizing or deleting any cloud resource**
(read-only `list`/`show` are fine).
- `os.ps1` from PowerShell, `os.sh` from Git Bash — the wrong one fails
  silently. No table printed = it did not run.
- Ubuntu 26 images only; SSH keys created in the panel only.
- **No relay runs since 2027-01-02, 14:58**; the last three were at generation 15 (CLOUD.md → *Relay boxes*), each also serving the app at `https://<a-b-c-d>.nip.io`. Creating these and deploying to them need no question (DECISIONS 2026-12-28, 2027-01-01), and they are deleted
  once Lucian has written nothing for more than two hours (DECISIONS 2027-01-01);
  quorum and Shamir k are both 2, so a production client
  needs any **two** up to open an account, and two that hold the share to recover on a fresh device; clients
  reach them over TLS (Caddy on 443, `https://<a-b-c-d>.nip.io`,
  `wss://…/relay-ws`); relays federate over plain 9091/9092.
- To rebuild, follow CLOUD.md → *Rebuild checklist* (create on `public`, bundle
  + setup script, federate, update the baked addresses, verify with both
  probes). No floating IPs; boxes are disposable — build from zero.
- `WoW` and `p2e-c5a-1` in the same account are not this project's — never touch them.
- If `server create` errors, probe the platform with one boot before debugging.

## ⚠ Remove before production — including testnet

Each is build-guarded by `command === 'serve'` in `vite.config.ts`; delete them
anyway before any shipped build. Verify against `dist/` after `npm run build`.

| workaround | why it can't ship | verify absent in `dist/` |
|---|---|---|
| `STORAGE_TIMING=fast` (120× faster storage clock) | 6-min lease; consensus-visible storage days and pay periods; switching needs a wipe | build bakes `'normal'` |
| Synthetic face `TEST_FACE=1` (`core/test-face.ts`) | bypasses the camera = the liveness gate = one-human-one-account | `grep -r "neuron_test_face\|SYNTHETIC FACE" dist/` finds nothing |
| `REQUIRED_ATTESTERS` / `LOCAL_ONLY` lowering the quorum | a 1-attester client — and since D0 it is the client's CONSENSUS k | a build floors at 2 (`requiredAttesters`) |
| Dev attester key (`__DEV_ATTESTERS__`, serve + `LOCAL_ONLY`) and the relay's LOCAL_ONLY self-trust at admission | trusts a key outside the baked set — since D21, INSTEAD of it (n = 1, so the dev stack can referee: 2k > n) | a build throws if non-empty; never set `LOCAL_ONLY` on a relay box |
| Relay dev route `POST /judge/dev-synthetic` (`relay/judge/service.ts`; LOCAL_ONLY + TEST_FACE=1, unbaked key, raw loopback) and the client's `devSyntheticJudgement` | attests a synthetic descriptor, or releases a recovery share on one — no liveness judged | `grep -r "dev-synthetic" dist/` finds nothing; `g1-resolve-smoke` checks it is 404 on every box |
| `RECALL_AFTER_MS` (D21 recall horizon; serve + LOCAL_ONLY → `__RECALL_AFTER_MS__`, relay only under LOCAL_ONLY) | a consensus input: a shortened horizon lets a sender take back a payment within minutes | build bakes `undefined` (360 days); never set on a relay box |

The relays are reached over TLS only (`/dns4/` wss addresses): an https page, such
as the phone tunnel, cannot use a raw-IP `BOOTSTRAP_ADDRS` relay (mixed content).

## Development mode — data is disposable

Dev mode lasts until Lucian explicitly ends it. **Wipe freely** — chain, relay
data, client storage — whenever it makes a question decidable; never engineer
around stale state or write migration shims. Nothing is backed up — relays
are rebuilt from zero with fresh identities. Never commit secrets. Old neuronweb.org / akashicrecords.dev
deployments are dead. Manual E2E matrix: [docs/TESTPLAN.md](docs/TESTPLAN.md);
test from `http://localhost:5173`, never the https tunnel.

## Conventions

- TypeScript, ESM, 2-space indent, single quotes, semicolons.
- Engine modules stay pure (`@noble/*` only) and Node-testable; browser/libp2p
  concerns live in `src/network`.
- **Comments say what the code cannot**: an invariant, a non-obvious constraint,
  the measured reason for a constant, or the failure a guard prevents — in a
  line or two, with a pointer (`SCREENING.md §n`, `DECISIONS.md #n`) for the
  full story. History ("until <date> this did X") gets one clause at most; the
  narrative belongs in HISTORY.md or the commit message. Don't restate the
  code, and don't strip a security or measured-threshold rationale.
- **What a person sees during a face check, sign-up or recovery is generic** ("Calculating…", "Checking…"): never
  frames, templates, judges, relays or shares; an error says what to do, not which part failed. Details go to
  the log tab (`core/camera-status-text.ts`, D34).
- Before writing new code, check in order: does it need to exist; does the
  codebase already have it (`git grep`); does the standard library or the
  platform cover it; does an installed dependency. Write the minimum that
  works — but never cut validation at a trust boundary, security, or a test.
- Tests sit next to the code (`foo.ts` → `foo.test.ts`).
