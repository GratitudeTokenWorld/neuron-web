# Proposals awaiting Lucian's decision

Written 2026-09-26 (D0–D9, from research Q1–Q8), extended 2026-10-17 (D10–D12),
2026-10-19 (D13–D14), 2026-12-19 (D15–D18), 2026-12-20 (D19–D21), 2026-12-21 (D22–D27) and 2026-12-24 (D28–D31, D0b); **open: D22, D23, D26, D32**. **Re-verified against the code 2026-12-15 at HEAD
`a641b40`; D0 and D14 researched 2026-12-19
([research/2026-12-19/d0-d14.md](research/2026-12-19/d0-d14.md)).** This is the single list of what awaits Lucian. When he decides, the
decision moves to [DECISIONS.md](DECISIONS.md) and this file keeps only what is
still open.

**Lucian answered D0–D18 on 2026-12-19** ([DECISIONS.md → 2026-12-19](DECISIONS.md)); the status table's first column says where each stands. All answered except D19 (surfaced 2026-12-20 while building D15); D8 per its reader check; chain retention decided separately (DECISIONS.md). Before that date nothing here was decided. Some of it was partly built on 2026-10-17 as a
side effect of bug fixes; that is marked *partly built, not ratified* — code
that exists is not a decision. Two inputs *are* already decided and are marked
where they matter: one human = one account (DECISIONS #30/B6) and the 1M UNIT
signup grant (#34).

Naming: D0–D14 here are *open questions*. DECISIONS.md's own "D1–D7" are the
drift findings of the 2026-09-22 reverse pass — a different series.

## Status at a glance

| # | decision | recommendation | state in code (2026-12-15) |
|---|---|---|---|
| **D0** | **✅ DECIDED yes — BUILT 2026-12-19** · Identity at consensus: who is a trusted attester, and what an attestation binds | Researched 2026-12-19 ([d0-d14.md](research/2026-12-19/d0-d14.md)); decide with D14. Attestation v2 signs network, account key, issue time and expiry time. One shared open-identity check runs in `addBlock`, light verification and relay admission. Trusted set = baked attester keys per network, flat, with k = 2 as a network constant (**not** operator-listed: per-node lists fork consensus). The relay binds each face slot to the first account key. Public nullifier and registry deferred to a D0b, before the attester set grows or mainnet | **Built 2026-12-19** (`dbdd4bb`, `e7aebd1`): attestation v2 (`engine/core/attestation.ts`); one open rule `checkOpenBlock` (`engine/core/open-identity.ts`) in `addBlock`, `verifyAccountHead` and relay admission (ingest + reload), with T5; baked set `engine/core/trusted-attesters.ts` (the two cloudify relays' keys, k = 2; dev lowering only under `serve`); `/relay-info` publishes `attesterPub`; relays bind each face slot to the first key (F1). The MEASURED holes (no attestations, self-attested, copied, 1970, ten years ahead, cross-network) are passing tests in `src/ledger/identity-consensus.test.ts`. Not built: the anchor/centroid parts of step 2, unknown-key deferral (opens by an unbaked key are refused, not deferred), an account-key signature on the attestation request, testnet-scoped resets (d0-d14 §7 steps 1.3, 1.6, 2); D0b |
| **D1** | **✅ DECIDED yes, wipe — to build** · Apply R0 (settle bounds) + T1/T2 now | Yes; wipe | **Built 2026-12-19.** R0 (`650b6ca`): `ProviderLedger.validate` refuses a settle from an unregistered provider, with a counter that is not a safe non-negative integer, or whose `periodIndex` is not its timestamp's period; the author checks the same before signing; `sim/mint-integrity.test.ts` now asserts the 12.6M UNIT forgery is refused. T1 (`fbe29e0`): `checkLinkedBlock`, authors write `max(now, head)`. T2 (`fe61404`): engine blocks deferred > 5 min ahead at client gossip ingest and relay archive, never on replay; relay file records as before. Residual: the backdating walk (~691 periods) — closed for a fresh account's open by T5 (D0, `dbdd4bb`) |
| **D2** | **✅ DECIDED: pay from own balance, burned — BUILT 2026-12-20** · Storage burn (Q1/Q2/Q7) | Storage as account state + lazy accrual + custody follows coverage | **Built** (`bc213c3`, `54777f5`): every linked block carries `storedBytes` (changed only by a `storage-commit`, which carries the Merkle-sum `publishRoot`) and `storageCharge` = exactly ⌈chargeable × 10,000 milli × Δt / (GiB × period)⌉ since its parent, capped at the parent's written balance, burned (`engine/content/storage-charge.ts`, `engine/core/chain-step.ts`). A settle only mints. Custody follows coverage on the owner's side (`network/storage/storage-commits.ts`); "Your Storage" panel. Residuals: holders do not gate custody on the commitment (S36), a back-dated delete skips one interval's accrual (S37) |
| **D3** | **❌ REJECTED — one human = one account is the cap** · Mint defence (Q4/Q5) | Per-human read-credit budget on the reader's chain; reader floor → 1 | Untouched (`rootOf` is never passed; the floor of 3 counts keys) |
| **D4** | **❌ REJECTED with D3** · Value of B | 30 GB/month to start, re-set from measured reading | Untouched. Since D10 (2026-12-20) real reading is credited, so the data can now exist (Part 5) |
| **D5** | **✅ DECIDED: code → 1M; burn question closed** · Signup grant in code: 1M or 1,000 UNIT; should the burn bind sooner | Align the code on 1M (already decided, #34); decide the burn separately | Untouched: `block.ts:20` `MINT_AMOUNT` = 1,000 UNIT (and `STAKE_CAP`); `ledger/engine/types.ts:52` `MINT` = 1M UNIT |
| **D6** | **✅ DECIDED yes — BUILT 2026-12-19** · `RELEASE_AT` = 5 proven assigned domains | Yes | **Built** (`7600428`): `RELEASE_AT = 5` (`engine/content/custody.ts`), separate from `MIN_REPLICAS` (2, "safe to close") and `REDUNDANCY_TARGET` (10). `releasePublisherCopy` hash-checks each holder's bytes (`proveCustody` → `verifyBlockIntegrity`) and counts the proven holders' distinct failure domains (`FailureDomains.domainOf`); below 5 it keeps the copy and says so. A fleet of fewer than 5 distinct domains never releases |
| **D7** | **✅ DECIDED yes — BUILT 2026-12-19** · Liveness evidence (Q3) | Owner's own observations only; receipts become nominations | **Built** (`9af3492`): a receipt is a nomination (`storage/nominations.ts`: ≤ 60 per CID, ≤ 8 probes in flight, 5-min cooldown, swept); only the owner's own probe (hash-checked fetch), spot check, read or custody proof records liveness or admits a holder, and only a holder it assigned (`TrackedCid.assigned`, persisted). Third-party receipts no longer move a score. Since D8 a receipt goes only to the owner its request named (`d4aa3c1`) |
| **D8** | **✅ DECIDED if no new user loses a way to request — BUILT 2026-12-19** · Topology (Q6) | "Ask, carry, tell only the parties" | **Built** in the reader check's order, each ask before its unsubscribe: `lockouts` deleted (`3f867ab`); clients stop subscribing to `files`, own records from `/files?owner=` (`c0fd560`); no periodic `generation` republish, the `/relay-info` poll is the catch-up (`ba488e2`); relay `POST`/`GET /presence` (`218ba35`), then presence off the topic (`e5cfbea`); `peer-addrs` deleted with the relay cache — **no `/peer-addrs` endpoint**, nothing needs a given peer's address (`145b2aa`); cache/delete/replace requests and receipts point to point (`d4aa3c1`), on the smoke signalling channel rather than a WebRTC dial (`1ac267b`); relays mirror the smoke signal topic, which had crossed only on the peer-addrs dials (`0115feb`); signals handed on in order (`ff78a74`); owners re-ask presence once a minute while placing (`1699b08`). A client subscribes at start to `generation` and `relays` only. Earlier: `snapshots`, `blocks/0..3`, `votes` (`a641b40`); shard publish incremental (`72346ee`, not ratified). Not done: shard topic cost at 10¹⁰ (Q6) |
| **D9** | **✅ DECIDED yes — BUILT 2026-12-20** · Timestamp rule T1–T5, skew 5 min | As written | **Built.** T1 and T2 with D1 (`fbe29e0`, `fe61404`); T5 with D0 (`dbdd4bb`); **T4** (`0a35e53`): grace from `min(claimed, first seen)`, discovery pages a salted slice of a keyed ring (no timestamp read; H8a/H8b closed); **T3** a stated rule with an audit of every cross-signer ordering — fixed or justified (ARCHITECTURE §4.5); T1's step rule also runs on G2 claims since D15 |
| **D10** | **✅ DECIDED yes, after D1 + D0 — BUILT 2026-12-20** · Connect app reads to the read economy | After D1 (and D3) | **Built** (`8b93f72`): every app read path (`retrieveAuto`, `retrieveWithMeta[Public]`, `retrieveStream`, `getChunkBytes` behind the streaming Service Worker, `checkAvailability`, the API's `retrieveJSON`/`retrieveText`) fetches through `SmokeStore.readBlock`, which reports to the `ReadObserver` StorageManager installs: a served block → `creditServingPeer` (receipt to that peer only), a file read → demand, a block no source served (or served forged) → repair, the file's known holders asked first. `StorageManager.retrieve` and `reportReadFailure` deleted. Reader-side: self-serve mints nothing; a provider counts held **or** discovered (`ProviderLedger.providerAt`). Found while wiring and fixed: the settle was signed with the app JWK (`8b93f72`), and a throwing signer corrupted the account accumulator (`4462c77`). R0 holds with real volume (`app-reads.test.ts`); e2e `read-economy.spec.ts`. Open: S35 (an impostor provider claiming an honest one's smoke address costs the honest one its credit; mints nothing) |
| **D11** | **✅ DECIDED: option a, counted per account — BUILT 2026-12-20** (`fb6700b`, `2785208`, `90d100f`) · Calibration needs shared probe results | Decide: signed shared results, or one local prober suffices | **Built:** a prober signs one result per ladder walk (`engine/content/probe-result.ts`: network, prober, provider, size, knee, its ceiling, rungs judged, samples, its own ts) and posts it with its open block to the relays (`POST /calibration`, `relay/calibration.ts`: in memory, ≤ 8 probers per provider, ≤ 512 results per prober, one 24-h window); a node asks `GET /calibration` about the holders of its own content and re-verifies every signature and every prober's open under the consensus rule (`attestedOpenText`, shared with D18's claims). Counted: distinct attested accounts, newest result each, never the provider itself; credited: the 3rd-highest knee, else the smallest rung. Inflation costs 3 humans and buys planning only (fewer copies above the floor of 10). `proberBound` wired (`PROBER_CEILING` 16, signed). Found and fixed on the way: spot-check samples reset the walk's due time, so the ladder never ran against a spot-checked holder; and one batch per rung left rungs 1 and 2 under 3 samples, so a walk judged nothing. **Not built:** the large-file (throughput) half — no calibration file is hosted and nothing names the CID to fetch; `size: 'large'` is reserved and refused. Residuals: ARCHITECTURE §13 S39 |
| **D12** | **✅ RATIFIED** · Close-eyes vs alternate-frame flicker | Keep the 2-frame debounce; revisit with real traces | **Built as recommended, awaiting ratification** (`core/face/challenges.ts:77`, `OPEN_FRAMES_TO_END_CLOSURE = 2`) |
| **D13** | **❌ REJECTED** · Show the 68 landmarks live during capture | UI only, any time | Untouched (nothing in `src/`) |
| **D14** | **✅ DECIDED: both — BUILT 2026-12-20 for account creation** (`3e96779`, `03c5e21`, `c8e467f`, `586fdaf`) **and for recovery's share release** (same day) · Judge liveness on the relay from streamed frames | Researched 2026-12-19; decide with D0. Yes, as B4: each of the k attesters judges its own segment, with its own setup, order, clock, descriptor and 1:N gate. Never one judge countersigned by the others, and never detector-only sampling: both are 1-of-N. Server-paced with 2–3 frames in flight, TLS first, judges in separate unprivileged processes. Measure first: app-faithful cost, honest pass rate against uplink and RTT, server-side thresholds, a red-team injector | **Built (creation):** `relay/judge/` — the picked judge runs the whole session on its clock and computes the descriptor; the picked checker draws an action segment + sweep/baseline/samples/rests after the receipt is fixed and re-judges them with its own detector, descriptor and 1:N gate; consensus needs `personhood-judged` ×1 + `personhood-spotcheck` ×(k−1); `/face-verify/verify` is gone. Pick = commit-reveal over the relays' ticket nonces (no finalised block exists yet). Identity is bound to the depth-sweep frames on both relays (found attacking it: a live head could lend its sweep and actions to a photo's descriptor). MEASURED on both relays (wasm, real faces): 230–237 ms a frame at 320, 133–135 ms at 224, 462–500 ms with the descriptor; 326–345 MB per worker, one worker per box; outputs identical across both boxes and a laptop. **Built (recovery):** each custodian releases its Shamir share only on its own judgement — the judge on the whole session, the checker on its own draw — matching a descriptor it computed against the share's bound `nid`; `purpose` signed into tickets and receipts; shares wrapped to an ephemeral key signed into each relay's own ticket; the client-descriptor trajectory release and the store's descriptor binding are deleted (ARCHITECTURE §10.3). **Needs Lucian:** S41 (a) — a rogue custodian picked as judge can replay frames it kept from the victim's earlier session past the honest checker; making each custodian judge its own full live session (two sessions per recovery) would close the replay at twice the user's time. **Not built:** change-face stays a local operation (no relay decides anything in it) and there is no relay-side rebind (S41 (e)); thresholds are the client's until Lucian's real-camera T1 (TESTPLAN); ARM determinism; uplink from a real webcam. Residuals: ARCHITECTURE §13 S38, S41 |
| **D15** | **✅ DECIDED yes — BUILT 2026-12-20** · G2 claims of an over-send (S29) | Check the sender's arithmetic in the claim, or refuse claims whose sender chain is not held | **Built** (`e1b41c9`): the packet carries the send's parent (+1 block; 4,554 B at 1,024 blocks, MEASURED) and `verifyPacket` runs the holder's step rule (`engine/core/chain-step.ts`); the ×1001 over-send is refused. Chosen over carrying the prefix, which is `O(chain)` per claim. Residual: earlier blocks unseen — **D19** |
| **D16** | **✅ DECIDED yes — BUILT 2026-12-20** · A receive naming a send nobody holds (S30) | Defer the credit until the source is held, keeping replay-before-sender | **Built** (`e1b41c9`): `ledger/engine/pending-credits.ts`. The receive stays in the chain; its credit is pending until the source is held **and backed** or proven by G2; a send spending pending credit is kept but not offered. Least-fixpoint rules: every replay order converges (40 shuffles tested), reload recomputes from persisted blocks. Refused only when known-invalid (mismatched held source; no source) |
| **D17** | **⏸ DEFERRED to the end — built anyway 2026-12-19** · TLS on the relays (S31) | Certificates before any further custody or D14 work | Caddy terminates TLS on both relays (`https://<a-b-c-d>.nip.io`, `wss://…/relay-ws`); D14's frames travel over it |
| **D18** | **✅ DECIDED yes — BUILT 2026-12-19** · One owner per held storage copy (S27 residual) | A capped claimant set per CID | **Built** (`84efac6`): `storage/claims.ts`, ≤ 16 claimants per held CID; each claimant's verified delete/replace/tombstone removes only its claim, the bytes go with the last. Squatter lockout: an owner whose request carries its open block (checked locally, D0 rule) displaces the oldest unattested claim of a full set; the set is then pinned (no withdrawal deletes it). **For Lucian:** the personhood priority goes beyond the decision's wording |
| **D19** | **✅ DECIDED yes — BUILT 2026-12-20** · A light claim trusts the sender's balance before the send (S34) | Close it with the decided per-account checkpoint | Built (ARCHITECTURE §4.6); the `it.fails` pin passes |
| **D20** | **✅ DECIDED** ("D20 - ok") · How often a checkpoint is written, and which are kept forever | Yearly + on demand before a send (built), keep only the first per period forever when pruning lands | Cadence built; keep-first is in the pruning rule (`core/pruning.ts`), which since 2026-12-21 ages every block between two cosigner-dated PERMANENT checkpoints and whose stale-source rule reads them (`core/stale-source.ts`) — no store deletes yet (ARCHITECTURE §4.6, nine prerequisites, one built). Still open under D20: the kept checkpoints do not yet link to each other (statement v3) |
| **D21** | **✅ DECIDED 2026-12-20, BUILT** · Wait until claimed; recall after 360 days; 10-year UBI pot | Cosigners referee claim vs recall vs pool (one outcome each, 2k > n); stratified D16 | Built (DECISIONS row; ARCHITECTURE §4.6 *D21*); the residual §13 S42 is **fixed 2026-12-21** (`31efa52`: a receive first seen past the recall horizon waits for k referees' signed `claim`), and a referee now counts only the RECIPIENT's receive as the claim (`971742f`) |
| **D22** | **⏳ OPEN, deferred to last (2026-12-24) — researched 2026-12-21, nothing decided** ("We need to work on this more.") · Pay providers for holding, not only for reads | Transfer the storer's fee to its holders, in arrears, by an owner payroll (burn share is a free choice; 10 % suggested); co-holder audits as an alarm on a fixed daily budget, not as proof of storage; grouped placement + a claim threshold first | **Nothing built.** Sims only: `sim/holding-pay.ts` (26), `sim/holder-audit.ts` (12), `sim/holding-chain-weight.ts` (7); [research/2026-12-21/D22-paying-for-holding.md](research/2026-12-21/D22-paying-for-holding.md) |
| **D23** | **⏳ OPEN, deferred to last (2026-12-24) — researched 2026-12-21, nothing decided** · Pay storage faster ("like streaming payments") | Show earnings live from held receipts (no chain cost); split the one period constant into price period / read window / settle spacing; not daily; measure the 256-receipt cap on the testnet before choosing weekly or ripened receipts | **Nothing built.** Sim only: `sim/settlement-cadence.ts` (15); [research/2026-12-21/D23-streaming-settlement.md](research/2026-12-21/D23-streaming-settlement.md) |
| **D24** | **✔ DECIDED 2026-12-24 (DECISIONS.md), BUILT** · An NFT received before its transfer is seen (§13 S43) | Hold an `nft-receive`'s custody pending until its `nft-send` is held or proven, and make the claim flag per recipient — the shape payments already have (D16, SCREENING §28) | Built 2026-12-24 (ARCHITECTURE §4.2); S43 fixed |
| **D25** | **✔ DECIDED 2026-12-24 (DECISIONS.md), BUILT** · A main can revoke a sub-account BELOW a payment it already made (§13 S44) | The cut may not be below the sub's last block covered by a cosigned checkpoint of the sub; with D27 a credit baked at the payee's checkpoint survives any later cut | Built 2026-12-24 as a cut cosigned by the referees — this row's "alternative" in Part 10, because the plain rule depends on arrival order (ARCHITECTURE §10.7); S44 fixed |
| **D26** | **⏳ OPEN, deferred to last (2026-12-24) — found 2026-12-21** · What "settles summarised by the checkpoint" has to carry | Do not carry a map that only grows: scope receipts to an epoch (a period), so a baseline older than the retention can never be referenced and old settles simply go | Evidence and the format-free rule built (`content/settle-pruning.test.ts`, `prunePlan`); it frees 0–6 % of old settles in practice |
| **D27** | **✔ DECIDED 2026-12-24 (DECISIONS.md), BUILT** · A credit covered by the recipient's own checkpoint is final | Yes — statement v3 commits the set of receives still pending; a covered receive outside it stays credited whatever happens to its source later. Needed before any SEND is deleted | Built 2026-12-24: statement v3 (ARCHITECTURE §4.6 *D27*). The checkpoint-rooted accumulator was left out; it needs no new statement |
| **D28** | **✔ DECIDED 2026-12-24 (DECISIONS.md), not built** ("needs more work, for 1B or 10B users this might be problematic") · The idle-balance charge above 2M | Rule `land` (half of each credit's part above 2M, written in that block, no clock); level = balance **+ own unresolved sends** (else one person evades it all by sending to their own device and never claiming); sub-accounts a small line each (62,500 UNIT); **burn**, no pot (a pot is an O(N) sum); measure first. Earning rates parameterised: storage/reward rates are deferred | **Nothing built.** Sim: `sim/idle-charge.ts` (20); [research/2026-12-21/D28-idle-balance-charge.md](research/2026-12-21/D28-idle-balance-charge.md) |
| **D29** | **✔ DECIDED 2026-12-24 (DECISIONS.md), not built** · Counting verified / active humans without scanning the network | Per-attester signed open logs summed by judge (exact, 25.6 KB of heads at 10¹⁰); "active" = a cosigner-dated record in the window; active counts by sampling the logs (± 1 pt at 16,590); never sum money by sampling; D0b registry before more attesters (S6) | **Nothing built.** Sim: `sim/human-count.ts` (18); [research/2026-12-21/D29-counting-humans.md](research/2026-12-21/D29-counting-humans.md) |
| **D30** | **✔ DECIDED 2026-12-24 (DECISIONS.md), not built** (outline approved 2026-12-20) · Governance: active verified humans vote on release hashes | Keep "yes ≥ 50 % + 1 of active" (no no-show paradox) but add revocable delegation, or it is never met; ballots ≈ 512 B on the voter's own chain; sampled tally with margin (≈ 53 %); sponsor rule instead of the 12-fail bar; activation at each chain's next checkpoint; disable-only emergency releases; **advisory until identity is decentralised** | **Nothing built.** Sim: `sim/governance-vote.ts` (20); [research/2026-12-21/D30-governance.md](research/2026-12-21/D30-governance.md) |
| **D31** | **✔ DECIDED and built 2026-12-24 (a) (DECISIONS.md)** · Which clients may start an account from its checkpoint instead of its full history | Accounts you follow: yes. Your own account: full history while a relay still has it. Relays that cosign: never | Clients use it for accounts they follow (ARCHITECTURE §4.6 *Starting at a checkpoint*). The cost of a start: it trusts the k cosigners (today both relays, one operator) for everything before the checkpoint; a full replay catches even them lying. The saving is a chain's whole history. Options: (a) as recommended; (b) everyone starts at checkpoints: smallest, and nobody but the relays would notice a false one; (c) nobody until the attesters are independent parties: safest, and pruning saves ordinary devices nothing until then |
| **D0b** | **✔ DECIDED 2026-12-24/25 (DECISIONS.md; face model built); open: what second check clears a wrongly refused person** · Stopping one human from opening accounts at different relays | Three relays: signatures from 2 (no rule change). Before anyone else runs a relay: four relays, signatures from 3. But first decide what the face check may refuse: at our threshold the model mistakes strangers for each other too often to be the final word beyond about 100 people | **Nothing built.** Seven questions in Part 12. Sim: `sim/face-registry.ts` (28); [research/2026-12-24/D0b-face-registry.md](research/2026-12-24/D0b-face-registry.md), [face-models.md](research/2026-12-24/face-models.md), [face-models-2.md](research/2026-12-24/face-models-2.md) |

**Method (D0–D9).** Four research streams, each owning linked questions so the
answers could not pull against each other (Lucian, 2026-09-26: "Make sure that
all these options and solutions don't contradic/conflict with each other").
Each wrote a reproducible model under `src/engine/sim/`, driving the
**shipping** functions, with a test file that can fail. Reports, with every
input labelled MEASURED, ASSUMED or DERIVED: [research/2026-09-26/](research/2026-09-26/).

| stream | questions | sim (tests) | report |
|---|---|---|---|
| A: the storage burn | Q1, Q2, Q7 | `sim/storage-burn.ts` (29) | [A-storage-burn.md](research/2026-09-26/A-storage-burn.md) |
| B: mint integrity | Q4, Q5 | `sim/mint-integrity.ts` (21) | [B-mint-integrity.md](research/2026-09-26/B-mint-integrity.md) |
| C: liveness evidence and timestamps | Q3, Q8 | `sim/liveness-evidence.ts` (25) | [C-liveness-timestamps.md](research/2026-09-26/C-liveness-timestamps.md) |
| D: presence and topology | Q6 | `sim/presence-scope.ts` (19) | [D-presence-topology.md](research/2026-09-26/D-presence-topology.md) |

Every number below is from those sims unless marked otherwise. **A projection is
never a measurement here.** The sims were not re-run for this revision (test
counts are from the files); the code claims were re-read.

---

## Part 1. Security holes found on the way

Under the security gate (PRINCIPLES.md → 4) these come first.

### Fixed — fail-closed, consistent with every option below

Details and commits: ARCHITECTURE.md §13 and HISTORY.md. One line each:

| hole | fixed | where it lives now |
|---|---|---|
| Replace/delete never checked ownership (any key could erase any file everywhere) | 2026-09-26; delete's bookkeeping too on 2026-10-17 (`711112e`) | `provableOwnerOf`, `src/network/storage/ownership.ts`, `delete-replace.ts` |
| Relay gossip could set a real relay's signing key and face-verify URL | 2026-09-26 | keys/URLs only from the relay's own `/relay-info` (`src/network/p2p/relay-info.ts`) |
| **A self-announced relay could become an attester candidate** and receive the raw descriptor — and two of them a Shamir quorum of recovery shares (S13) | **2026-10-17** (`301da89`) | `src/core/attester-candidates.ts`: baked + same-origin only. Gossip can no longer grow or displace the relay table either (`4145144`, `p2p/known-relays.ts`) |
| File withdrawals ranked timestamps across signers | 2026-09-26 (engine fold, holder sweep, relay archive); serving 2026-10-17 (`711112e`); client merge (`7dec577`) | per (CID, uploader) everywhere: `engine/content/file-index.ts`, `relay/files.ts`, `account-resolver.ts` `fetchFileRecords` |
| **Username resolution ranked different accounts by self-reported `createdAt`** (S15) | **2026-10-17** — attacked, reproduced, fixed (`b2188a1`, `2de8266`) | two pubs for one name resolve to nothing (`resolveAccountDetailed`, `account-resolver.ts`; relay `relay/accounts.ts` `resolveAccount`) |
| Cross-shard providers never got an address (T9 "Released own copy" timed out) | 2026-09-26 | holder address from its own signed receipt, `storage-manager.ts` `handleReceipt` |
| Four `sweep()`s had no production caller | 2026-09-26 | `StorageManager.sweepObservations` (30-min refresh) |
| Relay per-IP limits trusted `X-Forwarded-For`; later: exempted every LAN address (S21) | 2026-09-23; 2026-10-17 (`b2188a1`) | `relay/rate-limit.ts` (loopback-only exemption, `TRUSTED_PROXIES`) |
| `REQUIRED_ATTESTERS` / `LOCAL_ONLY` honoured in a build | 2026-10-17 (`711112e`) | `requiredAttesters()`, `vite.config.ts` |
| Settlement could be starved by 256 throwaway reader keys | 2026-10-17 (`92b8a68`) | pending receipts per (provider, reader), capped, selected by credit — `storage/receipts.ts`, `economy.ts`. This bounds the *provider's own queue*, not the validator (R0 below) |
| Weight-0 keys could hold committee seats | 2026-10-17 (`934cdca`) | sortition, `CommitteeFinality.applyVote` |

### Not fixed — each needs a decision

- **One-human-one-account is not enforced at consensus** (D0) — **fixed
  2026-12-19 by D0 (`dbdd4bb`); kept for the record.** Verified
  2026-12-15: `EngineLedger.addBlock` (`src/ledger/engine-ledger.ts`) runs
  `checkGenesis`, which checks only `type`, `previousHash` and
  `balance === MINT`. The quorum is checked only in `openAccount`, on the
  creator's own device. The ledger is built with
  `{ min: REQUIRED_ATTESTERS, requiredTypes: ['personhood'] }` and no
  `trustedAttesters`. So anyone can self-open an account over gossip and take
  the **1,000,000 UNIT grant**; consensus weight is personhood, so this reaches
  consensus. An attestation also does not bind the account key in a way a
  validator can check (stream B). What 2026-10-17 closed is *who the client
  sends the biometric to* — not what a validator accepts.
- **The settle validator bounded nothing** (R0, D1; stream B, measured).
  `ProviderLedger.validate` accepted 20 forged settle blocks at one timestamp,
  minting **12.6M UNIT**; one block with `bytesTotal = 1e300` minted 5.6×10²⁹¹
  milli-UNIT. **R0 built 2026-12-19** (`650b6ca`): registration required,
  counters safe integers, `periodIndex` tied to the block's timestamp — both
  forgeries are refused. Still true: readers need not be accounts and the
  floor counts keys, so the one block per real period is bounded only by
  exact integers × `MAX_RECEIPTS_PER_SETTLEMENT`; and a chain backdated to
  1970 walks one settle per past period until T5 (D0).
- **Delete requests can be replayed** after identical bytes are re-uploaded
  (stream C). Low severity now that ownership is checked.
- ~~**Discovery pages are ranked by self-reported registration time**~~ —
  fixed by T4 (2026-12-20, `0a35e53`): a salted ring slice, and grace from
  `min(claimed, first seen)`.

---

## Part 2. The design, as one mechanism

The eight answers fit together as one design. Each part rests on the ones above it.
It is the *proposed* design; what exists of it is in the status table at the top.

```
D0  Identity at consensus    open-block quorum checked in addBlock, a trusted-attester
                             policy, attestation bound to the account key and carrying
                             an issue time
T   Time                     T1 monotone per chain (consensus)
                             T2 at most 5 min in the future, at first sight (admission)
                             T3 timestamps order only ONE signer's own records
                             T4 grace = min(claimed, first seen)
                             T5 open.timestamp >= attested issue time (the floor B needs)
R0  Settle validator         registered provider, safe-integer counters,
                             periodIndex = period of the block's own timestamp
─────────────────────────────────────────────────────────────────────────────────
Q1/Q2/Q7 Burn (A)            storage is ACCOUNT STATE: a storage-commit block declares
                             it, every later block pays for elapsed time, capped at the
                             balance, never debt; custody follows coverage
Q4/Q5    Mint (B)            each human's read credit is capped at B per period and
                             written on the READER's own chain; settle mints only
Q3       Liveness (C)        only the owner's own observations count; receipts are
                             nominations; release after 5 proven assigned domains
Q6       Topology (D)        ask (relays serve signed presence), carry (point to point),
                             tell only the parties; dead topics deleted
```

### Consistency check: every place two streams touch

| shared surface | A | B | C | D | reconciled |
|---|---|---|---|---|---|
| `storage-settle` content | drops `storedBytes`/`publishRoot`; mint only | replaces `receipts` with `credits[]`; mint unchanged | `periodIndex` bound to timestamp | untouched | Settle carries B's `credits[]` and the bound `periodIndex`, and **only mints**. The burn moves to A's per-block `storageCharge`. Compatible, because B assumed the burn was A's. |
| timestamps | needs T1 only; future-dating only overcharges the author | needs T1, T2 **and T5** | gives T1–T4 | beacon skew 60 s, never on-chain | **Gap closed by adding T5**: without a floor, a fresh account backdates its `open` to 1970 and claims ~691 periods of credit at once (B, measured). T5 needs the attestation to carry an issue time, so it belongs to D0. |
| identity | free tier per human; sub-accounts get 0 unless delegated | budget per human on the root chain | none needed | attesters from the baked or operator set | All need D0. Sub-account opens mint no grant (A and B agree). |
| receipts | not read | `ReadReceipt` → `credits[]` (money) | `StorageReceipt` → nominations only (liveness) | both go point-to-point | The two receipt kinds stay separate: money never reads liveness, and liveness never reads money. |
| cache request | carries {commit, leaf, Merkle-sum proof} | — | assigned targets define the holders that count | point-to-point, signed payload covers targets | One message, `cache-v2`: signed {cid, uploader, ts, targets, redundancyTarget, additionalCids} plus A's proof. |
| presence | `storedBytes` display only | not used | never evidence | relays serve it; it rides receipts | Agreed by all four. |
| custody | holders admit only proven files; full target while covered | out of the mint path | owner's own probes only | `/holders` lists only owner-assigned holders | Same notion of "assigned" in C and D. A decides *how many* copies; C decides *which count*. |

No option in the recommended set contradicts another. Alternatives that
**would** conflict are marked in Part 3.

---

## Part 3. The questions

### Q1. The burn is not checked at consensus (A)

**Problem.** A settle block says "I store X bytes", and validators have nothing
to compare X with. There is a deeper layer: even a perfectly checked total is a
total the uploader chose. An uploader can leave a file out of its own record and
still hand it to providers.

**Finding (H-A3).** No placement of the number is honest unless **custody depends
on it**. Under-declaring must mean your files are not held.

| option | verdict |
|---|---|
| (a) validators fetch the record | Fails the gate: a network fetch in `validate()`, a truncated chain on a miss, and omission is still possible |
| (b) record inline in the block | ~77 B per file (measured). 770 KB at 10k files, 15× over a block's budget. Omission still possible |
| (c) a block per file | Chain grows per file; omission still possible |
| **(c′) Merkle-sum commitment + custody gated by an inclusion proof** | **Recommended.** Tested: under-declaring by 1 byte breaks every proof, and a forged tree cannot hide 40 GB under 1 GB. Proofs are ~410 B at 1k files and ~700 B at 100k |

**Unknown:** the cost of refreshing proofs when an owner re-commits often (not
measured; it may need an append-friendly tree).

**In code now (D2, `bc213c3`, `54777f5`):** half of (c′). The commitment is on-chain: a
`storage-commit` carries the Merkle-sum root (`engine/content/publish-commitment.ts`,
leaves in priority order) and the total, which every later block carries
forward and pays for. The settle no longer carries `storedBytes`. The other
half — holders refusing custody without an inclusion proof against the
owner's latest commit — is **not built** (ARCHITECTURE §13 S36); until then an
under-declaring modified client is still stored. The root is consensus state,
so the gate can be added without a wipe.

### Q2. Who pays the burn (A). The problem, in detail

The rule says: storing 1 GB beyond your free gigabyte costs 10 UNIT a month. The
code charges it in **one place only**: the monthly settlement a *provider* writes
to collect its earnings, subtracted from what it is about to be paid. So:

1. **Not a provider → never charged.** Nothing else charges for storage.
2. **Earnings below the charge → block refused.** The charge is not deferred; that month was free.
3. **Settle rarely → pay rarely.** One month's charge per settlement, while earnings accumulate in full.
4. **Declare `storedBytes: 0`** (Q1) and every validator accepts it.

Ten years, measured on the shipping code:

| person | stores | serves/month | should pay | **pays** |
|---|---|---|---|---|
| Alice, not a provider | 50 GB | 0 | 58,800 UNIT | **0** |
| Bob | 20 GB | 1,000 GB | 22,800 | 22,800 (the only case that works) |
| Bob, settling yearly | 20 GB | 1,000 GB | 22,800 | **1,900** |
| Carol | 50 GB | 5 GB | 58,800 | **490** (119 of 120 months refused) |
| Bob, declaring 0 | 20 GB | 1,000 GB | 22,800 | **0** |

**Is the burn binding at all?** At the enforced 1M UNIT grant, 100 GB is
covered for **83 years** and 1 TB for 8. Even with every hole closed, the burn
binds nobody below about 1 TB. That makes the grant the real storage allowance,
which is a policy question for Lucian (decision D5).

**Recommendation:** storage becomes account state, paid on every write (Part 2).
A non-provider pays; a skipped month is still charged, because the charge counts
*time*, not blocks; and no block is ever written just because time passed.

**In code now (D2, `bc213c3`, `54777f5`):** as recommended. The charge is on every block of
the storer's own chain (`storageCharge`, checked by `chainStepError` for holders
and light claims alike), counts time since the parent, and is burned; the free
gigabyte is per account (`FREE_TIER_BYTES`). The five rows above, re-run on the
shipping rules (`sim/storage-burn.ts` H-A5): Alice pays 100% (± < 1 milli per
block, ceiling), Bob yearly pays the same as monthly, Carol's settles are never
refused, and declaring 0 is the S36 residual.

### Q7. What a negative settlement means for users (A)

Dana has 1,000 UNIT and stores 21 GB, which costs 200 UNIT a month.

| month | (i) today | (ii) debt | (iii) cap, drop the rest | (iv) cap + monthly charge block | **(v) lazy accrual** |
|---|---|---|---|---|---|
| 1 | 1,000 / 21 GB kept | 800 | 800 | 800 | 800 |
| 5 | 1,000 / 21 GB | 0, **cannot send** | 0 | 0 | 0, **her first 1 GB kept at 10 copies** |
| 12 | 1,000 / 21 GB | **−1,400 and falling** | 0 / **21 GB free forever** | 0 / 1 GB | 0 / 1 GB |

- **(i) Today.** She never sees a charge.
- **(ii) Debt.** A number that grows with time alone (P3). With one account per human she cannot walk away from it, so a person who stored photos and then became poor is **locked out of sending for good** (P1). Rejected.
- **(iii) Cap and drop.** Spend your grant to zero, then store without limit for free. Rejected.
- **(iv) Monthly charge block.** Right semantics, but 12 blocks per account per year driven by the clock: the heartbeat mistake again. Rejected.
- **(v) Lazy accrual. Recommended.** Same result as (iv) to the milli-UNIT, with zero blocks written for time passing.

What each user sees under (v):
- **Evan, a year offline with 30 GB.** Nothing happens while he is away. His first block on return carries the year's charge, 3,480 UNIT (0.35% of the grant). His files stayed covered throughout.
- **Faye, 500 GB, never serves.** Covered by the grant for 16.7 years, then falls back to her free gigabyte.
- **Gus, a phone with 0.9 GB.** Never charged.
- **Dana after running out.** She keeps sending, receiving, reading and publishing inside her free gigabyte. Her other files are not deleted: holders keep them as uncounted spares (the 2026-09-21 rule) until disk pressure evicts them. If she tops up soon, repair usually finds copies to rebuild from.
- **Nobody is ever locked out.** The UI shows "storage paid until ⟨date⟩".

**In code now (D2, `bc213c3`, `54777f5`):** (v). A charge is capped at the parent's
*written* balance (so every replay order agrees) and the rest is dropped, not
owed. Coverage — `coveredUntil` from the spendable balance — decides what the
owner's client repairs: after it, only the free prefix (`coveredFiles`).
Storage tab → *Your Storage* shows stored, free, rate, accrued and "Paid until"
or "Lapsed since". Tested with Dana in `src/ledger/storage-charge.test.ts`.

### Q3. Whose receipts count as evidence a provider is holding (C)

**Problem.** Mallory runs ten fake providers that hold nothing. Whenever a real
holder of Alice's photo drops out, she gossips a signed receipt, "m3 served it",
and Alice's node believes it. Alice's repair loop therefore always sees 10 live
holders and never places a real copy. The real ones leave one by one, and the
photo is gone. Her Storage tab said "10 live holders" the whole time.

**Measured** (40 objects, 90 days, the shipping repair loop): **repair placed zero
real copies**, and 13, 34 and 40 of 40 objects were lost at 0.1, 0.2 and 0.5% hourly
departure. Detection never happened. Counting only the owner's own observations
lost **0**, the same as the no-attack control.

| option | verdict |
|---|---|
| **A. only the owner's own probes, reads and custody proofs count; every receipt is a nomination that triggers a probe** | **Recommended.** A new provider still joins by serving once (P1). Removes a global topic |
| B. k distinct observers | Rejected. Keys are free, so it measured exactly as weak as today |
| C. observers with proven identity | Not needed, since only the owner acts on liveness, and it adds P1 friction for IoT readers |
| D. weight by observer diversity | Rejected. Mallory controls what the metric sees |

**Handoff, on top of A:**
- Count only holders the owner assigned.
- Release the publisher's copy only after **5 proven assigned failure domains** (`RELEASE_AT`), not 2.
- Measured loss per publish falls from 4–100% (on unmeasured latencies) to 0.14% when the attacker holds 10% of selection slots, but it is still 15% at 30%.
- **Cost:** a phone keeps its staging copy longer (decision D6).

**In code now (D6, D7): built 2026-12-19** (`9af3492`, `7600428`). Option A
plus both handoff rules. `handleReceipt` (`src/network/storage-manager.ts`)
turns every receipt into a nomination (`storage/nominations.ts`); the owner's
own hash-checked probe of the nominee is the evidence, and only a holder the
owner assigned is admitted. Third-party receipts move no score. The publisher's
copy goes at `RELEASE_AT` = 5 proven failure domains (`releasePublisherCopy`).
Receipts go only to the owner the request named since D8 (`d4aa3c1`).

### Q4. Wash reading: the mute is falsified, not merely unverified (B)

**Problem.** A provider and colluding readers fabricate reads so that the provider mints.

Even with every code gap closed and the readers real humans, **a receipt is a
signature over numbers**. It names no content and costs no bandwidth. Colluders
sign any total they like. Findings (each a falsified hypothesis in the sim):

- Wiring `distinctHumans` prices **entry** (3 humans), not volume. Yield stays unbounded.
- A held-bytes ceiling plus custody bounds the mint by disk: one human with 1 TB mints **~205×** an honest home server.
- A **per-human read-credit budget `B`, written on the reader's own chain**, bounds the ring at humans × B. This is decision #38 as worded ("the reader updates a chain object the provider can never alter"). A reader who allocates the same budget twice has forked its own chain, and is caught like a double-spend.
- **Bounded, not muted.** The old mute criterion needs B ≤ 842 MB per period, 356× below Lucian's heavy reader. A full mute needs readers or publishers to pay for what they cause, which **reopens #34–35**. A supply cap **reopens #34 and #36**, and is not recommended (P6).

| B per human per month | colluder yield per human | share of a 300 GB heavy month paid | dilution from 1% colluders |
|---|---|---|---|
| 842 MB | 0.8 UNIT | 0.3% | ~0.9% |
| **30 GB** (stream B's suggestion) | 30 UNIT | 10% | 3% |
| 300 GB | 300 UNIT | 100% | 30% |

**Unknown:** the real distribution of reading per human, which sets B. To find
out, log credited bytes per reader for one period on the testnet.

**What Lucian said about the mute** (2026-09-22, DECISIONS #37): "screen your
finding with the wash-reading, I think you can find enough reasoning on my side
from this session that mutes it." This section is that screening, redone with a
model: the reasoning bounds wash-reading only once a per-human budget exists.

### Q5. Credit window and custody sampling are not enforced at consensus (B)

What that means in practice:
- **(a) The taper is applied only by the reader's own client.** Hana re-fetching one 10 MB clip 100 times credits 10 MB (one paid read per window since 2026-12-20; about 20 MB under the old ½ taper); a colluder signs 1 GB, 100× more. `validate()` cannot tell them apart, because a receipt names no file. Enforcing the taper in consensus costs ~700 KB per reader per block and colluders can still invent CIDs. Rejected.
- **(b) Settlement never consults custody.** A provider can be paid while holding nothing. Proofs in the block are ~370 MB with today's 8 MB chunks, or ~290 KB after a content-format change plus a randomness beacon, and even then they bound the mint only by disk. Rejected for the mint.

**Recommendation:** under B's budget both stop mattering for money.
- The taper becomes how an honest reader *spends* its B; a colluder who skips it gains nothing beyond B.
- Custody leaves the mint path and stays a durability and selection question (Q3).
- The 3-reader floor loses its security role, so it drops to 1, which settles D4 in Principle 1's favour.

An honest newcomer's first payable settlement moves from ~6–17 days on average to
~32–46 days. No case goes unpaid within 120 days.

### Q6. Presence and the other global topics (D)

**Problem.** Every provider's beacon goes to every client, and so do the other
global topics (`startupTopics`, `src/network/p2p/topics.ts`). **Projected** from measured message sizes and cadences, labelled as
a projection:

| users | received per day, per phone |
|---|---|
| 10³ | 2.2 GB |
| 10⁵ | 310 GB |
| 10⁶ | 11 TB |

The 1 GB/day phone budget is exceeded at about 1,000 users (at most 10⁴ under
every input swept). That is a P1 failure, not only a scale problem. Every delete
makes every provider re-broadcast its beacon, which is an N² path (since
`711112e` only a delete from the file's provable owner does). Presence
itself ranks 4th. The largest costs are `peer-addrs` (every client every 15 s)
and the shard topic re-publishing every held block every 20 s (**fixed
2026-10-17**, below — the table above predates it and was not re-projected).

**Recommendation: "ask, carry, tell only the parties".**
- Relays hold each provider's signed beacon and serve it in `/providers` and `GET /presence`. A relay can withhold a beacon but not forge one; clients ask ≥2 relays.
- Beacons also ride the cache receipt, point to point.
- `GET /holders?cid=` gives readers a route. Only owner-assigned holders are listed.
- Cache requests, receipts, deletes and replaces go point to point.
- Dead or wasteful topics are deleted: `peer-addrs`, `generation`'s 20 s publish, `lockouts`. (`snapshots`, `votes` and `blocks/0..3` are already gone: DECISIONS.md 2026-10-17, completed 2026-12-15.)
- The shard publish becomes incremental (**done**, `72346ee`: the 20 s tick publishes only blocks not yet published; peer-connect and explicit re-broadcast are still full).
- The DHT is the named long-term replacement.

**Projected result:** everything except the shard topic stays flat at ~0.8 MB/day
per client from 10⁵ to 10¹⁰ users. **The shard topic is not solved**: ~17 GB/day
at 10¹⁰ even when incremental. Flagged for Phase 4.

Not consensus-visible, so no wipe is needed. The migration order is in D's report.

**In code now (D8), topic by topic:**

| topic | state |
|---|---|
| `snapshots` | **gone** (`de6546e`, decided) |
| `blocks/0..3` | **gone** — ignored since `de6546e` (decided), unsubscribed on clients and relays in `a641b40` |
| shard `engine-blocks` | incremental on the 20 s tick (`72346ee`); full on peer-connect |
| `peer-addrs` | **gone** (`145b2aa`): no broadcast, no relay cache or replay; `checkCircuitAddrs` still raises `relay:addresses-ready` for the storage layer |
| `generation` | published only by an operator's reset (`ba488e2`); clients poll the `/relay-info` aggregate every 2 min |
| `votes` | **gone** (`a641b40`, completing the same decision) |
| `lockouts` | **gone** (`3f867ab`) |
| `files` | publish-only (`c0fd560`); own records from `/files?owner=` (`NeuronNode.syncOwnFiles`) |
| presence beacons | asked: `POST`/`GET /presence` on the relays (`218ba35`, `e5cfbea`) |
| `storage/receipts`, `cache-requests`, `delete-requests`, `replace-requests` | **gone** (`d4aa3c1`): point to point to the named party, on the smoke signalling channel (its `ws/{peerId}` topic) |
| relay `GET /presence` | built (`218ba35`); `GET /holders` not built — an owner knows its holders, a reader asks `/files?cid=` then the uploader's presence |

**D8 reader check (2026-12-19, Lucian's condition: no new user may lose a way to
request anything).** Every remaining global topic, who reads it on a client, and
what replaces it. Each replacement is an HTTP ask of a relay — the way a new user
already finds accounts and files — so the order is always: build the ask,
move the readers, then unsubscribe.

| topic | read on a client by | a new user needs it to | replacement → verdict |
|---|---|---|---|
| `lockouts` | nobody (`isLockedOut` has no caller) | nothing | delete → **safe now** |
| `files` | `OwnFiles.onAnnouncement`, which keeps only the account's **own** records (a second device's announcements) | nothing — other users' files come from the archives (`/files`) | publish-only like `accounts`; own records from the archive query → **safe now** |
| `generation` (relays publish every 20 s) | the reset reload | learn the current epoch — already read across relays over `/relay-info` at start | publish only on a change; clients poll the `/relay-info` aggregate → **safe** |
| `peer-addrs` | `node.ts` dials **every** peer it hears about (`O(N)` connections) and adds fetch fallbacks | reach a specific peer — already possible through any connected relay (`dialOrder`) | a relay lookup `/peer-addrs?peer=` asked only for peers this node needs → **safe after the endpoint**. *Corrected when built:* no reader needs a given peer's libp2p address — storage reaches a holder by its smoke address (presence), and fetch fallbacks come from presence too — so the endpoint would have had no caller and was not built (`145b2aa`) |
| `storage/receipts` | receipts → `handleReceipt`; **presence beacons → provider addresses** | **yes: a publisher needs providers' addresses to request storage** | relays serve signed presence (`/presence`); receipts go to the owner directly (D7 makes them nominations) → **safe only after the ask exists** |
| `storage/cache-`, `delete-`, `replace-requests` | the providers each request names | nothing as a requester; a provider learns its work | delivered to the named targets at their presence address; an offline holder catches up through repair and the archive withdrawal sweep → **safe after `/presence`** |
| `relays` | `KnownRelayTable` | **yes: how a new user finds relays beyond the baked ones** | keep — `O(relays)`, not `O(users)` |

**Built 2026-12-19** in that order (status table → D8). **A reader the table
missed:** the smoke WebRTC signal topic (`neuronchain/{network}/ws/{peerId}`,
no protocol version, so outside the relay's mirror) crossed only on the direct
links `peer-addrs` made every client dial. Deleting `peer-addrs` broke every
smoke dial between browsers — the custody spec caught it, the unit suite did
not; relays now mirror it (`0115feb`). Two more followed from the same
change: through the relay a dial's signals arrive in a burst and every ICE
candidate beat its description (`ff78a74`), and an owner learned the address
of a provider that came up after its last ask only at the 10-min poll
(`1699b08`). And the requests first went as HTTP over a WebRTC dial: an
owner's dial to a holder failed often enough — and smoke keeps a failed
peer connection, so it stayed failed — that the custody spec lost holders the
gossip had reached; they now ride the signalling channel itself
(`1ac267b`). Each removal has a test
that its reader still gets the data with no topic: `topics.test.ts` (*the
topics D8 removed are neither subscribed nor routed*; *subscribes at start to
the reset epoch and the relay list*), `own-files.test.ts` (*a fresh device
learns its own files without the file topic*), `libp2p-network.test.ts`
(*reset epoch with no periodic generation gossip*; *without peer-addrs
gossip*), `storage-manager.test.ts` (*presence is asked of the relays, never
gossiped*, incl. a fresh node), `delete-replace.test.ts` (*storage messages go
point to point … no topic*, incl. *a fresh owner that heard no gossip … can
store*), `relay/presence.test.ts`.

### Q8. How far block timestamps can be trusted (C)

**Problem.** Timestamps are whatever the author typed, and nothing bounds them.
Found:
- A provider's registration dated a year ahead is treated as live for a year by strangers.
- Twenty future-dated registrations take **all 20 slots** of a relay's discovery page, an eclipse.
- The file-withdrawal hijack (fixed 2026-09-26; Part 1).

**One rule** (T1–T4 from C, T5 from the consistency check):
1. **T1 (consensus):** `timestamp ≥ parent.timestamp`. Honest authors write `max(now, head)`.
2. **T2 (admission, never inside `validate()`):** a record more than 5 minutes in the future is *deferred*, not rejected. Because the check is one-sided, a block admitted once stays admissible at every reload.
3. **T3 (usage):** a timestamp orders only its own signer's records. It never ranks or grants anything across signers.
4. **T4:** a stranger's joining grace starts at `min(claimed, first seen)`. Discovery pages are ranked by an asker-salted hash: measured, the attacker's share falls from 100% to its population share.
5. **T5:** an `open` block's timestamp is at or after its attested issue time. Needs D0.

**Clock drift:** one host was MEASURED at +10 ms. The population figure is
ASSUMED: ~1% of honest devices would be deferred at 5 min (single-board computers
without a battery clock are the P1 case). To measure it, relays log
`received − timestamp` by device class for a week.

**In code now (D9):**

| rule | state |
|---|---|
| T1 | **built with D1** (`fbe29e0`): `checkLinkedBlock` refuses a block dated before its parent or not a safe non-negative integer; every engine-ledger author writes `max(now, head)` (`engine/core/timestamps.ts`) |
| T2 | **built with D1** (`fe61404`) for engine blocks: deferred > 5 min ahead in the client's gossip ingest (`node.ts`) and the relay's `archiveEngineBlock`, held in a bounded queue and judged once due (`engine/net/future-deferrals.ts`); never applied in `addBlock`, on replay or on archive reload. Relay file records as before (they *refuse*, safe because an owner re-announces). Not applied: proof-claimed (G2) blocks; presence beacons keep their own 60 s bound, relay announcements ±10 min |
| T3 | **built 2026-12-20 as a stated rule** (ARCHITECTURE §4.5, CLAUDE.md): file records per (CID, uploader) (`7dec577`), usernames never ranked across accounts (`b2188a1`, `2de8266`), discovery (T4). Every remaining cross-signer ordering is listed there and justified — tombstone windows, flood eviction at store caps (a claimed time buys ≤ 5 min), hint pages, explorer display |
| T4 | **built 2026-12-20** (`0a35e53`): grace from `min(claimed, first seen)` (`noteRegistered`, `setDiscovered`); the page is `limit` providers from H(salt) on a ring ordered by H(archive secret, account), O(limit) on the relay; the client sends a fresh salt per ask. Measured over 200 askers: attacker share 5–14 % for a 9.1 % population, no attacker-only page, dates irrelevant |
| T5 | built with D0 (`dbdd4bb`): each counted attestation's window (≤ 15 min) must hold the open's timestamp |

---

## Part 4. What Lucian decides (D0–D9)

State in code for each row: the table at the top.

| # | decision | recommendation | alternatives |
|---|---|---|---|
| **D0** | Identity at consensus: who is a trusted attester, and what does an attestation bind? (That one human = one account is the rule is already decided, #30/B6; this is the mechanism.) Research: [research/2026-12-19/d0-d14.md](research/2026-12-19/d0-d14.md) | Three changes together; any one alone leaves the measured holes open. **(1)** Attestation v2 signs `network`, `accountId` (rebuilt by the verifier from the block, never carried), `claimHash`, `issuedAt`, `expiresAt`, and type + version. **(2)** One open-identity check, shared by `addBlock`, light verification and relay admission. It counts only trusted, distinct keys of an accepted (type, version), with per-type minimums and `max issuedAt ≤ open.timestamp ≤ min expiresAt` (T5). Gossip persists a block only after it passes, because the restore path is a second door (MEASURED). **(3)** A baked, flat attester set per network, with k = 2 as a network constant, changed only with a wipe until a k-of-m signed set exists. Relay side, no wipe: bind each face slot to the first account key and never issue for another; this closes slot-release stockpiling. A written-down progressive centralisation. Named replacement: signed set → operator vote (§14.1) → global commitment registry (§10.4) | Keep accepting any attester (fails the gate). Operator-listed attesters: each node's own list ⇒ a fork; dropped. `/relay-info` at runtime: a fetch inside validation, open to MITM. A public opaque nullifier now: no enforcement gain at two attesters, and a public per-human key across wipes unless network + generation are inside it. Design it as **D0b**, before k ≤ N_att/2 or mainnet: a duplicate counts as *attester* equivocation and the grant vests only once uniqueness is witnessed, never "freeze both accounts" (that lets one face farm n grants and lets one attester void a victim). Per-key validity windows (retired keys become latent mint keys). A third attester while both cloudify boxes stay trusted (no security gain, ARCHITECTURE §10.5). ZK or blind signatures (they buy privacy that v3 custody already forfeits). A global biometric index (FMR unmeasured; an O(N) match). Decide together with **D14** |
| **D1** | Apply R0 (settle validator bounds: registered provider, safe-integer counters, `periodIndex` = period of the block's timestamp) and T1/T2 now | Yes. They reopen no decision and every stream relies on them. Consensus-visible → wipe | — |
| **D2** | Storage burn design (Q1/Q2/Q7) | Storage as account state + lazy accrual + custody follows coverage | a per-period charge block (clock-driven); debt (locks people out) |
| **D3** | Mint defence (Q4/Q5) | Per-human read-credit budget on the reader's chain; floor → 1 (which also settles the never-decided `MIN_DISTINCT_READERS = 3`, DECISIONS → reverse pass D4) | reader- or publisher-funded mint (full mute, **reopens #34–35**); supply cap (**reopens #34/#36**) |
| **D4** | The value of B | 30 GB/month to start, re-set from measured reading | 842 MB (the old mute; heavy readers barely paid); 300 GB (30% dilution at 1% colluders) |
| **D5** | The grant is 1,000,000 UNIT by decision #34 and in the ledger (`MINT`); `block.ts` `MINT_AMOUNT` says 1,000, and `STAKE_CAP` derives from it. Should the grant be the storage allowance it effectively is (100 GB for 83 years)? | Align the code on 1M — that half is a fix, not a choice, but it changes `STAKE_CAP` 1,000×, so it is listed. Decide separately whether the burn should bind sooner | — |
| **D6** | `RELEASE_AT` = 5 proven assigned domains before the publisher deletes its copy | Yes. Phones hold staging a little longer | keep 2 (measured 4–100% loss per publish under attack) |
| **D7** | Liveness evidence (Q3) | Own observations only; receipts become nominations | — |
| **D8** | Topology (Q6) | "Ask, carry, tell only the parties", in D's migration order | shard-scoped beacons (2.5 GB/day per client at 10¹⁰) |
| **D9** | Timestamp rule (Q8) | T1–T5 as above, `MAX_FUTURE_SKEW_MS` = 5 min | 60 s (≈3% of honest devices deferred, ASSUMED) |

## Part 5. What we do not know yet

| unknown | what it decides | how to find out |
|---|---|---|
| Reading per human per month | B, and the real dilution | **Measurable since D10** (2026-12-20). Every `storage-settle` block carries reader-signed cumulative receipts `{reader, provider, bytesTotal, readsTotal}`, and every archive holds those blocks: a reader's credited bytes in a period are the sum over providers of its `bytesTotal` delta between consecutive settles. The reader key is the reading account's engine key, so an opened (D0-attested) account is one human. Live, the provider's log says `read receipt from <reader>… for <provider>…: N B over M read(s)`. It measures *credited* reading — after the per-file taper, without local and cache-mesh hits, and only once a provider settles (≥ 3 readers, ≥ 64 MiB) — which is what B bounds. Not yet run: needs a testnet period with real readers |
| Distinct readers per provider per period | settle block size under B | the same settle blocks: receipts per block |
| Clock drift across real devices | the 5 min skew | relays log `received − timestamp` by device class for a week |
| Handoff latencies | the real (not swept) loss per publish | time cache receipts during T9 |
| Proof refresh cost for frequent re-commits | whether A needs an append-friendly tree | a sim of commit rate × holders × proof size |
| Honest departure rate | how fast an unrepaired object is lost | churn telemetry |
| Shard-topic subscription at 10¹⁰ | Phase 4 | open design problem |
| Whether any browser-to-browser libp2p link exists in dev | whether `peer-addrs` can simply go | D's measurement M1 |
| Real mesh-fetch latency | `MESH_FIRST_DEADLINE_MS` = 1,500 ms is ASSUMED (`src/network/smoke/peer-fetch.ts:18`) | a high percentile of successful WebRTC mesh fetches |
| Genuine closed-eyes traces after `9ccd1ae` | D12's debounce | real-camera `[face] eyes … closure=` lines (T1 re-run) |
| Relay CPU per judged check, app-faithful | D14 sizing; who can run an attester | **Partly answered 2026-12-19.** MEASURED on a `b2i.2c-2g` relay for a lower-bound pipeline (direct nets, no-face synthetic frames, native decode): ~128 ms of one core per frame, ~15 frames/s per box. Still to measure: real faces through the composed API with a wasm/JS decoder in a separate process; ≥ 2 h, or on a non-burstable flavour; one ARM SBC (rerun `research/2026-12-19/face-bench/run.sh`) |
| Uplink per judged check | D14's access cost (Principle 1) | real webcam JPEG bytes at the judged frame size. Synthetic frames gave 12.5–41 KB at q80 (MEASURED, content-dependent); WOTLK's ~4 Mbit/s is an imported figure |
| Honest frame rate against RTT and uplink | whether server-paced judging stays inside the tested range (≥ 3 fps; the time windows assume ~16 fps) | real clients at 50–300 ms RTT and 0.5–4 Mbit/s, with 2–3 frames in flight |
| Liveness thresholds on server-judged JPEG | D14; D12 | server-side `[face]` traces (wasm, JPEG) from real cameras |
| Cost of an automated injection or splice pipeline | whether D14 is worth its access cost | red-team the ported judge; price it per account against 1M UNIT + consensus weight |
| Honest check duration (with retries) and attestation-to-open latency | judge slots; T5's TTL (15 min, ASSUMED) | log session length and `open.timestamp − max issuedAt` |
| face-api false-match rate at 0.45 on a population | honest collisions at FACE_MAX 1; any global dedup | run a public face dataset; compare genuine and impostor distances |
| Relay availability and clock offset | 2-of-2 onboarding availability (a², with a unmeasured); T5 skew | pm2 uptime over a week; relay `Date` against a reference |

## Part 6. Suggested order once decided

1. **D1:** R0 + T1/T2. Wipe.
2. **D0 + D14:** identity at consensus and relay-judged liveness — both define
   what an attestation proves. The research is done (2026-12-19); its order:
   D0a (attestation v2 + one shared check + a baked set, k = 2) with a wipe;
   then the relay-only slot binding (F1, no wipe); then D14 only after its four
   measurements; a public nullifier and a registry wait for D0b. Its twelve
   questions: [d0-d14.md §11](research/2026-12-19/d0-d14.md#11-what-lucian-decides).
3. **D7 + D6:** liveness and handoff. Client-only, no wipe.
4. **D8** (with **D11**, which is the same "who is told what" question for
   probe results): topology, in D's migration order. Client and relay, no
   wipe; restart all nodes per step.
5. **D2 + D3 (+ D4, D5):** the economy. Consensus-visible, after D0, because
   both rest on identity. Wipe.
6. **D10:** wire app reads, only after D1 and D3 — it starts real minting.
7. **Any time:** **D13** (UI only); **D12** (ratify, or revisit when real
   traces exist).

## Part 7. Surfaced since (2026-10-17, 2026-10-19)

Found while auditing the docs and code, or brought from WOTLK.FUN; not
researched like Q1–Q8.

| # | decision | recommendation |
|---|---|---|
| **D10** | **✅ BUILT 2026-12-20 (`8b93f72`) — see the status table.** **Connect app reads to the read economy.** The UI reads through `node.store.retrieveAuto` / `retrieveStream` (`src/ui/retrieve.ts`, `src/ui/streams.ts`, `src/api/neuronchain-api.ts`); `StorageManager.retrieve` — credit, read receipt, demand signal, repair on a failed read — has no app caller in the repo's history. Pay-for-reads (DECISIONS #18/#29) and demand-driven replication are built but not connected; repair on use fires only through `reportReadFailure`. | Wire it after D1 (and D3): connecting it starts real minting; R0 (built with D1) bounds the validator to one exact settle per real period, not the volume in it (S9). |
| **D11** | **✅ BUILT 2026-12-20 — see the status table.** **Calibration needs shared probe results.** Every sample carries the local key (`storage/calibration-book.ts` `recordProbe`), so `distinctProbers` is always 1 < `MIN_DISTINCT_PROBERS` (3) and mandatory calibration credits every provider the smallest rung; the large-file half and `proberBound` are unwired. | Decide whether probers publish signed results (and to whom), or whether one local prober is enough for selection. |
| **D12** | **Close-eyes vs eyes flickering on alternate frames.** Since `9ccd1ae` a blink no longer passes close-eyes, but eyes alternating closed/open on every other frame still do (a 2-open-frame debounce, `OPEN_FRAMES_TO_END_CLOSURE`, absorbs one noisy frame mid-hold). It needs live eyes, not a photo. | Keep the debounce: resetting the hold on any single open frame would restart ~4–7% of genuine holds at measured noise (earSd 0.009). Revisit with real `[face] eyes … closure=` traces. |
| **D13** | **Show the 68 landmarks live during capture.** Every poll already computes face-api's 68 points (`detectSolo`, `calibrateNeutral`, `detectChallenge`, `captureFaceDescriptor`) and throws them away after `metricsOf`. Drawn as a wireframe over `#faceVideo`, they show the user that tracking works and where their face sits in the square crop, which should help framing and the depth sweep. Built and running in WOTLK.FUN's face check (2026-10-19): `web/src/components/face/mesh.ts` (fixed topology), `FaceCheck.tsx` (`drawMesh`). | UI only, no consensus or relay change, nothing stored. Add an `onLandmarks(pts, frameSize)` callback to the detect loops; draw on a canvas between `#faceVideo` and `#captureGuide`, mirrored like the video, mapped through the same centred square (`squareSide` / `squareOriginX`, so it registers with the guide). Use ONE triangulation (Delaunay of a mean face: the eight frontal faces in face-api's demo photos, eye-aligned and averaged, so it is nobody's face), not a fresh one per frame, or the mesh flickers as expressions change; skip edges inside the eyes and inner lips. Fade out 300 ms after the last face (400 ms ramp). Gold-on-video at 1 px edges, brighter contours, 1.6 px dots stays readable without covering the cue guide. |
| **D14** | **Judge liveness on the relay, from frames the browser streams.** ARCHITECTURE.md §10.6 (*Liveness is client-side only*): `/face-verify/verify` takes a client-supplied descriptor, so a modified client skips the camera, and recovery's trajectory proof is client-computed. With D0 alone, a trusted attestation costs an IP and 128 random floats. WOTLK.FUN runs this repo's pure modules (`landmarks`, `calibration`, `challenges`, `presence`, `cues`, `capture-guide`, `eye-hold`) unchanged on a server (2026-10-19), with the capture drivers ported to read frames from a WebSocket. Its laptop figures are imported, not reproduced here: decode ~20 ms, detect + 68 landmarks 40–80 ms, descriptor ~140 ms, ~4 Mbit/s at 10 fps. **Measured on a `b2i.2c-2g` relay** (2026-12-19, [face-bench](research/2026-12-19/face-bench/), lower-bound pipeline): ~128 ms of one core per judged frame; +~25 ms through the composed API; +~19 ms with a pure-JS decoder; 7.75 fps max per worker; ~15 frames/s per box; 300–424 MB per worker. With one frame in flight, the round trip caps a check at 2.3–4.4 fps (DERIVED), below the 3 fps the modules are tested at. Research: [research/2026-12-19/d0-d14.md](research/2026-12-19/d0-d14.md) | Decide with D0. If yes, use **B4**: each of the k attesters judges its own segment of one camera session, with its own setup, order, clock, descriptor and 1:N gate. A judged attestation is type `personhood-judged` in D0's v2 format and carries the judge's `issuedAt` (T5); per-type minimums stop 1 judged + 1 legacy from passing. Do not use one judge whose verdict the others countersign, and do not use detector-only sampling: both collapse 2-of-N to 1-of-N. Design: server-paced with 2–3 frames in flight (one in flight is too slow at real round-trip times); reveal the order one action at a time; TLS before any frame; judges in a fixed pool of separate unprivileged processes; JPEG header checked before decoding; slots = workers; a queue showing the client's place, with a ticket TTL; one live check per IP (/64); an idle timeout; early abort on static frames; frames kept in memory only; each recovery custodian releases only its own share, on its own judgment. It raises the Sybil price; it proves neither a camera nor a human. It sends face video to k operators, the opposite of §10.4's target, so write that down. Before deciding, measure: an app-faithful judge on real faces, on a non-burstable box, for ≥ 2 h; the honest pass rate against uplink and round-trip time; thresholds on server-side JPEG traces; a red-team injector, priced against an account's value. If adopted, keep the D13 overlay drawn from a local detection. The device then keeps the detector and drops only the recognition model |

## Part 8. Surfaced 2026-12-19

Found by the D0/D14 research and the adversarial reviews of 2026-12-19; not
researched like Q1–Q8.

| # | decision | recommendation |
|---|---|---|
| **D15** | **G2 claims of an over-send** (ARCHITECTURE §13 S29). `verifyPacket` / `verifyChainInclusion` check quorum, the signed head and inclusion, never the sender's balance: a send of 1,000 × MINT from an account holding MINT is credited by the recipient's claim (MEASURED). A holder of the sender's whole chain refuses it. | Either carry enough of the sender's chain in the packet to check the arithmetic, or accept G2 claims only for amounts a light check can bound. Decide with D0 (both are consensus-visible, one wipe). |
| **D16** | **A receive naming a send nobody holds** (S30). `checkLinkedBlock` checks the source only when held, so a receive credits on its own word. Tolerating a recipient replayed before its sender is a rule (CLAUDE.md), so the fix is not simply "refuse". | Apply such a receive as *pending*: the block stays in the chain, the credit counts only once the source is held or proven (G2). Consensus-visible; wipe. |
| **D17** | **TLS on the relays** (S31). The face-map factor and the Shamir share store travel in plaintext; only release is ECDH-wrapped. | Certificates on both relays (names, or IP certificates) before any further custody or D14 work; D14 needs TLS anyway. Outward-facing, so Lucian's call. |
| **D18** | **One owner per held storage copy** (S27 residual). A holder records the first signed claim on a CID; an honest second owner of identical bytes — or the real owner after a squatter — gets no copy at that holder. | A capped claimant set per CID (each claimant's own delete removes only its claim; bytes go when the set empties). Client-only, no wipe. |
| **D19** | **A light claim trusts the sender's balance before the send** (ARCHITECTURE §13 S34; surfaced 2026-12-20 building D15). The packet shows the send and its parent, so a forged credit earlier in the sender's chain is invisible: holders of the sender's chain hold it pending and never offer the send (D16), but a recipient claiming by proof credits it (MEASURED with an accomplice: 1,000 × MINT). No bounded packet sees the prefix; the alternatives are a vouch for it or `O(chain)` per claim. | Fold it into the decided yearly per-account checkpoint (chain retention, DECISIONS 2026-12-19): a checkpoint carries the account's balance **and its pending credit**, countersigned by k holders that validated the prefix under D16; a claim then checks the prefix since the checkpoint (≤ a year, bounded) plus the checkpoint's signatures. Until then: accept the residual (it needs a second attested human, and each forger is one identified account), or require committee finality on the sender's head once validators are live. Alternatives: carry the prefix (`O(chain)` per claim — the cost G2 exists to avoid); cap a light claim at the sender's grant minus its debits (blocks honest pass-through payments from light verification). |
| **D20** | **How often a checkpoint is written, and which are kept forever** (surfaced building D19, 2026-12-20). Decided: "a yearly checkpoint"; "checkpoints kept forever (~1 KB per account per year)". A light claim checks every block since the sender's latest checkpoint and counts each credit since as unshown, so a send that spends money received *since* the checkpoint is not light-claimable until a newer one exists — yearly-only checkpoints would block honest pass-through payments from light claims for up to a year. MEASURED: G2 packets now grow with the blocks since the anchor (324 KB canonical at 1,024 blocks with no checkpoint, vs 4.5 KB flat before). | **Built as recommended:** the client writes a checkpoint (a) in a new period by its own clock (the yearly one), (b) before a send once 256 blocks have passed since the anchor, (c) before a send not covered by the anchor's credit — best effort, only as the prelude to its own send. At pruning time, keep forever only the first checkpoint of each period (≈ 0.6 KB/yr, inside the decision) and prune the on-demand ones with the payments. Alternatives: yearly only (honest pass-through not light-claimable within the year; holders still claim it); a lower soft threshold (64: packet ≤ 17 KB, but ~3.5 % chain growth and ~10 KB/yr kept if all are kept). |
| **D21** | **Return-to-sender against a late claim** (decided "Return it."; unbuilt). Both blocks are on different chains, and nothing may order two signers by time (T3), so "the window closed before the claim" has no consensus clock. | Close a send's window at the SENDER's k-th checkpoint after it (its own chain: every holder agrees). The return is a block on the sender's chain naming the send, cosigned by the checkpoint cosigners only if the recipient's chain they hold has no receive of it; from then they refuse to cosign a recipient checkpoint holding a late receive, and D16 keeps that receive's credit pending forever (a returned source is never shown — monotone, never refused mid-chain). Cost: the cosigners are the serialisation point for that one send. **Unsolved, and why it is not built:** D16 releases a receive whose source is held and backed; a later-arriving return would have to UN-release it, breaking the monotonicity that makes every replay order converge. A sound version needs the return to be decided before any holder can release — e.g. the late receive is refused by the D16 rule only when the return is on the sender's chain at an index that the recipient's receive could not have seen — still being worked out. Alternative: burn instead of return (no second credit to exclude) — Lucian chose return. |

## Part 10. Surfaced 2026-12-21 — paying for holding, and paying faster

**Nothing in this part is decided.** Lucian, 2026-12-20: providers should be
rewarded for holding data, and storage should pay "as fast as possible (like
streaming payments)"; then: "We need to work on this more." Both were
researched like Q1–Q8 — reproducible sims driving the shipping functions, every
input labelled, every hypothesis with a falsifier and a test that can fail.
The idle-balance (2M) charge that some of the supply tables include is **not
decided and not built** (DECISIONS 2026-12-21); it is modelled as an assumption.

| # | decision | what was measured | recommendation |
|---|---|---|---|
| **D22** | **Pay providers for holding.** Today a file nobody reads earns its ten holders nothing; the storer's 10 UNIT per GiB per 30 days is burned. Options on the table: a mint per GB held, a quota in kind, co-holder audits (Lucian's idea, with or without zero-knowledge), a transfer of the storer's fee. | Over coalitions of 1–30 humans (exact integers): a **transfer** of the fee, with any burn share, is never profitable from holding alone; a **mint** of 1 UNIT per GiB held is from 12 colluders, from 2 on free-tier bytes; a quota of "hold 2, store 1" takes 4 GiB of honest disk per GiB of the ring's own. A claim made before the owner's chain realises its charge pays from nothing (T1/T3), so pay must be **in arrears**. **Audits** catch a holder with no bytes and no source in 5.3 h and never one that fetches from a real holder when asked; the 8 s deadline cannot tell that from an honest single-board computer; block reads take no requester identity (CODE), so borrowing needs no accomplice. At 30 % hollow holders an owner counts 9.9 copies and has 6.5. "Every pair every day" is 60,500 dials a day for a phone with 10 GiB of photos; a budget of 48 a day is constant. **Chain weight** follows owner–holder pairs: +15 % on the payments chain at 10¹⁰ if a holder has ≥ 10 GiB of one owner, +1,475 % at one 3 MiB file each — and placement is per file today. Free-only accounts are 60 % of humans and 0.86 % of bytes (ASSUMED mix); a 3.06 % burn share is break-even against read mint. | Transfer in arrears by an **owner payroll** on its `storage-commit` (payout ≤ the transfer share of realised charges; a fixed denominator of 10 × the owner's stored bytes; each holder claims its entry). Burn share: Lucian's choice — all three splits are sound; 10 % suggested. Free tier: unpaid to start; a minted ≤ 10 UNIT per human per period is the simple alternative and its leak is bounded. Co-holder audits: build as an **alarm** and absent-owner repair signal on a fixed daily budget, salted hash, **no ZK, no IP rule** (keep observed co-failure) — never as the payment authority, never described as proof of storage. Before any of it: grouped placement and a claim threshold. Seven plain-language choices: research doc §12. |
| **D23** | **Pay storage faster.** One settle per 30-day period today; the same constant also sets the price period, the read-credit window and the receipt sweep. | A settle is 248 B + 144 B per receipt and one signature check per receipt (716 ms for a full 256). **Live earnings** computed from receipts in hand equal what the next settle mints, to the milli, for 0 chain bytes. Shortening the constant to 1 day is a 30× price and 300 paid re-reads a month; decoupled, the cadence is in neither side of the self-dealing bound and never mints more. ASSUMED profiles at 10¹⁰: settles are **421 TB a year today (+7 % on the payments chain), 1.43 PB weekly (+24 %), 3.17 PB daily (+54 %)**; a phone is paced by the 3-reader and 64 MiB thresholds, not the spacing. The **256-receipt cap** pays a provider with 7,214 small readers 32 % of its first year (99 % if the same volume comes from 225 large readers). A fresh mint is **not light-spendable until a checkpoint** vouches for it, so read → spend does not shorten with the cadence, and daily spending would put ~58,000 cosign requests a second on the cosigners at 10¹⁰. | Show earnings live now (no consensus change). Split the constant into price period / read-credit window / settle spacing at today's values. **Not daily.** Measure real reader counts per provider on the testnet before touching the cap; then either "≥ 7 days after my previous settle" (shorter wait) or receipts carried once they hold ¼ UNIT (+9 %, lighter than any faster cadence, small credit waits 5–6 weeks). Five plain-language choices: research doc §10. |
| **D24** | **An NFT received before its transfer is seen** (ARCHITECTURE §13 S43). An `nft-receive` whose `nft-send` a node does not hold is applied "optimistically": the receiver is recorded as holding the token. | One signature, applied before the owner's chain (replay is accountId-sorted), leaves a forger the owner on that node's view in 3 of 4 arrival orders tried; that view then accepts the forger's send or burn. A stranger's receive naming a real transfer, applied first, refuses the true recipient's own and truncates their chain (`ledger/open-findings.test.ts`). | Give NFTs the shape payments have: custody from a receive counts only once its `nft-send` is held or proven (pending until then, never refused), and the claim flag is per recipient. It changes what "owner" means mid-replay (a token can be owned by nobody for a moment on a node that has the receive and not the send), which the UI and `/token` proofs must show — hence a decision, not a fix. |
| **D25** | **A sub-account's payment can be clawed back by its main** (§13 S44). `sub-revoke` cuts the sub at an index the main chooses; "a thief's writes after the cut back nothing" is the design. | Nothing binds the cut to the sub's head: pay from a sub, take the goods, revoke with a cut before the payment — the sweep returns the amount to the main and the payee's released credit goes back to pending for good (MEASURED). Cost: nothing. | (a) The cut may not be below the sub's last block that a cosigned checkpoint OF THE SUB covers (a sub that pays checkpoints first, as a main does before a light-claimable send); and (b) with D27, a credit baked at the payee's own checkpoint survives any later cut. Either alone leaves a window; together the window is "until the next checkpoint", which a payee can see. Alternative: forbid cuts below the highest index the referees have archived (needs the referees in the revoke, like a recall). |
| **D26** | **What "settles summarised by the checkpoint" must carry** (decided 2026-12-21: settles are pruned too). A settle pays `bytesTotal − baseline` on cumulative, reader-signed receipts with no expiry; the baselines exist only as the fold of the applied settles. | MEASURED (`content/settle-pruning.test.ts`): a holder that dropped a ten-year-old settle pays the same receipts again (3 GB) and a holder that kept it refuses the block — a fork that mints; honest readers returning after ten years have their old bytes paid again (1,025× the service). The summary would be the whole map `reader → highest settled bytesTotal`, ≈ 41 B per reader ever paid, committed in the statement and held by every holder of the provider's chain — it never shrinks. The rule that needs no format change (drop a settle only once every baseline it set is carried by a later kept one) frees 100 % of old settles with only returning readers, 5.6 % with 1 % one-time readers, 0 % with 10 % (`sim/chain-retention.ts settlePruningYield`, ASSUMED mix). | **Scope receipts to an epoch** (one checkpoint period, by the provider's cosigner-dated checkpoints): a reader's total restarts each epoch, a settle may carry only receipts of the current and previous epoch, and a baseline older than that can never be referenced — so settles older than the retention go like payments and nothing is carried. Costs a receipt-format change (one field) and one boundary case (service in the last days of an epoch settles in the next). Alternatives: carry the map (a keyed structure with no remover — against the scale invariant), or keep the format-free rule and accept that a provider's settles effectively stay (~0.25 MB a year at the cap, 25 MB at 50 years). |
| **D27** | **A credit covered by the recipient's own checkpoint is final** ("baked"). Today D16 re-derives every release from its source on each reload, so a holder that dropped a SEND un-credits every receive of it that it still keeps — and a sender frozen, or a sub-account cut, after the fact un-credits old receives on whichever nodes replay. | The statement's `pending` is one number: it cannot say which receives it covers. Deleting sends is half of what pruning saves (336 of 625 blocks on the measured chain count both halves). | Statement v3 commits the set of receive hashes still pending through `throughIndex`; every replay then treats a covered receive outside that set as released for good. It trusts k cosigners for old credit exactly as a light claim already does, and it is what lets a fresh holder start from a checkpoint. Honest cost: a receive never covered by one of its own chain's checkpoints can lose its source after a retention — an account dormant ten years without a single checkpoint. Lands with the checkpoint-rooted accumulator and the kept-checkpoint links (one statement version, one fresh network). |

## Part 11. Surfaced 2026-12-21/24 — the 2M charge, counting humans, governance

**Nothing in this part is decided.** Lucian drafted an idle-balance charge
(2026-12-21: "needs more work, for 1B or 10B users this might be problematic")
and outlined governance by vote of active verified humans (2026-12-20,
approved in outline). Both need a count of humans that no node may get by
scanning the network; that sub-problem is D29. Storage and reward rates (D22,
D23, D26, the read mint) are deferred to the end by Lucian, so every figure
below that depends on an earning rate uses today's code value as a parameter.

| # | decision | what was measured | recommendation |
|---|---|---|---|
| **D28** | **The idle-balance charge** — 50 % of the part above 2M, shared to every main account once a share is ≥ 1 UNIT. | Three readings of the draft: "once per crossing" is evaded by staying above; "halve the whole excess per step" depends on how income is batched (12M in one credit keeps 6M, in twelve 1M); "half of what lands above 2M" needs no clock or step. **Evaded in full, alone, with the stock app**: send the excess to one's own device and never claim it (D21 keeps it in limbo up to ten years) — 11M kept, 0 charged vs 4.5M honest. Counting the account's own unresolved sends closes every limbo variant and makes recalls free. 17 chains × 2M = 34M sheltered without a sub line. The ≥ 1 UNIT bar is per head, so N cancels; the **pot** is what does not scale (an exact sum over every chain; sampling misses heavy-tailed sums by 2.9 % median, 80 % worst). Dynamics (ASSUMED commerce, 50 years): the rule halves the top 1 %'s share at every α, spending rate and earning rate tried; the pot's inflow spans 398–88,404 UNIT per human per year; burned, supply halves in 50 years. | `land`, level = balance + own unresolved sends, sub line 62,500, **burn**; redistribution later as a fixed basic income set from a measured burn. Measure first (a wipe; the inputs are unmeasured). Six plain-language choices: research doc §10. |
| **D29** | **Counting humans** at 10⁹–10¹⁰ without a scan. | MEASURED: an attester's signed log head 139–141 B, inclusion proofs 14 hashes at 16,384; by-judge sums partition opens exactly (no dedup needed); padding audits match 1 − (1 − f)^s. Sampling the active share: ± 0.92 pt at 16,590, coverage 99.0 %; an id-prefix slice estimates N to 1.11 % RMS with no index. "Active" by the account's own clock can be back-dated into a closed window; by a cosigned record it cannot. | Per-attester open logs (count = Σ sizes; a phone reads 25.6 KB at 10¹⁰); active = cosigned record in the window; sample for active counts with the error shown; never sample money; registry (D0b) before more attesters. Four choices: research doc §9. |
| **D30** | **Governance** — one vote per active verified human on a release hash; 50 % + 1 in 30 days; self-deploy; 12 fails bar a hash. | The rule has no no-show paradox (abstaining = No). It needs 62.5 % turnout at 80 % support; no measured electorate reaches that except stake systems where validators vote for delegators; with revocable delegation 30 % direct + 60 % delegated → 69.9 %. A ballot ≈ 512 B (from a MEASURED 261 B cosigned record); 0.29 ballots per shard per second at 10¹⁰. Sampled tally: false pass ≤ 10⁻⁶ with 2¹⁰ seeds needs a 2.33-pt margin at 16,590 (0.95 at 100,000). One byte dodges the 12-fail bar; a sponsor rule makes 12 consecutive tries cost 5 × the sponsors. Two consecutive builds here were byte-identical (cross-machine unmeasured). A chain-by-chain switch reaches 90 % of writers by day 292. A captured attester set out-votes 100 humans in a day. | Delegation + the same bar; sampled tally with margin; sponsor rule; hash over source, lockfile, toolchain, artefacts, attester set and previous release; disable-only emergency releases that revert unless ratified; **advisory until attesters are independent and D0b exists**. Seven choices: research doc §12. |

## Part 12. Surfaced 2026-12-24 — one human, one account, beyond two relays (D0b)

**Decided 2026-12-24 as recommended, except question 5: research a better face
model within size and speed limits; the second signal was not taken up
(DECISIONS.md).** Research, figures and sources:
[research/2026-12-24/D0b-face-registry.md](research/2026-12-24/D0b-face-registry.md).

Two facts to decide with:

- **Any two groups of 2 out of 3 relays share a relay.** The shared relay
  recognises the face and refuses. So three honest relays are safe with today's
  rule. Four relays with 2 signatures are not.
- **The face model confuses strangers.** At our threshold, on published photo
  sets, between 1 in 12,700 and 1 in 60 pairs of different people count as the
  same person. With one account per face, 1 in 100 honest newcomers is refused
  once 1 to 130 people are enrolled, and half of them at about 40 to 9,000.
  Black people are refused far more often. It has not been measured on our own
  webcam capture.

**1. How many relays, and how many must sign?**

| option | what you get | cost |
|---|---|---|
| a. Three relays, 2 signatures | One relay may be offline. One dishonest relay, or one rebuilt without a wipe, lets a person open a second account | One more box; question 2 |
| **b. Four relays, 3 signatures** | One relay may be offline and one may be dishonest | Two more boxes; two checkers per enrolment; the rule that gives back unused face slots must be reworked |
| c. Three relays, 3 signatures | Two may be dishonest, none may be offline | The checker and slot work of b, without surviving an outage |

*Recommendation:* a for the next testnet, while you run every relay; b before
anyone else runs one. Relays on the same provider should count as one.

**2. One relay is down. May people still enrol?** Today they cannot, even when
the others could sign: every relay must hand out a ticket.

| option | what you get | cost |
|---|---|---|
| a. Keep it | Nobody can influence which relays are drawn | Three relays are less available than two (97 % against 98 %, if each is up 99 %) |
| **b. Continue when the drawn relays confirm that the missing one is unreachable** | 99.97 % on the same assumption | Someone able to knock a relay offline can influence the draw |

*Recommendation:* b. Without it, a third relay makes things worse.

**3. May relays show each other faces?**

| option | what you get | cost |
|---|---|---|
| **a. No. Each keeps only the faces it signed** | A break-in exposes only those faces | Safety comes only from question 1 |
| b. Ask all relays before signing, keep no copy | Catches one dishonest relay at three relays, if all answer | All relays see every face; any one of them can block a person by claiming a match |
| c. Every relay keeps a copy of every face | The same, also during an outage | One break-in exposes everyone's face; a dishonest relay can plant a face everywhere |

*Recommendation:* a.

**4. What happens to an honest person refused because they look like someone else?** Today: nothing.

| option | what you get | cost |
|---|---|---|
| a. Nothing, as today | Simple | Shuts people out, unequally (Principle 1) |
| b. Both people appear live together, which proves they are two | No new kind of account | Needs the other person's help; useless with a stranger |
| **c. Let them in, without the signup grant, UBI share and vote until a second check clears them** | Nobody is refused | A new kind of account opening, so consensus work and a wipe; a cheater also gets an account, but no extras |

*Recommendation:* c, and keep 3 accounts per face on testnet until it exists. Do
not run one account per face with real people before this is answered.

**5. Which face model? ✔ DECIDED 2026-12-25: a, the compact SFace; built (DECISIONS.md).** What follows is the evidence. Still open with it: whether to refuse covered faces at enrolment (not built — see the note below the table) and the gate from our own captures. (Researched 2026-12-24, the first two compared more
extensively 2026-12-25: [face-models-2.md](research/2026-12-24/face-models-2.md);
first round and other models: [face-models.md](research/2026-12-24/face-models.md))

Two models fit the size and speed limits and are free to use. "Misses" are pairs
of photographs of one person that the model takes for two people, at equal protection against
strangers. "Holds" is the number of enrolled people at which half of newcomers are wrongly
refused, for a mixed world and for the worst-served group.

| option | misses: press photographs / years apart / webcams, one sitting | holds | size, time | what to know |
|---|---|---|---|---|
| **a. Compact SFace (OpenCV), before the next launch** | 8 % / 41 % / 0.6 % | 100,000 / 6,900 | 9.9 MB, 2.1× | Free licence on the model. **Nobody has confirmed what it was trained on**; OpenCV has not answered. Confuses strangers with the same fringe over the forehead |
| b. Intel's model, before the next launch | 17 % / 61 % / 0.7 % | 114,000 / 6,900 | 4.4 MB, 1.1× | Free licence. Its training photographs are not stated either; the evidence points to a set released for commercial use |
| c. Keep today's | 47 % / 97 % / 5 % | 1,700 / 50 | 6.4 MB, 1× | No work. Half of its training photographs were non-commercial too |

*(Today's row uses its present, much looser gate, except "years apart".)*

*Recommendation:* a, if you accept the free licence on the model without a
confirmed training set; otherwise b. SFace misses clearly fewer people in the
hard cases: years apart, blur, poor light on press photographs, covered faces. On webcams in one sitting,
or with three frames averaged, the two cannot be told apart. The compact file
is as accurate as the 38.7 MB one. The question left for you is therefore not
accuracy but the training data.

**Refusing covered foreheads needs a decision, not only code.** It would turn away people with a fringe, a
headscarf or a turban, which Principle 1 forbids; the weakness it guards against is 3 strangers in 10,000 with the *same*
drawn-on fringe. **Decided 2026-12-25:** masks and
sunglasses only; asked for in the app, not enforced, because no reliable check exists (DECISIONS D0b.8).

The research advised, with either: refuse covered foreheads, masks and sunglasses at enrolment; average at least
three frames; refresh the stored face when someone returns; and set the
gate from our own webcam captures, on averaged faces. Recording on the
testnet the distance to the nearest stored face, with no names, would show our real error rate.

Switching now needs no migration, because nobody is
enrolled. After launch no face would be lost either, but every relay would have to
run both models for as long as anyone enrolled under the old one has not returned.

No face model reaches 10 billion people: these are about six million times too
inaccurate, the best commercial ones about 250 times, and identical twins match in all of them.
Relatives, real phones and webcam captures months apart are not measured.

**6. How long do relays keep faces?** Today for ever, even after a network wipe.

| option | what you get | cost |
|---|---|---|
| **a. A wipe deletes them** | No faces of people without an account | People enrol again, which they must do after a wipe anyway |
| b. a, and also delete the face of an account unused for a set time | The database stops growing | That person could then open a second account |
| c. Keep them | Nothing changes | Faces pile up for ever; breaks the rule that nothing grows without a remover |

*Recommendation:* a now; b needs its own study.

**7. Direction for billions of people** (no work now)

| option | what you get | cost |
|---|---|---|
| **a. Split faces into groups; 5–7 relays hold each group and apply the rule of question 1** | Affordable to run; grows out of today's design by adding one more signature type | About 280 of 4,096 groups must be asked per enrolment; holders see the faces in their group |
| b. a, with holders comparing faces without seeing them | A break-in at one holder shows nothing | About 8 CPU cores and 112 MB/s per holder (estimated from iris figures) |
| c. A public code computed from the face | — | **Impossible:** two photos of one person never give the same code |

*Recommendation:* a as the direction, b later. Neither helps until question 5 is
solved.

## Part 13. Surfaced 2026-12-25 — how many copies a popular file needs (D32)

Measured in `sim/popular-file.ts`. The copy limit is the third problem, not the first.

1. **Readers cannot find the copies** (ARCHITECTURE §13 S63). In a network of 1,000 providers a stranger finds one of 10 copies
   7.8 % of the time, and one of 30 copies 22 %.
2. **Each read downloaded the block up to 8 times** (S64). Fixed 2026-12-25; no decision needed.
3. **Capacity.** Copies needed so the slowest reader of a 1 MB image waits at most 3 s, arrivals decaying over 10 minutes:

| readers | 8 downloads per read (before) | one download (now) | one download, and readers pass it on |
|---|---|---|---|
| 1,000 | 10 | 2 | 1 |
| 100,000 | 953 | 120 | 22 |
| 1,000,000 | 9,525 | 1,191 | 219 |
| 10,000,000 | 95,242 | 11,906 | 2,184 |

ASSUMED: 10 Mbit/s up, 50 down; a passing reader gives a quarter of its upload and stays 60 s. With 30 copies and a million
readers the slowest waits 10 s if readers pass it on and 6.6 hours if not. A reader who gives 10 % and leaves after 5 s passes on 0.6 copies, and
the gain is gone. A film above about 2.5 Mbit/s is never carried by its viewers alone.

**D32 (a) — how does a reader find holders?**

| option | cost | weakness |
|---|---|---|
| 1. The owner signs the list of holders it has proven; relays serve it on request, like the file record | about 0.4–1 KB per public file, bounded by the copy limit | goes stale while the owner is offline |
| 2. Each holder tells the relays what it holds | the same, sent by holders | anyone can claim to hold anything; readers waste probes |
| 3. A lookup spread over all nodes (DHT) | no relay needed | open to floods of false entries; rejected before for the file index (§8.5) |

*Recommendation:* 1. Only the owner has checked its holders, and a reader's 16 KB probe skips the stale ones.

**D32 (b) — do readers pass popular files on?** It cuts the copies needed about 5 times and grows with the audience, but it shows other
readers of the same public file that this device read it. *Recommendation:* devices that already offer storage do it automatically;
everyone else only if they switch it on. Never for private files.

**D32 (c) — the limit of 30.** It stops an owner from conscripting other people's disks by claiming demand.
*Recommendation:* keep 30 until (a) and (b) work, then let the limit rise with the number of distinct verified humans seen reading, which an
owner cannot invent. The rate is to be measured first.

## Part 9. Carried over from the deleted HANDOFF.md

Reconciled 2026-12-15 against both archived versions (`04d4eb9`, `494acd9^`).
Everything else they listed is either done, in D0–D14 above, or in
ARCHITECTURE.md §13. These were in no current doc and need a word from Lucian:

| item | state | question |
|---|---|---|
| **Sub-accounts** (`lucian.subaccount1`) — Lucian, 2026-09-22: "implement this feature now so we can test it later with stress testing" | `engine/core/sub-accounts.ts` is complete and tested; **no ledger or network integration, so it cannot be stress-tested** | Integrate now, or with D0/D3 (which define the human a sub-account belongs to)? Recommended: with D3 — `distinctHumans` must feed the reader count or sub-accounts reopen collusion |
| **Derived per-pair ceiling** (`sim/reader-concentration.ts` `derivedCeiling`) | Designed, not built; needs a held-set root in the settle block | Moot if D3's budget is adopted; otherwise decide |
| **Throttle by reputation** — "throttle the retrieves and uploads and increase these limits on a reputation/trust basis" (2026-09-21) | An idea Lucian raised; never researched or built. Per-IP relay limits exist; nothing is reputation-based | Research it, or drop it? |
| **Other burns** — "We will find other ways to burn UNITS as well" (2026-09-22) | Storage is the only burn, and it does not bind (Q2) | Belongs with D2/D5 |
| **Earnings calibration target** — "one account with a small device can earn let's say max 1000 units per 30 days with 100GB space declared and fully filled" (2026-09-22) | Never checked against the shipped rate (1 UNIT per GB served ⇒ that target means ~1,000 GB served a month from 100 GB held) | Still the target once D3 caps credit per reader? |
