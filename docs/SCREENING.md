# Screening and stress-testing

What to check every change against, and what to deliberately attack.

Every entry here comes from a bug this project actually shipped. Nothing is
included because it is good general advice; if it is listed, it cost us
something. New entries should meet the same bar — add one when a defect
escapes, not when one is imagined.

---

## The order of screening: security → performance → decentralisation

Set by Lucian, 2026-09-21. Every idea, change and piece of research is judged
against all three, **in this order**, and the order is what makes it a decision
procedure rather than three opinions:

1. **Security first.** A faster or more decentralised design that weakens the
   security model is not a trade to be weighed — it is rejected, and the
   alternative is found. "Secure improvements" is the standing instruction.
2. **Performance second.** Among designs that are equally safe, prefer the one
   that costs less per node. The scale invariant lives here.
3. **Decentralisation third** — *not because it matters least*, but because it
   is the constraint most often reached for as an excuse to compromise the
   first two. A design that is more decentralised AND less safe loses at step
   1. Where safety and cost are equal, take the one with no required party.

Where the three conflict, say so out loud in the commit or the doc rather than
resolving it silently. A conflict is information about the design.

---

## Screen for these (static review)

### 1. Unbounded state — and who controls the growth

The question is never "does this grow?" but **"who decides how fast, and does
it ever shrink?"** State whose size is chosen by an outsider is a security
finding, not a performance one.

- Every `Map`/`Set`/array that outlives a request: what is the key, who
  supplies it, and what removes an entry?
- **Rate limiters are the trap.** Their bookkeeping is state an attacker grows
  by definition, because it is keyed by something the attacker picks. Found
  twice: `BackfillLimiter` kept every key nothing ever answered, and the
  relay's three per-IP maps were never pruned at all — with IPv6, a single /64
  gives 2^64 keys.
- **A per-key ALLOWANCE is the same shape as per-key state.** A free
  allowance granted *per stranger* is a subsidy keyed by something the attacker
  chooses, so spreading requests across peers makes it unlimited. Measured in
  `sim/reciprocity.ts`: the per-stranger floor erases the difference between a
  contributor and a free-rider entirely. A floor must be a budget the SERVER
  has, shared among strangers.
- Bounded at an instant ≠ bounded over time. `O(own + followed)` describes a
  moment; a map that only ever grows satisfies it at every instant and still
  exhausts the box. See ARCHITECTURE.md → *The invariant has two dimensions*.

### 1b. Self-asserted identifiers used as security controls

`deviceId` is `crypto.randomUUID()` stored in localStorage, and it was deciding
whether two replicas sat on different machines — a question the holder answers
about itself, for free. Ask of any identifier that gates something: **who
assigns it, and what does a lie cost?** The replacement is the rule reciprocity
arrived at independently — *observation replaces testimony*: judge independence
on observed co-failure, which cannot be asserted into existence
(`engine/content/failure-domain.ts`).

### 1c. Fan-out that grows with every peer ever seen

`SmokeStore.peerFallbacks` is a `Set` with an `add` and no remover, seeded from
every peer that ever connected — and `retrieve()` races `Promise.any` across
**all** of it. Three defects in one field: unbounded state keyed by an outsider,
a per-read fan-out that grows for the life of the process, and an amplification
vector where one cheap read causes work at every peer. Found 2026-09-22 while
confirming that reader-caches scale popular content for free — they do, and this
is the path that finds them, so it must be **bounded rather than removed**.
**Fixed:** `smoke-store.ts` caps the set at `MAX_PEER_FALLBACKS` (256, evicting
the oldest) and a read fans out to at most `MAX_PARALLEL_FETCH` (8) peers — and
the fetch is now mesh-first (`a4d87fb`), so providers are asked only on a miss.

### 1d. Independence assumed from topology that was never measured

Measured 2026-09-22, TCP connect time: relay-1 to itself **0.16 ms**, relay-1 to
relay-2 across the private network **~1.1 ms**, laptop to either **~17 ms**.
Same-host VM-to-VM sits near loopback, so at 1.1 ms the two relays are probably
different physical hosts — and they are unambiguously the same rack, datacentre,
power feed, network and hosting provider.

That matters past storage. The identity design leans on **k-of-n attesters**
(2-of-2 when this was measured) and
a **Shamir 2-of-n** recovery share held across relays, and both are described as
removing a single point of failure. Against an attacker who compromises,
subpoenas or simply outlasts *cloudify.ro*, they do not: two shares in one
datacentre is one share. The design is sound; the **deployment** does not yet
instantiate it, and nothing in the code says so.

The general rule: **independence is a measurement, not an assumption baked into
a deployment diagram.** Any k-of-n claim should name what it is independent
*of*.

**Attempted fix, 2026-09-22: the laptop as a third node.** Measured what it can
actually do. At the time all three relays agreed (generation 19 — observed on
the cloud relays since deleted, 2026-09-23), so the laptop's relay
federates fine — libp2p dials *outbound* and the gossip meshes merge. But
inbound is blocked: from relay-1, `http://<laptop>:9090` and `:9092` both
return `000`, connection refused. So:

| Role | Works? | Why |
|---|---|---|
| Third gossip participant / archive | **yes** | outbound dial, mesh merges |
| Third calibration prober | **yes** | probing is outbound fetches |
| Storage provider | **yes** | smoke/WebRTC traverses NAT via STUN |
| Third attester for clients ON the laptop | **yes** | localhost, and this is why dev logs 3 attestations |
| **Third attester for anyone else** | **no** | clients cannot reach it |

So the laptop closes the prober half (`MIN_DISTINCT_PROBERS`) and adds a genuine
third failure domain for its own client. It does **not** close the k-of-n
independence gap for other users, because an attester nobody can reach is not an
attester. That needs either inbound port-forwarding on Lucian's router, or a
third relay on a **different hosting provider** — the latter being billable and
therefore Lucian's call. **Still open for the attester half.**

### 1e. The reviewer writes the same defect while documenting it

Self-review of 2026-09-22 found **four** instances of items 1 and 9 in code
added that same day, by the same author, alongside the text warning about them:

- `CalibrationRun.samples` grew forever — every spot check pushed one and
  nothing removed any. Measured: 100k samples cost 17.9 ms per `analyze()`, and
  `analyze()` runs per holder per target computation. Now capped per rung.
- `inferDomains` ran a quadratic sweep **per CID per repair cycle**. Measured
  41 ms a call at 240 holders with failure history; a thousand tracked CIDs
  would have spent 41 seconds per cycle. Now capped and cached node-wide.
- `providerDomain`/`holderCapacity` did `getStorageProviders().find()` — a
  linear scan past an existing `Map` — once per holder inside a loop over every
  tracked CID.
- `calibrations`/`calibratedAt` were keyed by provider public key with no
  remover, and anyone may register as a provider.

The general lesson is not "be careful". It is that **new state and new loops
need the checklist run against them explicitly, by someone reading the diff for
that purpose** — knowing the rule does not apply it. A useful trigger: any new
`Map`/`Set`/array field, and any call inside a loop over tracked content.

One more, worth its own line: **the first fix was insufficient and the test
written for it flattered the fix.** Skipping holders with no failure history
made a *healthy* fleet cheap, and the test used a healthy fleet — so it passed
while the realistic case (every holder has some failures) stayed quadratic. Ask
what workload the test is using, and whether it is the easy one.

### 2. Silent returns

A `return` with no log is indistinguishable from "the message never arrived",
and telling those two apart has cost this project multiple days.
**Every rejection says why.** Found in `repairOnReadFailure` (three silent
exits) and `issueRewardsIfEligible` (whose comment said "log and continue"
while logging nothing, ~100 times an epoch).

### 3. A signer and a verifier in different files

Every storage gossip message was unverifiable for weeks because one side signed
a JWK and the other read an engine hex id. Payloads must be **rebuilt from the
record** by the verifier, never trusted from the message. If two places must
agree about bytes, they live in one module.

### 4. Assertions that cannot fail

The most dangerous test is a green one that never could have been red.

- A **truncated identifier that still parses** — a CID scraped from a log line
  that prints `slice(0, 20)` matched nothing, for weeks, across two test rows.
- `includes('')` **matches every row** — an empty prefix made a discovery test
  pass against someone else's data.
- A substring **satisfied by the wrong column** — "the rate is 0" is true of
  "5.0 GB".
- The UI **elides identifiers** (`bafkrei…tail`, pubs to 7 chars), so a
  negative assertion written against the full value passes for that reason.

Before trusting an assertion, ask what value would make it fail.

### 5. The unmeasured rendered as fact

`0` and "we did not measure" are different claims. A balance for an account
whose chain we do not hold, a network file count before any archive answered,
an uptime for a provider whose chain we lack — all must read `—`. Aggregates
carry their sample size.

### 6. Counts that mix "live" with "ever"

Custody, replicas, holders, providers: a count that includes lapsed members is
a guess, and the first honest failure takes it below the threshold the guess
claimed. The content library showed `confirmedProviders.size` — holders
*confirmed ever* — as if they were replicas.

### 7. Fire-and-forget messages

One gossip message is never enough. Deletes, registrations, file announcements
and backfill requests have each failed this way. The shape that works:
**publish, then ASK whether it landed, then publish again** — bounded.
Publishing to a topic nobody has subscribed to is the silent version.

### 8. Fixed units against a configurable clock

`LAST REWARD -59066340h ago`, `lease lapsed 0h ago (max 0h)`. If a duration is
derived from a profile, so is its unit.

### 9. Reintroducing `O(N)`

Global topics, whole-chain pulls, sync-on-rejoin, unbounded list endpoints,
"everyone should hold this so nobody depends on anyone". Four `O(N)` paths have
been removed; each was re-proposed later as a convenience. The invariant binds
what a node must **answer**, not only what it holds.

### 10. Implicitly inherited configuration

`pm2 delete` + `pm2 start` over ssh dropped `PEER_RELAYS` and silently
de-federated both relays: healthy-looking, 200s, and no peer contact. Config
that arrives from the environment needs an explicit check that it arrived.

### 11. Self-reported numbers that meter a payout

Ask of every payout term: **who computes this, and what does a lie buy them?**

**History (2026-09-21 → 09-22).** The old storage reward was
`BASE_RATE × min(storedGB, capacityAtStart) × uptime`, and both volume terms
came from the provider: `storedBytes` rode in its own heartbeat,
`capacityAtStart` was whatever it declared, and `validate` checked the claim
against `rewardTerms`, computed from the same self-report — the verification
was circular. The on-chain evidence ceiling bounded UPTIME, which is cheap to
produce honestly, and nothing about volume. Found by the first black-hat pass
and kept as an adversarial control in `provider-ledger.test.ts`. The reward,
`rewardTerms` and the heartbeat are all deleted now (DECISIONS.md, 2026-09-22;
remnants 2026-09-23).

**What replaced it, as shipped.** Service is metered on reader-signed
cumulative receipts (`engine/content/read-receipts.ts`), so the payee never
reports its own served volume: self-attestation is refused and
`MIN_DISTINCT_READERS` (3) asks for three reader keys — **not** a security
bound, since readers need not be accounts and three fresh keys pass.
Settlement is wired end to end — `storage-manager` decides when a period is due
(`settlementDue`) and `EngineLedger.createStorageSettle` writes a
`storage-settle` block whose amount `ProviderLedger.validate` re-derives from
the receipts it carries — which bounds the payee's arithmetic, not the receipts
(S9 below). The lease is
no longer a payment input at all: it is observed service
(`custody-sampling.ts` → `CustodyLiveness`). The flat per-pair cap (8 GB, then
128 MB, then 1 GB) is gone — `NO_FLAT_PER_PAIR_CAP` — and what bounds credit is
the credit window (`read-credit.ts`, prices self-dealing out) plus sampled
custody on held bytes. The free tier is `FREE_TIER_BYTES` = 1 GB.

The 2026-09-22 re-screen MUTED wash-reading on the grounds that a year of it
earns less than the free allowance, "pinned by tests" in
`sim/token-economy.test.ts`. **Both of that argument's conditions have moved,
so treat the mute as unverified until re-measured:** the per-pair cap it relied
on no longer exists (the test still pins the historical 128 MB literal), and
"the distinct-reader floor must count HUMANS" is **not true in the running
path** — `SubAccountRegistry.distinctHumans` (`engine/core/sub-accounts.ts`)
has no production caller, and `rootOf` in `storage-settlement.ts` defaults to
the identity, so the floor counts keys.

**Open (2026-09-23, S9 added 2026-09-26), each a self-report or a one-sided check:**

- **S2 — the burn is taken as given.** A settle block's `storedBytes` is what
  the provider says it stores; `validate` cannot obtain the off-chain publish
  record that `validateSettlement` would check it against. Under-report and
  the burn shrinks. Marked ⚠ OPEN in `core/block.ts`; `provider-ledger.ts`
  says "⚠ Taken as given".
- **S4 — the credit window is applied reader-side only**, when the reader signs
  a receipt; validation does not re-apply it. `selectChallenges` is unwired, and
  so is `distinctHumans` (above).
- **S5 — presence beacons ride the global storage/receipts topic**, which is an
  `O(N)` shape for a message every provider sends.
- **S9 — the settle validator bounds nothing** (2026-09-26, measured in
  `sim/mint-integrity.ts`). Readers need not be accounts, receipt counters are
  unbounded, `periodIndex` is not tied to time and registration is not
  required: 20 forged settles at one timestamp minted 12.6M UNIT with no byte
  moved. R0 fixes proposed — PROPOSALS.md Part 1, D1.

These are design decisions, not bugs to fix quietly — HANDOFF.md → *awaiting
Lucian's decision*.

### 12. Numbers without provenance

The procedure PRINCIPLES.md → 5 requires. Every estimate, calculation and
projection must:

- **State the hypothesis first, and what result would DISPROVE it.** An
  analysis that cannot fail is the same defect as a test that cannot fail
  (§4 above), and it hides just as well.
- **Label every input MEASURED, ASSUMED or DERIVED**, and say where a measured
  one came from. `sim/projection.ts` does this properly: it takes the canonical
  byte counts of real signed objects, and says so.
- **Never present a projection as a measurement.** "Measured baseline" and "10B
  projection" are different kinds of knowledge, and the second is only ever as
  good as its assumptions.
- **Show the sensitivity.** If the conclusion flips when an assumption moves by
  2×, the conclusion is about the assumption, not about the system.
- **Be reproducible.** A number that lives only in a chat message is an opinion;
  the same number as a runnable module is evidence. It goes in
  `src/engine/sim/`, where it re-runs with the suite and its inputs are visible.
- **Re-measure when the system changes.** A stale constant is an assumption
  wearing a measurement's clothes.

A projection presented as a measurement is the analysis-side version of
rendering the unmeasured as fact — and is committed just as easily:
`storage-accounting.test.ts` hardcoded a block size and called it measured, in
the very file written to expose that failure.

### 13. Trusting a claim as proof

A receipt says a provider *cached* something. Deleting the last local copy on
that basis trusts a message. Ask the holder to produce the bytes.

### 14. A claim no code checks — four of them in one day (2026-09-23)

A self-review of the heartbeat deletion found four shipped defects of one
family: each was a statement — a signature, a clock, a guard, a table — that
something else relied on and nothing verified.

- **A signature nobody verified (S1).** Gossip receipts — "provider X holds CID
  Y" — were used without checking the signature, so any peer could forge one,
  complete the publish handoff and make the uploader release its own copy.
  Two more defects rode with it: the cache path signed one `Date.now()` and
  stamped a different one into `timestamp` (so an honest receipt could never
  have verified), and the `actualStoredBytes` update verified against the
  provider's key instead of the requester's, silently refusing every update.
  It shipped because the happy path works without verification — the receipts
  were honest in every test. **Fixed:** `verifyReceipt` + `receiptSigningPayload`
  in `storage-signing.ts` (signer and verifier in one module, §3), and only a
  self-receipt may update a provider's bytes. **Still open:** *whose* testimony
  counts — any validly-signed third-party receipt from any fresh key still marks
  a provider live.
- **Two definitions of one clock.** `leaseExpiresAt` and `reclaimLapsedLeases`
  read `lastHeartbeat` after the heartbeat was deleted. The field was always 0,
  so both measured the lease from registration and disagreed with `isLive`,
  which read observed service. It shipped because deleting a writer does not
  break its readers — they get a default. **Fixed:** one clock,
  `ProviderLedger.leaseClock` over `CustodyLiveness.lastEvidenceAt`.
  `FAILURES_BEFORE_EVICTION` had the same shape (two definitions) and is now
  defined once.
- **A doc claim nobody checked.** CLAUDE.md said `STORAGE_TIMING` was
  structurally dev-only; `vite.config.ts` honoured it in any build, so
  `STORAGE_TIMING=fast npm run build` shipped a 6-minute lease. The sibling
  entries (TEST_FACE, the dev relay proxy) were guarded and *verified by
  grepping `dist/`*; this one was asserted by analogy. **Fixed:** the same
  `command === 'serve'` guard.
- **A header and its cells counted differently.** The provider table had five
  headers and six cells, so every column after the fourth sat under the wrong
  label — every unit test passed, because each half was individually right.
  **Fixed:** a "Status" header.

**Screen for:** every signature you *consume* — find the verify call, or it is
a claim. When you delete a field, `git grep` its readers, not only its writers.
Every "structurally prevented" sentence in a doc needs the command that proves
it written next to it. And any table built in two places (header, row) is two
definitions of one shape — count them.

### 15. Authority taken from whoever spoke (2026-09-26 / 2026-10-17)

Found by the Q1–Q8 research and by auditing the docs against the code
(PROPOSALS.md → Part 1; ARCHITECTURE.md §13 S12–S14, S16).

- **A valid signature taken as authority.** Replace and delete requests checked
  that `ownerPub` signed them — and `ownerPub` was self-asserted, so any keypair
  could erase any file network-wide. Fixed 2026-09-26 (`provableOwnerOf`, fail
  closed); delete's *bookkeeping* (stop tracking, forget signals, re-broadcast
  the beacon) still ran on a stranger's request until 2026-10-17. A signature
  says who spoke, not that they may.
- **Security configuration from unsigned gossip.** A `relays` announcement
  could overwrite a real relay's `signingPub` and `faceVerifyUrl`, sending the
  raw face descriptor to the announcer. Fixed: keys and URLs only from the
  relay's own `/relay-info`. Residual: a relay announcing its *own* address is
  still an attester candidate (D0).
- **Timestamps ordering records across signers.** File withdrawals were folded
  newest-wins per CID, so anyone's future-dated tombstone deleted another
  person's file on every holder. Fixed in the fold, holder sweep and relay
  archive on 2026-09-26 — while `selectFileRecords` / `countLiveFiles`, which
  serve `/files`, still folded per CID until 2026-10-17. **A partial fix was
  described as complete.** Order only one signer's records by that signer's
  clock.
- **Tested `sweep()`s with no production caller.** Four stores had a remover
  that passed its tests and was never called, so they grew for as long as a tab
  stayed open. Wired 2026-09-26. A remover counts only if something calls it.
- **An env var honoured in a build — again.** `REQUIRED_ATTESTERS` and
  `LOCAL_ONLY` lowered a built bundle's attester quorum to 1: the
  `STORAGE_TIMING` shape (§14) in a sibling the fix did not sweep. Fixed
  2026-10-17 (`requiredAttesters()`, floor 2 outside `serve`).
- **A grep-for-absence that cannot fail.** CLAUDE.md said to verify the dev
  relay proxy by grepping `dist/` for `dev-attester`; the define is
  `__DEV_RELAY_BASES__` and that string occurs nowhere in the tree, so the
  check passed whatever the build contained (§4).

**Screen for:** every handler that acts on a signed message — what proves the
signer may ask *this*? Every field learned from gossip — would you accept it
from an attacker? Every comparison of timestamps — are both from one signer?
Every `sweep()` — `git grep` its caller. When fixing one env var, fix its
siblings. And every grep-for-absence: first show it finds the string when the
thing is present.

---

## Stress-test for these

Ordered by what would hurt most, not by ease.

0. **Attack it deliberately.** `.claude/skills/black-hat-review/SKILL.md` —
   pick a target worth attacking, write the attacker's goal in one sentence,
   and BUILD the attack rather than arguing about it. Dev mode is the window:
   data is disposable and there is no real money yet.
1. **Sustained write load over time** — **BUILT 2026-09-22**,
   `sim/sustained-load.ts`. Drives the shipping structures through a simulated
   month (360,000 operations, 200 peers plus 5 new an hour) and asserts that
   late growth — after everything has been seen — stays within fluctuation
   rather than tracking work done. The harness proves it can fail: a planted
   leaking map is detected.

   It found three real defects on its first runs, all of which had survived
   hand review: `ReceiptLedger` kept every pair that owed anything, so a
   provider serving thousands of readers never released one and settlement
   could not drain it; `FailureCorrelation` pruned only the holder being
   recorded, so departed peers kept their buckets forever; and its retention
   constant read as "168 hours" while a bucket is four hours, making the real
   window 28 days instead of 7 (item 8 below, again).
2. **Scan traffic from many distinct source addresses.** An IPv6 /64 against
   every keyed endpoint: `/resolve`, `/files`, `/pending-sends`, `/head-proof`,
   `/face-verify/*`. Watch relay RSS, not just response codes.
3. **Relay outage and rejoin.** Covered by `scripts/backfill-smoke.mts`. Assert
   the heal, never the ask — the ask passed while nothing was listening.
4. **Churn above the repair rate.** Judge the replica STOCK, never the
   churn/repair ratio: a collapsed network loses little per tick, so the ratio
   reads healthy at the bottom of a death spiral.
5. **Clock-profile mismatch between nodes.** `STORAGE_TIMING` is a consensus
   input: a node on a different profile rejects correctly-signed blocks
   mid-chain and strands everything after them.
6. **Two writers on one account chain.** A fork is not flaky, it is a
   permanently frozen account.
7. **Forged and inflated records at every archive endpoint.** Partly covered by
   `g1-resolve-smoke.mts` (inflated size, wrong-CID signature, higher
   `_version` forgery). Extend it whenever an endpoint is added.
8. **A long soak with no traffic.** Timers, not requests: re-announce loops,
   settlement checks, spot checks and sweeps all run on their own and each is a
   chance to leak or to log a hundred times an epoch.

---

## Using this

**When the self-review is due** (PRINCIPLES.md → 4 says it is required; this is
when). Any one of these is a trigger:

- a batch of meaningful changes has landed — roughly, enough that you would
  write a handoff note about it;
- a subsystem's behaviour changed in a way another node can observe;
- a shortcut was taken that needs an entry on CLAUDE.md's *Remove before
  production* list; or
- a new phase of work is about to start.

Re-read the work against the principles rather than against the tests: the
question is not "does it pass?" but "does this still build the thing the
principles describe?". Write the result where the decision lives — current
design in ARCHITECTURE.md or the relevant section of CLAUDE.md, the dated trail
in HISTORY.md, options awaiting a decision in PROPOSALS.md — and raise anything
that fails the filter with Lucian instead of fixing it silently.

- A finding that fails **security** stops the change. One that fails
  performance or decentralisation gets written down and weighed.
- When something escapes anyway, add it here with what it cost. That is the
  only entry criterion.
