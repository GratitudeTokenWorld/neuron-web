# HANDOFF — for the next Claude session

Written 2026-09-23; state updated 2026-10-17 at HEAD `711112e`. Read this, then
`CLAUDE.md`, then `docs/DECISIONS.md`.

## First, orient yourself

1. **`docs/DECISIONS.md` is the authority on what Lucian decided**, in order,
   with supersessions marked and a decision→implementation map. It exists
   because a compacted summary of a long session is lossy *in a specific
   direction*: it keeps the finding and drops the rebuttal. That cost real work
   — see D1 and D5 there. **When your memory of a decision disagrees with that
   file, the file wins; when the file disagrees with the code, check the code.**
2. `CLAUDE.md` for the invariants and the remove-before-production list.
3. `docs/ARCHITECTURE.md` for the design and the open security findings (§13);
   `docs/HISTORY.md` for how it got there.

## Infrastructure — THE BOXES ARE DELETED

Lucian had all three relays deleted on 2026-09-23 to stop them billing
overnight. **This is expected, reversible, and nothing is lost.**

### The testnet chain is GONE, and that is correct

Nothing of the chain, accounts, face DB or archives was kept, and none of it
should have been. **The block format has changed since the relays were last
deployed** (`bf5dbce`): `storedBytes` was added to the settlement payload and
settlement amounts went from bytes to milli-UNIT (DECISIONS.md → D7). An old
settle block would now be rejected by its own validator, so a rebuild has to
start from a fresh chain whatever we did. Lucian's standing rule applies and was
restated here: wipe freely, it is cheap and expected.

### What was kept

`.relay-backups/<box>/` (gitignored) holds the three identity files per box:
`.relay-peer-id.json`, `.relay-signing-key.json`, `.relay-attester-key.json`.
Reusing them is **optional** — it keeps the peerId, so the address edit on
rebuild is IP-only. Fresh identities are equally fine.

**No floating IPs** (Lucian, 2026-10-17): every new box gets a new, unique
public IP for free, so a rebuilt box always comes back on a new address and the
baked addresses are updated as a normal step. The three old floating IPs are
still allocated and unused; releasing them waits on Lucian's OK.

| box | last IP (gone) | peerId |
|---|---|---|
| `neuron-relay-1` | 80.97.27.224 | `12D3KooWQdg5zSBAJrUmxVReJ4WkhRjCw7LQudL3PosBH7R21dUh` |
| `neuron-relay-2` | 80.97.27.112 | `12D3KooWBmGKkfC9C9fGLhdCn7uSVGMcfD2urSpnULbWe7vuVymU` |
| `neuron-relay-3` | 81.181.166.215 | `12D3KooWSibFRXUPy3nGmisaBsPhz21enj572wcR5bguLs8ceRzh` |

### To rebuild (ask Lucian first — billable)

One runbook: [CLOUD.md → *Building or rebuilding a
relay*](CLOUD.md#building-or-rebuilding-a-relay) — create on `public`,
provision, optionally drop in the backed-up identity **before first start**,
federate (every other box's `PEER_RELAYS` changes too), update the baked
addresses (the file list is there), verify.

⚠ **All three share one failure domain** (cloudify, single AZ `nova`, relay-1
and relay-2 ~1.1 ms apart). Irrelevant to anything under test — nothing in the
code gates on domains — but it means the Shamir 2-of-n recovery split currently
protects the third key factor from nobody. ARCHITECTURE.md → §10.5 *OPEN security
finding: the 2-of-n custody split is one domain deep*.

## State as of HEAD (verified, not assumed)

*Updated 2026-10-17, HEAD `711112e`, clean tree.*

- **945 tests / 99 files passing**, `npm run typecheck` clean. App-layer
  `tsc -p tsconfig.json` is **118 errors** — `main.ts` 56, `network/node.ts` 34,
  `api/neuronchain-api.ts` 18, `network/libp2p-network.ts` 7,
  `ledger/key-bridge.test.ts` 2, `core/face-verify.ts` 1, `storage-manager` 0 —
  all pre-existing migration-seam noise. Never add to it; count per file, not
  in total.
- **The heartbeat is fully removed**, including the legacy side: the
  `DAGLedger` class is deleted (`core/dag-ledger.ts` now only exports
  `NetworkType` and `StorageProvider`), `node.switchNetwork` is deleted (the UI
  saves the choice and reloads), and the storage clock is `STORAGE_TICK_MS` /
  `STORAGE_EPOCH_MS`. The lease has one clock, `ProviderLedger.leaseClock`.
- Relays were last deployed at `bf5dbce` before deletion. **`relay/server.ts`
  has changed since** (`ecb33a9`): `X-Forwarded-For` honoured only from a
  trusted proxy, the file archive keyed per (CID, uploader), `MAX_FUTURE_SKEW_MS`
  admission of future-dated records, and `/log-reload` bounds. A rebuild must
  deploy current HEAD, and check `pm2 jlist` restart counts **after** 60 s —
  `relay/` is covered by neither typecheck nor tests.
- The synthetic face, compressed storage timing and dev relay proxy are all
  still on the **remove-before-production** list in `CLAUDE.md`. Storage
  timing is genuinely build-guarded (since 2026-09-23), and so is the attester
  quorum floor (since 2026-10-17).

### Done 2026-09-23

Security fixes from a self-review of the heartbeat deletion (SCREENING.md §14):

- **S1 — gossip receipts are signature-verified** before use
  (`storage-signing.ts` → `verifyReceipt`). Previously any peer could forge
  "provider X holds CID Y" and make an uploader release its own copy. Also
  fixed: the cache path's mismatched timestamp, and `actualStoredBytes` being
  verified against the wrong key (only a self-receipt may update it now).
- **S3 — `STORAGE_TIMING` guarded** by `command === 'serve'`; a build could
  previously ship a 6-minute lease.
- **The lease clock** — `leaseExpiresAt` and `reclaimLapsedLeases` read the
  deleted `lastHeartbeat` (always 0) and disagreed with `isLive`. Now one clock.
- The "provider reachable again" retry fires on a presence beacon with a
  changed address (it was bound to a heartbeat event that never fired), and the
  provider table's header/cell misalignment is fixed.

S2, S4 and S5 were deliberately **not** touched — they are decisions (below).
Already bounded since 2026-09-22: `MAX_RECEIPTS_PER_SETTLEMENT`
(`provider-ledger.ts` ~399) caps receipts per settle block — block size, not the
mint.

### Done 2026-09-26 (committed in `ecb33a9`)

The fail-closed fixes in [PROPOSALS.md → Part 1](PROPOSALS.md): replace/delete
act only for a provable owner (`provableOwnerOf`); relay keys and face-verify
URLs are no longer taken from gossip; file withdrawals per (CID, uploader) in
the engine fold, holder sweep and relay archive; cross-shard providers get an
address again (T9 steps 3+4 pass); four `sweep()`s wired into the 30-min
refresh; relay `X-Forwarded-For` honoured only from a trusted proxy.

### Done 2026-10-17 (`711112e`) — three fixes the docs already claimed

- File records are **served** per (CID, uploader) too (`selectFileRecords`,
  `countLiveFiles`), so `/files` no longer folds across signers.
- A delete request's **bookkeeping** (tracking, file index, signals, beacon
  re-broadcast) runs only when the primary CID's owner is proven.
- `vite.config.ts` → `requiredAttesters()`: a build never requires fewer than 2
  attesters; `LOCAL_ONLY` / `REQUIRED_ATTESTERS` lower it on the dev server only.

### Done 2026-10-17 — the lightweight pass

- Docs audited against the code (~60 fixes, `ef2e7d2`); CLAUDE.md cut from 806
  to ~270 lines of rules; face-capture rationale moved to ARCHITECTURE §10.6.
- Comments: 10,174 → 4,907 lines in non-test, non-sim source (`898721d`,
  `5173e89`, `07289b6`), each commit proven comment-only by comparing
  comment-stripped transpiler output.
- Bugs found by checking comments against code: S17, S18, S19 fixed (ARCHITECTURE
  §13); S20–S22 recorded open. Smaller ones below under *Found 2026-10-17*.

### Found 2026-10-17, not yet fixed (no security impact; fix when touching the area)

- **Calibration can never become confident.** `recordProbe` tags every sample
  with the local key, so `distinctProbers` is always 1 < `MIN_DISTINCT_PROBERS`
  (3): with `requireMeasured`, every provider is credited the smallest rung.
  The large-file throughput half and `proberBound` are unwired too. Probe
  results would have to be shared between nodes to ever reach 3 — a design gap.
- **Honest service goes unpaid after a receipt-book sweep.** `ReaderReceiptBook`
  is swept at TTL = period while the provider keeps owed pairs; a later read
  restarts the reader's counter at 1 and `bytesTotal` at 0, `ReceiptLedger`
  rejects those as stale, and credit is zero until the new totals overtake the
  settled baseline.
- **`publishLocalData` is not incremental**: it ignores `full` and republishes
  all of `ledger.allBlocks` every 20 s and on every peer connect;
  `lastPublishedAt` is written but never read (PROPOSALS Q6).
- **Explorer search by block hash throws**: `votes.getTally!` does not exist on
  the engine stub, so the Block Detail panel never opens (marked ⚠ in main.ts).
  Fix: drop the tally/"Approve Stake"/"Voters" rows or show committee finality.
- **Storage capacity never shows in three block lists** (account detail, recent
  blocks, explorer): they read `b.contractData`, engine blocks carry
  `b.storage`. Fix with `Number(b.storage?.capacityGB)` — coerce, because a
  deregister block's `capacityGB` is unvalidated and these rows are unescaped HTML.
- **Snapshots can never be created** (bigint `JSON.stringify`); see S23 for
  why the apply side should go too.
- **Relay file archive is `O(archive)` per write**: `archiveFileRecord` scans
  the whole `fileStore` to retire tombstones on every stored record, and sorts
  it on overflow. Retire on a timer or keep an expiry index.
- **`archiving-store` genesis idempotency** checks `hot[0]`, which is no longer
  the genesis after archiving — re-applying the open block reports a conflict.
- **Unmeasured numbers rendered as fact:** `EngineLedger.getStats` returns
  placeholders (confirmed = every block, pending 0, tps 0) that the UI shows as
  "Confirmed"/"Pending"; the Storage tab says "we hold none of this provider's
  chain" for any non-live provider, including our own.
- **Duplicated logic that can drift (SCREENING §3):** storage-manager builds the
  `file:`/`file-remove:` payload strings inline instead of calling
  `fileAnnouncePayload`/`fileRemovePayload`; relay re-implements
  `windowExpired`; relay's local `peerRelayHttpBase` shadows account-resolver's.
- **Misc:** gossipsub compat shims applied twice (module load + `start()`);
  lockout eviction drops the first-inserted entry, not the least-locked;
  `tab-lock` UI claims a Sybil control it is not; `createUpdate` has no
  production caller; `neuronchain-api` quick start describes working contracts.
- **Dead code:** `VoteManager` instances, `validateBlockStructure` /
  `createAccountBlock` / `hashAccountBlock` / `ConfirmedBlock`
  (`dag-block.ts`), `encryptData`/`decryptData` (`crypto.ts`),
  `signFaceMapHash` (relay), the no-op `createServer().listen()` in
  `vite-plugin.ts`, `void fetched` in `handleCacheRequest`.

## What shipped most recently, and why it matters

The storage economy was rebuilt on **observation instead of testimony**, and
then audited against Lucian's actual words rather than my summary of them. The
audit found the two worst defects of the session, which is the point:

- **D7 — bytes were minted as currency.** `amount = BigInt(payableBytes)` with
  amounts in milli-UNIT and `payableBytes` in bytes: 1 GB served minted
  ~1,073,741 UNIT against a decided rate of 1. The validator carried the *same*
  unit error, so it agreed perfectly and every test passed. `settlementOutcome`
  had zero callers and the burn could not be computed at all. **Fixed**:
  `storedBytes` is in the payload, `settlementOutcome` is wired into creation
  and validation, and the tests now state the conversion via a `milli(bytes)`
  helper.
- **D1 — I shrank a cap Lucian had told me to expand**, justified by a finding
  he had muted ten minutes earlier. Three attempts at the number followed. The
  cap is now gone entirely; what bounds credit is the credit window (which
  prices self-dealing out) plus sampled custody on held bytes.

## Your next task, in this order

### 1. Await Lucian's D0–D9 decisions ([PROPOSALS.md](PROPOSALS.md))

Most of what follows rests on them; do not action them unprompted. One security
item also awaits a decision and belongs with **D0**: a self-announced attacker
relay (gossiping its *own* address) is still accepted, its own `/relay-info`
supplies a `signingPub`, and `pickRandomRelays` filters on nothing else — so it
can be drawn as an attester candidate (`libp2p-network.ts` ~1248–1259;
`attesterCandidates` / `withAttesterKeys` / `pickRandomRelays` in `main.ts`).
Research D recommends baked/operator attesters only; not implemented.

### 2. Finish the economy cut-over

The mint and burn are now correct and wired, but two pieces are missing:

- **A burn larger than the mint writes no block.** `createStorageSettle`
  returns an error (`engine-ledger.ts` ~704–707) and the validator rejects
  `amount ≤ 0` (`provider-ledger.ts` ~421). The burn is charged per settle
  block, not per elapsed period (`storage-settlement.ts` ~227–245), so the
  refused period's burn is never charged and its receipt credit carries
  forward; non-providers never settle, so never burn. Storing more than you
  serve should cost you; today it costs nothing. Decide with Lucian (PROPOSALS)
  whether the balance goes negative, a debt accrues, or custody is withdrawn.
- **`settlementOutcome`'s `freeBytes` parameter is never passed** — no caller
  sets it, so it is always `FREE_TIER_BYTES`. (Distinct from
  `ProviderLedger.freeBytes(pub)`, which is a provider's spare capacity.)
  Nothing tracks a per-human lifetime allowance or the 1M UNIT signup grant
  against actual storage use.

### 3. Wire the four finished-but-unused pieces

All are complete, tested, and have no production caller (DECISIONS.md →
*Implemented but NOT wired*):

- **Sub-accounts** (`engine/core/sub-accounts.ts`) — `lucian.subaccount1`
  naming, depth exactly one, `consensusWeightFactor` 0. Lucian asked for this so
  it could be stress-tested (msg 31). Needs ledger + network integration, and
  `distinctHumans` must feed `MIN_DISTINCT_READERS` or sub-accounts reopen
  collusion.
- **Manifest binary encoding** (`chunking.ts` → `encodeManifest`) — measured to
  beat gzip on both size and decode cost, used nowhere in `src/network`.
- **Sampled custody** (`custody-sampling.ts` → `selectChallenges`) — settlement
  never consults custody (S4).
- **`distinctHumans`** (`sub-accounts.ts`) — and the `rootOf` hooks it would
  feed (`read-receipts.ts` ~423, `storage-settlement.ts` ~105) are never passed,
  so the reader floor counts keys.

### 4. Re-run the cross-relay E2E rows once relays are rebuilt

The local suite passes (below); only the cross-relay rows need the relays.

### 5. The derived per-pair ceiling (optional, designed not built)

`sim/reader-concentration.ts` → `derivedCeiling` prices it: a ceiling from the
catalogue a provider demonstrably holds never clips a big honest provider and
still bounds a fabricator, because `filesHeld` cannot be inflated without
surviving custody challenges. It needs a **held-set root committed in the
block** so every validator derives the same number. Not urgent — the credit
window and custody sampling already bound things.

## E2E status (2026-09-26, LOCAL_ONLY + TEST_FACE + fast timing)

T8 (rewritten), T9 and T10, storage-ui and smoke: **all pass** on the local
stack, run with `E2E_RELAYS=http://localhost:9092` because the cloud relays are
deleted. Without that override the file-index specs time out on connect
attempts to the dead boxes. The run found and fixed the cross-shard release
regression (PROPOSALS.md → Part 1).

## Open items awaiting Lucian's decision (do not action unprompted)

**2026-09-26: researched.** Q1–Q8 below (S1 follow-up, S2, S4, S5,
`MIN_DISTINCT_READERS`, the negative-settlement floor) plus the critical
findings the research turned up (identity not enforced at consensus, an
unbounded settle validator, unbounded timestamps) are measured, screened and
reconciled into one design in [PROPOSALS.md](PROPOSALS.md), decisions D0–D9.
Read that first; the bullets below are the original framing.

- **S2 — the settlement burn is unchecked.** A settle block's `storedBytes` is
  taken as given by `ProviderLedger.validate`: `validateSettlement` exists, but
  validation cannot obtain the off-chain publish record it needs. A provider
  that under-reports shrinks its own burn. Needs a design (commit the publish
  record? let validators fetch it?). Marked ⚠ OPEN in `block.ts`;
  `provider-ledger.ts` says "⚠ Taken as given".
- **S1 follow-up — whose testimony counts.** Receipts are now verified, but any
  validly-signed third-party receipt from any fresh key still marks a provider
  live / counts toward confirmed holders.
- **S4 — one-sided checks.** The credit window is applied reader-side only
  (validation does not re-apply it); `selectChallenges` and `distinctHumans`
  are unwired, so the distinct-reader floor counts keys, not humans.
- **S5 — presence beacons ride the global `storage/receipts` topic**, an
  `O(N)` shape.

- **`MIN_DISTINCT_READERS = 3`** is mine, never decided. Defensible, but it is a
  barrier to a brand-new provider earning anything, which brushes Principle 1.
- **`MESH_FIRST_DEADLINE_MS = 1500`** is ASSUMED. It wants replacing with a high
  percentile of real successful mesh fetches once there is WebRTC latency data.
- **The pattern classifier** (`content/read-patterns.ts`) is deliberately **not
  wired**. Measured: it convicts honest power users (0.67) and honest growing
  readers (0.71) while a careful attacker evades entirely (0.01). Do not wire it
  without a signal an attacker cannot fabricate.
- **The failure-domain finding** — fixing it needs the co-located pair to stop
  holding two shares, which is a topology change, not a code change.

## Traps that each cost a debugging cycle — do not repeat

- **A test can only catch a unit error if something in it is denominated
  independently.** D7 survived because every fixture asserted
  `amount === bytesTotal` — both sides wrong in the same way.
- **Never let a constant's comment argue from a finding without checking the
  finding is still live.** That is how a muted argument became the rationale for
  a 64× reduction (D1).
- **A lifetime counter can never come down.** Fixed twice now: `custody.ts`
  demand, and `readsPerCid` in `storage-manager.ts`. If you add a counter that
  outlives a request, ask what resets it *and* what removes it.
- **`git grep` for callers before believing a module is wired.** Four pieces
  were complete, tested, and connected to nothing: sub-accounts,
  `encodeManifest`, `selectChallenges`, `distinctHumans` (plus the never-passed
  `rootOf` hooks).
- **Some sources are "binary" to grep.** `custody.ts`, `read-receipts.ts`,
  `file-index.ts` (`engine/content/`) and `engine/core/attestation.ts` contain
  literal NUL bytes as key separators inside template strings, so GNU `grep`
  prints "Binary file matches" and hides the lines. Use `git grep` or `grep -a`
  when hunting callers.
- **Measure the case that decides the question, not the case that is easy.**
  Three cap measurements looked at a single pair, which structurally cannot see
  reader concentration — the thing that actually decided it.
- `relay/` edits need a relay restart, not a Vite reload, and `relay/` is
  covered by neither typecheck nor tests.
- PowerShell for `os.ps1`, Git Bash for `os.sh` — the wrong one fails *silently*.

## Working agreements

- Wipe testnet data freely; keep peer-id and attester keys.
- Confirm before creating, resizing or deleting cloud resources. Read-only
  OpenStack commands are fine unprompted.
- Screen every change through SECURITY → PERFORMANCE → DECENTRALISATION, and
  put every estimate in `src/engine/sim/` with its falsifier, not in a message.
- **"We do not know yet" is a finding.** The pattern classifier is in the tree
  as a measured negative result precisely because that is worth keeping.
