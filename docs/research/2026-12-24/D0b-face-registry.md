# D0b — One human, one account, when there are more than two relays

> **Status, 2026-12-24.** Research for Lucian. **Nothing here is decided and
> nothing is built**: no relay, client or consensus file was changed. Code read
> at `71b4e5c`. Sim: `src/engine/sim/face-registry.ts` (+ `.test.ts`, 22 tests):
> `npx vitest run src/engine/sim/face-registry.test.ts`.

**Labels.** MEASURED = counted from data or by running code. PUBLISHED =
measured by others, cited, not repeated here. CODE = read in the repo.
ASSUMED = an input nobody has measured. DERIVED = arithmetic on those.
"Stranger rate" = the share of pairs of different people whose descriptors are
closer than 0.45 (the literature's false match rate, FMR).

---

## 0. The short answer

1. **The face model cannot carry the target, whatever registry is built.** At
   our threshold it takes two different people for the same person once in
   about 12,700 pairs on the kindest public data set, and once in 63 pairs among
   Black men in the hardest one. With one account per face, 1 % of honest
   newcomers are refused at **1 to 130 enrolled people**, and half of them at
   **about 40 to 9,000**. At 10¹⁰ an enrolee would match 790,000 to 168 million
   strangers. It is also unequal: the people refused first are Black people.
   No stricter threshold rescues it (§3).
2. **Three to seven relays: a majority quorum is the registry.** If every open
   needs signatures from more than half of the relays, any two opens share a
   relay, and that relay's own face database refuses the second. Three relays
   with k = 2 already satisfy this, so the open rule does not change. It holds
   while the shared relay is honest and has not lost its database. Four relays
   with k = 3 also survive one dishonest relay (§1).
3. **10¹⁰ people: the same rule inside shards.** Split the face space into
   shards, give each shard a small named group of holders, run the majority rule
   inside the group. Compute is affordable. What fails is point 1, so at scale a
   face match can only be a reason to look closer, never the final word (§2).
4. **The fuzzy match rules out a public tag.** No hash, nullifier or
   zero-knowledge proof over one can tell that two independent captures are the
   same person, because the captures do not produce the same bits (§2.1).
5. **A person refused in error can do nothing today.** That is a Principle 1
   failure and it needs a decision before `FACE_MAX` 1 meets real people (§5).

**Correction to the task's premise.** "From the third relay on, partly
overlapping quorums can each enrol the same human" is false for honest relays at
three: any two pairs out of three share one relay, and it refuses. It becomes
true at **four** relays with k = 2, or at three with one dishonest or forgetful
relay. On testnet, where a face may hold 3 accounts, three relays raise the real
limit from 3 to 4.

---

## 1. Part A — three to seven relays

### 1.1 The bound

With n relays, k signatures per open, F accounts per face, and d relays that lie
or have forgotten the face, one human can hold

> ⌊(n − d) · F / (k − d)⌋ accounts (unlimited when d ≥ k),

which is 1 at F = 1 exactly when **2k > n + d**. MEASURED: an exhaustive search
over assignments agrees with the formula, checked against hand counts. An open
can still be made with n − k relays offline.

| relays | k | dishonest or forgetful relays survived | relays offline survived |
|---|---|---|---|
| 2 (today) | 2 | 1 | 0 |
| 3 | 2 | **0** | 1 |
| 3 | 3 | 2 | 0 |
| **4** | **3** | **1** | **1** |
| 5 | 3 | 0 | 2 |
| 5 | 4 | 2 | 1 |
| 7 | 5 | 2 | 2 |

Going from two relays to three with k = 2 therefore *loses* protection against
one bad relay, in exchange for surviving one outage.

**Is one honest relay in the overlap enough?** Yes. One honest relay with an
intact database refuses, and the second open lacks its k-th signature. **Is one
lagging relay enough?** No. In this design each relay uses only its own
database, so a relay cannot lag behind others; but one that was rebuilt or
restored from an old disk has forgotten faces, and counts as dishonest for
exactly those faces. Boxes are disposable here, so this is the likely case:
**rebuilding a relay without a network wipe opens a second account for everyone
that relay alone would have caught.**

**Relays on one provider count together.** Both former boxes were in one
cloudify zone. If one operator or provider can alter both, treat them as d = 2.

### 1.2 What one dishonest relay can do

| it can | at 3 relays, k = 2 | at 4 relays, k = 3 |
|---|---|---|
| hide a match, so a human gets a second account | **succeeds** | fails |
| sign for people who do not exist, alone | fails (needs k) | fails |
| refuse a named victim, inventing a match | blocks the attempts whose random pick includes it; a pick avoids it 1/3 of the time | avoids it 1/4 of the time |
| refuse the victim for good | needs 2 dishonest relays | needs 2 |
| keep every face it judges | **succeeds** | **succeeds** |

A refusal is not signed or proven by anything today, so a victim cannot tell an
invented match from a real one.

### 1.3 The three alternatives compared

| | majority quorum, own databases | ask every relay before signing | copy the face database to all |
|---|---|---|---|
| second account, all honest | closed | closed | closed |
| second account, 3 relays, k = 2, 1 dishonest | open | closed only if every honest relay answers | closed |
| second account, 2 dishonest of 3 | open | open | open |
| one relay offline | opens continue | must stop, or fall back to majority | opens continue on the copy |
| new power for a dishonest relay | none | **one relay can veto anyone** with a claimed match | can **insert a victim's face** into every relay |
| who sees a face | the k relays that sign | all n | all n, stored |
| breach of one relay exposes | the faces it signed | the same, plus what it was asked | **every face in the network** |
| new code | tickets (§1.4); more checkers if k > 2 | a protocol between relays, and proof of a claimed match | replication, deletion, repair |

"Closed" and "open" for a dishonest relay are MEASURED by enumerating scenarios
in the sim; the rest is reasoning from the code.

- **Copying the database is rejected.** It buys protection that a fourth relay
  buys too, and one breach then exposes everyone's biometrics.
- **Asking is not needed if the quorum has margin.** Its veto could be limited by
  making the claimant prove the match: open a salted commitment that was made
  before the question and tied to an open signed by two attesters. That is
  real work for what k = 3 of 4 gives without it.

**Recommendation.** Majority quorum. Three relays at k = 2 are correct while
Lucian runs all of them and none is rebuilt without a wipe. **Four at k = 3, in
separate failure domains, is the smallest set that survives one bad relay and
one outage.** Move there before anyone else operates a relay.

### 1.4 What must change in the code

The open rule (`checkOpenBlock`) does not change; n, k and the baked keys are
its inputs. `MAX_OPEN_ATTESTATIONS` = 8 allows a majority up to 15 relays.

1. **One relay offline stops every enrolment (CODE).** `relay/judge/tickets.ts`
   (`admitHello`, `sameSet`) demands a ticket from *every* baked relay, although
   only k sign. Rebind and recovery sessions have the same rule. At an ASSUMED
   99 % uptime each, enrolment is up 97.0 % with three relays, worse than 98.0 %
   with two; accepting k of n would give 99.97 % (DERIVED).
   The rule exists so that a client cannot steer the draw by withholding
   tickets. So accept a missing ticket only when the drawn relays themselves
   cannot reach that relay. Remaining cost: someone who can knock a relay
   offline can steer the draw.
2. **k = 3 needs two checkers (CODE).** `pickRoles` (`src/core/judge-protocol.ts`) draws one judge and one
   checker.
3. **The slot-release rule assumes k = 2 (CODE).** `relay/face-slots.ts` treats
   the checker as the second and last signature. With k ≥ 3, an attempt that got
   two signatures and stopped holds its slots for good; at one account per face,
   an honest person who lost that key is locked out. A relay that is down also
   blocks releases.
4. **Every added relay is a baked key**, hence a build and a wipe, as today.

### 1.5 Two enrolments at once

MEASURED by enumerating interleavings (each relay checks and binds in one step,
which `attestFace` does: there is no `await` between them):

- With a majority, the two attempts never both succeed.
- Below a majority (4 relays, k = 2) both succeed.
- Asking the others before *every* signature is safe even below a majority. I
  expected it not to be; **that hypothesis was falsified.** Asking only once at
  the start is not safe.
- In every protocol, both attempts can stop each other: each holds one relay
  and is refused at the next. Provisional slots must then be released, which is
  item 3 above. The person retries; no second account appears.

---

## 2. Part B — 10¹⁰ humans, many attesters

### 2.1 What the fuzzy match rules out

Two captures of one person differ by 0.33 to 0.42 on average (MEASURED on
published distances). Rounding the descriptor into bins:

| bin size | one human gets the same tag twice | two strangers get the same tag |
|---|---|---|
| 0.1 | about 10⁻¹⁵ | about 0 |
| large enough for 90 % | 90 % | 78 % |

(DERIVED, Gaussian model.) No bin size works. That rules out, for independent
captures: a hash of the face, a public nullifier computed from it, a Merkle set
of such tags, and a zero-knowledge proof that a tag is not in the set. Zero
knowledge hides a comparison; it does not make two captures equal.

**Secure sketches and fuzzy extractors do not escape this.** One that accepts at
0.45 also accepts a random stranger at the stranger rate, so it hides at most
6 to 14 bits (DERIVED), which can be guessed in seconds. Published fuzzy
extractors over face embeddings have been inverted
([arXiv 2510.25687](https://arxiv.org/abs/2510.25687)). Never publish one.

### 2.2 Sharded search

Give each shard a centre; store a face in its nearest shard; ask the shards
nearest to the newcomer. The question is how many must be asked.

MEASURED on synthetic faces shaped to match the Black men group of MORPH-II
(§3.4 says how far to trust that):

| shards | asked for 90 % recall | asked for 99 % | share asked for 99 % |
|---|---|---|---|
| 64 | 10 | 21 | 33 % |
| 512 | 27 | 80 | 16 % |
| 4,096 | 79 | 282 | 7 % |

This is at the average distance between two captures of one person. At 0.44,
just inside the gate, 99 % recall takes 611 of 4,096. A person who deliberately
moves towards a border needs a median of 363 to be asked. "One shard per face"
therefore fails: in about 30 effective dimensions, nearly every face is close to
some border.

**Cost per open at 10¹⁰ faces, 4,096 shards, 282 asked** (DERIVED): 2.4 million
faces per shard, 6.9 × 10⁸ comparisons. At an ASSUMED 31.7 opens per second
(everyone in ten years), each shard holder does about 5.3 million comparisons a
second, about one CPU core in the clear. All descriptors take 5.1 TB. Published
approximate search shows room to spare: DiskANN serves a billion points from one
64 GB machine at over 5,000 queries a second with 95 % recall
([Microsoft Research](https://www.microsoft.com/en-us/research/publication/diskann-fast-accurate-billion-point-nearest-neighbor-search-on-a-single-node/)),
and SPANN reaches 90 % recall in about 1 ms with 32 GB
([arXiv 2111.08566](https://arxiv.org/pdf/2111.08566)).

It fits the scale invariant only if the number of holders grows with the number
of people: a holder stores its shard, never the network. The fan-out of
282 shards per open does grow with the shard count and must be watched.

### 2.3 Matching without showing the face

| method | published figure | what it means here |
|---|---|---|
| MPC, three parties, iris codes ([arXiv 2405.04463](https://arxiv.org/abs/2405.04463)) | 4.29 × 10⁹ comparisons/s with 8 H100 GPUs per party; 690,000/s per CPU core; 21 bytes per comparison | sharded: about 8 cores and 112 MB/s per holder; unsharded: about 210 GB of traffic per open |
| Homomorphic encryption, Janus ([arXiv 2308.02907](https://arxiv.org/abs/2308.02907)) | 40 s and 56 MiB for 8,000 people, two irises | about 400 comparisons/s, so a full scan of 10¹⁰ takes about 2.5 × 10⁷ core-seconds |
| MPC, Janus | 39 s and 0.93 GiB for 1,000 people | too slow |
| Trusted hardware, Janus | under 50 ms | fast, but trusts one chip vendor (Principles 2 and 3) |

The meaning column is DERIVED and assumes a face comparison costs what an iris
comparison does; nobody measured that for our 128 floats. The MPC result assumes
three parties of which two are honest **and that all follow the protocol**. It
hides stored faces from each holder. It does not stop holders lying about the
answer. Homomorphic encryption at full scale is out. MPC inside a shard is
affordable later, at a bandwidth a home machine does not have.

### 2.4 Recommended shape

**S shards, each held by 5 to 7 holders in separate failure domains, each
running §1's majority rule inside the shard.** The relays of Part A are the case
S = 1. A shard group's answer becomes one more signed attestation on the open
(§6). Start in the clear between holders; add MPC inside a shard when holders
are strangers to each other.

This is a direction, not a build order. It is worth nothing until §3 is solved.

---

## 3. Part C — false matches

### 3.1 Inputs

- **Same model.** Our `public/models/face_recognition_model-shard1/2` have the
  same SHA-256 as the face-api.js weights (MEASURED). dlib reports 99.38 % on LFW
  at its own radius of 0.6 ([dlib-models](https://github.com/davisking/dlib-models)).
- **Distances.** Burgess et al. (USENIX Security 2022) ran face-api.js on four
  public sets and released every distance
  ([github.com/WWP22/AIVerify](https://github.com/WWP22/AIVerify), commit
  `f48ef06`). I re-counted them at 0.45. My count at 0.60 reproduces their
  Table 9 (21 %, 19 %, 0.69 %, 0.42 %). Only counts are in the repo: no image,
  name or descriptor.

### 3.2 Strangers at 0.45

| set | pairs | stranger rate | 95 % range | 1 % refused at | 50 % refused at |
|---|---|---|---|---|---|
| VGGFace2, mixed celebrities | 430,432 | 7.9 × 10⁻⁵ | 5.3–10 × 10⁻⁵ | 127 people | 8,775 |
| LFW, mixed celebrities | 242,442 | 1.28 × 10⁻⁴ | 0.7–2.0 × 10⁻⁴ | 79 | 5,421 |
| MORPH-II, all | 679,498 | 6.8 × 10⁻³ | 6.5–7.1 × 10⁻³ | 1.5 | 101 |
| Multi-PIE, studio | 168,871 | 1.7 × 10⁻² | 1.5–1.9 × 10⁻² | 0.6 | 41 |
| MORPH-II, Black men with Black men | 285,394 | 1.6 × 10⁻² | 1.5–1.7 × 10⁻² | 0.6 | 43 |
| MORPH-II, Black women with Black women | 7,990 | 5.1 × 10⁻³ | 3.7–6.8 × 10⁻³ | 2 | 135 |
| MORPH-II, White men with White men | 15,497 | none seen | below 1.9 × 10⁻⁴ | over 52 | — |

Rates are MEASURED on published distances. "Refused at" is DERIVED as
1 − (1 − rate)ᴺ, NIST's own binomial model
([NIST, implications for 1:N](https://pages.nist.gov/frvt/reports/demographics/implications_for_1N.pdf)),
which NIST notes some algorithms do not follow.

**Expected strangers matching one enrolee** (DERIVED = rate × N):

| N stored | VGGFace2 | LFW | MORPH-II all | Black men |
|---|---|---|---|---|
| 10³ | 0.08 | 0.13 | 6.8 | 16 |
| 10⁴ | 0.8 | 1.3 | 68 | 159 |
| 10⁵ | 7.9 | 13 | 681 | 1,590 |
| 10⁶ | 79 | 128 | 6,810 | 15,900 |
| 10⁷ | 790 | 1,280 | 68,100 | 159,000 |
| 10⁸ | 7,900 | 12,800 | 681,000 | 1.6 million |
| 10⁹ | 79,000 | 128,000 | 6.8 million | 16 million |
| 10¹⁰ | 790,000 | 1.3 million | 68 million | 159 million |

The top rows of the headline (up to 168 million) use Multi-PIE. The Black men
column assumes a gallery of Black men; against the mixed MORPH gallery the rate
is 1.0 × 10⁻².

At 100 enrolled people the share of honest newcomers refused is 0.8 % (VGGFace2),
1.3 % (LFW), 50 % (MORPH-II) and 80 % (Black men in a gallery of Black men).

**What would weaken these figures.** They come from single photographs; our judge
averages three frames from a live webcam, which should help by an unknown
amount. The celebrity sets probably contain a few mislabelled pairs, which makes
those two rates upper readings. MORPH-II is low-resolution mugshots. Pairs
sharing a photograph are correlated; the ranges resample by reference photo.
**Nobody has measured this on our capture path.**

### 3.3 The other error: the same person not recognised

At 0.45 a second capture of the same person is *missed* 7 % of the time
(MORPH-II), 15 % (Multi-PIE) and 30 % (VGGFace2); 17 % for White men. A human who
simply tries five times gets past at least once with probability 30 % to 83 %
(DERIVED, tries independent). The same frames go to every relay, so **a larger
quorum does not fix this**. This is a second-account attack that works today.

Tightening the gate trades one error for the other: at 0.30 the VGGFace2
stranger rate is still 2.3 × 10⁻⁶, a million times too high for 10¹⁰, while
only 35 % of MORPH-II people are still recognised.

### 3.4 How far the synthetic faces can be trusted

A Gaussian cloud with the measured mean and spread predicts the stranger rate
well inside one homogeneous group (0.0149 against 0.0159 measured for Black men;
0.0056 against 0.0051 for Black women). In a mixed crowd it is far too kind: 100
times too low for VGGFace2, 34 times for LFW, because real crowds contain
look-alikes. So the shard recall in §2.2 is usable as a shape, not as a promise,
and no false-match figure here uses synthetic data. The repo's test faces sit
about 1.41 apart where real strangers sit 0.61 to 0.85 apart: **our tests
overstate how well faces separate.**

### 3.5 Would a better model do?

To refuse only 1 % of honest people at 10¹⁰, the stranger rate must be
1.0 × 10⁻¹² (DERIVED).

- The best mugshot result on NIST's 1:N page (12 million people, updated
  2026-11-30) misses 0.05 % at a 0.3 % false-alarm rate
  ([NIST FRTE 1:N](https://pages.nist.gov/frvt/html/frvt1N.html)). That implies
  about 2.5 × 10⁻¹⁰ (DERIVED, assuming linearity): 1 % refused at 40 million
  people, 92 % at 10¹⁰. These algorithms are proprietary (Principle 2).
- Open research models are far better than ours but published only at much looser
  settings: ArcFace accepts 97.27 % at a stranger rate of 10⁻⁴
  ([arXiv 1801.07698](https://arxiv.org/pdf/1801.07698)). InsightFace's trained
  weights are non-commercial only
  ([README](https://github.com/deepinsight/insightface)), which fails Principle 2.
  OpenCV's SFace is Apache 2.0, 99.40 % on LFW
  ([opencv_zoo](https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface));
  its stranger rate at strict settings is unpublished as far as I found.
- **Twins.** NIST finds that identical twins almost always match, and that twins
  are 3.3 % of US births
  ([NIST 1:N report, 2021](https://pages.nist.gov/frvt/reports/1N/frvt_1N_report_2021_03_04.pdf)).
  No face model fixes this.
- **Iris** has the information: 200 billion comparisons with none below about
  0.26 ([Daugman 2006](https://www.cl.cam.ac.uk/~jgd1000/ProcIEEEnov2006Daugman.pdf)).
  It needs infrared cameras most people do not have (Principle 1).

**Finding: no face model that is free, open and proven can support one account
per human at 10¹⁰.** A second, independent signal of personhood is needed.

---

## 4. Part D — privacy

**Descriptors must be treated as faces.** Images rebuilt from templates of a
comparable network were accepted as the same person 95.2 % of the time against
the same photograph and 58.1 % against another, at 0.1 % false accepts
([arXiv 1703.00832](https://arxiv.org/abs/1703.00832)). Not repeated on our model.

| party | learns |
|---|---|
| judge and checkers | the video frames, the descriptor, the account key |
| relays that did not sign | nothing (majority); the descriptor, if asked (ask-all) |
| shard holders, in the clear | the descriptor and that someone is enrolling |
| shard holders, MPC | whether a match exists |
| the public | the open's attestations and nullifier; no biometric |
| the person refused | that somebody with a similar face has an account |

- **Breach of one relay:** every face it signed. With k of n random draws that is
  k/n of all people: 100 % at two relays, 67 % at 2 of 3, 75 % at 3 of 4.
- **Breach of k relays:** in addition the k recovery shares, so an account's
  keys then rest on the PIN alone.
- **At scale:** one clear-text shard holder exposes its shard; MPC raises that to
  two of three holders together.
- **Must never leave the relays that signed:** frames, descriptors, sketches,
  distances to a named entry, and the shard list of a named account (it narrows
  the face). Nothing derived from the face goes in a block.

**Descriptors outlive the accounts (CODE).** `performNetworkWipe` keeps every
descriptor and nullifier, and nothing else removes them. That is biometric data
of people with no account, and it breaks the invariant that nothing grows
monotonically.

---

## 5. What a wrongly refused person can do

Today: nothing. The relay answers "Face limit reached (1/1)" and there is no
second path. On testnet, the spare slots hide the problem and create another: the
look-alike is **merged** into the other person's entry. MEASURED on the relay
code with a synthetic face at 0.405: same nullifier, slot 1 reported as
"matched", and the stored centre moved 0.202 away from its owner.

Options: (a) both people appear live at the same time in one session, which
proves they are two; (b) the person is admitted, but without the extras that are
counted per human (grant, UBI share, vote) until a second signal clears them;
(c) a different signal replaces the face for them. (a) needs the other person's
help. (b) is the only one that never refuses access, but it is **not free**: the
open's grant is part of today's open rule, so it needs a new kind of open.

---

## 6. Part E — how it fits

| area | effect |
|---|---|
| **Open rule, A to B** | `identityPolicy` already has a minimum per attestation type. Part B adds one type (say `personhood-unique`), signed by the shard group; `checkOpenBlock` stays as it is and judge and checker counts stay small. The policy and key set change, so: a build and a wipe. Attesters would have to be learned from the chain rather than baked long before 10¹⁰; that is a separate open problem |
| **Rebind** | a second face per human gives strangers up to twice the chance to match. The new face may belong to another shard, so it must be registered in both |
| **Wipes** | today faces survive a wipe on purpose, so slots are re-counted. If the wipe deleted them, privacy improves and nothing is lost, since the accounts are gone too |
| **Rebuilt relay** | has forgotten its faces (§1.1). Rebuild and wipe together, or keep k with a margin |
| **Recovery** | `releaseOnJudgement` looks for the nearest face and requires it to be the owner's. MEASURED: an owner at 0.396 from their own entry is **refused** when a stranger's entry is nearer, and the backoff steps. It should compare with the bound entry only. Conversely a look-alike under 0.45 passes the face factor; the PIN and the other shares still stand |
| **Custodians** | only relays that signed the open can hold its share, so 2 of 3 relays still gives two custodians and no spare |
| **D29 counting** | the logs count accounts. Second accounts from §3.3 inflate the count, wrong refusals deflate it; neither is visible in the logs |
| **D30 votes, UBI** | inherit the same error: a second account is a second vote and a second share |

---

## 7. Attacks on the recommended designs

| attack | result |
|---|---|
| Two disjoint quorums | fails with a majority; **succeeds** at k ≤ n/2 |
| One dishonest relay hides a match | **succeeds at 3 relays, k = 2**; fails at 4, k = 3 |
| A rebuilt relay has forgotten a face | as above: **succeeds at 3, k = 2** |
| Two dishonest relays (or one provider with two boxes) | **succeeds** at 3 and at 4 |
| **Try again until the capture misses** | **succeeds** everywhere, 7–30 % per try (§3.3) |
| Dishonest relay invents a match against a named victim | **delays**; permanent only with n − k + 1 relays |
| **Occupy a victim's face first** (enrol a look-alike or a generated face) | **succeeds** at one account per face: the victim is then refused by honest relays |
| **"Master faces"** generated to match many people | nine generated faces matched 63.9 % of LFW people on a dlib model at its 0.6 threshold ([arXiv 2108.01077](https://arxiv.org/abs/2108.01077)). At 0.45, and through our liveness check: unmeasured. If one passes, it blocks newcomers in bulk |
| **Morph of two people**, so that either can use the account | on dlib, 6 of 9 trials passed at 0.6, 1 of 9 near 0.51 ([SciTePress 2019](https://www.scitepress.org/Papers/2019/73789/73789.pdf)). A point half-way between two strangers is within 0.45 of both for 68–99.9 % of pairs (DERIVED ceiling). It needs a face that also passes liveness |
| Two simultaneous enrolments | fails with a majority; both may stop, then retry |
| Stale copy | not applicable without copies; it is the rebuilt-relay case |
| **Probe: does this person have an account?** | **succeeds** for anyone who can pass liveness as them, or who is a look-alike: the refusal text says so |
| Knock a relay offline to steer the draw | possible once k of n tickets are accepted; today it stops all enrolment instead |
| Steer a face to a shard border | **succeeds** in reducing recall unless far more shards are asked (§2.2) |

---

## 8. Hypotheses

| | hypothesis | outcome |
|---|---|---|
| H-A | one account per human iff 2k > n + d | held in an exhaustive search |
| H-B | a majority alone settles races; asking first does not | first half held; **second half falsified** (§1.5) |
| H-C | at 0.45 this model refuses honest strangers long before 10¹⁰ | held: falsifier was a rate under 10⁻¹², measured rates are 10⁷ times higher or more |
| H-D | sharding needs many shards asked | held on synthetic faces only |

## 9. What we do not know

- The stranger rate and miss rate on **our** webcam capture with three averaged
  frames. This is the one measurement that would change most of this document.
- The stranger rate of any openly licensed model at strict settings.
- Whether a generated or morphed face passes our liveness check.
- MPC cost for 128 floats rather than iris codes.
- India's Aadhaar is the largest deployment of this kind; its primary report
  could not be opened, so its figures are left out.

## 10. The choices

In plain words, with options, in [PROPOSALS.md, Part 12](../../PROPOSALS.md).
