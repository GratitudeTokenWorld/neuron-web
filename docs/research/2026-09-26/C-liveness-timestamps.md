# Stream C: liveness evidence (Q3) and timestamp trust (Q8)

> **Status, 2026-12-15** (supersedes the file references in the note below).
> After the 2026-10-17 splits: `sweepObservations` and `handleReceipt` are in
> `src/network/storage-manager.ts`, `creditServingPeer` in
> `src/network/storage/economy.ts`, gossip observations in
> `storage/gossip-observations.ts`. Fixed since: **username resolution**
> (S15, attacked and fixed — two accounts claiming one name resolve to
> nothing, `b2188a1`/`2de8266`); the client's `fetchFileRecords` merge is per
> (CID, uploader) too (`7dec577`); a failed spot check no longer renews a lease
> (`934cdca`); gossip observations are bounded to known providers and tracked
> CIDs (`92b8a68`). Still as described: any validly signed receipt confirms a
> holder (Q3 / D7), `MIN_REPLICAS` = 2 (D6), no T1, T2 only on relay file
> records, discovery ranked by registration timestamp (T4). Undecided.

> **Status, 2026-10-17** (the report below is unchanged; check the code first).
> Fixed since it was written: withdrawals are judged per (CID, uploader) in
> `verifiedWithdrawals` and the relay archive (2026-09-26), and in serving —
> `selectFileRecords` / `countLiveFiles`, so `/files` — on 2026-10-17
> (`711112e`). The four `sweep()`s are wired (`sweepObservations`,
> `storage-manager.ts` ~603–617). The relay has `MAX_FUTURE_SKEW_MS` (5 min)
> on file-record admission, so presence's 60 s is no longer the only future
> bound. Delete and replace fail closed via `provableOwnerOf`. **Correction to
> "Two related gaps" below:** the owner's successful reads *do* feed liveness
> (`retrieve` → `creditServingPeer` → `liveness.record`, `storage-manager.ts`
> ~2633/~394, since 2026-09-22), so that sub-item of option A is already
> present. Q3 itself (receipts from any key count) and Q8 (D9) remain open.

The model is in `src/engine/sim/liveness-evidence.ts` and its tests are in `liveness-evidence.test.ts`. The tests show **25/25 passing**, and `npm run typecheck` is clean. Every "today" result in this report comes from running the shipping classes: `CustodyLiveness`, `CustodySignals`, `planRepair`, `ProviderLedger`, `selectDiscoveryBlocks` and `verifiedWithdrawals`. Anything marked "proposed" exists only in the sim file. I did not edit any existing file.

---

## Q3: whose receipts count

### The problem in plain language

Alice publishes a photo. Ten honest providers cache it. Alice's node has released its own copy, as the design intends ("authorship is not custody").

Mallory runs ten fake providers from one laptop. Each fake has its own key and a random `deviceId`, and none of them stores anything. Two routes put a fake into Alice's count.

- Whenever one of Alice's honest holders drops offline, Mallory gossips a signed receipt that says "m3 served cidA". Any key can sign it.
- Mallory's fake also sees Alice's spot-check arrive, because it is a fetch to the fake's own address. It fails that probe. Mallory then gossips a success receipt within a second.

Alice's node believes each of these receipts. It adds m3 to the confirmed holders, renews m3's lease and zeroes m3's failure streaks.

Alice's repair loop therefore always counts at least 10 live holders and never places a real copy. The real copies leave one by one, as honest people uninstall. When the last one goes, the photo is gone. At every moment until then, Alice's Storage tab showed "10 live holders".

### What the code does today (verified)

**Consumers of a `StorageReceipt`:**

`handleGossipReceipt` checks the signature with `verifyReceipt`, then calls `handleReceipt`. `handleReceipt` only acts on the success path, and only for a CID this node tracks, which means a CID the node owns.

| Consumer | Effect of one validly signed success receipt |
|---|---|
| `tracked.confirmedProviders.add` | The provider becomes a holder |
| `ledger.providerLedger.liveness.record(p, true)` | Lease renewed and **failure streak reset**. This is per provider, so it applies to *all* CIDs. |
| `signals.recordSuccess(cid, p)` | Per-CID eviction streak reset |
| `failureCorrelation.record(p, true)` | An "up" observation. The latest observation in a bucket wins, so it overwrites a co-failure the owner itself just observed. That hides Sybils sharing one machine from `inferDomains`. |
| handoff / `releasePublisherCopy` | Runs whenever `live >= MIN_REPLICAS` (2). It is gated by `proveCustody`, which fetches the root from the claimed holders. A fake that fetched the bytes passes. |
| `lastDistributed` / `targetFor` | Repair scheduling and saturation capacity. Fakes add declared capacity. |
| `cidToSmokeAddrs`, `store.addPeerFallback` | An attacker-chosen `providerSmokeAddr` becomes a read route. Integrity is safe because content is hash-checked, but this steers routing and grows the fallback list. |
| `receipts` list → `spotCheckPassRate` / `avgLatencyMs` | Third-party receipts only, success **or failure**, from any node for any provider. The list is pruned by the *sender's* `timestamp`. |
| `actualStoredBytes` | Self-receipts only. Display only. |

**Who can produce a receipt that each consumer believes:** anyone with a key. Keys are free.

Failure receipts from gossip **do not touch liveness**. Only `runSpotChecks` records a failure. So "Mallory marks an honest provider dead" cannot uncount a replica today.

That attack can still move the score: 216 forged failures against 24 honest passes put `updateScore` at the floor, which is **100× less selection weight**. The effect is latent, because `updateScore` currently runs only in `applyRegister`. It becomes live the moment anything recomputes the score on receipt.

Two related gaps:

- ~~The owner's own successful reads (`retrieve`) never feed liveness~~ — wrong: they do, via `creditServingPeer` (see the status note).
- Demand (`signals.recordRead`) is own-reads-only, which is already correct.

### Hypotheses, inputs and results

- **H3a:** laundering suppresses all repair and loses objects silently.
  - Falsifier: attack losses ≤ control, or the counted figure drops below target.
- **H3b:** counting only the owner's own observations loses no more than the control.
  - Falsifier: any extra loss, or a fake counted for more than `FAILURES_BEFORE_EVICTION` checks.

| Input | Value | Kind |
|---|---|---|
| Tick = owner spot-check interval | 1 h | DERIVED: `spotCheckBaseMs` = epoch/24 at ≤ 100 providers. This scales √P up to 6 h. |
| Lease / eviction streak / target | 12 h / 2 / 10 | MEASURED (imported) |
| Temporary churn / rejoin | 2 %/h / 10 %/h | ASSUMED (same as `repair.test.ts`) |
| Permanent departure | 0.05–0.5 %/h, swept | ASSUMED. There is no telemetry. |
| Mallory's fake domains | 10 | ASSUMED. The cost is keys only. |

**Results.** The run used 40 objects, 120 honest nodes, 90 days and seed 7. In every case the control lost 0 objects and the attack under own-observation lost 0.

| Departure/h | Attack, today: objects lost | Attack, today: first loss |
|---|---|---|
| 0.05 % | 0 in 90 d (derived 1.7 %/object) | n/a |
| 0.1 % | **13** | day 45 |
| 0.2 % | **34** | day 19 |
| 0.5 % | **40** | day 8 |

- **Under the attack, repair made zero honest placements in every run.** The owner's minimum counted-live figure was 10, with about 9.8 phantoms per object.
- **Time to detect is never.** Fakes stayed counted for all 2,160 ticks. A reader's failed read triggers `repairOnReadFailure`, but that path counts the same phantoms and places nothing.
- **Cross-check:** loss matches `(1 − e^(−d·t))^10`, which is departure alone with no repair, within 0.15 over 8 seeds.
- **Own-observation:** no fake is ever counted, and the placement count equals the control's.

**Sensitivity.**

- The attack fails if Mallory refreshes more slowly than the eviction streak: at a cadence of 2–3 checks, 0 objects were lost. She does not need to be slow, though. She sees every probe arrive and answers each one, which costs about 1 KB/s even for 1,000 CIDs.
- The *timescale* of loss is set entirely by the honest departure rate, which is unmeasured. *Whether* objects are lost does not depend on it: repair suppression is total at every rate tested.

**Handoff race (H3c).** Honest completion times were modelled as uniform over a 4.5 s spread, with a 200 ms overhead for gossip plus proof. The Monte Carlo matches the closed form `(1 − x/S)^n` within 0.02.

| Mallory finishes | Loss, today |
|---|---|
| Before every honest target | **100 %** |
| Level with them | **63 %** |
| 1 s behind | 4 % |

These latencies have never been measured, so treat the table as a sweep, not a number. Mallory sees every publish, because `storage/cache-requests` is a global topic that carries `uploaderSmokeAddr`.

Two proposed fixes change this:

- **Assigned-only.** Only holders the owner put in `targetProviders` count toward handoff. At a 10 % selection share, loss falls to 26 %.
- **Assigned-only plus a release margin of 5 proven assigned domains.** Loss falls to 0.14 %. At a 30 % selection share it is still 15 %, so the margin is only as good as Mallory's inability to win selection.

### Options

**A. Count only the owner's own observations.** Foreign and self receipts become *nominations*.

- Mechanism:
  - `liveness.record`, `signals.recordSuccess`, `failureCorrelation.record` and `confirmedProviders.add` are callable only from the owner's own probe, read or `proveCustody` success.
  - A receipt, including a provider's own "I cached it", only queues that provider for an immediate probe. The queue is bounded and entries are removed when probed.
  - `retrieve` success also records liveness for the provider that served it. *(Already present — see the status note.)*
  - The third-party score list goes away. The score comes from own probes, and the UI shows "—" until one exists.
- **Security:** closes laundering. The measured result is 0 lost, and a fake is uncounted within 2 checks (≤ 12 h even at 6 h cadence). It also closes score poisoning.
- **Performance:** one extra root fetch per placement, which `proveCustody` already does at release. The cost is `O(own CIDs × holders)`.
- **Decentralisation:** no new party.
- **P1:** a brand-new provider is still selectable during its grace, and it counts after serving once. Joining is still just "serve one read".
- **P3:** receipts no longer need a global topic. The owner's address is in the CacheRequest, so they can go point-to-point. That removes an `O(N)` gossip.
- Not consensus-visible. No wipe needed.

**B. k distinct observers.** Rejected at the security gate. Measured: with free keys it loses exactly as many objects as today, and with fewer than k identities it loses as many as the control. Its strength is the price of k keys, which is zero.

**C. Observers with proven identity or stake.** This needs `distinctHumans`, which is unwired. It makes security only as strong as the identity layer, and it pushes readers toward attestation, which is P1 friction for IoT readers. It also implies network-wide testimony, meaning gossip. It is not needed, because only the owner acts on liveness. Rejected as the primary mechanism.

**D. Weight by observer diversity.** "Diversity" is the same unsolved failure-domain inference, and Mallory controls what the diversity metric sees. Rejected.

**Handoff, on top of A:**

- **H1 (assigned-only):** count toward handoff only providers in the owner's own `targetProviders`.
- **H2 (release margin):** a new `RELEASE_AT`, proposed at 5 proven assigned failure domains, separate from `MIN_REPLICAS`. This decides when to delete the publisher copy. "Safe to close" can stay at 2.
  - Cost: the publisher's disk holds staging longer. That is a small P1 cost on phones. Lucian should confirm it.
  - The residual risk is Mallory winning ≥ 5 of 10 selection slots. That is a Sybil-selection question, bounded by one-human-one-account on mainnet.

### Recommendation

**Adopt A + H1 + H2.** Security passes the gate, and the measured loss under attack drops to the control level. It adds no party and removes a global topic.

What would change my mind: a need for strangers, not just owners, to judge custody. Nothing in the code needs that today. If it arose, it would need identity-weighted testimony (option C).

---

## Q8: how far block timestamps can be trusted

### The problem in plain language

- **Grace for a stranger's provider.** Bob's node discovers Mallory's provider through `GET /providers`. `foldProviderBlocks` sets `registeredAt` to the timestamp of her **newest** register, and `timestamp` is whatever Mallory typed.
  - If she dates it a year ahead, Bob treats her never-observed provider as live for **one year and 12 hours** (measured: `measuredGraceMs(365 d)`).
  - If she re-registers, every stranger (and Bob after a restart) grants a fresh 12 h grace. Only chains Bob holds are protected, by `ProviderLedger.durable`.
- **Discovery eclipse.** The relay ranks its bounded page (20 slots) by newest timestamp. **Twenty future-dated registrations take 20 of 20 slots**, so every client asking that relay sees only Mallory's providers. A 5-minute future bound does not fix this: re-registering "now" still ranks first (measured).
- **File-index hijack. This is the most serious finding, it is security, and it should be escalated.** `verifiedWithdrawals` folds newest-per-CID *across signers*, and it checks the tombstone against the tombstone's *own* `uploaderPub`. So:
  - Mallory signs `file-remove:<Alice's CID>:<Mallory>:<ts>` with her own key.
  - Every holder's `sweepWithdrawnContent` deletes Alice's file.
  - Dated 10 years ahead, the tombstone never retires. Alice's later re-announcement can never outrank it.
  - Proven with real keys in the test.
  - The relay's `archiveFileRecord` has the same cross-signer newest-wins behaviour.

### Inventory: every rule that reads a timestamp

| Rule (file → symbol) | What a lying timestamp gains | Bound today |
|---|---|---|
| Block admission (`engine-ledger` `addBlock`, `verifyBlock`, relay `archiveEngineBlock`) | Everything below | **None.** No future check, no parent check. |
| Challenge window (`getBlockStatus`) | Nothing. It uses local `appliedAt`, which is first-sight. | Compliant |
| Settlement (`ProviderLedger.validate` storage-settle) | `periodIndex` is only checked to exceed the last one; it is **not bound to the timestamp**. The provider can settle as often as it likes, or skip periods, and burn is per settle, not per elapsed period (Stream A). `settlementDue` uses the local clock. | None |
| `ProviderLedger.applyRegister` → `durable.firstRegisteredAt` | Future-dating gives unbounded grace to anyone holding the chain | None |
| `foldProviderBlocks` → `registeredAt` (newest register) | Unbounded grace, and a fresh grace on re-register | None |
| `selectDiscoveryBlocks`: ranking, and deregister retention | Eclipse of the page. A future deregister is served forever. | None |
| NFTs (`nftCustody`, `applyNft*`) | Nothing. Custody is by chain index. The explorer sort is display only. | n/a |
| File index (`verifiedWithdrawals`, `foldFileRecords`, `selectFileRecords`, `fetchFileRecords`, relay `archiveFileRecord`, `tombstoneExpired`) | Cross-signer hijack and a permanent tombstone | None |
| Username resolution (`resolveAccountFromRelays`: newest `createdAt` across *different* accounts) | Any one relay serving a self-signed record with a larger `createdAt` redirects "alice". Verified from code; needs a black-hat confirmation. | None |
| `StorageReceipt.timestamp` → score-list prune | A future timestamp is never pruned, so a list keyed by the outsider grows | None |
| `ReadReceipt.ts` → `ReceiptLedger.lastSeen` → `sweep` | Never swept. In any case, `sweep` has no production caller. | None |
| Presence beacon (`PresenceStore.record`) | — | **60 s future bound.** This is the only one in the codebase. |
| Lockout notice (libp2p-network) | Passes when future-dated: `now − ts < 5 min` is checked on one side only | Half |
| Relay announcements | Nothing. They use local `lastSeen`. | Compliant |
| Cache, delete and replace requests | No freshness or replay check. An old delete for a CID can be replayed after identical bytes are re-uploaded. The ownership check is skipped when the holder has no metadata. | None |
| Epoch seed (`consensus/seed.ts`) | Epochs are height-based. `advanceEpoch` has **no production caller**, so there is no clock to anchor to. | n/a |

### Clock drift

- **MEASURED (one host, 2026-09-26):** this workstation was +9 to +11 ms ahead of `time.windows.com` and `pool.ntp.org`. That is one host, not a population.
- **ASSUMED mixture:**
  - 97 % within ±0.1 s
  - 2 % a few minutes off
  - 0.8 % hours off
  - 0.2 % a broken real-time clock (RTC)
- The broken-RTC case matters for P1. Single-board computers without a battery RTC boot with a stale clock until NTP answers.
- Under the proposed 5-minute bound, about **1 %** of honest authors would be *deferred* (not rejected). At presence's 60 s it would be about **3 %**.
- **To measure this for real:**
  - Relays log `receivedAt − block.timestamp` per arriving block, with the device class.
  - Clients log `Date.now() − relay HTTP Date`.
  - Collect a histogram over a week.

### Options

**(a′) T1 + T2: monotone per chain, plus a future bound at first sight.**

- T1 is `ts ≥ parent.ts` in `addBlock`. It is deterministic, because the parent is held.
- T2 is at admission: gossip receipt, relay ingest and backfill. A block with `ts > localNow + 5 min` is **deferred**: not stored, not invalid, never equivocation.
- **Replay-safe because it is one-sided.** `now` only grows, so a block admitted once is admissible at every replay. A "not older than" bound would reject valid history at reload (asserted in the test).
- Future-dating then locks the author's *own* chain in the future. Every later block must be ≥ that timestamp, and honest nodes defer all of them. The gain is bounded by the skew.
- Honest authors never break T1 if `createBlock` uses `max(Date.now(), head.timestamp)`.
- **Security:** passes. **Performance:** O(1). **Decentralisation:** no party.
- **P1:** a device that is ahead has its blocks delayed; a device that is behind sees others late. The mitigation is a warning ("your clock is N min off") computed from the *median* of relay Date headers and peer block timestamps. That is a hint, never a required party.
- Consensus-visible → wipe.

**(b) Never trust a timestamp for value or grace.** It is necessary but not sufficient on its own. Settlement periods need *some* time, and index-only periods would let a chain mint per block.

**(c) Relay-witnessed time.** Rejected. It makes relays a required party (P3), and relays are untrusted by design.

**(d) VRF epoch or seed anchoring.** Rejected for now. No production epoch clock exists, and epochs are height-based. Reopen when V5 wires `advanceEpoch`.

### Recommendation: one rule, "(a′) + (b)"

1. **T1 (consensus):** `block.timestamp ≥ parent.timestamp`. The author uses `max(now, head.ts)`.
2. **T2 (admission, never inside `validate()`):** defer if `ts > localNow + MAX_FUTURE_SKEW_MS`, with the skew at 5 min. This applies to blocks and to every signed off-chain record (file records, receipts, lockouts), everywhere a message is first seen.
3. **T3 (usage):** a timestamp may order only **one signer's own** records, and may bound a period only through the settlement binding below. It must never rank or grant anything *across* signers.
   - Withdrawals are honoured only when signed by the uploader in the holder's own cached metadata (`ownerBoundWithdrawals`, tested). Without such a record, keep the bytes.
   - Username resolution by `createdAt` must go, in favour of attestation or first-attested order.
4. **T4 (grace):** a stranger's grace starts at `min(claimedTs, observer's first-seen)` (tested: always exactly one lease). Discovery pages are ranked by an **asker-salted hash**, not by timestamp. Measured: the attacker's share falls from 100 % to roughly its population share (9 % of the page for 20 of 220 providers).

With Q3's option A in place, grace only makes a provider *selectable*, never *counted*, so what remains of Q8 costs placement efficiency, not durability.

What would change my mind:

- Measured drift showing more than about 5 % of honest devices beyond 5 min ahead. That would widen the skew or strengthen the clock-warning UX.
- A live epoch clock (V5), which would reopen option (d).

---

## Interfaces (for the conflict check)

**Timestamps**

- Fields that **may** rely on `block.timestamp`, and only under T1 + T2:
  - `storage-settle` `periodIndex`, with `validate()` requiring `periodIndex === periodIndexAt(block.timestamp, settlementPeriodMs(STORAGE_EPOCH_MS))`. Streams A and B may relax this to `≤`, but must not unbind it.
  - Ordering of one signer's own records: file records per owner, presence per provider.
  - Tombstone and retention clocks (bounded above by T2).
  - Display.
- Fields that **must not** rely on it:
  - Lease, liveness and grace (use `min(claimed, firstSeen)`)
  - Cross-signer newest-wins
  - Discovery ranking
  - Challenge window (already local)
  - `ReadReceipt.ts` for credit
- Bound: `MAX_FUTURE_SKEW_MS` = 5 min, applied at admission, never in `validate()`. Elapsed periods (`periodIndex − lastSettledPeriod`) are then bounded by real time plus the skew. Stream A can charge burn per elapsed period on that basis.

**`validate()` / `addBlock`**

- Adds T1 (all blocks).
- Adds the settle `periodIndex`↔`timestamp` binding.
- Both are consensus-visible → **wipe**.

**Network**

- The gossip handler, relay `archiveEngineBlock`, `archiveFileRecord` and backfill defer future-dated records. This is a relay change, and `relay/` is untyped and untested.
- `StorageReceipt` stops being evidence. It becomes a nomination to the CID owner, preferably point-to-point, which lets the global `storage/receipts` topic be retired.
- `CustodyLiveness.record`, `CustodySignals.recordSuccess`, `failureCorrelation.record` and `confirmedProviders.add` may only be called from the owner's own probe, read or `proveCustody`.

**New constant:** `RELEASE_AT` (proposed 5 proven *assigned* domains) for deleting the publisher copy. `MIN_REPLICAS` stays the "safe to close" signal.

**`StoragePayload`:** no new fields.

**Identity:** none assumed. Option A does not need `distinctHumans`.

**Assumptions about other streams**

- **Streams A and B:** settlement periods come from the timestamp exactly as above. The mint prices only on `ReadReceipt`, never on `StorageReceipt`.
- **Stream D:** presence stays routing only. It must never call `liveness.record`, add to confirmed holders or feed score. If presence leaves `storage/receipts`, this recommendation's point-to-point receipts leave the topic empty.
- **Presence's 60 s skew:** Stream D may align it to `MAX_FUTURE_SKEW_MS` or keep it tighter. Either is compatible.

**Escalate separately (security, outside the brief's framing):**

- File-withdrawal hijack (`verifiedWithdrawals` / relay `archiveFileRecord`)
- Username `createdAt` resolution
- Delete-request replay
- `ReceiptLedger.sweep`, `CustodyLiveness.sweep` and `PresenceStore.sweep` have no production callers (P3)
