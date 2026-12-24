# D30 — Governance by vote of active verified humans

> **Status, 2026-12-24.** Research for Lucian. **Nothing here is decided and
> nothing is built.** Code read at `228ec46`. No production path, consensus rule
> or relay file was changed. Sim: `src/engine/sim/governance-vote.ts`
> (+ `.test.ts`, 20 tests). Print the tables with
> `npx vitest run src/engine/sim/governance-vote.test.ts --reporter=verbose`.
> Counting humans is [D29](D29-counting-humans.md); the 2M rule that would
> ride on a basic-income parameter set by vote is [D28](D28-idle-balance-charge.md).

**Labels.** MEASURED = bytes from the shipping codec on this machine, or a
build run here. CODE = read in the repo. LITERATURE = published figures about
other systems (§5 says which were re-checked on the web this session and which
are from memory). ASSUMED = an input nobody has measured (each a parameter in
the sim). DERIVED = arithmetic on those. Hypotheses H-30a … H-30g with their
falsifiers are at the top of the sim file; each is pinned by a test that can
fail.

**Lucian's outline** (2026-12-20, approved in outline): one vote per verified
human active in the last N days; a release hash passes with 50 % + 1 (of the
active humans) within 30 days; it then self-deploys; 12 consecutive fails of
one hash bar it for ever. This would change Principle 3 from "code changes
ratified by a majority of node operators" to "… of active verified humans".

---

## 0. The short answer

1. **The rule itself is sound, and better than most real ones**: with the bar
   at "yes ≥ 50 % + 1 of the *active* set", an active human who does not vote
   is exactly a No, so nobody can win by staying home — the trick that sank
   Italy's 2025 referendums (H-30a, §1).
2. **As stated it will almost never pass anything.** It needs turnout × support
   > ½ of the active set: 62.5 % turnout at 80 % support. No human or token
   electorate measured reaches that except a high-salience Swiss-style
   referendum at the top of its range, and a unanimous vote at the Swiss
   average (45.4 %) fails (H-30b, §5). **Revocable delegation** is the lever
   that reaches it (30 % direct + 60 % of the rest delegated → 69.9 %
   effective turnout), or the bar has to be adaptive (§5).
3. **Votes fit the chain as it is**: a ballot is one block on the voter's own
   chain carrying a k-cosigned record — ≈ 512 B a ballot (DERIVED from a
   MEASURED 261 B outcome record). A 30-day vote at 10¹⁰ humans is 0.29
   ballots per shard per second. Sub-accounts get no vote for free: they have
   no attested open (§2).
4. **An exact tally needs committees that do not exist yet; a sampled one works
   now** — with a margin. 16,590 sampled active humans, a false pass ≤ 10⁻⁶,
   and an attacker trying 2¹⁰ seeds: pass at ≥ 52.33 % sampled yes; a true
   53.25 % passes 99 % of the time. A phone checks 100 slots ≈ 191 KB at any
   N (H-30d, §3).
5. **"Active" must mean a cosigner-dated record in the window** (D29 §5), and
   the window length *is* the bar: under the ASSUMED activity mix 41 % of
   humans are active in 7 days, 62 % in 30, 83 % in 365 (§4).
6. **The 12-fail bar buys nothing**: one byte makes a new hash, and the table
   of failed hashes only grows (H-30e). Price persistence in **humans**
   instead: a proposal needs S sponsors, each human sponsors one live proposal
   and is locked out 2ʲ periods after its j-th failure — twelve consecutive
   monthly tries then need 5 × S distinct humans, 120 tries 25 × S (§7).
7. **Self-deploy is three different problems**: relays and native nodes can
   verify a reproducible build and switch; a browser runs whatever the origin
   serves. Two consecutive `npm run build` here gave byte-identical `dist/`
   (MEASURED, same machine) — cross-machine reproducibility is unmeasured (§6).
8. **Activation needs no clock**: each chain switches at its own next
   cosigner-dated checkpoint after the result. Old and new rules then coexist
   for as long as the slowest chain takes — 90 % of humans who write at all by
   day 292, never the dormant (H-30g, §6.3).
9. **Today the vote would be decided by one operator.** The two relays are the
   attesters, the cosigners and the only archive. A captured attester set
   out-votes 100 real humans in a day (H-30, §8). Governance can be no more
   decentralised than identity: **phase it** (§9).

---

## 1. What exists today (CODE)

- **No governance path.** Code changes are made and deployed by Lucian; the
  relays are rebuilt from zero (CLOUD.md). Principle 3 names a node-operator
  vote and says it is unbuilt.
- **Identity**: an open needs k = 2 attestations from the baked set
  (`engine/core/open-identity.ts`, `trusted-attesters.ts`). The baked set is
  part of the build — so *a change of attesters is a release*.
- **Cosigners** (§4.6): k relays countersign a checkpoint inside each one's
  15-minute window (T6). They are the only cross-signer clock there is.
- **Consensus committees** (§5): VRF-selected, age-weighted, bonded validators
  per shard; built as modules, with no live validator population. They vote on
  *conflicts*, weighted by bonded age, not one-human-one-vote.
- **Sub-accounts** (§10.7): no attested open, no face slot, no UBI share.
- **The D21 referee record** (`core/send-outcome.ts`): a k-cosigned statement
  about one hash — the shape a ballot record can reuse.

---

## 2. A ballot is a block on the voter's own chain

**Shape.** A `ballot` block on the voter's **main** chain:
`(proposal = release hash, choice ∈ {yes, no}, window id)` plus a k-cosigned
record, so the ballot is dated by the cosigners into the vote window (the
voter's own timestamp dates nothing across signers, T3).

**MEASURED → DERIVED** (H-30f): the shipping `encodeOutcome` with k = 2 is
261 B; a ballot statement adds the voter (33 B) and the choice (1 B) → 295 B;
a vote block (a checkpoint block with its 369 B record swapped for the ballot
record) ≈ 512 B.

| humans | ballots (62 % active, 50 % of them vote) | bytes, all chains | ballots / s | per shard / s | cosign requests / s |
|---|---|---|---|---|---|
| 10⁹ | 3.1 × 10⁸ | 0.16 TB | 120 | 0.029 | 239 |
| 10¹⁰ | 3.1 × 10⁹ | 1.59 TB | 1,197 | 0.29 | 2,393 |

Each human pays one block on its own chain (O(own)); nobody stores anyone
else's ballot unless they hold that chain anyway.

**Rules on the voter's chain** (all decidable from the chain alone):

- **One counted ballot per proposal**: the *last* ballot on the chain whose
  cosigned date is inside the window. Changing one's mind is allowed — which
  also blunts coercion and vote-buying (a bought vote can be changed later).
- **Sub-accounts get no vote with no extra rule**: a ballot counts only on a
  chain whose genesis passes `checkOpenBlock`; a sub's genesis is a
  `sub-open`, not an attested open. A main cannot vote twice through devices.
- **Delegation (if chosen)**: a `delegate` block naming another main's key,
  revocable by a later block; a direct ballot always overrides it. The
  delegate's ballot is then counted for each delegator whose chain, at the
  window's close, names that delegate and has no direct ballot. Counting it
  reads the *delegator's* chain — so delegation costs the tally nothing
  extra per sampled human (§3).

---

## 3. Tallying without a global scan, and checking it on a phone

The bar is a ratio over the active set: `yes ≥ ⌊active / 2⌋ + 1`. Both terms
are counts of humans with a cosigner-dated record (D29).

| method | exact? | a light client checks | order | needs |
|---|---|---|---|---|
| today's shape: the relays scan their archive | yes | nothing — it is told | O(N) | two relays that hold everything (testnet only) |
| per-shard subtotals signed by the shard committee | yes | 4,096 × (count + 67 signatures) = **26.8 MB**, or a top aggregate | O(N / shards) per committee | a live validator population — none exists (§5.4) |
| **a sample of the attester open logs** (D29 §4) | estimate with a stated margin | **≈ 191 KB** (100 random slots of the certificate); the whole certificate 65.5 MB | O(sample) | the D29 logs and a seed |

**The sampled tally (H-30d).** A seed nobody controls picks n humans from the
D29 open logs (attester, leaf). For each, anyone holding that chain answers:
the open, its inclusion proof, and either a cosigned ballot in the window, or
another cosigned record in the window (active, not yes), or nothing (not
active). Evidence is self-verifying, so nobody can add a yes that is not
there. The proposal passes iff the sampled yes-share of actives is ≥
½ + z·½/√n.

MEASURED (Monte-Carlo, 6,000 trials, n = 400) against the exact binomial
figure — the false-pass rate at a true 50 %:

| margin z | seeds tried by the attacker | exact | measured |
|---|---|---|---|
| 1 | 1 | 17.11 % | 16.78 % |
| 2 | 1 | 2.01 % | 1.82 % |
| 2 | 8 | 15.00 % | 14.32 % |
| 3 | 32 | 4.89 % | 4.63 % |

DERIVED (exact binomial), false pass ≤ 10⁻⁶ at a true 50 %:

| active humans in the sample | seeds tried | z | margin | true support that passes 99 % of the time |
|---|---|---|---|---|
| 16,590 | 1 | 4.76 | 1.85 pts | 52.75 % |
| 16,590 | 2¹⁰ | 6.00 | 2.33 pts | 53.25 % |
| 16,590 | 2³² | 8.09 | 3.14 pts | 54.05 % |
| 100,000 | 2¹⁰ | 6.01 | 0.95 pts | 51.35 % |

So **"50 % + 1" becomes "about 53 %" when it is sampled** — the price of not
having committees. The seed's withhold-or-reveal bias (§5.4: one bit per
committee member) is what "seeds tried" prices.

**Withholding** is the only deflation: hide the evidence of No-side actives
and the sampled share rises. To lift a true 45 % to a sampled 52 % takes
hiding 24.5 % of non-Yes evidence — every holder of that chain hostile, i.e.
a 49.5 % hostile holder share at k = 2 holders per chain and 86.9 % at k = 10.
Today both relays are one operator: 100 %. **Mitigation**: the tally stays
open to added evidence for a stated window after the vote closes (say 7
days), and the voter's own device is a holder of its own ballot.

**Light-client verification**: fetch the certificate's seed derivation, check
the 179 (ASSUMED at 10¹⁰) attester heads (25.6 KB, D29), spot-check 100
random slots (≈ 191 KB), recompute the threshold. Same bytes at 10⁹ and 10¹⁰.

---

## 4. "Active in the last N days" — what it implies and how it is gamed

**Definition** (D29 §5): active in W := the human has a k-cosigned record
dated in W (checkpoint, ballot, open, recall outcome). Never the account's
own timestamps — those can be written into a window that already closed.

**The window is the bar.** ASSUMED activity mix (20 % daily, 25 % weekly,
25 % monthly, 20 % yearly, 10 % dormant; Poisson writes):

| window | active share of verified humans | yes-voters needed, share of ALL humans |
|---|---|---|
| 7 days | 41.4 % | 20.7 % |
| 30 days | 62.0 % | 31.0 % |
| 90 days | 73.1 % | 36.6 % |
| 365 days | 82.6 % | 41.3 % |

A note on fit: most users today write no cosigned record monthly — the
checkpoint is yearly + on demand. "Active" in a 30-day window would mostly
mean "voted or sent money recently", and the ballot itself makes its caster
active.

**How it is gamed:**

- **Keep opponents inactive.** Under this rule an active non-voter is a No;
  an inactive human counts for nothing. So *paying a No-leaning human not to
  check in* helps Yes exactly as much as buying their vote. It is vote-buying
  by another name — no worse, no better.
- **Wake dormant accounts.** Each woken human adds one to the denominator and
  nothing to Yes: an opponent buys exactly its own head-count (test: 520 Yes
  of 1,000 is beaten by waking 40). Not an attack, a vote.
- **Choose the window.** If "the last N days" is measured back from when the
  vote opens, the electorate is frozen before campaigning; if from the close,
  campaigning moves it. Recommendation: the electorate is everyone with a
  cosigned record in [open − N, close] — anyone who votes is in it.
- **Cosigners refuse to date opponents' records** (deflate by refusal). Today
  one operator; at scale it takes every one of the account's k holders, and
  the refusal rule (ask another holder set) is unbuilt cosigning work (D29 §5).
- **Mint humans.** The attester set can make accounts; each is a voter (§8).

---

## 5. Turnout in real systems

| system | who votes | bar | typical turnout | source |
|---|---|---|---|---|
| **Tezos** | bakers, by stake | quorum = 0.2 + 0.5 × EMA of past participation, held in 20–70 %; Yea > 80 % of Yea + Nay; Pass votes count for quorum only | Athens (2019): ~87 % exploration turnout pushed the next quorum to 81.39 % | re-checked: [Octez docs](https://octez.tezos.com/docs/alpha/voting.html), [OpenTezos](https://opentezos.com/tezos-basics/governance-on-chain/), [Athens retrospective](https://medium.com/tqtezos/reflecting-on-athens-the-first-self-amendment-of-tezos-4791ab3b1de1). An older Babylon-era doc gives 30–70 %; the Octez docs say 20–70 % |
| **Polkadot OpenGov** | token holders, by stake × conviction (lock time multiplies weight) | per-track *approval* (share of votes cast) and *support* (share of all issuance) curves, each falling over the decision period; must stay above both through a confirmation period | low: a single high-profile referendum drew 225 M DOT from 305 addresses; typical turnout a few % of issuance (**from memory, not re-checked**) | [Polkadot wiki](https://wiki.polkadot.network/docs/learn-polkadot-opengov), [forum](https://forum.polkadot.network/t/opengov-report-year-in-review/10426) |
| **Bitcoin BIP9** | miners, by hashpower (blocks signalling) | 95 % of a 2,016-block window; times out | SegWit stalled below 95 % for months; activated via BIP91 (80 %) under the threat of a user-activated fork (BIP148) | **from memory** |
| **Cosmos Hub** | bonded stake; a validator votes for delegators who did not | 40 % quorum of bonded stake; > 50 % Yes of non-abstain; < 33.4 % NoWithVeto | quorum usually met — because validators vote delegators' stake by default | **from memory** (40 % figure also in the sim) |
| **MakerDAO** | MKR holders | executive "hat": the spell with the most MKR behind it wins; no quorum | polls under 2.5 % of MKR; the contested 2021 votes ≈ 30 % of circulating MKR; a 2019 fee cut stalled at 46,547 of 117,632 MKR needed | re-checked: [The Block](https://www.theblock.co/research/stablecoins/makerdao-governance-risk-call-signs-of-participation-exhaustion-as-dai-continues-to-hold-peg-26286), [CoinDesk 2019](https://www.coindesk.com/id/markets/2019/05/20/makerdao-fee-decrease-stalls-amid-decline-in-token-holder-voting-turnout), [Cointelegraph](https://cointelegraph.com/news/makerdao-members-shoot-down-proposal-for-more-centralization) |
| DAOs in general | tokens | various | median 4.3 % of supply (50 DAOs), mean 6.3 % elsewhere | re-checked: [arXiv 2410.13095](https://arxiv.org/html/2410.13095), FDSM ABR 2025 |
| Italy, abrogative referendum | citizens | turnout ≥ 50 % + 1, then Yes > No | 30.6 % (2025), 20.4 % (2022): both void; 4 of 34 valid since the 1990s; the government urged abstention | re-checked 2025: [NPR](https://www.npr.org/2025/06/09/g-s1-71526/italy-referendum-citizenship-meloni), [Euronews](https://www.euronews.com/2025/06/09/referendum-in-italy-to-fail-as-turnout-far-below-threshold-polling-agency-says); 2022 from memory |
| Switzerland, federal votes | citizens | majority of voters (+ cantons for some) | ≈ 45 % average | **from memory** |

**Against Lucian's bar** (treating each turnout as if it were of the active
set; DERIVED, H-30b):

| observed turnout | at 80 % support: yes share of active | passes? | even if unanimous? |
|---|---|---|---|
| DAOs, median 4.3 % | 3.4 % | no | no |
| DAOs, mean 6.3 % | 5.0 % | no | no |
| Italy 2022, 20.4 % | 16.3 % | no | no |
| Italy 2025, 30.6 % | 24.5 % | no | no |
| Cosmos quorum, 40 % | 32.0 % | no | no |
| Switzerland, 45.4 % | 36.3 % | no | no |
| Tezos cap, 70 % (stake) | 56.0 % | **yes** | yes |

What reaches the bar in practice is **someone voting for those who don't**:
Cosmos validators for their delegators, Tezos bakers for their stake. The
one-human version of that is revocable delegation:

| direct turnout | share of the rest delegating | effective turnout (delegates vote 95 %) | passes at 80 % support? |
|---|---|---|---|
| 6.3 % | 0 % | 6.3 % | no |
| 6.3 % | 60 % | 59.7 % | no |
| 20 % | 60 % | 65.6 % | yes |
| 30 % | 60 % | 69.9 % | yes |
| 30 % | 80 % | 83.2 % | yes |

**Adaptive quorum** (H-30c): Tezos's rule at 24 votes of 6.3 % turnout falls
to 23.3 % and is never met; a floorless rule (0.8 × EMA) falls to 5.2 % and
ends up passing whatever shows up (met 9 of 24). An adaptive bar either does
not rescue low turnout or ratchets down to "whoever votes".

**The no-show paradox** (H-30a): under a turnout quorum, opponents win by
staying home (Italy 2025: the government urged abstention). Under "yes ≥ ½ of
active" an active non-voter is a No, so abstention is never a strategy. Keep
this property whatever else changes.

---

## 6. Self-deploy

### 6.1 What the hash covers

`releaseHash` (sim) is one Merkle root over: network, source tree, lockfile,
toolchain, each built artefact by path, **the baked attester set**, and **the
release it replaces**. Artefact order does not change it; everything else
does (test). Covering `previous` makes a vote a vote on a *transition*, so the
same bytes proposed from a different base are a different question, and a
rollback is a new release naming the bad one as `previous`.

**Reproducible build** — MEASURED here: two consecutive `npm run build`
(Vite 8, Node v24.18.0, same `node_modules`) produced byte-identical `dist/`
(10 files, 10.4 MB, every SHA-256 equal). **Not measured**: a second machine,
a second OS, a clean `npm ci`. Until two independent machines agree, a voter
cannot check that the hash they vote on is the code they read. The build also
bakes relay addresses and attester keys (`vite.config.ts`), so those are in
the artefact hash — good — but anything baked from an environment variable is
a reproducibility hole: the manifest must pin the build environment.

### 6.2 Who can actually self-deploy

| runtime | can it verify and switch by itself? | what "self-deploy" means there |
|---|---|---|
| relay (Node, pm2) | yes: fetch source at the voted commit, build, compare to the manifest, restart | a watcher that acts only on a verified certificate; a refuser just does not run it |
| native node (future) | yes, the same | an updater that checks the certificate and the reproducible hash |
| **browser** | **no**: a page runs whatever its origin serves; the first load trusts the server (TOFU) | the relays *serve* the voted bundle; a Service Worker installed earlier can refuse a bundle whose hash has no certificate — but only after its own first trusted load. Subresource integrity does not help the top-level page |

So for most users "self-deploy" means "the relays you load from switch". It is
only as decentralised as the set of origins serving the app.

### 6.3 Activation without a consensus clock (H-30g)

No network-wide clock exists (T3). Proposed rule: **a chain switches at its
first checkpoint whose cosigned window begins after the result certificate
is published**; the checkpoint statement carries the rule version, so every
holder knows which rules a block falls under. Cross-chain interactions read
the *sender's* version from the sender's last checkpoint.

Under the ASSUMED activity mix, share of all humans switched:

| days after the result | 1 | 7 | 30 | 90 | 365 | 3,650 |
|---|---|---|---|---|---|---|
| switched | 16.8 % | 41.4 % | 62.0 % | 73.1 % | 82.6 % | 90.0 % |

90 % of humans who write at all have switched by day 292, 99 % by day 1,132;
the dormant switch when they return. **Old and new rules coexist for years** —
so a release may only change rules that are safe to mix (new block kinds,
new checks on new blocks). A change that must bind everyone at once (e.g. a
spending rule) cannot ship this way; it needs a forced checkpoint, which needs
the cosigners to refuse old-version checkpoints after a cosigner-dated cut.

### 6.4 Rollback, refusers, attester-set changes, emergencies

- **Rollback** = a new release whose `previous` is the bad one. It needs its
  own vote; a 30-day vote cannot be the only rollback path.
- **Refusers fork.** A relay or node that refuses a passed release keeps the
  old rules; its cosigned checkpoints will be refused by switched cosigners
  once old-version checkpoints are refused. Its users' chains stay valid
  under the old rules — a fork, not a loss. Under Principle 2 this must stay
  possible: **the vote decides what the default software does, never what
  anyone may run.**
- **Attester-set changes are releases** (the set is baked). This is circular:
  the attesters make the electorate, and the electorate picks the attesters.
  A captured set can mint voters (§8). Proposal: a release that changes the
  attester set needs a higher bar (2/3 of active) and counts only ballots
  from accounts opened before the proposal was published.
- **Emergency fixes.** A 30-day vote is too slow for a live exploit.
  Proposal: an *emergency release* may only **remove or disable** (refuse a
  block kind, close an endpoint), is signed by k-of-n of a small elected
  emergency set, activates at once, and **reverts automatically** unless a
  normal vote ratifies it within 30 days. Any other change waits for a vote.

---

## 7. The 12-fail bar (H-30e)

**What it buys: nothing against a persistent proposer.** One byte of
whitespace makes a new hash; the test re-proposes 1,000 times, each eligible.
And the table of failed hashes is a keyed structure with no remover — it
breaks the scale invariant's second half ("nothing grows monotonically").

**A better form — price persistence in humans, on their own chains:**

- a proposal enters a vote only with **S sponsors** (verified humans, a
  `sponsor` block each);
- each human sponsors **one live proposal at a time**;
- after the j-th failed proposal it sponsored, a human is locked out for
  **2ʲ periods**; the counter resets after a passed sponsorship (or after a
  fixed span, so it is not a lifetime counter).

Distinct humans needed to put *something* to a vote in each of p consecutive
30-day periods, at S = 10,000 (DERIVED):

| consecutive votes | 1 | 2 | 3 | 12 | 24 | 60 | 120 |
|---|---|---|---|---|---|---|---|
| sponsors needed | 10,000 | 20,000 | 30,000 | 50,000 | 80,000 | 150,000 | 250,000 |

The lockout is computed from the human's own chain and the public results:
O(own). It does not care what the bytes are, so a one-byte change buys
nothing. S itself (a share of active humans, e.g. 0.1 %) is ASSUMED.

---

## 8. Fit with the committee and the cosigners — and capture

- **Cosigners** date ballots (they already date checkpoints and D21
  outcomes). They do not count anything. A cosigner refusing to date a
  ballot is the deflation attack of §4.
- **The consensus committee** is bonded, age-weighted validators per shard:
  a sample of *validators*, not of humans. It can sign a per-shard subtotal it
  computed from ballots in its shard (the exact tally of §3) — counting is
  not its vote. Its seed bias is what §3's margin prices.
- **The attesters** make the electorate. MODEL (`captureDays`): a captured
  attester set minting at its capacity needs this long to out-vote the real
  active humans:

  | real active humans | opens a day it can mint | age floor | days to a majority |
  |---|---|---|---|
  | 100 | 1,920 (two relays) | 0 | 1 |
  | 100 | 1,920 | 90 days | 91 |
  | 10⁶ | 1,920 | 90 | 611 |
  | 10⁹ | 2.7 × 10⁶ (179 attesters) | 90 | 461 |
  | 6 × 10⁹ | 2.7 × 10⁶ | 90 | 2,313 |

  An age floor only adds its own length. Governance is exactly as
  trustworthy as the attester set — S6 and D0b decide it, not the vote.
- **Today all four roles are two relays under one operator.** A vote held
  now would be a formality that the operator could decide either way.

---

## 9. A phased path

| phase | when | who decides code | what gets built |
|---|---|---|---|
| 0 — now | two relays, one operator | Lucian | nothing; this note |
| 1 — advisory | testnet with real users | Lucian, after an advisory vote he publishes | ballot block + cosigned record; tally by archive scan (testnet only, labelled O(N)); the D29 open logs alongside as the second count |
| 2 — binding, sampled | attesters in ≥ 3 independent failure domains, D0b registry built | the vote, by a sampled tally with margin; emergency set; relays self-deploy verified builds | sampled certificate + phone check; sponsor rule; reproducible build checked on ≥ 2 independent machines; Service Worker refuses uncertified bundles |
| 3 — binding, exact | live validator committees per shard | the vote, exact per-shard subtotals | committee-signed subtotals; the sample kept as an independent audit (D7) |

Principle 3 changes wording only when phase 2 starts; until then it should say
the vote is unbuilt and who decides meanwhile.

---

## 10. Recommendation

Nothing here is decided.

1. **Keep the bar "yes ≥ 50 % + 1 of active humans"** — it has no no-show
   paradox. Make it reachable with **revocable delegation** (a direct ballot
   always overrides; a delegate is a verified human).
2. **Active = a cosigned record in [vote open − 30 days, vote close]**;
   sub-accounts never vote (no attested open).
3. **Ballots on the voter's own chain** (≈ 512 B), last one in the window
   counts.
4. **Tally by sampling the D29 logs with a margin** (≈ 53 % sampled yes at
   16,590; ≈ 51.4 % at 100,000), open 7 days to added evidence; exact
   committee tallies later.
5. **Replace the 12-fail bar with the sponsor rule.**
6. **The hash covers source, lockfile, toolchain, artefacts, attester set and
   previous release**; reproducible on two independent machines before any
   binding vote.
7. **Activation at each chain's next checkpoint**; only mix-safe rule changes
   ship that way; emergency releases may only disable, and revert unless
   ratified.
8. **Do not make votes binding before identity is decentralised** (phase 2).

---

## 11. What could not be measured, and why

| unknown | why | what would settle it |
|---|---|---|
| Real turnout of verified humans, and how many delegate | no population | an advisory vote on the testnet (phase 1) |
| The real activity mix (the 30-day active share) | no population | the claimers count per period (D29) |
| Cross-machine reproducibility of the build | measured only twice on one machine | build on a second OS from a clean `npm ci`, compare hashes |
| How long the slowest active chains take to switch | depends on the activity mix | the same testnet data |
| The seed's real bias | no running beacon | live validators |
| Withholding rates by holders | holders are one operator today | a federation across failure domains |
| How browsers can pin a voted bundle without a trusted first load | a platform limit, not a measurement | a Service Worker design + an e2e test |
| Several turnout figures (Polkadot, BIP9, Cosmos, Switzerland, Italy 2022) | not re-checked on the web this session — from memory | a sourced survey before anyone relies on them |

---

## 12. Choices for Lucian

1. **The pass bar.** "More than half of all recently active humans say yes"
   is fair (staying home never helps anyone) but very likely never met. Allow
   people to **hand their vote to someone they trust**, taking it back at
   any time? **Recommended: yes.** Alternatives: a lower bar that falls over
   the 30 days (like Polkadot), or a bar set by recent turnout (like Tezos).
2. **"Active" window:** recently active = countersigned activity in the 30
   days before the vote plus the vote itself? A longer window makes passing
   harder. **Recommended: 30 days.**
3. **Exact or sampled count?** A random sample is checkable on a phone now
   but needs about 53 % instead of 50 %+1; exact counts need validator
   committees that do not exist yet. **Recommended: sampled now, exact later.**
4. **The 12-fail rule:** replace it with "a proposal needs many sponsors, and
   people whose proposals keep failing must wait longer each time"?
   **Recommended: yes** — the 12-fail rule is dodged by changing one byte.
5. **Emergencies:** allow a small elected group to switch something *off*
   at once, undone automatically unless a vote confirms it within 30 days?
   **Recommended: yes**, limited to disabling.
6. **Changing the trusted attesters** (who verifies faces): a higher bar
   (2/3) and only older accounts vote? **Recommended: yes.**
7. **When does the vote become binding?** Only after the attesters are
   several independent parties and the global face registry exists?
   **Recommended: yes — advisory until then.** This also decides when
   Principle 3's wording changes.
