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
3. `docs/ARCHITECTURE.md` for the design and the open security findings.

## Infrastructure — THE BOXES ARE DELETED

Lucian had all three relays deleted on 2026-09-23 to stop them billing
overnight. **This is expected, reversible, and nothing is lost.**

### The testnet chain is GONE, and that is correct

Nothing of the chain, accounts, face DB or archives was kept, and none of it
should have been. **The block format has changed since the relays were last
deployed** (`bf5dbce`): `storedBytes` was added to the settlement payload and
settlement amounts went from bytes to milli-UNIT (DECISIONS.md → D7). An old
settle block would now be rejected by its own validator, so a restore has to
start from a fresh chain whatever we did. Lucian's standing rule applies and was
restated here: wipe freely, it is cheap and expected.

### What was kept, and why it is only 33 KB

`.relay-backups/<box>/` (gitignored) holds exactly three files per box:
`.relay-peer-id.json`, `.relay-signing-key.json`, `.relay-attester-key.json`.

These are kept for **one narrow reason**: the peerId is baked into seven files
in this repo, so reusing it makes a restore a zero-code-change operation. That
is a convenience, not a dependency — regenerating identities is perfectly fine,
it just means a find-and-replace.

The floating IPs were **not** released, for the same reason: baked addresses
embed the IP as well as the peerId.

| box | IP (held) | peerId |
|---|---|---|
| `neuron-relay-1` | 80.97.27.224 | `12D3KooWQdg5zSBAJrUmxVReJ4WkhRjCw7LQudL3PosBH7R21dUh` |
| `neuron-relay-2` | 80.97.27.112 | `12D3KooWBmGKkfC9C9fGLhdCn7uSVGMcfD2urSpnULbWe7vuVymU` |
| `neuron-relay-3` | 81.181.166.215 | `12D3KooWSibFRXUPy3nGmisaBsPhz21enj572wcR5bguLs8ceRzh` |

### To restore (ask Lucian first — billable)

Per box, substituting name and IP from the table:

```powershell
.\scripts\os.ps1 server create neuron-relay-1 `
  --flavor b2i.2c-2g --image e321df69-7b8f-4d0b-9375-88a10eb42527 `
  --network neuron-net --security-group neuron-relay --key-name neuron-ops --wait
.\scripts\os.ps1 server add floating ip neuron-relay-1 80.97.27.224
```

Provision, then drop the identity files in **before first start** — a relay that
starts without them generates a new peerId:

```sh
scp -i ~/.ssh/neuron-ops scripts/setup-relay-box.sh ubuntu@<IP>:/tmp/
ssh -i ~/.ssh/neuron-ops ubuntu@<IP> "sudo bash /tmp/setup-relay-box.sh && pm2 stop neuron-relay"
scp -i ~/.ssh/neuron-ops .relay-backups/relay-1/.relay-*.json ubuntu@<IP>:/tmp/
ssh -i ~/.ssh/neuron-ops ubuntu@<IP>   "cd ~/neuron-web && rm -rf .relay-data && mkdir .relay-data && cp /tmp/.relay-*.json .relay-data/ && pm2 start neuron-relay"
```

Federate — each box names the **other two**, comma-separated, and pm2 keeps the
old environment unless you pass `--update-env`:

```sh
ssh … "echo 'export PEER_RELAYS=\"/ip4/<otherA>/tcp/9091/p2p/<peerIdA>,/ip4/<otherB>/tcp/9091/p2p/<peerIdB>\"' >> ~/.profile"
ssh … "source ~/.profile && pm2 restart neuron-relay --update-env && pm2 save"
```

Verify, in this order:

1. `curl http://<IP>:9092/relay-info` — peerId must **match the table**. If it
   does not, the identity drop did not take; fix that rather than editing the
   baked addresses.
2. Restart counts **after 60 s**, not immediately (a crash-loop in a 60 s timer
   once went unnoticed for 47 restarts).
3. `npx tsx scripts/g1-resolve-smoke.mts` — expect **ALL CHECKS PASSED**.
4. Generation converges across all three. It will start at 0 on a fresh chain,
   which is correct and not a fault.

**If you would rather start from scratch entirely** — no backups, fresh
identities — that is fully supported and costs one find-and-replace. These seven
files bake the addresses: `vite.config.ts`, `relay/vite-plugin.ts`,
`e2e/device.ts`, `scripts/g1-resolve-smoke.mts`, `scripts/backfill-smoke.mts`,
`docs/CLOUD.md`, `docs/TESTPLAN.md`.

⚠ **All three share one failure domain** (cloudify, single AZ `nova`, relay-1
and relay-2 ~1.1 ms apart). Irrelevant to anything under test — nothing in the
code gates on domains — but it means the Shamir 2-of-n recovery split currently
protects the third key factor from nobody. ARCHITECTURE.md → *OPEN security
finding: the 2-of-n custody split is one domain deep*.

## State as of HEAD (verified, not assumed)

- **837 tests / 95 files passing**, `npm run typecheck` clean, `npm run build`
  clean. App-layer `tsc -p tsconfig.json` is **124 errors**, all pre-existing
  migration-seam noise — never add to it; count per file, not in total.
- Relays were last deployed at `bf5dbce` before deletion. Nothing since then is
  relay-side, so a restore at current HEAD is fine.
- The synthetic face, compressed storage timing and dev relay proxy are all
  still on the **remove-before-production** list in `CLAUDE.md`.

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

## Open items awaiting Lucian's decision (do not action unprompted)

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
