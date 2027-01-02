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
- **A cap needs an eviction rule the attacker cannot win.** Pending read
  receipts were unbounded, then selected first-256-by-insertion and cleared
  wholesale after one settlement — so 256 throwaway keys pushed out every
  honest receipt and starved settlement (2026-10-17). Admission and eviction
  must rank by something costly to fake (there: unsettled
  credit, zero credit displaces nothing); otherwise evict oldest
  *of the flooder's own* (`p2p/known-relays.ts`: gossip candidates never
  displace a confirmed relay).
- **An exemption is an allowance.** The relay's rate limiter exempted
  `'unknown'` and every RFC 1918 address, so a relay on a LAN never limited
  its LAN — attestation cap included (S21). Exempt loopback only
  (`relay/rate-limit.ts` → `isLoopbackIp`); an unidentifiable client is one
  shared, limited bucket.
- The 2026-10-17 sweep found the same shape nine more times, each keyed by a
  value an outsider writes: gossip score windows and per-CID holder addresses,
  the known-relay table, per-peer rate buckets, `peerAddrCache`, recovery and
  enrolment challenge sessions (issuance was unmetered — one IP could hold the
  store full), orphan engine blocks, co-failure history. Knowing §1 did not
  find them; grepping every `new Map`/`new Set` field did.

### 1b. Self-asserted identifiers used as security controls

`deviceId` is `crypto.randomUUID()` stored in localStorage, and it was deciding
whether two replicas sat on different machines — a question the holder answers
about itself, for free. Ask of any identifier that gates something: **who
assigns it, and what does a lie cost?** The replacement is the rule reciprocity
arrived at independently — *observation replaces testimony*: judge independence
on observed co-failure, which cannot be asserted into existence
(`engine/content/failure-domain.ts`).

"It may only merge, so it is harmless" was wrong too (2026-12-26, S66): merging
is transitive and the id is public, so copying strangers' ids merged THEM. Ask
what a lie does to others, not only to its teller.

Same family, 2026-10-17: the relay's smoke hub let any client register any
address, taking another peer's messages (first live holder wins since then, and
since 2026-12-19 a register must be signed by the address's own key over the
socket's nonce; the hub itself went 2027-01-02), and the handler of replace requests (gone since 2027-01-02) read a provider
with **no** `deviceId` as "this device" and could publish a custody
self-receipt it had no right to. An absent identifier must fail closed —
`servesFromThisDevice` (`network/storage/ownership.ts`).

Again 2026-12-20 (attacking D10): a provider's presence beacon is signed, but
the smoke address inside it is the signer's say-so, and since D10 a reader
credits whoever claims the serving address. An impostor provider claiming an
honest one's address diverts nothing to itself (the receipt goes to the honest
peer, which refuses it) but costs the honest provider its credit, for the price
of one registration (ARCHITECTURE §13 S35, an expected-fail test). A signature
proves who wrote a field, not that the field is true of the signer.

### 1c. Fan-out that grows with every peer ever seen

`SmokeStore.peerFallbacks` is a `Set` with an `add` and no remover, seeded from
every peer that ever connected — and `retrieve()` races `Promise.any` across
**all** of it. Three defects in one field: unbounded state keyed by an outsider,
a per-read fan-out that grows for the life of the process, and an amplification
vector where one cheap read causes work at every peer. Found 2026-09-22 while
confirming that reader-caches scale popular content for free — they do, and this
is the path that finds them, so it must be **bounded rather than removed**.
**Fixed:** `network/smoke/peer-fetch.ts` (`PeerFallbacks`) caps the set at
`MAX_PEER_FALLBACKS` (256, least recently useful evicted) and a read fans out
to at most `MAX_PARALLEL_FETCH` (8) peers (since S64, 2026-12-25, they are
asked and one downloads) — and the fetch is mesh-first
(`a4d87fb`), so providers are asked only on a miss. Since 2026-10-17 an
address from a gossip receipt becomes a fallback only when it is the address
already held for a known provider (`storage/gossip-observations.ts`); the
field is unsigned and used to be believed from anyone.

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

**Attempted fix, 2026-09-22: the laptop as a third node.** Its relay federates
(libp2p dials *outbound*), probes (closing the prober half,
`MIN_DISTINCT_PROBERS`), provides storage and attests for clients on
the laptop itself (why dev logs 3 attestations) — but inbound is blocked
(`http://<laptop>:9090` and `:9092` refused from relay-1), so it is no attester
for anyone else: an attester nobody can reach is not an attester. That needs
inbound port-forwarding on Lucian's router, or a third relay on a **different
hosting provider** (billable, so Lucian's call). **Still open for the attester
half**: the two boxes rebuilt on 2026-12-26 share cloudify's single zone
(`nova`), so the attester quorum and the share split are still one domain deep
(CLOUD.md → *Relay boxes*; ARCHITECTURE.md §13 S7).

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
  tracked CID. (Now `network/storage/domains.ts` and `calibration-book.ts`.)
- `calibrations`/`calibratedAt` were keyed by provider public key with no
  remover, and anyone may register as a provider. (Now swept with the
  provider set — `CalibrationBook.sweep`.)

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
exits) and `issueRewardsIfEligible` (since deleted with the reward; its
comment said "log and continue" while logging nothing, ~100 times an epoch).
The fatal version: the relay's HTTP `listen` had no error handler, so a port
conflict killed it with a bare stack while pm2 showed it "online"
(`listenOrExit`, 2026-10-17).

### 3. A signer and a verifier in different files

Every storage gossip message was unverifiable for weeks because one side signed
a JWK and the other read an engine hex id. Payloads must be **rebuilt from the
record** by the verifier, never trusted from the message. If two places must
agree about bytes, they live in one module (`storage-signing.ts`;
`fileAnnouncePayload` / `fileRemovePayload` in `file-index.ts`, which
`storage-manager` built inline until 2026-10-17).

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

**The mirror image: a red test that is the test's own doing, read as
flakiness** (2026-10-17).

- `g1-resolve-smoke` built its "bad" CID by overwriting the real one's last hex
  digit with `0` — the real CID is random, so 1 run in 16 the forgery *was* the
  genuine record and four checks failed. A derived negative must be
  constructed to differ, not assumed to.
- The E2E seeded the synthetic face per account *name*, so every describe's
  `alice` was one human and the fourth hit the relay's `Face limit reached
  (3/3)` — read as an account-creation stall. The test was
  exhausting a quota the product enforces correctly.

A test that fails 1 time in N has a cause with probability 1/N: find the
random or shared input before re-running.

### 5. The unmeasured rendered as fact

`0` and "we did not measure" are different claims. A balance for an account
whose chain we do not hold, a network file count before any archive answered,
an uptime for a provider whose chain we lack — all must read `—`. Aggregates
carry their sample size. The same goes for *formatting*: `NaN`, `Infinity`
and negatives rendered as numbers, and a `.`-grouping locale made
1234.567 UNIT read as `1.234.567` (`formatUNIT`, `fmtBytes`, 2026-10-17).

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

**And so is its moment of evaluation.** `TOMBSTONE_RETAIN_MS` was a `const`
computed at import from `MAX_OFFLINE_MS` — an `export let` the timing profile
reassigns later — so fast timing kept production retention (2026-10-17). A
value derived from a live binding is a function (`tombstoneRetainMs()`), never
a module-level constant.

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

**What replaced it.** First receipts the readers signed, a payment per read: that bounded the payee's arithmetic, not the
receipts, since a reader needed no account (S9). It was removed on 2026-12-29 (HISTORY.md §5.2). Now others check what is
held and the referees state the sum (ARCHITECTURE §9).

**What the same screen found (2026-09-23, S9 2026-09-26), each a self-report or a one-sided check; S2, S4 and S9 are gone
with the code:**

- **S2 — the burn was taken as given**: a settle block's `storedBytes` was
  what the provider said it stores, so under-reporting shrank the burn. Moved
  2026-12-20 by D2: the storer declares and pays on its own chain; what is left
  is ARCHITECTURE §13 S36, answered 2026-12-29 by lines for everybody.
- **S4 — the credit window is applied reader-side only**, when the reader signs
  a receipt; validation does not re-apply it. `selectChallenges` is unwired, and
  so is `distinctHumans` (above).
- **S5 — presence beacons rode the global storage/receipts topic**, an `O(N)`
  shape for a message every provider sends. The topic half was fixed by D8
  (2026-12-19: beacons are posted to and asked of relays, `POST`/`GET
  /presence`); what is left is ARCHITECTURE §13 S5.
- **S9 — the settle validator bounds nothing** (2026-09-26, measured in
  `sim/mint-integrity.ts`). Readers need not be accounts, receipt counters are
  unbounded, `periodIndex` is not tied to time and registration is not
  required: 20 forged settles at one timestamp minted 12.6M UNIT with no byte
  moved. R0 built 2026-12-19 (`650b6ca`, D1); residual in ARCHITECTURE §13 S9.

These were design decisions, not bugs to fix quietly (PROPOSALS D0–D9, decided
2026-12-19 in DECISIONS.md).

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

Three more of the same, 2026-10-17 — each took an *answer* for the *thing*:

- **Bytes filed under a content address without hashing them.** Pushes were
  verified; blocks *fetched* from a mesh peer were stored under the requested
  CID as they came, so one peer could plant garbage that we then served to
  others and returned on every later local hit. A CID is a claim until
  `verifyCID` says so — on every path that writes
  (`smoke-store.ts` → `retrieveWithSource`, `cache`).
- **Settling on a peer's reply instead of on data stored.** Relay backfill
  marked a key "healed" whatever the peer sent: the archive functions dropped
  bad records silently and returned nothing, so garbage switched further
  backfill off. The store call must report whether it stored
  (`relay/backfill.ts`).
- **Persisting or applying before validating.** Every legacy block message was
  written to IndexedDB before validation and replayed at each start (S24), and
  a fresh node registered every account in any announced snapshot without a
  signature check (S23). Both paths are deleted.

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
  self-receipt may update a provider's bytes. *Whose* testimony counts stayed
  open — a validly-signed receipt from any fresh key confirmed a holder and
  marked it live — until D7 (2026-12-19, S11): a receipt is now only a
  nomination for the owner's own probe (`network/storage/nominations.ts`).
- **Two definitions of one clock.** `leaseExpiresAt` and `reclaimLapsedLeases`
  read `lastHeartbeat` after the heartbeat was deleted. The field was always 0,
  so both measured the lease from registration and disagreed with `isLive`,
  which read observed service. It shipped because deleting a writer does not
  break its readers — they get a default. **Fixed:** one clock,
  `ProviderLedger.leaseClock` over `CustodyLiveness.lastEvidenceAt` (which
  since 2026-10-17 is the last *success* — §17).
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

### 15. Authority taken from whoever spoke (2026-09-26 / 2026-10-17 / 2026-12-15)

Found by the Q1–Q8 research and by auditing the docs against the code
(ARCHITECTURE.md §13 S12–S16, S25).

- **A valid signature taken as authority.** Replace and delete requests checked
  that `ownerPub` signed them — and `ownerPub` was self-asserted, so any keypair
  could erase any file network-wide. Fixed 2026-09-26 (now `provableOwnersOf`,
  `network/storage/ownership.ts`, fail closed); delete's *bookkeeping* (stop tracking, forget signals, re-broadcast
  the beacon) still ran on a stranger's request until 2026-10-17. A signature
  says who spoke, not that they may.
- **Security configuration from unsigned gossip.** A `relays` announcement
  could overwrite a real relay's `signingPub` and `faceVerifyUrl`, sending the
  raw face descriptor to the announcer. Fixed: keys and URLs only from the
  relay's own `/relay-info`.
- **Secrets sent to whoever announced themselves.** The residual of the above
  was wider than recorded (S13): a relay gossiping its *own* address became an
  attester candidate, and three more paths used every gossiped relay — share
  re-splitting, the recovery challenge fetch and the v3 upgrade's share store.
  Two announced relays would have collected two Shamir shares: the whole third
  key factor. Fixed 2026-10-17: biometric and share material go only to the
  baked bootstrap relays and the same-origin relay
  (`core/attester-candidates.ts`); gossip offers candidates for archive
  queries only, capped and never displacing a confirmed relay.
- **An absent or disputed answer resolved in someone's favour.** Two accounts
  claiming one username were ranked by self-reported `createdAt`, so one relay
  serving a later-dated record redirected the name (S15, reproduced before the
  fix) — and the first fix fell back to the local cache, which might hold the
  disputed binding. A conflict resolves to nothing
  (`resolveAccountDetailed`).
- **Timestamps ordering records across signers.** File withdrawals were folded
  newest-wins per CID, so anyone's future-dated tombstone deleted another
  person's file on every holder. Fixed in the fold, holder sweep and relay
  archive on 2026-09-26 — while `selectFileRecords` / `countLiveFiles`, which
  serve `/files`, still folded per CID until 2026-10-17. **A partial fix was
  described as complete.** Order only one signer's records by that signer's
  clock.
- **A write accepted with no signature at all.** `POST /keyblob` kept the
  newest `ts` from any sender: a stranger could overwrite any account's
  encrypted-key blob (fresh-device recovery denied) or store their own under
  the victim's username (S25). Fixed 2026-12-15: the blob is signed by the
  account's engine key, relay and recovering client verify it with the one
  shared builder (§3), and a name answers only for its attested owner. The
  signature says who wrote the blob, not who owns the name — on a relay with
  no attested claim the first holder keeps it.
- **Tested `sweep()`s with no production caller.** Four stores had a remover
  that passed its tests and was never called, so they grew for as long as a tab
  stayed open. Wired 2026-09-26. A remover counts only if something calls it.
- **An env var honoured in a build — again.** `REQUIRED_ATTESTERS` and
  `LOCAL_ONLY` lowered a built bundle's attester quorum to 1: the
  `STORAGE_TIMING` shape (§14) in a sibling the fix did not sweep. Fixed
  2026-10-17 (`requiredAttesters()`, floor 2 outside `serve`).
- **A grep-for-absence that cannot fail.** CLAUDE.md said to verify the dev
  relay proxy by grepping `dist/` for `dev-attester`; the define was
  `__DEV_RELAY_BASES__` (deleted 2026-12-24) and that string occurs nowhere in the tree, so the
  check passed whatever the build contained (§4).

**Screen for:** every handler that acts on a signed message — what proves the
signer may ask *this*? Every field learned from gossip — would you accept it
from an attacker? Every comparison of timestamps — are both from one signer?
Every `sweep()` — `git grep` its caller. When fixing one env var, fix its
siblings. Every send of a secret or biometric — was the recipient chosen by
this build, or learned from the network? And every grep-for-absence: first
show it finds the string when the thing is present.

### 16. Escaped for one context, used in another; signed but never validated (2026-10-17)

Three network-reachable script injections and several type confusions, all in
the UI, none visible to a unit suite that had 22 UI tests.

- **`escHtml` inside an inline `onclick`.** The HTML parser decodes `&#39;`
  back to `'` *before* the handler's JavaScript is parsed, so
  `x');alert(1);('` ran — on every copy button and the library, retrieve and
  account buttons. A value crossing HTML → attribute → JS needs the innermost
  escaping first: `jsArg()` (`ui/dom.ts`). The tests decode and *run* each
  handler, with the old escaping kept as a control that executes the payload.
- **A signature is not a schema.** Discovery never runs `validate()`, so a
  signed `storage-register` with `capacityGB: '<img …>'` reached selection and
  the Storage tab as a string (`'<img…>' <= 0` is false); a publisher-chosen
  manifest `size` went raw into `innerHTML` and into a handler; a validly
  signed block with an HTML `type` rendered unescaped in the archive branch
  (the local branch escaped it). Coerce at the boundary that *reads*
  (`provider-discovery.ts`, `finiteNum`, `manifestView`).
- **A `blob:` URL runs in our origin.** A downloaded file kept its publisher's
  MIME type, so a `text/html` file opened instead of saved executed as the
  app. Downloads are `application/octet-stream`.
- **Lenient parsing of money.** `parseFloat('1,5')` sent 1 UNIT and `'1e3'`
  sent 1; amounts now parse strictly or are refused (`ui/amount.ts`).

**Screen for:** every value reaching `innerHTML` or a handler string — where
was it written, and by whom? Count the parsers between source and sink. Every
field read from a signed object on a path that skips `validate()`. Every
`parseFloat`/`Number()` on user input that moves value.

### 17. Evidence that counts the wrong way (2026-10-17)

Each check existed and was tested; each could be satisfied by the absence of
the thing it measured.

- **A floor that turns zero into one.** Sortition floored every weight to one
  lottery ticket — including 0 — so any unbonded or slashed key, free to mint,
  could draw committee seats and count toward the finality quorum. Zero
  weight holds zero tickets (`consensus/sortition.ts`), and
  `CommitteeFinality.applyVote` refuses a voter weighing 0.
- **Negative evidence renewing a lease.** `CustodyLiveness` timed the lease
  from the latest observation, success *or failure*, so each failed spot check
  bought a provider another window. The clock is the last success (else first
  sight, for the joining grace).
- **A failure that erases its own record.** A tampered or twice-failing holder
  had its `confirmed` flag cleared *before* the guard that publishes the
  failure receipt read it, so the eviction left no receipt, liveness or
  co-failure trace. Snapshot the state a guard depends on before mutating it
  (`storage/spot-checks.ts` → `wasConfirmed`).
- **A deadline fallback that skips the check it bounds.** After 60 s, face
  calibration fell back to a baseline whatever phase it was in — so a photo
  wobbled for a minute passed setup *without the depth sweep*, the one check a
  flat image cannot pass. A timeout may fail; it may not pass.
- **"Held" judged over a window that includes the before.** Close-eyes
  measured the hold over the whole frame buffer, which the open-eye frames
  preceding the closure already satisfied: a ~125 ms blink passed. A hold is
  the span of the state itself (`core/face/challenges.ts`). Its progress bar
  had the sibling defect (CLAUDE.md → *Identity*: bar terms ≠ pass terms).
- **One shared "last result" read after an `await`.** Read credit went to
  `SmokeStore.lastServedBy`, a field every in-flight read overwrites, so two
  reads settling together could pay the wrong provider. A result returns with
  its own provenance (`retrieveWithSource`).

**Screen for:** for every threshold, feed it zero, a failure and a timeout —
which way does each count? For every "sustained" condition, which frames or
samples are in the window, and were any taken before it began? For every
value read after an `await`, who else writes it?

### 18. "No answer" taken for an answer (2026-10-17)

- **Offline recorded as checked.** `fetchFileRecords` turned failed relays into
  an empty list, so the per-CID withdrawal check was marked complete with
  every archive down. A fan-out returns how many sources answered; zero is a
  failure, not an empty result.
- **A probe whose reader filters out the thing probed.** The owner confirmed a
  withdrawal through `lookupFiles` → `foldFileRecords`, which drops tombstones
  by design — so a withdrawal could never be confirmed. The client re-published
  it four times as identical bytes (which gossip dedups, §7) and gave up. Read
  the record itself (`newestVerifiedFor`).
- **Merging before verifying.** The client kept the newest row per CID across
  uploaders *before* checking signatures, so anyone's later (or forged,
  future-dated) row hid the owner's tombstone. Keep every distinct row, verify,
  then fold per signer (§15, third time).

**Screen for:** every `catch` that returns `[]`, `null` or `0` — can the caller
tell it from a real empty? Every confirmation probe — run it once against the
state it is meant to confirm and watch it succeed. Every dedup or "newest
wins" — does it run before or after the signature check?

### 19. Replay order decides what survives (2026-10-17)

Replay is sorted accountId-then-index. After an A→B→A NFT round trip, a node
holding B's chain but not B's proof-claimed return send replayed B first, left
B the owner, refused A's next `nft-send` mid-replay — and **cut A's chain at
that block** (reproduced: 4 of 6 blocks). The live path was correct; only
reload was wrong, so no test that kept one process alive could see it.
**Fixed:** `EngineLedger.replayPersisted` adds to a fixpoint and re-seats
proof-claimed blocks between rounds; `nft-state.test.ts` pins all ten
cross-account orders.

**Screen for:** any cross-account rule — replay it in every account order, and
with the counterparty's chain absent. A rejection during replay is data loss,
not validation (CLAUDE.md → *Never refuse honest jitter mid-chain*).

### 20. Stop does not undo Start (2026-10-17)

Stop/Start in one tab is a supported path that nothing exercised. Each cycle
added the 20-minute re-gossip interval and every startup one-shot again
(`libp2p-network`, `node.ts`); async retry chains re-armed themselves after a
restart; UI handlers piled up on `node.storage` / `node.ledger`; and Stop
cleared `node.net`, killing the relay table's one-time listener for good.

**Screen for:** every `setInterval`/`setTimeout`/`on()` — where is its handle
kept, and what clears it? (`uiOn` registry; `stop()` clears tracked timers and
bumps an epoch that stale callbacks check.) Run start → stop → start under
fake timers and count what fires (`node/lifecycle.test.ts`).

### 21. A dependency nobody chose (2026-10-17)

PRINCIPLES.md → 2 and 3 were being broken by defaults. `getCountryCode` sent
every client's IP to ipapi.co at startup for a value that is only a
self-reported hint; the STUN fallback was `stun.l.google.com`; and libp2p's
`webRTC()` was silently using its **built-in** Google/Twilio/Cloudflare/Mozilla
STUN list — no line of this codebase named those hosts (S22). **Fixed:** the
hint is the device's time zone (`getRegionHint`, no network); ICE servers are
derived from the baked relays (`stunServersFromBootstrap`), and
`smoke/ice.test.ts` asserts no third-party host can appear.

**Screen for:** every library default that opens a socket — pass the option
explicitly. `git grep` for hostnames is not enough when the hostname lives in
`node_modules`; check what the built bundle and a packet capture contact.

### 22. Order and liveness assumed of a transport that keeps neither (2026-12-20)

T9 failed one run in two for weeks on browser-to-browser dials timing out.
Three defects, each invisible in the unit suite, were behind the dials: (a) WebRTC signals were
handed on in ARRIVAL order, but gossipsub validates concurrently and
IHAVE/IWANT returns messages in any order — a candidate overtook its
description, smoke dropped it ("remote description was null"), and with both
sides' candidates lost ICE never started (D8's chain fixed only the
apply-side half); (b) smoke keeps a failed `RTCPeerConnection` forever (it
removes one only on ICE `disconnected`), so one lost negotiation made every
later dial to that peer time out until a reload — a flake that looked like
load; (c) `pushBlock` passed an `ArrayBuffer`, which smoke's fetch refuses
after sending the headers, so every push timed out (the line dates from
June; every T9 log read shows it) — and that timeout was then written down as
a MEASURED size limit (`MAX_PUSH_BYTES`). Two more surfaced behind them:
(d) once pushes landed, a push and a pull of one block wrote the same smoke-FS
path together and one failed "Key already exists" (smoke's write is
delete + add in separate transactions); (e) steps 5+6 read "Local only"
because discovery REPLACED its provider set with each 20-record page — a
salted slice — so once the relay held more than 20 registrations a holder
the owner had just probed fell out of the next page, `isLive` went false and
repair dropped it (or, admitted while out of the page, it never counted and
the handoff never completed). That is why the suite decayed the longer one
relay stayed up. And (f), read-economy's "Content not found": a read's mesh
stage was abandoned at its 1.5 s deadline although a fresh WebRTC dial takes
1.6–2.7 s through the relay, so with no custody peer to fall back to, bytes
already on their way were thrown away. **Fixed:** sender sequence numbers
with a bounded gap wait (`smoke/hubs.ts`), a dropped connection after two dial
windows with no channel (`smoke/dial-health.ts`), a `Uint8Array` body,
per-path write serialisation (`smoke/path-writes.ts`), discovery keeps a
provider whose lease is live until it lapses (`ProviderLedger.setDiscovered`),
and custody joins the mesh fetches still in flight instead of replacing them
(`fetchInStages`).

**Screen for:** any protocol that needs order (offer → answer → candidates,
request → body) riding a pubsub or a relay hop — who stamps the order? Any
connection cache in a dependency — what removes a FAILED entry? Any error a
library logs and swallows (`console.error` from inside `node_modules`) — a
swallowed error plus a timeout reads as slowness. Any state REPLACED from a
bounded page or sample — absence from a slice is not evidence of departure.
Any deadline shorter than the measured operation it cuts. Run browser specs
with `E2E_LOG_DIR` + `E2E_RTC_TRACE=1` (e2e/device.ts) and read both ends of a
dial.

### 23. Liveness proven on one frame, identity taken from another (2026-12-20)

Attacking D14's relay judge before shipping it: the judge checked the depth
sweep and the actions, then took the descriptor that becomes the identity
from three later "hold still" frames — and nothing tied the two. With a
virtual camera a live head does the sweep and the actions while a photo of a
stranger fills the hold frames: an honest judge and an honest checker both
attested the stranger's face, one live performance per stranger. The client
capture had the same gap (presence continuity counts faces, not WHO), hidden
because the client was trusted anyway. A second, shipped one of the same
family: SUPERNODE.md's manual-wipe recipe zeroed face counts but kept each
face's F1 bindings to accounts the wipe destroyed (the code path cleared both).
**Fixed:** the sweep frames — the step a picture cannot pass — must be the
sampled human (`compareFaces`) on the judge and again on the checker,
with a test that performs the splice; the recipe now mirrors the code's wipe
(`performTestnetWipe`, which since 2026-12-24 erases the testnet faces). The
threshold on close-range sweep frames is unmeasured (TESTPLAN T1 logs
`sweepDist`).

**Screen for:** any proof assembled from separately-checked frames, samples
or messages — is the thing PROVEN the same thing that is KEPT? A liveness
check on frame A and an identity read from frame B is two facts, not one.
And every manual recipe that mirrors a code path: diff it against the code.

### 24. A time limit moved to a slower clock (2026-12-20)

The presence guard's 1000 ms was tuned on the browser, where it tolerated about
10 missed samples. D14 moved the same module, unchanged, onto the relay, which
analyses a frame every 365–572 ms (MEASURED): the identical constant now meant
2–3 misses, and every one of Lucian's six first real-camera sessions
failed `presence`. Every unit test passed, because the scripted person never
missed a frame and the fake detector took 0 ms. It is the "time-boxed window
that silently needs a minimum frame rate" CLAUDE.md already named for
`eye-hold.ts` — reintroduced by moving code, not by writing it. The same move
hid a second one: setup's 8-frame windows and the depth sweep had been tuned on
a detector that was never asked about faces cropped by the frame edge, which it
mostly misses. **Fixed:** absence needs time AND a count of
analysed frames; the relay tests run at 230 ms a frame with runs of misses, and
the new test fails on the old rule the way T1 did.

**Screen for:** any constant in ms that stands for "N events" — when the code
that produces the events moves (browser → relay, phone → laptop, main thread →
worker), the constant silently changes meaning. State it in both units, and
test the consumer at the slowest rate it will really see, with misses.

### 25. A secret released on evidence the client computed (2026-12-20)

D14 moved account creation's liveness onto the relays and deleted the endpoint
that attested a client-supplied descriptor — but recovery, which releases the
third key factor, still took one: `/recovery-share/release` matched
client-sent descriptors and a client-computed trajectory (peak ratios, times)
against the account's face. Anyone holding a victim's descriptor (every relay's
face DB, any past session's traffic, a photo run through a public face model) could build the
proof; it was the same hole as creation's, one door over, and the store kept a
second copy of it (`descriptor` binding a new custodian). **Fixed:** each
custodian releases its share only on its own judgement of a live session
(judge or checker, `purpose: 'recovery'` signed into tickets and receipts),
matching a descriptor it computed itself; the share is wrapped to the
ephemeral key in the relay's own ticket; both client-descriptor paths and
`recovery-challenge.ts` are deleted. `relay/judge/recovery.test.ts` performs
the attacks. Residual: a rogue custodian with kept frames (ARCHITECTURE §13 S41).

**Screen for:** when a rule closes a door ("no endpoint may attest a client
descriptor"), list every endpoint that makes the same decision under another
name — attest, release, bind, rebind — and close them together.

### 26. A verification chain that stops at its first failure (2026-12-20)

`npm run typecheck` runs `tsc` configs joined by `&&` (four then, five since 2026-12-27). The relay config
was failing at `46b5871` (`src/network/recovery-share.ts`, last changed in `fd0669b`, reached from
`relay/judge/recovery.test.ts`, names WebCrypto's DOM types, which the relay's
Node lib lacks) while CLAUDE.md recorded "0 on all four" — and because the
chain stops there, the app config after it was not being checked at all.
Found building chain-retention step 2; **fixed** with ambient aliases to
`crypto.webcrypto` types in `relay/ambient.d.ts`.

**Screen for:** a "clean" result from a chained command — read that every
stage ran (here: each `tsc` invocation), not that the last line is quiet.

### 27. An unbounded wait after a step that used to be warm (2026-12-20)

The first real-camera session the judge PASSED (T1, relay-2 18:43:57) left the
phone on "Captured" for good, and neither relay logged anything after it. The
step behind the cue was `faceMapFromFrames` — the browser's first run of the
face models. Before D14 the browser detected throughout the session, so by
the time it computed the template every WebGL program was compiled; D14 moved
detection to the relays and left this as a COLD first run, with no status, no
deadline and no failure path: several seconds on a desktop GPU, many times
the warm cost (MEASURED, `scripts/facemap-cold.mts`), unmeasured and longer on
a phone, unbounded if the GPU context is lost. The spot socket after it had no
deadline either, and the checker logged refusals and verdicts but not an
accepted hello, a stalled upload or a stuck analysis — a stall there would
have been just as silent. **Fixed:** `loadModels` warms every net at every
input size before the camera starts; each post-judge step names itself and has
a deadline (`post-judge.ts`, `SPOT_DEADLINES`, `JUDGE_DEADLINES`) and comes
back as a rendered failure; the relay logs every spot phase and bounds the
analysis (`spotAnalyseMs`).

**Screen for:** when work moves off a component (browser → relay), what was
warm, cached or connected in it as a side effect of that work — the next step
that still runs there now pays the cold cost. And every `await` on another
machine or on the GPU needs a deadline and a sentence for the person waiting;
the side that waits must log enough that a silence names its phase.

### 28. A guard keyed by the thing claimed, not by who may claim it (2026-12-21)

S33's guard — "a send credits once" — was one flag per send hash, set by ANY
chain's `receive` naming it. A receive of an unheld source is never refused
(the recipient may replay first), and the relay archive stores any verified
signed block, so the flag cost one signature from any key, attested or not:

- **at a holder**, a stranger's receive applied before the sender's chain
  (replay is accountId-sorted; grind a low key) made the true recipient's own
  receive fail `source send already received` — an honest chain truncated at
  that block (MEASURED in a probe: the recipient's head stayed at 0);
- **at a referee**, `noteArchivedBlock` committed `claim` for it: every recall
  and pool of that send was refused from then on (409 "already claimed"), and
  the sender's own client took the send off its recall list.

Found attacking the pruning prerequisites (the stale-source rule reasons from
this guard). **Fixed:** the guard is per claimant chain (`EngineLedger.claims`,
`RuleContext.sendClaimed(hash, by)`); "claimed" everywhere else means *by the
send's recipient*; the referee commits `claim` only when the archived send's
recipient signed the receive, in either arrival order (`EngineRowStore.claimedBy`).
A forger's receive stays on its own chain, pending forever. Tests:
`ledger/claim-by-recipient.test.ts`, `relay/send-outcomes.test.ts`.

**Screen for:** every "already used / already claimed / seen" set — who can
write an entry, and is the entry keyed by the party entitled to make it? A
flag keyed only by the object lets whoever names it first deny its owner. (NFT
transfers had the same shape until 2026-12-24, §13 S43.)

### 29. A rule that only holds while everyone remembers (2026-12-21)

Pruning turns "the holder has seen X" into "the holder may have forgotten X".
Three things were found by asking, of each rule the pruning prerequisites
lean on, *what does a holder that dropped the block decide?*

- **"A send credits once" was a refusal.** A second receive of a send was
  refused by any holder that still had the first. A holder that pruned the
  first cannot refuse the second, so the two would disagree about where the
  chain ends: the cheater pays a merchant who syncs from a pruned holder, and
  the unpruned rest of the network never sees the payment. **Fixed:** S33 is a
  credit rule — only a chain's first receive of a send can release; a repeat
  joins the chain and stays pending (`pending-credits.ts` → `firstClaim`).
- **The proposed stale-source rule keyed on the SENDER's checkpoints** ("a send
  covered by a sender checkpoint ≥ 10 periods later never backs a receive").
  The sender simply never checkpoints again — or a mirror serves the sender's
  chain cut before that checkpoint — and the send backs a second receive
  forever. It also un-credits every honest ten-year-old receive the day the
  sender checkpoints. **Built instead** (`engine/core/stale-source.ts`): the
  receive is dated on its OWN chain's permanent checkpoints — cosigner-dated,
  never dropped, so pruned and unpruned holders read the same anchors — and is
  never credited when the previous one is a whole retention after the send's
  date (stale) or the next one is before it (acausal: a send dated years ahead
  would otherwise keep its receive repeatable inside the window).
- **`prunePlan` aged a payment by its own timestamp**, which its signer picks:
  a payment back-dated ten years was droppable the day it was written. The age
  is now the gap between two cosigner-dated checkpoints around the block.

What it cost to find: nothing shipped — no store deletes yet. The attack is in
`ledger/stale-source.test.ts` (an unpruned mirror shows the send, the referees
answer `claim`, the late receive still credits nothing) and the link between
the drop rule and the dating rule is a property test (`core/pruning.test.ts`).

**Screen for:** before any state is allowed to be forgotten, list every rule
that reads it and replay each rule on the node that forgot. A rule that
*refuses* on remembered state forks the forgetful from the rest; a rule that
*ages* something must read the age on a clock its subject cannot set.

### 30. Stored is not validated; "persisted" is not written (2026-12-24)

Two assumptions about a relay's own data, both false, both under a signature
other nodes trust (§13 S45, S46, S48).

- **The archive stores what is SIGNED, not what is valid.** The cosigner treated
  every archived send it had not replayed as proven, and the referee read
  recalls and pooled sends off any signed block. One keypair could therefore
  make a relay vouch for money that never existed, or void a stranger's payment.
- **The writer swallowed its errors.** The code said "persisted before signing"
  and had a 503 for a failed write, but `atomicWrite` caught, logged and
  returned, and the dirty flag was already cleared. The 503 could never run.

**Screen for:** at every place that turns stored data into a signature, ask
which rule the row passed to get into the store, and whether that is the rule
the signature claims. For every "persist, then act", make the write fail in a
test and check that the act does not happen.

### 31. A refusal that reads another chain forks by arrival order (2026-12-24)

D25 as decided ("a cut below a checkpoint is invalid") was sound as a sentence
and not as a rule: the block is on the main's chain, the checkpoint on the
sub's, and a node may get either first. Turning it into a credit rule fixes the
order but not the money: a withheld checkpoint, revealed later, lets both sides
count.

**Screen for:** a validity rule that reads anything outside the block, its own
chain and static keys. Either it becomes a monotone credit rule, or the fact is
carried in the block, signed by parties who cannot sign the opposite (2k > n).
Then ask what an author gains by holding a signed record back.

### 32. A rebuild judged while half built (2026-12-24)

The live path files a chain's receives before its sends, so "is this send
covered?" always sees the credit it spends. The from-scratch path cleared
everything and re-noted chain by chain, asking the same question of senders not
filed yet: absent evidence of forgery read as none, and forged credit released
(§13 S50). It passed every order test until one had random keys, a forgery
and a recompute together.

**Screen for:** any "clear and re-derive". File all of the input first, judge
second. Test it directly: state before the rebuild equals state after, with the
keys in both sort orders. A test that fails on some random keys is a finding,
not a flake.

### 33. A fact forgotten while something still asks for it (2026-12-24)

"Nothing grows for ever" needs a remover, and a removed fact is not neutral: the
next judgement reads its absence as "never happened". Twice in one day. A
checkpoint's list of claimed sends dropped a claim once a repeat of it would be
stale, but a repeat already sat on the chain, pending and not yet dated: with the
first claim gone it became the first, and was credited. And a referee's table
dropped the outcome of a finished payment, so the same payment gossiped again was
a new one it could recall (§13 S51).

**Screen for:** for every remover, name each reader of the removed entry and what
it concludes from "absent". If that is ever "allowed", keep a watermark that says
"known and forgotten", or remove only what no input can ask about again. Test it
by replaying the old input after the removal, through every door, and after a
restart.

### 34. A lookup that works only because the test network is small (2026-12-25)

A reader asks the 8 providers it heard from last whether they have a file. Every test network has fewer than about 30 providers and
10 copies, so one of the 8 always has it, and nobody noticed that no lookup exists (ARCHITECTURE §13 S63: 7.8 % at 1,000 providers).
Beside it, the same reads raced whole blocks from all 8 with no way to cancel the losers: the read was fast, so the
8× bytes never showed (S64).

**Screen for:** any "ask the peers we know" — compute the hit chance at 1,000 and 100,000 peers, not at 10. Any race
(`Promise.any`, `Promise.race`) — what do the losers cost, and can they be stopped? Count bytes sent, not only time taken.

### 34a. An emitter whose error nobody listens for (2026-12-26)

Node ends the process when an `'error'` event has no listener, so on a server any
peer-triggered error is a remote off switch (S67: one oversized message, no ticket).
Size limits make it worse, not better: the limit IS what raises the error. For every
socket, stream or child process a stranger can reach, ask what handles its `'error'`,
and test with input past the limit and with bytes that are not the protocol.

The same with a promise nobody awaits (S70, 2026-12-27): a library written for browsers, where a
rejection only prints a line, ran each request without a `catch`, and on a server one closed tab
ended the process. The unit tests and the live test all passed; only a real browser leaving
mid-download showed it. When code moves from the browser to a server, read every call that drops
its promise, the dependencies' included.

### 35. A server's start that destroys, or that stops for good (2026-12-27)

A server starts with nobody watching, from settings somebody typed. The attack on the storage program, before anyone
ran it, found four ways that goes wrong:
- **A limit applied before it is judged.** A slipped decimal point in the offered space deleted every held block at
  the next start, before any check ran.
- **A restart limit against somebody else's outage.** Ten failed starts in 15 minutes and systemd gives up, so a relay
  down for a few minutes would have stopped every node until its operator came.
- **The reverse: no limit on what no restart can fix.** A wrong address or a network reset then retries for ever. Exit
  differently for "try again" and "somebody must act".
- **Two settings files naming one directory.** Each node took the other's blocks for spares and deleted them. A marker
  must name its owner, not only its kind.
- **Second-hand evidence treated as the disk's own word.** A bucket's listing that gave two blocks the wrong size made
  the start delete both from the account; one that left blocks out ended their leases. Only the object itself says so.
- **A start that costs money.** Each one lists the account, so a relay outage with restarts spent the whole write limit.

Ask of every start: what does it delete, and who has agreed? What ends the retries, and what starts them again?

### 36. A needless wait that was hiding a race (2026-12-27)

The WebRTC library waited one timer tick before every message. Taking the wait out made transfers up to 40 times faster on
Windows, and all 3,825 tests passed there. On Linux 130 of 1,403 reads then came back empty: the server closed its channel
within milliseconds of the last bytes, and its native library threw them away. The old wait had hidden that, not
prevented it: the old code lost one read too.
- **Run a transport change on every system it ships on, with thousands of reads**, not a handful. One live test caught this by luck.
- **Don't trust "nothing buffered" as "delivered".** That figure was 0 straight after every send.
- **Let the receiver end the exchange.** It alone knows that everything arrived; a longer delay only makes the loss rarer.
- **Cut short is not tampered.** The reader handed on 0 bytes of a declared 300 KB, and the hash check would have
  dropped an honest holder for it. A body shorter than declared is a lost connection.

### 37. A list that is short taken for a deletion (2026-12-29)

Holders delete files that are on no owner's line. The lines come from the relays, and only those that all relays show alike counted, which was right for
pay (it costs a day) and wrong for deleting: one relay leaving lines out would have emptied every device within weeks. Found by the attack before it was
live. **Ask of every deletion: who can make this list shorter, and does it look different when one source is broken than when the thing is really gone?**
Here it does: a broken relay is missing many people's lines, an owner that cheats only its own. The first repair, to stop judging while many were
missing, was attacked too: a relay could hide one chosen person, and a few owners that left stopped the judging for good. So a doubt now slows the deletion and never stops it.

### 38. "No" said about something that vanished (2026-12-30)

An app asked for a payment and the window closed. It was told "the person said no", also when the payment was already on its way, so it asked again and the person paid twice. The same week a device's first
block was made anew at each try, and two of them freeze an account. **Ask of every answer "it did not happen": who saw that it did not? If nobody did, the answer is "not known". And ask of every step that
may be repeated: does the second try make the same thing, or another one?**

### 39. A gap below the newest is never asked for (2026-12-30)

"I have up to 1, send what comes after" is wrong when 0 is missing. The relay said so for an account whose first block was lost, was answered with nothing, and settled for it. **Ask of every "send me the rest": from the
newest I have, or from the first I lack? And who notices a message that gossip dropped: is there anybody whose job it is to look?** It showed as a browser test that failed once in a few runs. The first reading was "flaky".

### 40. What a build leaves out depends on how it is cut (2026-12-30)

The call of the test face had never been in a build, because nothing there used it. With a second page the bundler began to share pieces between the two, kept what one of them might use, and it was in. **Search the built files after every change to what is
built, not only after a change to the code in question, and let the forbidden function refuse by itself.**

### 41. A reserve each keeps is not a reserve of all (2026-12-30)

Every device keeping its last fifth for repair looked like a network with a fifth in reserve. In the simulation it ended full: repair filled the old devices, new files took all that newcomers brought. **A limit that holds for each part
says nothing of the whole; simulate the whole, with parts coming and going.**

### 42. A price that follows a quantity pays whoever can move the quantity (2026-12-30)

A fee that triples as the network fills looked like a cure for a shortage. A group that keeps a tenth of all files could have filled the network with its own and earned more on everybody else's than that cost. **Ask of every price that moves
by itself: who gains when it moves, what does it cost them to move it, and at what size does that pay?** The same day: the relays were to refuse a storer's message over a new limit, whole, repairs included, and nobody had told the storer the limit.
**A limit one party enforces is a fact the other needs.**

---

### 43. One store for two networks (2026-12-31)

A relay serves two networks and filed blocks by hash, names by name and pending sign-ups by key alone. A reset of one
network emptied the other (S62), and whoever posted a block on the wrong network first kept it out of the right one (S87).

**Screen for:** a key that is unique only within something the key does not name. Seed two networks, act on one, and
compare the other before and after.

### 44. A question asked on every event (2026-12-31)

A screen that asks a server when it is drawn asks as often as anything redraws it, and here each answer caused the next drawing. The
Storage tab asked 130 times a minute, and the limit it used up was shared with the messages that earn the day's pay (S89). Drawing reads
what is here; asking has its own trigger and its own clock. And ask of every limit: what else is counted with this, and which of the two must
never be refused?

A path the dev server does not know is answered with the page and a 200: "nobody answered" on a local stack may be a missing proxy line
(`relay/dev-proxy.test.ts`).

### 45. A library's defaults meant for another shape of network (2026-12-31)

gossipsub expects many equals, each linked to several others, so it may pass a message to a few and leave the rest to hearsay. Ours is a star:
each client is linked to relays alone. Nothing failed with the two or three devices every test used; from about a dozen clients on one topic, messages
were lost (S90). Whatever passes messages on is measured with more receivers than the library's own numbers, and what is counted is
what did NOT arrive, not only how fast the rest did.

A setting kept by a comment ("without it nothing flows") is measured again once what it worked around is fixed.

### 46. Dropped from one list while another loop still acts on it (2027-01-02)

A device took a file's deletion into its index, and its repair loop, which walks another list, went on placing the file with ever newer
requests, until the deletion itself was refused as old (S92).

**Screen for:** a fact kept in two places, where the event updates one. List every loop that acts on the thing, and let the cure look at
the state ("sent out here, and withdrawn") at each round: a hook on the event misses its moment when the app stops in between, and fires too
early when a newer record is still to be read. And a message that does two things at once (take this, drop that) needs every rule of both;
two messages that exist already need none.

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
   `/presence`, `/holders`, `/calibration`, `/judge/ticket` (`/face-verify/*`
   when this was written). Watch relay RSS, not just response codes.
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

- a batch of meaningful changes has landed — roughly, enough that it needs a
  PROPOSALS.md or ARCHITECTURE §13 entry to explain;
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
