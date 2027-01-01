# Proposals awaiting Lucian's decision

This is the single list of what awaits Lucian. When he decides, the decision
moves to [DECISIONS.md](DECISIONS.md) and its entry here shrinks to one line.
Code that exists is not a decision. Re-checked against the code on 2026-12-26
at `27fe845`.

Naming: D0–D38 here are proposal numbers. DECISIONS.md's own "D1–D7" are the
drift findings of its 2026-09-22 reverse pass, a different series.

## Waiting for Lucian

| item | the question | recommendation | state in code | evidence |
|---|---|---|---|---|
| **D22** | Pay for holding. **Mostly decided 2026-12-27** (DECISIONS, that day's section): the storer's fee pays the holders, the timed check and its limits, who may check, the penalty, no rented storage. A refusal means the device does not have the file, and picking is first in, first out under spread and free space (2026-12-28). The fee works like an escrow, and the holders watch each other (2026-12-28). Its terms are agreed. (d), how a check becomes a payment, decided 2026-12-29. Extra copies of a popular file are not paid (2026-12-29, night): they live in spare space, and near a critical point of the whole network everybody is asked to offer more, then the 1:10 swap costs what paid space does (its discount is only the burn it skips: 11.1 GB for 10; a fee that rises while space is short was suggested beside it and refused 2027-01-01). **Answered and half built 2026-12-30** ([network-fill.md](research/2026-12-30/network-fill.md) §0): new files stop while there is still room to repair, and near that point only who gives space may store more; the relays' own check is live since 2027-01-01. Open: whether a stand-in is paid while the owner is away (the ticket design was broken; recommended: no, until it is measured how much they keep, for its copy is protected for a month without pay); (c) a partner who really has the file and answers for a cheater | an extra copy is a one-day term, renewed while the file is read; (b) a reader's report makes the owner ask at once, and three different humans' reports in a day cost the place for that file only; (c) nothing for the ten copies if the draw weighs proven space; extra copies stay as decided (receipts say how many, the draw says who); (d) three seats drawn from a signed list, two passes make a paid day, holders share only the fee already destroyed, by a list per file that they signed, one claim per 30 days that the referees sign. In place of a draw of holders that anyone can recheck (2026-12-29): most steps of a check drawn by person, a tenth of the fee burned (decided 2026-12-29), the owner's own timed check deciding placement; below 20 people only the relays check (decided 2026-12-29). **Still his:** the 1:10 swap before the burn, as decided, makes self-made files free for a group larger than the strangers whose files it holds; recommended: before the burn only up to 10 GB stored a person ([draft](research/2026-12-27/pay-for-holding-by-random-checks.md), *The four open parts*) | (a), all files of a holder in one question an hour, and "not here" counting at once, built 2026-12-28; the holders' watching while the owner is away, built 2026-12-29 (ARCHITECTURE §8.2, item 0); the timed check as a measurement in the log, and free space counted to 1 TB a person, built 2026-12-29; the same day, logged only: who was there, the day's number, and the three people it draws checking each holder, with proofs; written and read by nothing: the escrow's arithmetic; the rest not | the draft; [from a check to a payment](research/2026-12-29/check-to-payment.md); [D22-paying-for-holding.md](research/2026-12-21/D22-paying-for-holding.md) |
| **D0b.2's further check** | Decided: a person wrongly refused as someone else's look-alike is let in without the signup grant, UBI share and vote until a further check clears them. Open: what that check is | Not yet proposed. One option already on the table: both people appear live together, which proves they are two (needs the other person; useless with a stranger) | Not built; testnet keeps 3 accounts per face (`FACE_MAX`, `relay/config.ts`) | DECISIONS 2026-12-24 (later) |
| **D36 (4): who gets the free gigabyte** | (a) From 80 % full on, must a person be shown to keep half of what 12.5 GB would hold by then? (b) 60 days between the warning and the loss? (c) Who gives nothing and pays: 100 MB free, or 1 GB? | (a) Yes, (b) yes, (c) 100 MB. First a weekly check of free files by others than their owner, then offers believed in steps; the loss is only logged for two months before it is switched on | The weekly check is built (`isFreeDay`, `countFree`; ARCHITECTURE §9), and offers are believed in steps (`believedBytes`; §8.2). Who would lose the gigabyte is counted and only logged, with the recommended numbers (`relay/gives.ts`) | [offered-space.md](research/2027-01-01/offered-space.md) |
| **D36 (5): storing in pieces** | (a) 10 of 50 pieces in place of 10 of 40? (b) Price: 1 UNIT for each GB really kept on others' disks? (c) Free: 10 GB kept on others' disks? (d) May phones that are seldom on keep extra pieces that do not count? | (a) Yes: 10 of 40 is safe only with devices nearly always on, (b) yes, (c) yes, (d) yes. Nothing is built before 30 days of measured presence say that it is safer than copies | The measuring is built (`relay/presence-history.ts`, ARCHITECTURE §9) and starts with the next deploy; it needs a relay that stays up for 30 days. Nothing else is | [pieces.md](research/2027-01-01/pieces.md) |
| **D28: where the charge above 2M goes** | Decided 2026-12-24: destroyed, and built once the earning rates are set and the model is run again. Run again 2027-01-01: destroyed, it can empty the network. (a) Share it equally among all people once a year instead? (b) Then also keep the 10-year pot of unclaimed payments, in place of destroying it? (c) Must the storage lock count towards the 2M? | (a) Yes: in the model nobody's money is destroyed and the top 1 % falls further. The relays add it up, as they do the 10-year pot already; past the testnet that needs another way. (b) Yes, it is the same pot. (c) Yes, or the lock is where money hides | Not built, on purpose | [D28 §11](research/2026-12-21/D28-idle-balance-charge.md) |
| **The head in 3D as a limit** | Whether the degrees and depth of the head turn (now logged only) may decide anything | A later decision, once checks of several people, cameras and lights exist, and photos and screens held at every angle; the checker must then measure it too | Logged by the judge only (`core/face/pose3d.ts`) | DECISIONS 2027-01-01 |
| **A second face check** | Recommended with D0b.1, not taken up: not decided | — | Not built | DECISIONS D0b.1 |
| **D0b.8 as a gate** | Whether the eye-closure measurement (now logged only) may refuse anyone | A later decision, once traces exist; the checker must then measure it too | Logged by the judge only (`core/face/eye-patch.ts`) | DECISIONS D0b.8 |
| **Faces of unused accounts** | D0b question 6 (b): also delete the face of an account unused for a set time? | Needs its own study: the person could then open a second account | Faces go only with a network reset (D0b.6) | — |
| **Referee groups when a relay leaves** | Decided: each account's referees are a small group drawn by a fixed rule from its ID. Open: how a group changes when a relay leaves for good | — | Today the group is the whole baked set | DECISIONS 2026-12-24 (later) |
| **Free storage per human or per account** | Built per chain, so every account and device gets 1 GB. Since 2026-12-27 the free gigabyte needs 10 GB offered | One free gigabyte per human, tied to 10 GB offered | `content/storage-charge.ts` `chargeableBytes` | ARCHITECTURE §9 |
| **D18's addition** | The built claimant set lets an owner whose request carries its attested open displace the oldest unattested claim of a full set. This goes beyond the decision's wording | Ratify or remove | Built (`storage/claims.ts`, `84efac6`) | DECISIONS 2026-12-19 (D18) |
| **D37: labels for moderation** | (a) First labels: pornography, graphic violence, spam, about content and never about people? (b) May a count by strangers hide something before the user chose a filter? (c) Are labellers' names public? (d) Do labels end? (e) May an operator or a holder refuse a file on their own machine? | (a) Yes. (b) No: only the publisher's own label blurs by default, or a crowd can silence somebody. (c) No, but the app says that relay operators can see them. (d) After 180 days unless renewed. (e) Yes, only there, never as a command to others. What the law asks of an operator needs a lawyer before the network is public | Not built; the shape of `relay/votes.ts` would carry it | [labels.md](research/2027-01-01/labels.md) |
| **D38: one person, several devices** | (a) Should private files open on all devices of a person? Today they open only on the one that stored them, and are lost with it. (b) Should the main key leave the phone once there is a second device? (c) Is one total to see, with separate money on each device to spend, enough? (d) May everybody see which devices belong to one person, as today? (e) Should the limit of 16 count only devices in use? | (a) Yes for those added by QR code; servers and apps only when chosen. (b) Offer it, never force it, and only once the relays are permanent and run by different people. (c) Yes. (d) Yes, and R12 closes: each device's first block names its main account already. (e) Yes: 16 in use, 64 ever | Adding, listing and cutting off devices is built (ARCHITECTURE §10.7); none of this is | [multi-device.md](research/2027-01-01/multi-device.md) |

## Decided — where each now lives

Every row below is decided; the decision and its build state are in
DECISIONS.md under the date given.

| # | decided | where |
|---|---|---|
| D0 | Identity at consensus: attestation v2, one open rule, baked attesters, k = 2 — built. Not built: deferral of opens by unknown keys (refused today), an account-key signature on the attestation request, testnet-scoped resets ([d0-d14](research/2026-12-19/d0-d14.md) §7 steps 1.3, 1.6, 2) | DECISIONS 2026-12-19; ARCHITECTURE §10.2 |
| D1 | Settle bounds (R0) and timestamp rules T1/T2, with a wipe — built | DECISIONS 2026-12-19 |
| D2 | Storage paid from the storer's own balance; since 2026-12-29 a fee in escrow that pays the holders, on the branch `storage-pay` | DECISIONS 2026-12-19 and 2026-12-29; ARCHITECTURE §8.7, §9 |
| D23, D26, the earning rates, `MIN_DISTINCT_READERS` | Faster settlement, pruning settles, what a read earns, how many readers must sign: **no longer questions**, for a read is not paid and there is no settle (2026-12-27, removed 2026-12-29). Keeping one GiB earns 1 UNIT per 30 days, so a device with 100 GB filled earns 100 | DECISIONS 2026-12-27; HISTORY §5.2 |
| D3, D4 | Rejected: no per-human read cap; one human = one account is the cap | DECISIONS 2026-12-19 |
| D5 | The signup grant is 1M UNIT in code too (`MINT_AMOUNT`, `engine/core/block.ts`) — built | DECISIONS 2026-12-19 |
| D6 | The publisher releases its copy at 5 proven failure domains — built | DECISIONS 2026-12-19 |
| D7 | Liveness evidence is the owner's own observations; receipts are nominations — built | DECISIONS 2026-12-19 |
| D8 | Ask, carry, tell only the parties, where no new user loses a way to request — built; the shard topic at 10¹⁰ is still unsolved (below). The incremental shard publish (`72346ee`, 2026-10-17) is built but not ratified | DECISIONS 2026-12-19; ARCHITECTURE §6.1 |
| D9 | Timestamp rule T1–T5, 5-min skew — built | DECISIONS 2026-12-19; ARCHITECTURE §4.5 |
| D10 | App reads connected to the read economy — built | DECISIONS 2026-12-19 |
| D11 | Signed shared calibration results, per account; both halves — built | DECISIONS 2026-12-19, 2026-12-20; ARCHITECTURE §8.3 |
| D12 | The 2-frame close-eyes debounce stays — ratified | DECISIONS 2026-12-19 |
| D13 | Rejected: no live landmark overlay | DECISIONS 2026-12-19 |
| D14 | Liveness judged on the relays, judge plus independent checker; recovery and the face rebind the same way — built | DECISIONS 2026-12-19, 2026-12-20 (evening); ARCHITECTURE §10.6 |
| D15, D16 | G2 claims check the sender's step; a receive's credit waits for its source — built | DECISIONS 2026-12-19 |
| D17 | TLS on the relays — deferred, built anyway (Caddy) | DECISIONS 2026-12-19 |
| D18 | A capped claimant set per held CID — built (its addition is above) | DECISIONS 2026-12-19 |
| D19 | A light claim is anchored at the yearly checkpoint — built | DECISIONS 2026-12-20 |
| D20 | Checkpoint cadence as built; keep forever the first of each period | DECISIONS 2026-12-20 (evening) |
| D21 | A send waits until claimed; recall after 360 days; 10-year UBI pot — built | DECISIONS 2026-12-20 (evening) |
| D24 | NFT custody waits for its send, per recipient — built | DECISIONS 2026-12-24 |
| D25 | A revoke carries the referees' cosigned cut — built | DECISIONS 2026-12-24 |
| D27 | A credit covered by the recipient's checkpoint is final — built | DECISIONS 2026-12-24 |
| D28 | The idle-balance charge above 2M — not built; where the charge goes is asked again above ([D28-idle-balance-charge.md](research/2026-12-21/D28-idle-balance-charge.md)) | DECISIONS 2026-12-24 |
| D29 | Counting humans from the attesters' signed open logs — the logs are built and only logged (ARCHITECTURE §10.2); counting the *active* by sampling comes with D30 ([D29-counting-humans.md](research/2026-12-21/D29-counting-humans.md)) | DECISIONS 2026-12-24 |
| D30 | Governance by vote of active humans, built into the app — built as advice (ARCHITECTURE §14.1): vote, count, question in the app, backers; not built: emergency switch-off, versions that install themselves, a binding result ([D30-governance.md](research/2026-12-21/D30-governance.md)) | DECISIONS 2026-12-24 |
| D31 | Clients start from a checkpoint only for accounts they follow — built | DECISIONS 2026-12-24 (later) |
| D0b | One human beyond two relays: D0b.1–D0b.9 (face model chosen and built; its evidence is in the private research repo) | DECISIONS 2026-12-24 (later); open parts above |
| D32 | A reader finds holders from a list the owner signs (built); readers pass popular files on, and the copy limit rises with distinct readers (not built) | DECISIONS 2026-12-24 (later); ARCHITECTURE §8.5 |
| D33 | Flat, fast node storage and the operator's own S3-style server (no rented storage since 2026-12-27); D33.1–D33.4 — partly built | DECISIONS 2026-12-24 (later); ARCHITECTURE §8.6 |
| D34 | Generic on-screen text during a face check, sign-up or recovery — built | DECISIONS 2026-12-24 (later) |
| D35 | An API for everything the UI does, for other people's apps; the ten answers — C1 and C15 built, the rest in order | DECISIONS 2026-12-29 (night); [UI-ACTIONS-AND-API.md](UI-ACTIONS-AND-API.md) |
| D36 | How the network gets more space: all five ways, in order; being built | DECISIONS 2027-01-01; [more-space.md](research/2027-01-01/more-space.md) |
| S68 | The link between accounts on one device lapses after one lease unless proven again — built | DECISIONS 2026-12-24 (later); ARCHITECTURE §13 S68 |

The 2026-09-26 research behind D0–D9 (four streams, each with a reproducible sim
and a test that can fail): [research/2026-09-26/](research/2026-09-26/).
Security holes found on the way are tracked in ARCHITECTURE.md §13.

---

## The open options in detail

None of this is decided. Every figure is from the linked sims, with inputs
labelled MEASURED, ASSUMED or DERIVED there. Storage and reward rates are
deferred to the end by Lucian (2026-12-24: "we may need way more copies for big
demand files and it needs refactoring"), so these wait for the copy-limit work
(D32) first.

### D22 — pay providers for holding

Today a file nobody reads earns its ten holders nothing; the storer's 10 UNIT
per GiB per 30 days is burned. Options on the table: a mint per GB held, a quota
in kind, co-holder audits (Lucian's idea, with or without zero-knowledge), a
transfer of the storer's fee.

**Measured** (coalitions of 1–30 humans, exact integers):
- A **transfer** of the fee, with any burn share, is never profitable from holding alone.
- A **mint** of 1 UNIT per GiB held is profitable from 12 colluders, from 2 on free-tier bytes.
- A quota of "hold 2, store 1" takes 4 GiB of honest disk per GiB of the ring's own.
- A claim made before the owner's chain realises its charge pays from nothing (T1/T3), so pay must be **in arrears**.
- **Audits** catch a holder with no bytes and no source in 5.3 h, and never one that fetches from a real holder when asked. The 8 s deadline cannot tell that from an honest single-board computer, and block reads take no requester identity, so borrowing needs no accomplice. At 30 % hollow holders an owner counts 9.9 copies and has 6.5. "Every pair every day" is 60,500 dials a day for a phone with 10 GiB of photos; a budget of 48 a day is constant.
- **Chain weight** follows owner–holder pairs: +15 % on the payments chain at 10¹⁰ if a holder has ≥ 10 GiB of one owner, +1,475 % at one 3 MiB file each, and placement is per file today.
- Free-only accounts are 60 % of humans and 0.86 % of bytes (ASSUMED mix); a 3.06 % burn share is break-even against the read mint.

**Recommendation.** Transfer in arrears by an **owner payroll** on its
`storage-commit` (payout ≤ the transfer share of realised charges; a fixed
denominator of 10 × the owner's stored bytes; each holder claims its entry).
Burn share: Lucian's choice — all three splits are sound; 10 % suggested. Free
tier: unpaid to start; a minted ≤ 10 UNIT per human per period is the simple
alternative and its leak is bounded. Co-holder audits: build as an **alarm** and
absent-owner repair signal on a fixed daily budget, salted hash, **no ZK, no IP
rule** (keep observed co-failure) — never as the payment authority, never
described as proof of storage. Before any of it: grouped placement and a claim
threshold. Seven plain-language choices: research doc §12.

---

## What we do not know yet

| unknown | what it decides | how to find out |
|---|---|---|
| How much each person stores and offers | what a holder really earns, and how much UNIT storage destroys | the storers' fees and the holders' rows of a closed period, at the relays (`relay/day-pay.ts`) |
| Clock drift across real devices | the 5-min skew (D9) | relays log `received − timestamp` by device class for a week. One host MEASURED at +10 ms; ~1 % of honest devices deferred at 5 min is ASSUMED |
| Handoff latencies | the real (not swept) loss per publish | time cache receipts during T9 |
| Proof refresh cost for frequent re-commits | whether the custody gate (§13 S36) needs an append-friendly tree | a sim of commit rate × holders × proof size |
| Honest departure rate | how fast an unrepaired object is lost | churn telemetry |
| Shard-topic cost at 10¹⁰ | Phase 4; ~17 GB/day per client even when incremental (projected, [D-presence-topology.md](research/2026-09-26/D-presence-topology.md)) | open design problem |
| Real mesh-fetch latency | `MESH_FIRST_DEADLINE_MS` = 1,500 ms is ASSUMED (`src/network/smoke/peer-fetch.ts`) | a high percentile of successful WebRTC mesh fetches |
| Genuine closed-eyes traces | D12's debounce | real-camera `[face] eyes … closure=` lines (T1 re-run) |
| The match gate on our own captures | D0b.1: the threshold is provisional | set from our own webcam captures (figures stay in the private repo, D0b.9) |
| The judge on an ARM single-board computer | who can run an attester; whether outputs match across machines | run the relay judge on one ARM board |
| Sustained judge cost per box | D14 sizing: the bench (ARCHITECTURE §10.6) ran briefly on a burstable flavour | real faces through the relay judge for ≥ 2 h, or on a non-burstable flavour |
| Uplink per judged check | D14's access cost (Principle 1) | real webcam JPEG bytes at the judged frame size; synthetic frames gave 12.5–41 KB at q80 (MEASURED, content-dependent) |
| Honest frame rate against RTT and uplink | whether server-paced judging stays inside the tested range | real clients at 50–300 ms RTT and 0.5–4 Mbit/s, with 2–3 frames in flight |
| Liveness thresholds on server-judged JPEG | D14; D12 | server-side `[face]` traces from real cameras |
| Cost of an automated injection or splice pipeline | whether D14 is worth its access cost | red-team the judge; price it per account against 1M UNIT + consensus weight |
| Honest check duration (with retries) and attestation-to-open latency | judge slots; T5's 15-min window (ASSUMED) | log session length and `open.timestamp − max issuedAt` |
| Relay availability and clock offset | 2-of-2 onboarding availability (a², a unmeasured); T5 skew | pm2 uptime over a week; relay `Date` against a reference |
| Packed store | D33: whether packed files replace one file per block | **measured 2026-12-31 on a Linux server** ([pack-bench](research/2026-12-26/pack-bench.md)): 1.5× holds up to 64 KB, not above, and most bytes are in 8 MB blocks: one file per block stays. Look again when a node holds very many small files |
| How fast the copy limit may rise | D32 (c) | distinct verified humans seen reading popular files; `sim/popular-file.ts` |
