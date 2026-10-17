# Research brief given to the four streams (2026-09-26)

Kept as the record of the method and constraints each stream was held to. The
synthesis is [docs/PROPOSALS.md](../../PROPOSALS.md).

Lucian asked for eight open questions to be researched, tested and presented as
options **using the scientific method and the principles in docs/PRINCIPLES.md**,
and stressed that **the options must not contradict or conflict with each other**.
They are split into four streams (A–D). You own ONE. Read this whole file, then
your stream section, then docs/PRINCIPLES.md, docs/SCREENING.md (→ *Numbers without
provenance*), the relevant parts of docs/DECISIONS.md (the authority on what Lucian
already decided — never contradict a decision; if an option would, say so and label
it "reopens decision #N"), CLAUDE.md, and the code you need.

The working tree carried large uncommitted changes from 2026-09-23 (summarised
in HANDOFF.md); the code was the truth, not HEAD.

## Method (PRINCIPLES.md → 5 — non-negotiable)

For every quantitative claim:
1. State the **hypothesis** and **what result would disprove it** (a falsifier that could actually fire).
2. Label every input **MEASURED** (from code/sim/real trace — cite where), **ASSUMED** (say why, and what range is plausible), or **DERIVED** (from which inputs).
3. **Never present a projection as a measurement.**
4. Show **sensitivity**: which inputs the conclusion flips on, and at what value.
5. **Reproducible**: put the model in `src/engine/sim/<your-file>.ts` with a vitest file
   `src/engine/sim/<your-file>.test.ts` that asserts the findings (tests that can FAIL —
   see memory "tests that cannot fail": no assertions that are true by construction).
   Match the style of existing sims (read `src/engine/sim/reader-concentration.ts`,
   `token-economy.ts`, `cache-gated-credit.ts`, `repair.ts` — header states hypothesis,
   falsifier, inputs, findings). Use the SHIPPING functions where they exist (import them)
   rather than re-modelling them — a sim that models a copy of the rule measures the copy.
6. **"We do not know yet" is a finding** — say what it would take to find out.

## Screening (PRINCIPLES.md → 4, SCREENING.md)

Screen every option through **SECURITY → PERFORMANCE → DECENTRALISATION, in that order.
Security is a GATE, not a weight**: an option that weakens security is rejected, not
traded. Then check each option against:
- **P1 access**: no new barrier to joining; one-human-one-account is a COUNTING rule, never
  eligibility; must run on weak devices (phones, SBCs, IoT).
- **P3**: no required party; per-node cost `O(own + followed)`, never `O(network)`, and
  **nothing that grows with the passage of time alone**; every keyed structure names what
  removes an entry.
- **P6 abundance**: value from work done; design for circulation (watch mint:burn ratio,
  not the total); late joiners must not pay more than early ones for the same thing.
- Consensus determinism: **`validate()` must be decidable from data every validator
  already holds or that the block itself carries** — never a network fetch at validation
  time (replay order is accountId-then-index, relays may be unreachable; a rejection
  mid-chain truncates the chain and strands every later block). Relays do NOT validate
  storage blocks.
- Anything consensus-visible needs a wipe — that is fine (dev mode, wipe freely); just say so.

## Output (write BOTH)

1. The sim + test files (NEW files only, in `src/engine/sim/`, named per your stream).
   Run ONLY your own test: `npx vitest run src/engine/sim/<file>.test.ts`. Do NOT edit any
   existing file anywhere in the repo — other streams run in parallel; production code
   changes come later, after Lucian chooses. `npm run typecheck` must stay clean for your
   files (they are under src/engine → tsconfig.engine.json); run it once at the end.
2. A report (now in this directory) with, per question:
   - **The problem, in detail and in plain language** (concrete user scenarios with named
     people and numbers — Lucian said for some of these he is "not sure what the exact
     problem is"; make it unmistakable).
   - What the code does TODAY (file:symbol), verified.
   - Hypotheses, falsifiers, inputs table (MEASURED/ASSUMED/DERIVED), results, sensitivity.
   - **Options** (2–4), each screened SECURITY → PERFORMANCE → DECENTRALISATION and against
     P1/P3/P6, with what it changes (block fields, validation rules, network messages,
     client behaviour), cost, and what it breaks.
   - A **recommendation** with the reason, and what would change your mind.
   - **Interfaces**: exactly what your recommendation ADDS to or ASSUMES about the settle
     block / StoragePayload / validate() / network messages / timestamps / identity — so the
     four streams can be checked for conflicts. List every assumption about another stream.
   Keep the report under ~2,500 words; tables welcome.
   Your final message back: ≤300 words — the recommendation per question, and the
   interface list verbatim.

No cloud resources: do not create servers. If a question can only be answered by a live
measurement, say exactly what to measure and how, and I will run it.

## Shared facts (verified 2026-09-26) — use these words consistently

- **Two different receipts.** (a) `StorageReceipt` — cache/spot-check receipt, gossiped on
  the global `storage/receipts` topic, signed by `requesterPub` (self-receipt when
  requester === provider), feeds liveness (`CustodyLiveness`), confirmed-holder sets and
  score. Signature-verified since 2026-09-23 (`verifyReceipt`, network/storage-signing.ts).
  (b) `ReadReceipt` — reader-signed CUMULATIVE counter (bytesTotal, counter), sent
  point-to-point, carried INSIDE `storage-settle` blocks; the only thing that prices a mint
  (`content/read-receipts.ts`, `ProviderLedger.validate` → `creditFromSignedReceipts`).
- **Lease** = observed service: `CustodyLiveness` (content/custody-sampling.ts); live if last
  observation < `MAX_OFFLINE_MS` (3 × `STORAGE_TICK_MS` = 12 h) ago and < 2 consecutive
  failures; never-observed providers are live for one joining grace from `registeredAt`.
  One clock: `ProviderLedger.leaseClock`.
- **Presence beacon** (content/presence.ts): signed, off-chain, routing only (smokeAddr,
  country, capacity, storedBytes) — proves nothing about custody. Currently gossiped on the
  GLOBAL `storage/receipts` topic.
- **Settlement**: `storage-settle` block, one per settlement period (30 × STORAGE_EPOCH_MS =
  30 days), slot per account; mint = 1 UNIT (1,000 milli) per GB served (floor), burn = 10×
  that per GB STORED beyond `FREE_TIER_BYTES` (1 GB) (ceil) — `settlementOutcome`,
  content/storage-settlement.ts. `MIN_DISTINCT_READERS` = 3; `MIN_SETTLE_BYTES` 64 MB.
  Net ≤ 0 → `createStorageSettle` REFUSES (no block) — see engine-ledger.ts.
- **Identity**: one human → nullifier → (mainnet) one account; testnet FACE_MAX 3.
  Sub-accounts (`engine/core/sub-accounts.ts`, depth 1, `distinctHumans`) are BUILT but
  UNWIRED. Signup grant: `open` block mints `MINT_AMOUNT` (check block.ts / engine-ledger
  for the exact figure and unit).
- Timing: `STORAGE_TICK_MS` 4 h, `STORAGE_EPOCH_MS` 24 h (fast profile ÷120).
- Block timestamps are set by the block's author (self-reported). Find out what, if
  anything, bounds them today (validate / addBlock / relays).
