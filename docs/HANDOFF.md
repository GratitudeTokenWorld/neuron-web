# HANDOFF — for the next Claude session

Written 2026-09-23. Read this, then `CLAUDE.md`, then `docs/DECISIONS.md`.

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

*Updated 2026-09-23, working tree on top of `04d4eb9`.*

- **844 tests / 95 files passing**, `npm run typecheck` clean. App-layer
  `tsc -p tsconfig.json` is **118 errors** (down from 122 today; no file gained
  any), all pre-existing migration-seam noise — never add to it; count per
  file, not in total.
- **The heartbeat is fully removed**, including the legacy side: the
  `DAGLedger` class is deleted (`core/dag-ledger.ts` now only exports
  `NetworkType` and `StorageProvider`), `node.switchNetwork` is deleted (the UI
  saves the choice and reloads), and the storage clock is `STORAGE_TICK_MS` /
  `STORAGE_EPOCH_MS`. The lease has one clock, `ProviderLedger.leaseClock`.
- Relays were last deployed at `bf5dbce` before deletion. Nothing since then is
  relay-side, so a restore at current HEAD is fine.
- The synthetic face, compressed storage timing and dev relay proxy are all
  still on the **remove-before-production** list in `CLAUDE.md`. Storage
  timing is now genuinely build-guarded (it was not, until today).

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

### 1. Finish the economy cut-over — the top priority

The mint and burn are now correct and wired, but two pieces are missing:

- **Negative settlements floor at zero.** A period whose storage burn exceeds
  its service credit currently settles at zero rather than going negative,
  because the ledger has no debt primitive. This is documented in
  `engine-ledger.ts` and is a real hole: storing more than you serve should cost
  you, and right now it just stops paying you. Decide with Lucian whether the
  balance goes negative, whether a debt accrues, or whether custody is withdrawn.
- **`freeBytes` is per-account and never varies.** `settlementOutcome` defaults
  to `FREE_TIER_BYTES`, which is right, but nothing tracks a per-human lifetime
  allowance or the 1M UNIT signup grant against actual storage use.

### 2. Wire the two finished-but-unused modules

Both are complete, tested, and called by nothing:

- **Sub-accounts** (`engine/core/sub-accounts.ts`) — `lucian.subaccount1`
  naming, depth exactly one, `consensusWeightFactor` 0. Lucian asked for this so
  it could be stress-tested (msg 31). Needs ledger + network integration, and
  `distinctHumans` must feed `MIN_DISTINCT_READERS` or sub-accounts reopen
  collusion.
- **Manifest binary encoding** (`chunking.ts` → `encodeManifest`) — measured to
  beat gzip on both size and decode cost, used nowhere in `src/network`.

### 3. Re-run the E2E suite

T8/T9/T10 exercise registration and custody, and **both changed shape** when the
heartbeat was deleted. They have not been run since. `npm run e2e` needs a
running stack and the relays back up.

### 4. The derived per-pair ceiling (optional, designed not built)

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
  record? let validators fetch it?). Marked ⚠ OPEN in `block.ts` and
  `provider-ledger.ts`.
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
- **`git grep` for callers before believing a module is wired.** Four modules
  this session were complete, tested, and connected to nothing.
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
