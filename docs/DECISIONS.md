# Decision log — 2026-09-21 onward

The first session (2026-09-21 to 09-23) is logged in full below; later sessions
(2026-09-23 to 2026-12-26) have one table each. What is **not** decided yet is in
[PROPOSALS.md](PROPOSALS.md); partial code for it is not a decision.

Two notes on reading it:
- **`#` is the message number in the full session transcript** (both speakers'
  turns interleave). It is not the index in an extract of Lucian's messages
  alone, which runs 2–7 lower. Match by content and date. Rows added on
  2026-12-15 from his verbatim messages carry a letter (`5a`) or a timestamp.
- **"D1–D7" in this file** are the drift findings of the reverse pass below.
  PROPOSALS.md's D0–D34 are a different series.

Written because I got one wrong. Lucian asked (msg 67) for the corrections and
decisions of this session in order, and then read backwards to find what drifted
after he stopped arguing. Both passes are below.

Every entry cites the message number from the session transcript, so a claim
here can be checked against what was actually said rather than against what I
remember. That is the point of the file: **my summary of a long session is not
evidence, and it was wrong about a decision Lucian had explicitly reversed.**

---

## Forward pass — what was decided, in order

### 2026-09-21 — method

| # | Decision |
|---|---|
| 5 | The core principles go into `docs/` and `CLAUDE.md`. |
| 5a | **Test proportionately**: "do not run a full test suite after every change, run only tests relevant to the change done and full suite more rarely." And: "Always use playwright or something similar for tests that do require UX and usability testing or additional confirmation … we need to not run full test suites on every small change." |
| 5b | "Yes commit and push changes." (That session's work — not a standing instruction to commit unasked.) |
| 6 | Development mode: data is disposable — "you can wipe data in the testnet as much and as often as you need to make things easier." Risky test scaffolding stays until launch: "we can rebase at the end and clean every test that is a risk then, when I decide the blockchain is mature and ready to launch." |
| 6a | "No discrimination was more about **access** to the technology, to the license and versatility of deployment/running the software cross-os and cross-platforms, expanding into Web 3 IoT." (→ Principle 1) |
| 13 | **The trinity: SECURITY → PERFORMANCE → DECENTRALISATION, in that order.** Also: the scale-invariant improvement is *not* a principle change — it is a core technical improvement. Also: keep a running list of what to screen for and what to stress-test (→ `SCREENING.md`). |
| 14 | **Principle: when testing security, think like a black hat** — find it before the real ones do on mainnet. |
| 16 | When stuck, ask *what can we remove that is problematic* and replace it. Decentralisation's priority is **flexibility and adaptation speed**; cleaning up cache or content is **secondary**. Performance is king for storage — nobody waits 3 seconds for an image. **Minting or issuing blocks for storage may itself be the problem.** |
| 18 | **Stop paying for heartbeats; pay for successful reads and writes, especially reads.** The reader signals the read, the size, and the time it took. Keep these as *balances* — **replace the value, don't append blocks**. Also: reverse `planRejoin`. Also: what happens to an account with a billion followers? (→ fan-in) |
| 19 | `PRINCIPLES.md` must be concise and abstract; detail belongs in the other docs. Two *ideas* in the same message, neither a decision: "throttle the retrieves and uploads and increase these limits on a reputation/trust basis" (never built; dropped 2026-12-20), and "consider removing the payment part completely for now" (answered by 27: don't). |

### 2026-09-22 — storage and replication

| # | Decision |
|---|---|
| 21 | **Minimum 10 copies of every file; more for high demand; give them back when reads fall.** Prove it scientifically. |
| 22 | A cap of 30 holders against a million readers is a problem — but **reader-side cache scales reads for free**, so the permanent copy is the real concern. `deviceId` needs a safer replacement. |
| 23 | **Device TYPE sets a concurrent-read limit** (a phone is not a server). Saturation of that limit creates a new permanent copy; release back down to 10 when demand falls. |
| 24 | **Calibration is mandatory**: a node hosts a small and a big file, real peers fetch at increasing concurrency, and the knee is the measured capacity. |
| 25 | Consider compressing manifests. |
| 27 | "Do not remove payment yet." "calibrateProvider, deploy my laptop, use it." |
| 28 | "This is a really bad system that can be fooled." |

### 2026-09-22 — the payment rework (the main debate)

| # | Decision |
|---|---|
| 29 | **Delete the heartbeat.** Custody is proved by successful reads. Earnings depend on **volume of reads and size read**, not on intervals. Claim manually (24 h floor) and automatically every 30 days. Throttle reads per IP and device. |
| 30 | **B1** — a fake read is impossible: the hash will not match, so a successful read *is* the proof. **B2/B3** — track it per provider. **B4** — **the failure penalty is not required**; self-limiting successful reads are enough. **B5** — no minting per file; **one updateable object per user, and two of them: one for uploading, one for providing service.** **B6** — the synthetic face is temporary and must never be screened against; the real software is **one human = one account**, and sub-accounts are a *future* feature for IoT. |
| 31 | **Auto-claim only, every 30 days — no manual claim at all** (365 claims/user/year is too many). Implement sub-accounts now. Work the reward formula scientifically. |
| 32 | Sub-accounts are named `lucian.subaccount1`, domain-style. **Do not fix the auto-claim day** — spread it out or it overwhelms the chain. |
| 33 | **Correction.** Storing alone pays nothing, so a datacentre hoarding unread content is a non-problem — **no compensation for small devices, no device-type weighting.** Reward is **total file size + their reads, consistent across device types.** Forget device running costs. A calibration target for the formula, stated once and never checked against the shipped rate: "one account with a small device can earn let's say max 1000 units per 30 days with 100GB space declared and fully filled" (still open: PROPOSALS → *Earning rates*). |
| 34 | **UNIT is inflationary — no max supply.** Storing content **burns** UNITS. Provide 10× your data and it pays for itself. Free **1 GB** (or 10) per human for life. **1M UNITS at signup.** |
| 35 | **Correction.** Emission as a % of supply and burn as a quantity of bytes were *my* assumptions, not the design. Inflation is fine. **Tie emission to activity**: storing 1 GB extra requires providing **10 GB served — not declared capacity** — and it zeroes out. "I am ok with inflation. We will find other ways to burn UNITS as well." |
| 36 | **Correction, and the one that reframed everything.** Decentralisation does not require a deflationary currency. *"The universe is abundant, everything regenerates and recycles and so must our system... a deflationary currency is a ponzi scheme."* (→ Principle 6) |
| 37 | Update the principles, and **the wash-reading finding is MUTED** by the session's reasoning. His words: "screen your finding with the wash-reading, I think you can find enough reasoning on my side from this session that mutes it" — an instruction to screen, with his expectation of the result. The 2026-09-26 research re-screened it with a model ([B-mint-integrity.md](research/2026-09-26/B-mint-integrity.md)); its recommendation, D3, was rejected on 2026-12-19. |
| 38 | **The reading cap gets diminishing returns AND IS EXPANDED AT THE SAME TIME.** At least one paid read of *every* file a provider holds, per reader, per cache-expiry window, so people can read everything and cache it; beyond that, stop counting or taper, from the same reader, per file. Also: **reporting happens on the reader's machine and updates a chain object the provider can never alter**, even though it mints for him. |
| 39 | Fix the self-reported bytes. Clean up the old code. |
| 40 | Delete the obsolete machinery now — development, things can come back if needed. |
| 48+, 68 | **Free tier = 1 GB for now** — ⚠ Lucian's own words were "a free 1GB or even 10GB per life per human" (34); 1 GB was picked by the fleet-footprint measurement and he did not object. His 68 was about the per-pair cap: "let's say 1GB not 128MB?", and the pattern idea. (settled at 68 by the fleet-footprint measurement; 68 also raised the per-pair ceiling to 1 GB and proposed a pattern measure — D1, D5). Denomination was already decided long ago (`UNIT_DECIMALS = 3`) — the open question was precision, and it was not open. |
| 69 | **One paid read per file per cache window, network-wide** (D6). His words: "I would still explore the 'no flat-cap limit' due to my original argument that we limit the reward at 1 paid read per file until the cache of that file expires … in the whole network"; confirmed next message: "Yes on the two things and continue." |
| 70 | **No flat per-pair cap** (D6). "Why would I limit all reads for each account? if a user decides to watch videos most of the day, that could amount to even more than 10GB." |
| 09-22 19:27 | "Ok setup a third box. Cheapest available." (relay-3; cheapest flavour is the standing rule for boxes.) Same message asked for this log: "review the whole session and correctly write down the corrections and decisions we took together in the right order, then again looking at it in reverse." |

### 2026-09-23 — the audit

| when | Decision |
|---|---|
| 09-23 11:08 | Audit "everything in /docs + CLAUDE.md" vs "actual code base"; "some of the /docs files might be obsolete or need reframing." On the heartbeat: "the goal is to get rid of heartbeat" (finish the removal). |
| 09-23 11:15 | **How to split fixing from asking**: "Fix everything obvious that does not change important aspects, for things where I might choose a different option or path ask me at the end." (This is why PROPOSALS.md exists.) |

### 2026-09-26 — eleven answers

Lucian answered a list of eleven. **1–8 were sent to research, not decided**:
"Use the scientific method and principles from PRINCIPLES.md here to research,
test and present options" (2: "Detail it"; 7: "explain to me in detail"). They
became PROPOSALS Q1–Q8, answered on 2026-12-19 (below). Three were decisions:

| item | Decision | Lucian |
|---|---|---|
| 9 | Add relay-3 to the client's bootstrap list | "Yes of course add it." |
| 10 | Move ARCHITECTURE.md's history into a new `docs/HISTORY.md`; keep docs proper and relevant | "Yes make sure to keep proper and relevant documentation." |
| 11 | PRINCIPLES.md: code changes "will be ratified" by operators, not "are ratified" — the vote is unbuilt | "Yes will be. Change it." |
| — | Research constraint | "Make sure that all these options and solutions don't contradic/conflict with each other." (→ the consistency table, now HISTORY.md §1.7) |
| — | Boxes for testing | "You can re-create the 3 boxes if needed for your tests. I will tell you when to stop them." |

### 2026-10-17 — cleanup, the lightweight pass, pause

Lucian's calls in that session. Quoted where his words were recorded; the rest
are from the commit messages written at the time and are marked so.

| Decision | Lucian | commit |
|---|---|---|
| **Delete the snapshot feature** (S23: a fresh node applied any announced snapshot unverified) **and ignore the legacy block synapses** (S24: every `blocks/0..3` message persisted before validation). Option A of the choices offered. Removing the now-dead subscriptions and helpers was done in the 2026-12-15 cleanup as the completion of this decision, not as a new one | "1. A" | `de6546e`; completed `a641b40` |
| **No third-party network services**: fix the ipapi.co lookup and the Google STUN fallback (S22), with the rest of the audit findings | "Fix the rest and continue" | `72346ee` (and `b2188a1`, `301da89`, `2de8266`, `c463830`) |
| **No floating IPs.** Relays rebuilt from zero: cheapest boxes, fresh identities, fresh chain | "we don't need floating IPs"; "no history of the chain needed" | `c650d7f` |
| **No backups of the relay boxes**; identities are regenerated on a rebuild | "no long term backup needed for the boxes" | `b6282d1` |
| **Delete HANDOFF.md**; never recreate a status doc — PROPOSALS.md holds what awaits him | "delete the handoff" | `494acd9` |
| **Comments are concise**; outdated ones removed, narrative moved to the docs | (commit record) | `898721d`, `5173e89`, `07289b6`, `ef2e7d2` |
| **A lighter codebase, structured for AI maintenance** — the large files split one module per area; CLAUDE.md cut to the rules | "make the entire code base more lightweight and structure it in a way that is easier for an AI to develop and maintain" | `4055477`, `f2db515`, `6dcac85`, `b7d40b1`, `59d8bc3`, `d131d48`, `d92c54c`, `e548e0d` |
| **The full Playwright suite is not run on every change** (5a again); the cadence table is in CLAUDE.md | (commit record) | `5e301e7` |
| **Ponytail plugin evaluated, not installed**; its one useful rule ("check for existing code before writing new") went into CLAUDE.md → Conventions | (commit record) | `99878f9` |
| **Work paused; the three relay boxes deleted.** Rebuild: CLOUD.md → *Rebuild checklist* | (commit record: "Lucian paused the work") | `faf53d5` |
| **2026-12-19: relays rebuilt as two boxes** at Lucian's instruction — the cheapest flavour, each with its own IPv4 and IPv6 address, nothing extra (CLOUD.md → *Relay boxes*) | "you can create 2 new vps servers, the cheapest ones available if you need to, they each get their own unique ipv4 address and ipv6 address. You don't need to add anything extra." | 72ba4f3 |
| **2026-12-19: a storage request names at most 2,049 CIDs** — a 16 GiB file in 8 MiB chunks plus its root; holders refuse a longer request, so a larger file cannot be distributed (`MAX_REQUEST_CIDS`, `storage/payloads.ts`) | "2049 chunks is ok as a cap" | `67056fa` |

**Not decided on 2026-10-17, despite code landing:** anything in PROPOSALS
D0–D12. The fixes of that day closed bugs that overlap D0, D7, D8 and D9 (baked
attester candidates, bounded gossip observations, incremental publish,
per-signer ordering). Lucian decided D0, D7, D8 and D9 on 2026-12-19 (below);
the incremental shard publish (`72346ee`) is not covered by D8 and is still not ratified.

---

### 2026-12-19 — answers on PROPOSALS D0–D18

Lucian's answers to the walk-through of PROPOSALS.md. "Everything else I go
with your recommendation" covers the rows marked *(recommendation)*.

| decision | his words | built |
|---|---|---|
| **D1 — yes, with a wipe**: bound `storage-settle` claims (R0) and apply timestamp rules T1/T2 *(recommendation)* | "Everything else I go with your recommendation" | R0 `650b6ca`, T1 `fbe29e0`, T2 `fe61404` |
| **D0 — yes, as proposed**: attestation v2 (network, account key, issue/expiry), one open-identity check in `addBlock`, light verification and relay admission; trusted attesters = baked keys per network, k = 2 *(recommendation)* | ditto | `dbdd4bb`, F1 slot binding `e7aebd1` |
| **D6 — yes**: the publisher releases at 5 proven assigned failure domains *(recommendation)* | ditto | `7600428` |
| **D7 — yes**: liveness evidence is the owner's own observations; receipts become nominations *(recommendation)* | ditto | `9af3492` |
| **D9 — yes**: timestamp rule T1–T5, 5 min skew *(recommendation)* | ditto | T1, T2 with D1; T5 with D0 (`dbdd4bb`); T4 `0a35e53` (salted ring discovery, grace from min(claimed, first seen)); T3 stated with an audit (ARCHITECTURE §4.5) |
| **D10 — yes, after D1 and D0** (D3 is rejected, so the cap it waited for is one human = one account, which D0 enforces) *(recommendation)* | ditto | `8b93f72` — every app read path reports through `SmokeStore.readBlock` to the read economy (credit + receipt, demand, repair); self-serve mints nothing; providers recognised held or discovered. No per-reader cap added. Found on the way: `4462c77` (a throwing signer corrupted the accumulator) |
| **D12 — ratified**: the 2-frame debounce on close-eyes stays *(recommendation)* | ditto | `9ccd1ae` |
| **D15, D16 — yes**: check a G2 claim's sender arithmetic; defer a receive's credit until its source is held *(recommendation)* | ditto | `e1b41c9` — D15 as "carry enough of the chain": the send's parent, not the prefix (bounded packet); D16 with a send spending pending credit kept but not offered until the credit releases (backing). Residual → PROPOSALS D19 |
| **D18 — yes**: a capped claimant set per held CID *(recommendation)* | ditto | `84efac6` (cap 16; an attested open block displaces an unattested claim of a full set — an addition, see PROPOSALS D18) |
| **D5 — align the code on 1M UNIT** (#34); the burn-binding question is closed, not a concern | "fix the constant but the 1M unit for 100GB for 83 years, that's not a concern, ignore it" |`ba52927` |
| **D3, D4 — rejected: no per-human read cap.** One human = one account *is* the cap; recruiting many humans is the hard part | "don't cap it, the one human one account is the cap, it's hard to convince many humans to do this, you keep missing this strength" | — |
| **D13 — rejected**: no live landmark overlay | "don't add it" | — |
| **D17 — deferred** until everything else in PROPOSALS and the rest of the work is done | "defer this until we finish everything in the proposals and everything else we need to do" | Built anyway 2026-12-19 with the relay rebuild: Caddy terminates TLS on both relays (CLOUD.md, SUPERNODE.md → *TLS termination*) |
| **D14 — yes, both**: one randomly picked relay judges the whole camera session as WOTLK.FUN's `face/` does (frames streamed; the relay computes the descriptor), and a second randomly picked relay spot-checks a few frames it requests (client hash-commits to every frame). The pick derives from a value neither side controls (request id ⊕ latest finalised block). Earlier: **open, leaning to server-side judging as in WOTLK.FUN** (`face/`: frames streamed, the service judges and computes the descriptor). First answer was "keep the current one", given before he learned liveness is judged only in the browser; he then pointed at WOTLK.FUN, asked "do it, or we can do both?", and suggested one randomly picked judge instead of many attesters | "unless you have a better idea … the current one is fine"; then "You can check how I did it in … wotlk.fun … do it, or we can do both? … we don't need many attester nodes, but rather a safe way to randomly pick one"; then "D14 - yes both" | **Built 2026-12-20 for account creation** (`relay/judge/`, `src/core/judge-protocol.ts`, `src/network/judge-client.ts`): judge + independent spot-check, consensus requires `personhood-judged` ×1 + `personhood-spotcheck` ×(k−1). No finalised-block source exists, so the pick is commit-reveal over the relays' ticket nonces. Recovery built the same day: each custodian releases its share only on its own judgement (judge: the session; checker: its own draw), never on a client descriptor (ARCHITECTURE §10.3, §13 S41). Details: ARCHITECTURE §10.6 |
| **D8 — yes, conditionally**: only where removing a broadcast cannot stop a new user from requesting what they need. The per-topic check (*D8 reader check*, HISTORY §2.8) was then **agreed**: build each relay "ask" first, move the readers, then unsubscribe; keep `relays` | "check to see if this would stop new users from requesting things, if done safely, then I agree"; then "I agree with the rest" | `3f867ab` lockouts, `c0fd560` files, `ba488e2` generation, `218ba35` + `e5cfbea` presence, `145b2aa` peer-addrs, `d4aa3c1` storage requests/receipts, `0115feb` signal-topic mirror, `ff78a74` signal order, `1699b08` presence re-ask, `1ac267b` requests on the signalling channel (HISTORY §2.8). `relays` kept. No `/peer-addrs` endpoint: no reader needed one |
| **D2 — yes: storage is paid from the storer's own balance**, on the account's own chain, beyond the free 1 GB. The charge is **burned** (destroyed), as #34 says, not paid to providers — providers earn by minting from served reads | "D2 - pay yes"; asked where paid UNITs go: "it's important" — answered: burned, nobody receives them | `bc213c3`, `54777f5` — storage as account state (`storedBytes` on every block, `storage-commit` with a Merkle-sum root), lazy accrual charged on the storer's next own block, capped at its written balance, burned; settle mints only; custody follows coverage (owner-side; holder gate = ARCHITECTURE §13 S36) |
| **D11 — option a**: probers publish signed calibration results, counted once per account (one account = one human) | "I agree with the rest" | `fb6700b`, `2785208`, `90d100f` — signed results posted to and asked of the relays (`/calibration`), each prober's open checked under the consensus rule, the 3rd-highest knee of distinct attested accounts credited (ARCHITECTURE §8.3). The large-file half followed on 2026-12-20 (next table); residuals §13 S39 |

### 2026-12-19 — chain retention (research: research/2026-12-19/chain-retention.md)

| decision | his words | built |
|---|---|---|
| **Payment history is kept 10 years per account**; binary block encoding first (≈ 6× smaller), then a yearly signed checkpoint per account | "1. I agree" (to: 10 years, binary first, then the checkpoint) | **Step 1 (binary) built:** `375d461` codec (hash and signature unchanged, still over canonical JSON; strict decoder), `1329baf` every store and the wire, `8f6e0c8` measured — a send is 258 B, its gossip 1,382 → 259 B, relay record 1,665 → 270 B, IndexedDB row 1,559 → 445 B (ARCHITECTURE §4.1.1). **Step 2 built 2026-12-20** (ARCHITECTURE §4.6): the checkpoint (a `checkpoint` block on the account's chain, k-cosigned by the baked attester set, 583 B), D19 closed, S37 bounded. Pruning not built (plan in §4.6); the 10-year / 1-year periods are parameters (`PAYMENT_RETENTION_PERIODS`, `checkpointPeriodMs`: one hour under `STORAGE_TIMING=fast`) |
| **A send never received before its window closes is returned to the sender** | "Return it." | Superseded by D21 (2026-12-20, evening): a send waits until it is claimed or recalled, and nothing is returned automatically |
| **The checkpoint chain is kept forever** (~1 KB per account per year) — the "concatenated record" | "Yes" | Each checkpoint names the previous one (`seq`, `prev`; the open is the 0th). MEASURED 583 B binary / 595 B relay record per checkpoint (ARCHITECTURE §4.6). Nothing is pruned yet |
| **Only payments (send/receive) are pruned**; NFT, update, open and storage blocks are kept | "Only payments." | — |

### 2026-12-20 — residuals, calibration, repeat reads

| decision | his words | built |
|---|---|---|
| **D11 large-file half — build it**: a prober times a download of one of its own files that the provider holds (no hosted calibration file; stays `O(own)`) | "measure" (the file is my reading — he can correct it) | **Built** `be87feb`: 3 × 1 MiB ranged reads of an own block at the holder, timed from the first byte (floor 128 KiB, both MEASURED), signed on the same result, 3rd-highest of distinct attested probers; read by `planBySaturation` as `min(knee, throughput × W / S)`; ≤ 8 legs per prober per window, none once 8 probers carry a rate; never a paid read (ARCHITECTURE §8.3, §13 S39 (d)/(e)) |
| **D11 — a provider that tops the ladder is credited at the top rung**, not treated as unmeasured | "confirm" | `fb6700b` |
| **#69 enforced exactly: one paid read per file per reader per cache window** — a re-fetch inside the window earns nothing (was geometric ½, ≤ 2×) | "sure" | `f795dff` — see row 69 below |
| **S39** — (a) a 3-account ring and (c) an unbound prober are accepted; **(b) fixed**: a relay keeps the per-provider results chosen by a keyed hash, not the freshest | "go with your recommendations" | (b) built `187afc7`: `probeSlotRank` / `probeSlotFor` (`content/probe-result.ts`), relay and client book alike (ARCHITECTURE §13 S39) |
| **S38** — **(f) fix now** (the ticket request signed by the account key); **(e) fix after T1** (an earlier no-face abort, cut-off from real traces); (a)/(b) wait for committee randomness; (c), (d), (g) accepted ceilings | "go with your recommendations" | (e) built 2026-12-24: setup ends 20 s in without a first face (`FIRST_FACE_TIMEOUT_MS`), residual in ARCHITECTURE §13 S38. (f) built `bab0f69`: `signTicketRequest` / `checkTicketRequest` (`src/core/judge-protocol.ts`), verified in `relay/judge/service.ts` (ARCHITECTURE §13 S38) |
| **D19 (S34) — closed by the yearly checkpoint** (balance + pending credit countersigned by holders that validated the prefix); accepted until it is built | "yes" | **Built 2026-12-20**: the countersigners are the baked attester relays at the identity k (no validator population exists; who they are and what one or k − 1 of them can do: ARCHITECTURE §4.6); each cosigns only its own replay of its archive under the holder rules; a light claim step-checks the history since the anchor and needs the send covered by the anchor's pending + every rise since. The `it.fails` pin passes. An honest client also checkpoints before a send that spends credit received since its anchor, or past 256 blocks — more often than yearly (see PROPOSALS D20) |
| **S37 — accepted residual**; the checkpoint bounds it (nothing can be dated before a signed checkpoint) | "go with recommendation" | **Built 2026-12-20**: T6 — a checkpoint's timestamp lies inside each cosigner's ≤ 15-min window — plus T1 and the checkpoint's own storage charge (ARCHITECTURE §4.6) |
| **The checkpoint is hashed and signed over its binary form** — the codec becomes consensus-critical for checkpoints | "your recommendation" | **Built 2026-12-20**: cosigners sign the statement's bytes; the block carries the record's exact bytes; the decoder accepts one encoding (`engine/core/checkpoint.ts`, ARCHITECTURE §4.6) |
| **The built app is served from the relays' https hosts** (testnet convenience, so T1 runs from a link) | "yes" | CLOUD.md → *App* |
| **S40 — gate `POST /presence` on an archived attested open** (not the self-signed directory record); the race (a beacon before its open) is a distinct refusal the client retries. The directory itself is NOT gated in the same change (reasons: ARCHITECTURE §13 S40 (c)) | "go with recommendation" | `f4fae1c` (ARCHITECTURE §13 S40, SUPERNODE `POST /presence`) |
| **`DISCOVERY_LISTED_MS` — measure it** (3 re-post periods, 90 min, set by assumption) and set it from the measured tail if the data allows | "measure if you can" | **Measured, kept at 90 min** — the data cannot set it yet. Local stack (fast clock, loopback, 3 foreground providers, 40 min): **n = 492** re-post gaps, p50 = period + 9 ms, p99 = + 24 ms, max = + 47 ms, none lost — the client's timer adds nothing, but loopback loses nothing and Playwright cannot hide a page (background throttling not simulated). The boxes never logged presence; they now log counts + gap quantiles per sweep (`[Presence]`). Rule (`sim/presence-repost-gaps.ts`): set k periods from P(gap > k) ≤ target once n ≥ 3/target (3,000 field gaps for 0.1 %); ARCHITECTURE §8.4 |

### 2026-12-20 (evening) — checkpoint cadence, recovery and directory residuals

| decision | his words | built |
|---|---|---|
| **D20 — checkpoint cadence as built**: yearly by the owner's own clock, before a send once 256 blocks have passed since the anchor, and before a send the anchor does not cover; when pruning lands, keep forever only the first checkpoint of each period | "D20 - ok" (after "you decide") | `a3977b1` (cadence); the keep-first rule lands with pruning |
| **S41 (a) — accepted**: a rogue custodian picked as judge can replay frames kept from an earlier session; opening the account still needs the PIN | "GO with your recommendations" | — |
| **S41 (d)/(e) — a relay-side face rebind**: a live judged session + an account-key signature + the PIN, and the new face must still match the bound face (gradual ageing passes; a thief holding key + PIN cannot swap in their own face) | ditto | (e) **built 2026-12-24** (`relay/face-rebind.ts`, purpose `rebind`; ARCHITECTURE §10.6): the new face is added beside the original, never instead of it, once per human per 180 days (Claude's numbers). The PIN is checked on the device: a relay cannot. (d) not: a relay holding no face has nothing to match against |
| **S39 (e) — keep the 8-prober cap** on throughput legs; the residual (8 attested accounts keep a provider's large-file figure low → more copies, never below the floor, never earnings) is accepted | ditto | `be87feb` |
| **S40 (c) — gate the account directory on an attested open**, with a bounded holding area for records that arrive before their open | ditto | `d50ba19` (ARCHITECTURE §13 S40 (c), SUPERNODE `/resolve` and limits) |
| **Checkpoint cosigners = the two baked relays, one failure domain — accepted for testnet only**; must change before mainnet (the scale-correct version: the account's k archive holders cosign; exclusivity for D21 needs k > n/2) | ditto | — |
| **D21 — a send waits until claimed; the sender may recall it after 360 days** (by the sender's own clock — both timestamps are the sender's, so T3 holds); the recall is a vesting period, not a fault. The countersigning relays referee claim vs recall: each signs at most one outcome per send (exclusivity needs k > n/2). **At 10 years a send neither claimed nor recalled goes to a universal basic income pot**, shared equally per verified human per period, folded into the yearly checkpoint (one field, ~8 B per account per year; missed periods caught up at the next checkpoint; unclaimed shares roll over). Not "lowest balances" (needs a global ranking — O(N) — and is gamed by moving money), not burn, not return to sender | "maybe waits, sender can recall after 360 days … an automatic vesting mechanism"; "No" (to return at 10 y); "folded" | **Built 2026-12-20** (needs a wipe): `recall` block + k-cosigned outcome, referee exclusivity enforced (`refereeQuorumError`: 2k > n, today 2 of 2), pool in the checkpoint's `pooled` list, UBI share as checkpoint v2 fields (`ubiThrough`, `ubi`) from the cosigners' pot table; ARCHITECTURE §4.6 *D21*; residual exposure §13 S42 |
| **Pruning**: a send/receive older than 10 years is deleted once resolved (claimed, recalled or pooled); only the first checkpoint of each period is kept forever (D20) | follows D21 | **Rule + measurement built 2026-12-20, re-cut 2026-12-21** (`engine/core/pruning.ts`, `stale-source.ts`, `sim/chain-retention.ts measurePruning`): age is read between two cosigner-dated checkpoints, never on the payment's own timestamp; 33 → 8.0 MB per account at 50 y over the human mix, 309 → 74 PB per copy at 10¹⁰. **No store deletes yet**: every store replays genesis-forward (ARCHITECTURE §4.6 → *Why nothing deletes yet*: eight of nine prerequisites built by 2026-12-24) |
| **Sub-accounts — wire them in now**, each counted as the same human | "ok" | **Built 2026-12-20** (needs a wipe): `sub-open` genesis (main-key delegation, no mint) + `sub-revoke` on the main's chain; `rootOf` collapses UBI, face/Sybil (no attestation, no slot), failure domains; NOT the distinct-reader floor (S4 — needs receipt-carried proofs) or governance (unbuilt); ARCHITECTURE §10.7 |
| **Sub-accounts: subdomain names `home.luci`; the main has full authority (create, revoke, recover/move funds); sub-accounts double as per-device accounts** (supersedes #32's `lucian.subaccount1`) | 2026-12-20 evening, via the coordinator | **Built**: names `label.main`; authority = a main-key-signed block on the main's own chain (never a cross-signer timestamp); one chain per device; Devices card (create on this device, list, revoke) — QR linking of another phone or computer built 2027-01-01 (ARCHITECTURE §10.7) |
| **Manifest binary encoding — wire it** (with the next wipe) | "ok" | **Built** (`src/network/smoke/manifest-codec.ts`): the stored and wire form of every file manifest, public and private (encrypted as a whole), one encoding and a strict decoder — raw 32-byte digests, chunk sizes derived from one `chunkSize` and the AES-GCM overhead. MEASURED: a 3-chunk manifest 120 B vs 2.5×+ as JSON. Old JSON manifests no longer decode → wipe (ARCHITECTURE §8.1) |
| **Throttle by reputation — dropped**: "we need a trustless system" | "no don't go this route" | — |
| **Other burns — none now**: a second (dApp) layer, after the project | "no ideas needed … that's the dApps layer" | — |
| **Derived per-pair ceiling — dropped** (moot since D3 was rejected) | "ok" | — |
| **An idle-balance charge — write it up**: his opening idea is 50 % on accounts above 2M UNIT (twice the signup grant); open: once or yearly, whole balance or the excess, burn or the UBI pot, per human (sub-accounts summed), exempting recent earnings | "Yes, perhaps a 50% tax starting with accounts that have more than 2M units" | — |
| **Research queued** (one at a time, as PROPOSALS with numbers): streaming storage payments (bandwidth, protocols, overhead, storage across device types, chain cost — "if it slows the blockchain in considerable ways maybe not worth it"); account labels for moderation (e.g. PORNOGRAPHY: counts visible, users build their own filters); multi-device custody ("how do others do it?"); governance (a vote on a locked release hash, 30-day periods, 50 % + 1 of active users, self-deploying on approval, 12 consecutive fails for one hash = never eligible again — "active" and its relation to Principle 3's "node operators" still to clarify) | his answers 4, 12, 13, 14 | — |
| **The September earnings target — open**: he suggested 1 UNIT/day per TB; that pays for holding, which #33 rules out; recommended: keep #35's ratio (storing 1 GB beyond the free tier costs what serving 10 GB earns — the live rates match), measure real earnings on testnet | "No idea if that number is based in anything important … What do you think." | — |

### 2026-12-21 — pruning scope, the 2M charge, deploy

| decision | his words | built |
|---|---|---|
| **Provider settle records are pruned too**: summarised by the checkpoint, deleted after 10 years like payments (supersedes "only payments are pruned" for `storage-settle`; NFT, update, open and other storage blocks stay) | "ok" | **Evidence + the sound part, 2026-12-21** (`b7c4fe4`): a dropped settle pays the same receipts twice on the holder that dropped it and is refused on one that kept it (`content/settle-pruning.test.ts`), so "summarised by the checkpoint" means the whole per-reader baseline map in the statement — a format change and a map that only grows: **back to Lucian, PROPOSALS D26**. Built meanwhile: `prunePlan` drops a settle only once every baseline it set is carried by a later kept one; MEASURED that frees 0–6 % of old settles unless every reader keeps returning. Nothing deletes |
| **Pruning prerequisites, chosen by Claude within the decided goals** (Lucian may object): a send covered by a sender checkpoint ≥ 10 periods later never backs a receive (keeps S33 closed once receives are dropped); apply-from-checkpoint with a checkpoint-rooted accumulator; the kept yearly checkpoints link to each other | "Unless you object, I'll build these" — no objection | **The stale-source rule is built, changed** (2026-12-21, `ed1ecfd`): keyed on the sender's checkpoints it does not close S33 (the sender never checkpoints again) and un-credits honest old receives; built on the RECIPIENT chain's permanent checkpoints instead (`engine/core/stale-source.ts`; ARCHITECTURE §4.6, SCREENING §29), with S33 as a credit rule and the per-claimant guard (`971742f`, SCREENING §28). Consequence: a send unclaimed a retention past the recipient's previous yearly checkpoint can only be recalled or pooled. **The rest built 2026-12-24** (statement v4): the checkpoint-rooted accumulator, apply-from-checkpoint and what such a holder fetches, the kept-checkpoint links, D27, bounded relay indexes and referee table, the persisted UBI pot. Left: settles (D26) and the deletion itself. No store deletes |
| **S42 fixed** (the residual D21 exposure, as designed 2026-12-20) | follows D21 | `31efa52`, 2026-12-21: a receive first seen past its source's recall horizon waits for k referees' signed `claim` answers (ARCHITECTURE §13 S42, residuals (a)–(c)) |
| **The 2M-balance charge — NOT decided, needs more work**: his concern is scale ("for 1B or 10B users this might be problematic"). His draft: 50 % of the part above 2M, each time a main account crosses it, shared to every main account, paid only once a share is ≥ 1 UNIT; sub-accounts receive nothing | "needs more work" | — |
| **Paying for holding (D22) and faster settlement (D23) — NOT decided**, under research (`docs/research/2026-12-21/`); options discussed: mint per GB held (unsound at any rate with 10–30 copies), co-holder audits (his idea — adopted as the checker), quota in kind, transfer of the storer's fee to its holders | "We need to work on this more." | — |
| **Deploy D21, the UBI pot, sub-accounts and binary manifests with a testnet wipe** | "sure" | generation 8, `da6caea`, 2026-12-20 22:35 UTC |
| **Both relay boxes removed**; CLOUD.md keeps what is needed to recreate them | (commit record only, no verbatim message: "at Lucian's instruction") | `eb2e589`, 2026-12-21 |

### 2026-12-24 — NFT custody, revoke cuts, final credits, the 2M charge, counting, governance

His words cover the list as a whole: "I go with your recommendations for most", with one change, on D30's turnout.

| decision | his words | built |
|---|---|---|
| **D24 — an `nft-receive` counts only once its `nft-send` is held or proven**; pending until then, never refused; the claim flag is per recipient | "I go with your recommendations for most" | **built 2026-12-24** (ARCHITECTURE §4.2); a received token needs one checkpoint of its holder before it is sent on |
| **D25 — a `sub-revoke` may not cut below the sub's last block covered by a cosigned checkpoint of the sub** | same | **built 2026-12-24, in another form** (ARCHITECTURE §10.7): checked by each node alone the rule depends on arrival order, so the revoke carries the referees' cosigned cut; they also refuse a cut below a payment already claimed |
| **Referee signatures (revoke, recall): a majority of the relays, more than half, not all of them.** With two relays that is both; with five, three | "If you require 1/2 that's 50%, so yes, most of them instead of all is the right approach." | the rule 2k > n is built (`refereeQuorumError`); at two relays it means both |
| **D27 — a credit covered by the recipient's own checkpoint is final** (statement v3 commits the receives still pending) | same | **built 2026-12-24** (ARCHITECTURE §4.6 *D27*), with the kept-checkpoint links; nothing deletes yet |
| **D28 — the idle-balance charge**: half of what a credit lands above 2M, written in that block; the account's own unresolved sends count towards the level; 62,500 UNIT line per sub-account; the charge is burned; the 10-year pot follows the same answer (burned rather than summed). **Build only after the earning rates are set and the model is re-run** | same | — (waits for the storage/reward decisions) |
| **D29 — counting humans**: the sum of the attesters' signed open logs; "active" = a cosigner-dated record in the window; active counts by sampling with the error shown, never sums of money; the global face registry (D0b) before more attesters | same | — |
| **D30 — governance**: bar 50 % + 1 of the humans active in the past 30 days; sampled tally (≈ 53 %) until exact counts exist; the sponsor rule replaces the 12-fail bar; emergency fixes only switch off and lapse unless confirmed in 30 days; an attester-set change needs 2/3 of older accounts; advisory until the attesters are independent parties (Principle 3's wording changes then) | same | — |
| **D30 turnout — the vote is built into the app**: when a new version or fork is presented, people cannot use the software until the vote is answered; this **replaces delegation**. Confirmed the same day ("I agree with the modifications to the voting idea"): each person is held until they have voted themselves, not until the whole network reaches 50 % + 1 (that would let one proposal stop everybody). The gate is the official app's, not a consensus rule: a modified client can skip it, and a person who skips still counts as No | "if we build the vote into the software, basically when a fork or new version is presented, people are blocked to use the software until 50%+1 from the active users in the past 30 days vote yes or no. Then the turnout is solved." | — |
| **D30 window and who counts** (supersedes "active in the past 30 days"): voting stays open 30 days and is shown to everyone, each person held individually; the group is everyone who used the software on at least **10** of those 30 days, **plus everyone who voted**; a proposal needs Yes from 50 % + 1 of that group. Every vote counts equally; the 10 days only decide whose missing vote is a No; people away who did not vote are not counted. Implementation notes by Claude, not his words: a day counts by a relay-countersigned stamp, never the account's own clock (D29); someone with 10 days and no vote counts as No | "keep the voting open for 30 days instead and show it to everyone, blocking them individually, after 30 days, we count the votes from people that have been online at least 50% of the time, meaning 15 from 30 days in some way using the software. Something like that?"; then, on hearing that 15 leaves out people online about twice a week: "Make it 10 days then."; to adding everyone who voted, so nobody is left out: "I agree." | — |
| **Storage and reward decisions go last** (D22, D23, D26, the earning rates): popular files may need far more copies than the cap of 30, so that part is redesigned and measured first | "we may need way more copies for big demand files and it needs refactoring" | — |

### 2026-12-24 (later) — one human beyond two relays (D0b), checkpoint starts (D31), lost devices

His words for the list: "Your recommendations go for all, except for 1, research better face models, sure, but they cannot be orders of magnitude bigger in size and max a few times slower." And: "About the deletion of faces, make sure this does not happen when new versions of the software are voted in, updated."

| decision | built |
|---|---|
| **D0b.1 — a better face model is to be researched**, free licence, not orders of magnitude bigger than today's and at most a few times slower. The second, independent check that was recommended with it was **not** taken up: not decided | — |
| **D0b.1, settled 2026-12-25 ("GO ahead") — the face model is chosen**; the choice, its fallback and its evidence are in the private research repo (D0b.9). The match threshold 0.90 is provisional until it is set on our own webcam captures. No second check was decided | built 2026-12-25 (`src/core/face/sface.ts`; the model's name is stored with every face) |
| **D0b.2 — a person wrongly refused is let in, without the signup grant, UBI share and vote, until a further check clears them**; 3 accounts per face stay on testnet until that exists. What that further check is depends on D0b.1 and is open | — |
| **D0b.3 — three relays with 2 signatures while Lucian runs them all; four with 3 before anyone else runs one** (relays on one provider count as one). Corrects D29's "registry before more attesters": three honest relays at k = 2 need no registry | — (creating a server still needs his go-ahead) |
| **D0b.4 — people can enrol while one relay is down**, when the drawn relays confirm it is unreachable | built 2026-12-24 (`relay/judge/absence.ts`) |
| **D0b.5 — relays never share faces with each other** | true today |
| **D0b.6 — a network reset erases the testnet faces; a new version, voted or updated, never does.** Applies to every relay store and key: an update that cannot read a file stops, it never starts empty. A new face model must not cost anyone their enrolled face | **built 2026-12-24** (S59, S61) |
| **D0b.7 — direction for billions**: faces split across groups of 5–7 relays, each group applying the majority rule; comparing without seeing the faces comes later. After D0b.1 | — |
| **D0b.8, 2026-12-25 — at sign-up only masks and sunglasses are to be refused; fringes, headscarves and turbans are always accepted** | the app asks for it; **not enforced**: no check tried was reliable and fair enough to refuse people on. Whether either passes the liveness steps at all is a T1 step. 2026-12-26 ("Yes, build it in log-only mode"): the judge logs whether the picture changes when the eyes close, each person against themselves (`face/eye-patch.ts`); making it a gate is a later decision, and the checker must then measure it too |
| **D0b.9, 2026-12-26 — the face model, its specs, statistics and test results stay out of public documentation, and since this repository is public, out of its docs too** ("Yes, can you create a private repo?") | the reports, figures and measured counts moved to the private repo `GratitudeTokenWorld/neuron-web-private`; rule in CLAUDE.md. What stays because it must: the code and weights the app runs, and the licence notice beside them. Older commits were left as they are |
| **D32 (a), 2026-12-26 — a reader finds a file's holders from a list the owner signs** (only holders it has proven); relays hand it out on request ("FOr 1-3 I go with your recommendations") | built 2026-12-26 (ARCHITECTURE §8.5): public files only, holders named by key and never by address. Checked by unit tests and by three browsers on one local relay. On both cloud relays since the same day (probe passed). **Unverified:** a browser reading through them, two relays passing lists to each other outside unit tests, any network large enough to show the gain, and the limits, which are assumed |
| **D32 (b) — popular public files are passed on by devices that already offer storage; everyone else only if they switch it on; private files never** | — |
| **D32 (c) — the limit of 30 copies stays until (a) and (b) work, then rises with the distinct verified humans seen reading** (rate to be measured) | — |
| **D33 — node storage must be flat and as fast as an S3 bucket or faster, above all on Linux nodes**, ~~and an operator may plug in real S3 or S3-compatible accounts~~ ("We must offer flexibility"; **narrowed 2026-12-27**: only an S3-style server of the operator's own, no rented storage, below). How, agreed 2026-12-26 as PROPOSALS Part 14 recommends (that part is in git history; its content is in ARCHITECTURE §8.6) ("Handle the rest of the Fast storage and S3, plus the two risks"): our own packed store, the S3 protocol, a disk in front of an account, a spending limit, and accounts shared by several nodes counted as one copy. The 2026-08-10 rule stands: never a default, never required | **Partly built 2026-12-27**: the node program, with a local disk or one in front of an S3 account, a spending limit, and servers sharing an account counted as one copy (ARCHITECTURE §8.2, §8.6, STORAGE-NODE.md), run against floci; the packed store is used by nothing yet, and one file per block stays the default (`research/2026-12-26/pack-bench.md`). |
| **D33.1, 2026-12-26 — a storage node on a server runs under a device account (a sub-account), never a main key**; its earnings are forwarded to the main account; a stolen server is revoked ("I agree with your recommendations", design: `research/2026-12-26/storage-node.md` §3) | **Built 2026-12-27** (ARCHITECTURE §8.6, STORAGE-NODE.md). The forwarding went on 2026-12-29: pay is counted per person and only the main account collects it, so nothing arrives on the server |
| **D33.2 — a provider whose human cannot be shown does not count as a copy** until it is; it may still hold and serve. Ships together with "only PROVEN hints merge holders": either alone makes an attack easier (same file, §5.1–5.2) | **Built 2026-12-26** (ARCHITECTURE §8.2), in the app the relays serve since the same day |
| **D33.3 — a node whose download limit is used up is not counted for new files, and stops counting for existing ones once paused longer than a lease** | **Built 2026-12-27** (ARCHITECTURE §8.2). A server that is only full still counts, since it serves everything |
| **D33.4 — several servers of one human stay one copy per file.** It is the only bound on fake copies: a shared account nobody declares cannot be detected | **Built 2026-12-26** with D33.2: it now also covers holders known only from the relay page |
| **S68, 2026-12-26 — accounts that share a device stay one copy only while the device goes on proving it**; the link lapses after one storage lease ("Ok I agree with the fix.") | **built 2026-12-26** (`27fe845`, ARCHITECTURE §8.2, §13 S68); the device also renews its key daily. Live the same day |
| **D34, 2026-12-26 — what a person sees while a face check, sign-up or recovery runs is generic** ("Calculating…", "Checking…"), never how it works: "why does it say making face template and checking XX frames? the user should not see that". Errors say what to do, not which part failed; the log tab keeps the details | built 2026-12-26 (`core/camera-status-text.ts` and its test) |
| **D14 — the head turn is 5 % easier** (15 % first, then "make it just 5% not 15%, it's too much"; after two people timed out on it) | `YAW_DELTA` 0.209, `SKEW_DELTA` 0.1425 (`face/challenges.ts`); a timed-out action now logs how close it came |
| **D14 — low light fails the head turn, on purpose; a blink while the check learns the relaxed face does not count** ("it's a good way to avoid low light situations"; "ignoring blinks can stay"). Someone who turns so far that their face disappears is told to turn back; the test itself stays as strict | built and live 2026-12-26 (`f593cc6`; `face/calibration.ts`, `face/cues.ts`) |
| **D31 (a) — a client starts from a checkpoint only for accounts it follows**; its own account uses the full history while a relay has it; relays that cosign checkpoints never start from one | built 2026-12-24 (`src/network/node/chain-starts.ts`) |
| **Many relays: each account has a small referee group assigned by a fixed rule from its ID**, and more than half of that group signs; never "the relays that know the account" (an account could choose its judges). How a group changes when a relay leaves for good is open | — (today the group is the whole baked set) |
| **Revoking a lost device also covers the NFTs on it** | **built 2026-12-24** (ARCHITECTURE §10.7) |
| **2026-12-26 — the two relays rebuilt** on a fresh network, generation 9 ("Start the 2 nodes again"; CLOUD.md → *Relay boxes*) | built `47ca823`; updated in place the same day, last to `f593cc6` |
| **2026-12-28 — both relays removed** ("remove the 2 relays for now"), and the same evening allowed again, deploys included ("You can create the server nodes and deploy as you please to continue.") | CLOUD.md → *Relay boxes* |
| **2026-12-28 — the face check is accepted as it is**: "The face-check is good enough consider all tests passed." No more camera tests are asked for; the turn limits stay | TESTPLAN T1, T5 (accepted, not run row by row) |
| **2026-12-28 — a lost copy is replaced as soon as possible.** "The storage feature should be a dynamic system where copies are made as soon as possible for meeting the min 10 copies or more copies for popular files, so that downside is really bad and we must find a solution for it." (The downside: one lost file among many was noticed in a week, up to six.) | Built the same day while the owner's device is on: one question an hour covers all files (ARCHITECTURE §8.2, item 0). While it is off: designed, not built (`research/2026-12-27/pay-for-holding-by-random-checks.md` → *The owner away*) |
| **2026-12-28 — a refusal means the device does not have the file**: "Refusals should automatically mean the node does not have the file." No second chance; replaces the earlier proposal to only measure refusals | Built for what the owner itself is told (`spot-checks.ts`, `data-checks.ts`, `shelf-checks.ts`). For a refusal told to a reader: how, without a stranger's word costing an honest device its place, is in the same draft, (b) |
| **2026-12-28 — picking the holders is first in, first out, "but respecting the uniform and high free space priority distribution"**: distance first, then free space, then who waited longest | Measured (`engine/sim/placement.ts` → `queued`). Distance and free space wired 2026-12-29 (`selection.ts` → `pickSpread`). The line is built on the branch `storage-pay`: what each person was given lately, counted by the relays from what newly appears on the shelves holders sign, not the devices' own word (`engine/content/intake.ts`; ARCHITECTURE §8.2) |
| **2026-12-28 — the storer's fee works like an escrow** ("When to get paid, should work like an escrow"; before that: "not sure"). **Its terms, agreed the same day ("Yes")**: the fee is locked for 30 days; a day a holder passed is its own for good, collected once a month; a missed day goes to the device that takes the copy over, or else back to the storer; deleting early returns the days not yet begun; the storer never judges a holder's day; extra copies stay outside it, paid in new UNIT | Built on the branch `storage-pay`, not deployed: the lock, the lines, the day's statement, the close and the collecting (ARCHITECTURE §9). The extra copies are not (step 9), nor is paying a stand-in (step 7) |
| **2026-12-28 — the holders of a file watch each other**, and make a lost copy again while its owner is away ("The devices watching each other is fine") | Built 2026-12-29, attacked before and after (`storage/watch.ts`, `storage/stand-in.ts`; ARCHITECTURE §8.2, item 0). For it a signed list of holders now counts for a year instead of 15 days, and a deletion is remembered for two years instead of 30 days (told to Lucian with the build, not decided by him) |
| **2026-12-29 — how a check becomes a payment, nine answers** ("Yes to all except for 5"). (1) A tenth of what holders earn is burned. (2) With fewer than 20 people only the relays check; this replaces the 2026-12-27 rule that one passed check is enough. (3) Relays note when a device last got a new file, for first in, first out. (4) Space pays for space 1:10 **before** the burn: 10 GB held pay for 1 GB. (6) A day that cannot be drawn, because a relay is missing, pays nobody and the fees go back. (7) Relays may see who stores for whom and how much, never file names. (8) Seven failed days in a period cost that device its pay for it; the person gets no new files for 30 days on any device. (9) Added bytes cost three days extra at once, burned | Built on the branch `storage-pay`, not deployed: 1, 2, 3, 4, 6, 7 and 9 (ARCHITECTURE §9). For 3 the relays note how much and when, not only when: a date alone could be reset with one byte. **8 is not built**: a day without two passes is only unpaid (step 8 of the draft). As designed it cannot reach a device that knows what it lacks and hangs up instead of answering; to be told to him with the reset. **(4) has a cost that was not told when it was asked**: the burn on the whole amount was also what made self-made files dear for a group larger than the strangers whose files it holds ([draft](research/2026-12-27/pay-for-holding-by-random-checks.md), *The four open parts*); to be put to him before the reset |
| **2026-12-29 — pay nobody collects within 12 periods expires**: "we need to choose the action that keeps the blockchain smallest and fastest, additional transactions or operations might go against this." The fee left the storer's lock when the day passed, so expiry writes no block, needs no pot counted by the relays, and lets them drop the row. The same measure applies to the rest of the payment: fields of blocks written anyway, no new transactions | Built on the branch `storage-pay`: pay comes in with a checkpoint written anyway (`network/node/checkpoints.ts`), and the settle block, its receipts and the forwarding of a server's earnings are removed (HISTORY §5.2) |
| **2026-12-29 — the reset for storage pay**: "You can erase everything but must find solution for the remaining issues." The issues put to him: made-up files stored within a group are nearly free, for the swap comes before the burn; a device that hangs up is only not paid; an owner that hides its lines gets its fee back; pay under 0.1 UNIT can expire | Wiped to generation 11 with the merge of `storage-pay`. The four issues are answered in the code since the same evening, without another reset: 10 GB at most are swapped unburned; seven failed days burn a device's pay of the period and seven unpassed days send new files elsewhere; every owner gives lines and a file on none is a spare; pay waits three years, not one (this changes the 12 periods of the row above). ARCHITECTURE §9, §13 S36; `research/2026-12-29/check-to-payment.md` |
| **2026-12-29 (night) — copies of a popular file past the ten are not paid; free space is kept ahead of need instead**: "Popular files should theoretically fit within the spare space people are not using … if it gets near this critical point we ask all users to supply more free space or the space they currently enjoy 1:1 might start costing the same as if you would pay for extra space. That way the free space is always pushed ahead of the critical point." Then: "space they currently enjoy 1:10 I meant", the swap of 10 GB kept for 1 GB stored. Replaces "copies past ten in new UNIT" (2026-12-27) | The spare space is built (`network/storage/room.ts`). The two steps near the critical point are not: how full the network is, the two marks and what stops a false offer from hiding it have to be designed and attacked first (PROPOSALS D22). Told to him: the swap's only discount is the burn it skips, so ending it asks for 11.1 GB in place of 10, and a fee that rises while space is short would do more |
| **2026-12-30 — when space runs short**: the weak step (the swap losing its discount) — "Find a fix"; a fee that rises while space is short — "I guess that makes sense"; and "we must also consider just refusing user uploads when there is not enough space, this might just be the main safety. Find the best solution." Also: "No package publishing yet." | Refusing is the main safety, built the same day: new files stop while there is still room to repair (`network/storage/upload-room.ts`; ARCHITECTURE §8.2). From 80 % full only who gives space may store more, which replaces the swap losing its discount; from 90 % nobody. The marks are DERIVED (`sim/upload-refusal.ts`), not his. The relays' own check came with the rebuild of 2027-01-01 ([design](research/2026-12-30/network-fill.md) §0); ~~the rising fee~~: taken back 2027-01-01. The package stays out of public registries until he says so |
| **2026-12-29 (night) — an API for everything the UI does, for other people's apps**: "Yes, I go with your recommendations. Handle the UI-ACTIONS-AND-API.md". The ten answers: (1) the signer is a page every relay serves and anyone may host, first; (2) an app may be paid from through the signer or from its own sub-account, the latter advised for anything automatic; (3) other wallets may do the face check, with a warning; (4) "allow" asks for every payment, and a daily sum the user types is offered when an app asks often; (5) 16 sub-accounts a person stay; (6) no limits or expiry on the chain; (7) the PIN for NFTs, removing files and stopping storage in today's UI too; (8) the contract stubs and the hidden tab go; (9) the API "may change" until the network leaves development, its error codes are fixed from the start; (10) the package is files with hashes in the releases and on the relays, and in a public registry too | In the document's order, C1 to C15: [UI-ACTIONS-AND-API.md](UI-ACTIONS-AND-API.md) says what is built |
| **2027-01-01 — no rising fee**: "remove the rising fee, because that does not fix the problem, only more space does." New files are refused instead, by the app and by the relays. Takes back "I guess that makes sense" (2026-12-30) | Never went live. What was built and measured of it: [network-fill.md](research/2026-12-30/network-fill.md) §0, branch `space-fee` |
| **2027-01-01 — more space, all five ways (D36)**: "Yes I agree with everything, including paying for stored pieces instead whole copies, this means that we can go more granular and fill gaps". (1) The browser is asked to keep what is stored, and how much it allows; (2) space is asked for right after sign-up; (3) an offer may grow by itself up to a limit the person sets; (4) the free gigabyte for who gives 12.5 GB (was 10), 100 MB for everybody, per person; (5) pieces in place of ten whole copies, and they are what is paid. **His condition**: "make extra sure we can actually check the correct free space available and files stored", for the checks "are still important to see which nodes play fair" | In that order; 5 after the devices' presence is measured with real people, as recommended and agreed. Replaces, once built: ten whole copies (`REDUNDANCY_TARGET`), "10 GB offered" (2026-12-27). [more-space.md](research/2027-01-01/more-space.md) |
| **2027-01-01 — a storer pays from the first copy on**, for each copy there is: "I don't think I ever said the user will only pay when 10 copies are made, the user pays even for 1 copy in the beginning." | So built since 2026-12-29: each proven copy is paid its tenth of the day's fee, whatever becomes of the others, and the tenths of missing copies go back (`splitDay`, `content/escrow.ts`). Pieces (D36, 5) are to be paid the same way: each piece there is, from the first |
| **2027-01-01 — a third relay** ("yes you can create a third relay"), as D0b.3 decided: three relays, 2 signatures | Created the same night, no reset: CLOUD.md → *Relay boxes*; `core/trusted-attesters.ts` |
| **2027-01-01 — the relays are deleted when nobody is working**: "If more than 2 hours pass without me prompting, delete the nodes / relays servers, you can always bring them back up" | CLOUD.md; only this project's relays, never another server of the account |
| **2027-01-01 — the face check, from real use**: the head turn allows the sideways movement the turn itself causes; raising the eyebrows is about 10% easier; a face lost during setup starts setup over instead of ending the check; the head is also measured in 3D, logged only (the prompt Lucian handed over: "do what it says") | ARCHITECTURE §10.6; `core/face/challenges.ts`, `pose3d.ts`, `relay/judge/session.ts`. All relays must be updated together, and Lucian is asked before that deploy |
| **2027-01-01 (evening) — no charge above 2M UNIT at all (D28 ends)**: "I want the tax system gone, this can be a smart contract or external functionality/logic." Takes back D28 (2026-12-24) | It was never built; its model is gone from the code (`sim/idle-charge.ts`, last at `1e5d49e`). There are no contracts here (ARCHITECTURE §4.2), so whoever wants such a rule builds it outside, on the API. The 10-year pot of unclaimed payments (D21) is another thing and stays as built |
| **2027-01-01 (evening) — what people keep is checked always, not only when the network is full** (D36, 4): "The check for what people really keep should not happen only when the network reaches full capacity, we cannot rely on people to tell the truth unless there is some minimal check, nodes have to check themselves somehow as we tried to figure out so far." | Built the same evening: a device fills its empty space with blocks made from its own key and is checked for them every day (ARCHITECTURE §9, *Empty space*). Replaces "from 80 % full on" (`JUDGED_FROM`), which was proposed because nobody could prove empty space: [space-check.md](research/2027-01-01/space-check.md) |
| **2027-01-01 (evening) — storing in pieces is wanted, on what there is** (D36, 5): "The pieces are already there the 5mb or 8mb pieces system we built, and yes we need to maximize the utility of the space." | Files are cut into parts of 8 MB (`STREAM_CHUNK_SIZE`), but each holder keeps the WHOLE file, ten times over. So what is to be built is that parts go to different holders, and need five times the room in place of ten ([pieces.md](research/2027-01-01/pieces.md)) |
| **2027-01-01 (evening) — no month of measuring with real users first**: "No I don't expect many users this month … WE ARE IN DEVELOPMENT, but the development is done keeping scaling in mind, for hundreds and thousands of people at first. A few dozens is easy to get even early adopters." | So nothing waits for users. Design for hundreds and thousands, simulate, and let the network measure itself while it runs. The two-hour rule stays without exception |
| **2027-01-01 (evening) — a proposal needs 3 backers** ("3 sounds good") | As built: three, or one in a thousand if that is more (`core/vote.ts`) |
| **2027-01-01 (evening) — labels (D37)**: "Sounds good, include scam and fake". Five labels: pornography, graphic violence, spam, scam, fake. Counts by strangers hide nothing unless the reader chose it; the publisher's own label blurs; labellers' names are not public, and the app says relay operators can see them; they end after 180 days; anybody may refuse a file on their own machine | Built the same evening (`engine/core/label.ts`, `relay/labels.ts`, ARCHITECTURE §14.4). Refusing a file on one's own machine: built 2027-01-02 (`network/storage/refused.ts`) |
| **2027-01-01 (evening) — a device's private files stay on that device (D38 (a))**: "7b", with the clear warning | The warning is built. No shared file key. Nothing else of D38 is taken up |
| **2027-01-01 (evening) — no fourth relay** "unless you need it for tests" | Three relays, 2 signatures. The open half of S58 waits for a reason to have more |
| **2027-01-02 — the test network begins anew (generation 14)**, with four things that were built and attacked: the price by what others really keep, large files in slices, the free-space rule, and refusing a file on one's own device. Asked as one question with the recommendation yes; the answer was "Continue" | No relay ran, so nothing live was lost; browsers and storage nodes start empty. 1 UNIT for each GB others keep for 30 days, 10 GB kept free (ARCHITECTURE §9); slices from 80 steady people on ([pieces.md](research/2027-01-01/pieces.md) §10); 100 MB of files in place of a gigabyte for who does not show 10 GB of space (`relay/gives.ts`); §14.4 for refusing |

### 2026-12-27 — storage rewards, back to paying for holding

Direction only: nothing is built, and the open parts are in
[the draft](research/2026-12-27/pay-for-holding-by-random-checks.md).

| decision | his words | built |
|---|---|---|
| **Holding is paid, reads are not.** Replaces paying per read (#30, and "no reward if there is no read" behind #33) once built | "Yes this is the right direction and instead of paying for reads which creates many problems we increase the number of copies for popular files" | — |
| **The storer's 10 UNIT per GB per 30 days goes to the ten holders, 1 each**, instead of being burned (D2) | "I agree with paying 1 unit for the 10 copies" | — |
| **Holding is proven by bursts of tiny random checks from other devices**, which also show a failing drive; spinning disks are not meant to be used | "A burst of tiny checks is also a good check for drive degradation/health and as for disk drives they should not use it in the first place" | — |
| **A popular file gets more copies until no device is under heavy load** (extends D32 (c)). | "until the demand will create uniform demand so that no device is under intense operation" | — |
| **The free gigabyte needs 10 GB offered to the network for free** | "in order to have 1 free GB you need to have 10GB free space yourself to offer for free to the network" | — |
| **Copies past ten are paid in new UNIT**, at the same 1 UNIT per GB per 30 days, by how much the file is read | "Yes" | — |
| **Space pays for space 1:10; anything stored beyond that is paid in UNIT.** **Filled** space counts, not offered: keeping 10 GB of other people's files pays for 1 GB | "we could allow users to pay for space with space 1:10 and anything beyond that they gotta pay in units"; "About the decision, yes filled." | — |
| **Reads stay as an extra check, not a reward** | "we can keep that as an extra check not as a reward system" | — |
| **Where copies go: an even geographic spread comes first.** Among devices that keep it even, those with the most free space are preferred, because their owners invested more | "An algorithm that geographically distributes copies uniformly is the most important thing"; "prioritise giving copies to nodes with highest free space first … but not at the cost of" it | — (simulated: `sim/placement.ts`) |
| **A popular file's extra copies go where its demand is**, by a heat map, keeping the even spread | "extra copies can be made depending on which area most demand comes from, here we need sort of a heatmap algorithm" | — (simulated) |
| **A holder that cannot prove it has the files is penalised**, which is also the answer to faked popularity: extra copies earn only when proven. A failed day is not paid; a week of failures loses the unpaid earnings of that month and stops new files for that person's devices for 30 days; UNIT already earned is never taken | "faking popularity earns nothing if" "they can't really prove they have the files and we can penalise them"; "I agree with the penalty rules" | — |
| ~~**S3 accounts must be usable reliably for every kind of file**~~ (morning) → **no rented storage at all.** An S3-style server is supported only when the operator runs it on their own machines, such as floci. It proves its files as a disk does | "the whole idea is for regular people to create their own storage and earn, not to pay the big companies for storage … it goes against the whole concept of decentralisation"; "we can keep support for S3 - like storage but not from amazon, like that floci for example" | **Built the same day**: the storage node refuses an address outside its own machine or private network (`ownNetwork`, `storage-node/program-config.ts`; ARCHITECTURE §8.6) |
| **The timed check, corrected after two attacks:** 100 chained questions within 2.5 s; a holder makes every read wait 0.2 s except for that day's checkers | "1. yes" to the four corrections in this and the next three rows | — ([draft](research/2026-12-27/pay-for-holding-by-random-checks.md)) |
| **Checkers are drawn among devices online 16 hours a day or more** | ditto | — |
| **Extra copies are made and paid only for the parts of a file that are really read** | ditto | — |
| **With fewer than 20 devices, one passed check makes a paid day** | ditto | — |
| **A day on which a device and its checkers were never online together is unpaid, but is not a failed day** | "I agree about the phone example and your recommendation" | — |
| **A device takes one check at a time, and downloads from it pause while the check lasts.** A second checker is told "busy" and comes back later; that is no verdict | "1. yes" | — (measured: `research/2026-12-27/busy-holder.mjs`) |
| **The tax above 2M UNIT (D28) is about owning UNIT**, not part of storage rewards | "the taxation system was in general for owning UNIT" | — |

## Decision → implementation map (audited 2026-09-23; paths re-checked 2026-12-15)

Paths are under `src/engine/content/` unless given. After the 2026-10-17
splits, what this file calls "the storage manager" is
`src/network/storage-manager.ts` (façade) plus `src/network/storage/*`.

Newest decision wins; superseded ones are struck through with what replaced
them. Every row was checked in the code, not recalled.

### Superseded during the session — do not reinstate

| earlier | superseded by | note |
|---|---|---|
| 29: claim manually every 24 h **and** auto every 30 days | **31**: auto-only, no manual claim at all | 365 claims/user/year is too many |
| 29: penalise earnings on a read/write failure | **30/B4**: no failure penalty; reversed 2026-12-27 with paying for holding | self-limiting successful reads were enough while reads were paid |
| 32: the reward should cover the cost of running the device | **33**: forget device running costs | and no device-type weighting anywhere |
| 34: free tier of "1 GB or even 10" | **68**: 1 GB | fleet-footprint measurement decided it |
| my 128 MB / 1 GB flat per-pair caps | **70**: no flat cap | three numbers, all wrong in shape |
| my pattern-suspicion penalty | **measured, not shipped** | convicts honest users, misses careful ones |

### Implemented, wired and verified

| # | decision | where |
|---|---|---|
| 13, 14 | trinity + black-hat screening | `PRINCIPLES.md`, `SCREENING.md`, `CLAUDE.md` |
| 36 | abundance / regeneration | `PRINCIPLES.md` → Principle 6 |
| 21 | ≥ 10 copies, demand-scaled, released back down | `custody.ts` → `replicaTarget`, sliding window |
| 22 | `deviceId` is unsafe | `failure-domain.ts` — observed co-failure |
| 23 | device type → concurrency → saturation replication | `device-capacity.ts` → `planBySaturation`, called from `network/storage-manager.ts` |
| 24 | calibration is mandatory | `calibration.ts` + `network/storage/calibration-book.ts`, enforced at SELECTION not `validate()`. Confident once 3 attested accounts' signed results agree (D11, `content/probe-result.ts`). Both halves since 2026-12-20: the throughput half times one of the prober's own blocks at the holder (no hosted calibration file — `CalibrationBook.timeThroughput`, `SmokeStore.fetchRangeTimed`) and is read per file through `bandwidthBoundCapacity` (`device-capacity.ts`) |
| 18 | reverse `planRejoin` | `custody.ts` — returning nodes keep foreign bytes |
| 29, 40 | delete the heartbeat | gone: block type, scheduling, uptime, UI |
| 30/B1 | a successful read IS the custody proof | `custody-sampling.ts` |
| 30/B5 | two updateable objects | `publishRoot` (uploads, on `storage-commit` since D2) / `serviceRoot` (service, on `storage-settle`) |
| 31, 32 | auto-settle only, spread out | `settlementSlot`, minute granularity |
| 33 | reward = size + reads, device-neutral | device class touches capacity only, never earnings |
| 34, 35 | inflationary, activity-tied, **served** not declared | `storage-settlement.ts` → `settlementOutcome` (model: `sim/token-economy.ts`). ⚠ 34's 1M grant: one definition, `engine/core/block.ts` `MINT_AMOUNT` (D5, 2026-12-19). The burn is paid by the storer on its own chain (`storageCharge`, `content/storage-charge.ts`; D2, 2026-12-20) |
| 38 | per-file diminishing returns, reader-side | `read-credit.ts`, applied in `network/storage/economy.ts`; reporting is reader-signed. ("A chain object the provider can never alter" is not built: receipts are reader-signed but carried in the provider's settle block; the per-reader budget that would have built it, D3, was rejected 2026-12-19) |
| 68 | free tier 1 GB | `FREE_TIER_BYTES` |
| 69 | one paid read per file per cache window, network-wide | cache-gated credit (`network/storage/economy.ts` → `creditServingPeer`) + mesh-first fetch (`network/smoke/peer-fetch.ts`). Exercised by the app since D10 (2026-12-20, `8b93f72`): every app read goes through `SmokeStore.readBlock`, so a real read is credited — once per file per window, the repeat served from the reader's own copy (`app-reads.test.ts`, `e2e/read-economy.spec.ts`). (Found 2026-10-17: until then the only crediting path, `StorageManager.retrieve`, had no app caller.) A re-FETCH inside the window (the reader could not keep the copy) earns nothing: `read-credit.ts` → `readCredit(n)` is 1 for the first read and 0 after (enforced exactly 2026-12-20, `f795dff`, replacing the geometric ½ taper that paid ≤ 2×; `app-reads.test.ts` re-fetches 12× and is credited the file once) |
| 70 | no flat cap | `NO_FLAT_PER_PAIR_CAP` (`read-receipts.ts`) |
| 09-26 / 9 | relay-3 in the bootstrap list | `vite.config.ts` → `BOOTSTRAP_ADDRS` bakes every live box; there has been no relay-3 since the 2026-10-17 deletion, and the 2026-12-19 rebuild is two boxes (CLOUD.md → *Relay boxes*) |
| 09-26 / 10 | history out of ARCHITECTURE | `docs/HISTORY.md` |
| 09-26 / 11 | "will be ratified" | `docs/PRINCIPLES.md` → Principle 3 |
| 10-17 (completed 12-15) | snapshots deleted; legacy synapses ignored | `core/snapshot.ts` and the `snapshots` topic are gone. The 2026-12-15 cleanup (`a641b40`) completed it: `blocks/0..3` and `votes` are no longer subscribed or routed by clients or relays (`network/p2p/topics.ts` → `startupTopics`, with a test), and `core/vote.ts`, `getSynapseIndex`/`NUM_SYNAPSES`, `castVote`/`processConflicts`, `publishBlock`/`publishVote`, the legacy IndexedDB readers and the `AccountBlock` type are deleted |
| 10-17 | no third-party network services | `network/node/device.ts` → `getRegionHint` (time zone, no lookup); `network/smoke/ice.ts` → `stunServersFromBootstrap` (`stun:<relay>:3478`) |
| 10-17 | no floating IPs, no backups, no HANDOFF | `docs/CLOUD.md`; `.relay-backups/` deleted; `docs/HANDOFF.md` deleted |
| 10-17 | lighter, split codebase | `src/ui/`, `src/network/{storage,p2p,smoke,node}/`, `src/ledger/engine/`, `src/core/face/`, `relay/*.ts` |
| 5a, 10-17 | proportionate testing | `CLAUDE.md` → *Commands and testing* |

### Implemented but NOT wired — real gaps

| decision | state |
|---|---|
| 31, 32: sub-accounts | **Wired 2026-12-20** (§10.7); the name order is now `home.luci` |
| sampled custody (D6's second bound) | `selectChallenges` (`custody-sampling.ts`) has **no production caller**; settlement never consults custody |
| distinct-reader floor counts humans | `distinctHumans` (`sub-accounts.ts`) has **no production caller**, and the `rootOf` hooks in `read-receipts.ts` (~262, `creditFromSignedReceipts`) and `storage-settlement.ts` (~67) are never passed, so they default to identity — the floor counts keys |

---

## D7 — bytes were being minted as currency (found 2026-09-23)

The worst defect of the session, found while auditing decision 34/35 against the
code rather than against my own changelog.

`createStorageSettle` set `amount = BigInt(payableBytes)`. Amounts are
**milli-UNIT**; `payableBytes` is **bytes**. So 1 GB served minted
1,073,741,824 milli-UNIT ≈ **1,073,741 UNIT**, against a decided rate of **1**.
A factor of ~1.07 million.

The validator had the same error — it compared a milli-UNIT `amount` against a
byte count — so the two agreed perfectly and every test passed. `settlementOutcome`,
which does the conversion correctly and was written for exactly this, had **zero
production callers**. The burn could not be computed at all, because the
settlement payload carried no `storedBytes`, so the whole economy of msgs 34/35
existed as tested pure functions attached to nothing.

**Why nothing caught it:** the fixtures asserted `amount === bytesTotal`. Both
sides of every comparison used the same wrong unit, which is the "test that
cannot fail" pattern in its purest form — a test can only catch a unit error if
something in it is denominated independently.

Fixed: `storedBytes` added to the payload, `settlementOutcome` wired into both
block creation and validation, and the tests re-expressed through an explicit
`milli(bytes)` helper so the conversion is stated rather than assumed.

**Known limitation, documented not hidden:** a period whose burn exceeds its
mint writes **no block** — `createStorageSettle` returns an error and the
validator rejects `amount ≤ 0`. The burn is charged per settle block, not per
elapsed period, so the refused period's burn is never charged and its receipt
credit carries forward; non-providers never settle and so never burn. The
ledger has no debt primitive, and inventing one silently would be worse than a
stated limitation. *Superseded 2026-12-20 by D2: the burn left the settle and
is charged on the storer's own chain, still without debt.*

---

## Reverse pass — what drifted after the arguing stopped

Read backwards from the last implementation commits against the decisions above.

### D1 — I shrank the read cap 64× when the decision was to EXPAND it ❌

The decision (38, 14:40) was *diminishing returns **and** expand the cap*. The
shipped constant went the other way:

- `4d9c91e` (14:34) — `PER_READER_EPOCH_CAP_BYTES = 8 GB`
- `67175ab` (17:24) — **128 MB**, a 64× reduction, landing ~3 hours *after* the
  instruction to expand it

Worse, the comment justifying the reduction argues from wash-reading — the
finding Lucian had muted ten minutes earlier (37). So a muted argument was not
merely retained, it was promoted to the rationale for a constant.

**Measured** (`sim/cap-vs-breadth.test.ts` — deleted in `a4d87fb` with the cap
it measured; its surviving findings live in `sim/reader-concentration.test.ts`,
which pins the later 1 GB cap as a literal, `FORMER_FLAT_CAP` — the 1.3% below
was measured against the 128 MB cap): one reader making a single pass over
a provider's 10,000-file catalogue — the exact behaviour 38 calls legitimate —
is credited **1.3%** of what it read. Meanwhile the taper alone already reduces
10,000 re-reads of one file to **2.0** credits. The flat cap is not doing the
security work; it is only destroying breadth.

**Resolved 2026-09-22 (msg 68).** Ceiling raised to **1 GB**, from Lucian's own
arithmetic: at the fixed store/serve rate a credited byte buys a tenth of a byte
of storage, so a 1 GB ceiling makes one fabricated pair worth 0.1 GB — a tenth
of what the free tier gives every human for nothing. 8× the value it replaced.
Residual, stated rather than hidden: a flat number cannot know how much content
legitimately exists, so a 10,000-file catalogue read once still keeps only ~10%.
The fix is a ceiling derived from distinct files held, which needs the catalogue
size committed in the service record so every validator derives the same number.

### D2 — I then wrote a test that locks the reversed decision in ❌

`storage-settlement.test.ts` gained *"keeps the free tier above a year of
wash-reading"*, hard-coupling the 128 MB cap to the 1 GB free tier so that
raising the cap fails CI. That is the muted argument turned into a regression
guard. **Removed.**

### D3 — I offered the muted argument as a reason for the free tier ⚠

The 1 GB tier is right, but I justified it partly by wash-reading. It stands on
its own measurement: at 10B humans, 1 GB is ~1.1% of world storage against
~11.4% for 10 GB. **Rationale corrected; the number is unchanged.**

### D5 — pattern-based credit: built, measured, NOT shipped

Lucian proposed (msg 68) replacing the cap with a pattern measure — watch reads
per hour/day/month, and if a reader reads more and more, taper faster. Built as
`content/read-patterns.ts` and measured in `sim/read-patterns.ts`. **H-R1 is
falsified on three counts**, so the classifier is not wired into credit:

| | measured |
|---|---|
| F1 — burstiness convicts the honest **power user** | mean suspicion **0.67** for a steady heavy reader (CV ~0.26, under any useful floor) |
| F2 — trend convicts the honest **growing** reader | mean **0.71**, and no burstiness floor changes it |
| F3 — a **careful** attacker evades entirely | mean **0.01** while out-claiming the flat pump that is caught at 0.95 |

F3 is the structural one: every number a validator sees about a reader is a
number that reader signed, so shape is fabricable at no cost. The half of
Lucian's idea that *does* work is already shipped — the per-file,
per-cache-window taper in `read-credit.ts` — because the reader knows its own
cache and applies the taper as it reads.

### D6 — the flat per-pair cap is GONE (msg 70)

Three attempts to pick the number — 8 GB, 128 MB, 1 GB — and the third measured
39–50% of honest service unpaid under realistic provider selection. The lesson
is not that the number was wrong; it is that a flat ceiling of C silently
asserts every reader-month spreads over at least `monthlyBytes / C` providers,
which is a topology claim hiding inside a constant.

Lucian's improved rule replaced it: **one paid read per file per cache window,
network-wide.** Most of it was already built, and not by bookkeeping — credit is
gated on *who served the bytes*, so a local cache hit pays nobody
(no `servedBy`) and another reader's cache pays nobody (not a
registered provider). No global cache index is needed, because whether the file
is cached in the network is what decides whether the request reaches a provider
at all.

Two bounds replaced the constant, and both are things an attacker must pay for:

| bound | what it stops | measured |
|---|---|---|
| credit window = `period / STORE_SERVE_RATIO` | self-dealing (publish + fake reads) | −590 GB/period for a 100 GB attacker |
| sampled custody on held bytes | replica farming | ceiling is `identities × heldBytes × windows`, zero at zero held |

**Shortening the window breaks the first one.** It is derived, not chosen: at a
1-day window self-dealing mints 3× what it burns.

Also shipped: `retrieve` is now a **two-stage fetch** — cache mesh first under a
1.5 s deadline, registered providers only on miss. The old single
`Promise.any` let a provider win a race the mesh would have satisfied, billing
custody for work the mesh had done.

And two defects found on the way, both pattern repeats: `readsPerCid` was a
**lifetime counter** (a CID paid zero forever after ~11 reads — the same bug
`custody.ts` fixed when demand became a sliding window) and had **no remover**
(the sustained-load harness would have caught it; this map was never a subject). It now lives in `network/storage/economy.ts`.

### D4 — `MIN_DISTINCT_READERS = 3` is mine, not a decision ⚠

Never asked for. Defensible (three readers are an observation, one is a
testimonial) but it is a barrier to a brand-new provider earning anything, which
brushes Principle 1. **Flagged for a decision rather than left as furniture.**

### Verified as NOT drifted ✓

Each checked in the code, not from memory:

- Device class touches capacity and replication, and **nothing in earnings** (33)
- **No manual claim path exists**; settlement is automatic and spread by
  `settlementSlot` at minute granularity (31, 32)
- Two objects: `publishRoot` for uploads, `serviceRoot` for service (30/B5)
- Credit is attested reader-side; the provider's own numbers enter nowhere (38)
- The exchange rate is on **served** bytes, never declared capacity (35)
- Inflationary, no max supply, and **no supply term on the right-hand side** of
  emission at all (34, 35, 36)
- No failure penalty anywhere (30/B4)
- Heartbeat, `storage-reward`, uptime scoring: deleted (29, 40) (remnants finished
  2026-09-23)
- Calibration mandatory at the selection layer, never in `validate()` (24)
- Saturation-driven replication, releasing down to the floor of 10 (21, 23)
- Sub-accounts named `lucian.subaccount1`, consensus weight 0 (31, 32) — the name
  order is `home.luci` since 2026-12-20

---

## The lesson worth keeping

A long session's decisions get summarised, and **a summary is lossy in a
specific direction: it keeps the finding and drops the rebuttal.** Wash-reading
was memorable because I had measured it; "that is muted" was one clause in one
sentence. The measured thing survived compaction and the instruction did not.

Two guards follow. Write the reversal down *where the constant lives*, not only
in prose — and when a constant's comment argues from a finding, check the
finding is still live before trusting the constant.
