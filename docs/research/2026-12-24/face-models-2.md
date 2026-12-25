# Intel's face model against the compact SFace (D0b question 5, second round)

> **Status, 2026-12-25.** Research for Lucian, who asked for a more extensive
> comparison of these two. **Nothing here is decided and nothing is built.**
> The counts are in `src/engine/sim/face-registry.ts` (`FACE_MODELS`):
> `npx vitest run src/engine/sim/face-registry.test.ts`. The first
> report is [face-models.md](face-models.md); this round corrected some of its
> figures, and they are marked there.

**Models.** *Today*: dlib in face-api, 6.4 MB. *Intel*:
`face-reidentification-retail-0095`, 4.4 MB. *Compact SFace*: OpenCV's SFace
with its weights stored in 8 bits, 9.9 MB. *Full SFace*: the same at 38.7 MB. **We made
the compact file ourselves** from OpenCV's full one, by a short conversion (§12). OpenCV publishes two
8-bit files of its own (9.9 and 10.7 MB); those are different files, compared in §8.1.

**Labels.** Every figure is MEASURED on this machine unless marked DERIVED
(arithmetic on measurements) or ASSUMED. Brackets are 95 % intervals,
bootstrapped over people. A difference is always *Intel minus compact SFace*, paired
on the same photographs; "clear" means that its interval excludes zero.

**Two errors.** *Stranger rate*: the share of pairs of different people taken for
one. *Miss rate*: the share of pairs of photographs of one person taken for two.
Unless stated otherwise, each model's gate is set so that its own worst-served group
has a stranger rate of 1 in 10,000 (the *strict gate*: today 0.360, Intel 0.912,
compact SFace 0.958).

---

## 0. The short answer

1. **Compact SFace is the more accurate model where recognition is hard.** At equal
   protection against strangers it misses about half as many people on press
   photographs (8.0 % against 16.6 %) and a third fewer on photographs taken years
   apart (41 % against 61 %). It also leads clearly on blurred and covered faces.
2. **On webcams in one sitting they tie.** With 276 volunteers and five real
   webcams both miss under 1 %. After averaging three frames both are near zero.
3. **Nothing is lost by the 9.9 MB file.** It matches the 38.7 MB one to within
   0.4 points at the strict gate.
4. **I tried to break the claim that SFace is better and found one real weakness.**
   Strangers with the *same* artificial fringe over the forehead are confused 8 times more often by SFace
   than by Intel. It mattered only when both photographs were covered, so refusing
   covered foreheads at enrolment should remove it (that check was not tested).
5. **They hold the same number of people**: about 7,000 in the worst-served group and
   100,000 to 114,000 in a mixed world before half of newcomers are wrongly refused.
   Neither comes near 10¹⁰.
6. **SFace costs twice the time and 4 MB more to download.** In a browser slowed six
   times, to stand in for a cheap phone, a face takes 0.38 s against 0.19 s.
7. **What SFace was trained on is still unconfirmed**, and the evidence for it is
   weaker than for Intel's. No measurement can settle that.

**Recommendation:** compact SFace, if Lucian accepts the free licence on the model
without a confirmed training set. If the training set must be confirmed as far as
possible, Intel: it is far better than today's model in every test here.

## 1. Head to head

| | Intel | compact SFace | difference | better | clear? |
|---|---|---|---|---|---|
| **Misses, strict gate** | | | | | |
| Press photographs (LFW) | 16.6 % | 8.0 % | 8.6 [6.2, 10.1] | **SFace** | yes |
| Years apart (CALFW) | 60.9 % | 40.9 % | 19.9 [17.9, 21.9] | **SFace** | yes |
| Different head angle (CPLFW) | 71.7 % | 60.5 % | 11.2 [9.0, 13.5] | **SFace** | yes |
| Volunteers, five webcams (MUCT) | 0.74 % | 0.62 % | 0.12 [−0.11, 0.38] | tie | no |
| Volunteers indoors (Georgia Tech) | 0.23 % | 0.02 % | 0.21 [0.00, 0.50] | SFace? | no |
| Volunteers (Caltech) | 1.1 % | 0.2 % | 0.95 [0.00, 2.22] | SFace? | no |
| Volunteers, studio (London) | 0.13 % | 0 | 0.13 [0.00, 0.39] | tie | no |
| **Three frames averaged**, own gate, LFW | 0.05 % | 0 | 0.05 [0.00, 0.16] | tie | no |
| Three frames averaged, MUCT | 0.30 % | 0 | 0.30 [0.00, 0.91] | tie | no |
| Blurred, noisy, dim, small, compressed (synthetic, LFW) | 25 to 72 % | 16 to 60 % | 8.6 to 12.1 | **SFace** | yes, all |
| Mask, sunglasses or fringe drawn on (synthetic, LFW) | 54 to 87 % | 42 to 73 % | 10.7 to 23.9 | **SFace** | yes, all |
| **Strangers** | | | | | |
| Both with the same drawn-on fringe | 3.7e-5 | 3.0e-4 | −2.6e-4 [−3.4e-4, −1.8e-4] | **Intel** | yes |
| Both with the same sunglasses | 1.3e-5 | 3.0e-5 | −1.7e-5 [−4.5e-5, 0.8e-5] | tie | no |
| Worst group ÷ best group | 6.7 | 2.8 | – | SFace | not tested |
| **Attack and capacity** | | | | | |
| Second account in five tries, one photograph enrolled (LFW) | 42 % [38, 46] | 24 % [20, 27] | 18 | **SFace** | yes: intervals do not overlap |
| The same, three photographs enrolled | 1.8 % | 1.2 % | 0.6 | tie | no |
| Half of newcomers refused, mixed world | 114,000 | 100,000 | – | tie | not tested |
| Half refused, worst group | 6,900 | 6,900 | 0 | tie | by construction |
| **Cost** | | | | | |
| Time per face, browser | 25 ms | 52 ms | 2.1× | **Intel** | yes |
| Model + engine download, compressed | 6.9 MB | 10.9 MB | 4 MB | **Intel** | yes |
| Memory in the browser | 25 MB | 64 MB | 39 MB | **Intel** | one reading |
| Same result in browser and Node | identical | identical | 0 | tie | – |
| Evidence on training data | good, unconfirmed | weak, unconfirmed | – | **Intel** | not a measurement |

## 2. Hypotheses, written before measuring

| | hypothesis | result |
|---|---|---|
| P1 | The 9.9 MB file is as accurate as the 38.7 MB one (within 0.5 points) | **Holds** at the strict gate: +0.04 [−0.33, 0.41] |
| P2 | SFace misses fewer people than Intel at equal protection | **Holds** on LFW, at every gate down to 3 in 100,000; undecided at 1 in 100,000 |
| P3 | That also holds for people who are not famous | **Not shown.** Three of four volunteer sets lean to SFace, none clearly |
| P4 | No condition reverses the order | **Holds for misses, fails for strangers**: the fringe |
| P5 | Averaging three frames closes the gap to under one point | **Holds** |
| P6 | Ageing and family likeness hurt both, SFace less | **Holds for ageing.** Relatives could not be tested |
| P7 | SFace is no less fair | **Holds** overall; four groups of seven have a higher stranger rate with SFace (§6) |
| P8 | Repeated tries by one person are correlated | **Holds**: the first report overstated this attack |
| P9 | Browser and Node agree to 0.001 | **Holds**: identical |
| P10 | Rounded vectors never reproduce from live captures | **Holds** for all three models |

About sixty paired comparisons were made, so two or three could look clear by chance. The large
effects do not depend on that; a single borderline row would.

## 3. The photographs

| data | what it tests | size |
|---|---|---|
| LFW | press photographs, usually on different days | 13,184 photographs; 8,517 same-person pairs, 1,671 people |
| FairFace (CC BY 4.0), validation and half of training | strangers by group | 26,611 adults; 25.5 M pairs of one race label and one sex, 354 M in all |
| MUCT | five real webcams, ten lightings | 3,752 photographs, 276 volunteers |
| Georgia Tech | indoors, two or three sittings | 750 photographs, 50 volunteers |
| Caltech Faces 1999 (MIT licence) | office and outdoor lighting | 450 photographs, about 31 people |
| London Set (CC BY) | studio, up to a three-quarter view | 612 photographs, 102 volunteers |
| CALFW, CPLFW | the same people years apart; at different angles | 1,500 same-person pairs each |

All open downloads without registration. CALFW and CPLFW state no licence and
were only measured. Images stay outside the repo; MUCT asks that they are not reprinted.

**Rejected on terms:** KinFaceW (downloaded; the terms inside allow only
non-commercial research, so it was deleted unused), FEI, AgeDB,
MORPH, CelebA, UTKFace, FG-NET (reposted without the owners' rights) and NIST MEDS (now by
request). **Failed:** Wikimedia Commons, whose terms are fine, for named
siblings. Its services limited our requests and we stopped.

**Two copies of one person** in FairFace would count as a false match. A pair
was dropped when two outside models (LVFace and FaceNet) both called it one person: 13,545
pairs, a rule fixed beforehand. The LFW lead depends on this rule doing its job. With a laxer
rule (LVFace cosine 0.6 instead of 0.5) obvious duplicates remain, set
both gates, and the models nearly tie (27.9 % and 26.1 %). With stricter rules SFace still
misses half as many (15.3 % and 7.1 %). Of 40 remaining "strangers" viewed, about 5 to
8 looked like one person, so real stranger rates are somewhat lower than given here.
Another 799 detections were removed because they were not the photograph's main face.

## 4. The error curve

Misses on LFW with the gate set at each worst-group stranger rate:

| worst-group rate | today | Intel | compact SFace | difference | 9.9 MB minus 38.7 MB |
|---|---|---|---|---|---|
| 1e-2 | 50.9 % | 2.1 % | 0.9 % | 1.2 [0.8, 1.6] | −0.02 [−0.08, 0.06] |
| 1e-3 | 74.8 % | 7.0 % | 2.7 % | 4.3 [3.3, 5.1] | 0.01 [−0.07, 0.11] |
| 3e-4 | 82.2 % | 11.4 % | 4.8 % | 6.5 [5.3, 7.7] | 0.00 [−0.15, 0.13] |
| **1e-4** | 86.8 % | **16.6 %** [14.7, 18.5] | **8.0 %** [7.0, 10.2] | **8.6 [6.2, 10.1]** | 0.04 [−0.33, 0.41] |
| 3e-5 | 90.8 % | 24.9 % | 19.0 % | 6.0 [1.3, 13.2] | 0.60 [−0.92, 1.03] |
| 1e-5 | 93.8 % | 37.0 % | 31.0 % | 6.0 [−8.2, 21.0] | 0.09 [−1.30, 2.45] |

At its present gate of 0.45 today's model misses 46.6 % and confuses 1.4 % of East Asian pairs.
The intervals include the uncertainty of the gate itself.

**Checked on held-out photographs.** Gates set on one half of FairFace gave, on the
other half, worst-group rates of 1.2e-4 and 0.8e-4 (Intel) and 1.0e-4 twice
(SFace), so the strict gates are not tuned to their own data. Rates of
1e-5 and below rest on 28 to 37 matches and should not be used to choose.

**Is SFace only better on famous people it may have been trained on?** Mostly not. Intel
misses 2.2 times as many among people with two LFW photographs, 2.1 to 2.3 times for
three to twenty, and 3.1 times [2.3, 4.8] for the 56 most photographed. Fame may
flatter SFace among those, but does not explain the gap. All LFW people are still public figures.

**MUCT** contains about five mislabelled people. They set a floor of about
0.4 % under every model. Without them: Intel 0.33 %, SFace 0.21 %.

## 5. Real conditions

### 5.1 Webcams, one sitting (MUCT)

| camera | today | Intel | compact SFace |
|---|---|---|---|
| Front, other lighting | 13.2 % | 0.6 % | 0.6 % |
| About 12° aside | 15.4 % | 0.5 % | 0.4 % |
| About 27° aside | 34.6 % | 1.3 % | 1.2 % |
| Two other positions | 27.2, 23.5 % | 0.7, 0.3 % | 0.4, 0.3 % |

No difference is clear. In the London studio set, neither missed anyone at a
three-quarter view (102 people); today's model missed 52 to 67 %.

### 5.2 Synthetic damage: clean photograph enrolled, damaged one shown

Misses, Intel / compact SFace. **Bold** = clear.

| damage | LFW | MUCT | Georgia Tech |
|---|---|---|---|
| none | **16.8 / 7.8** | 0.4 / 0.4 | 0.5 / 0 |
| dim | **24.6 / 16.0** | 0.7 / 1.1 | 2.5 / 1.0 |
| uneven light | **23.8 / 11.6** | 0.4 / 0.4 | 1.0 / 0 |
| blur | **71.8 / 59.7** | **30.0 / 12.1** | **55.2 / 36.6** |
| noise | **39.6 / 28.9** | 1.1 / 0.7 | **6.0 / 1.0** |
| low resolution | **29.1 / 17.7** | 1.1 / 0 | 2.5 / 0 |
| strong JPEG | **31.1 / 22.1** | 0 / 0 | 1.5 / 1.5 |
| webcam mixture | **35.6 / 23.0** | **1.9 / 0.4** | 5.0 / 3.5 |
| mask | **87.3 / 63.4** | **34.4 / 10.3** | **58.6 / 43.4** |
| sunglasses | **54.0 / 41.5** | **8.8 / 4.0** | **7.5 / 3.5** |
| fringe over the forehead | **83.2 / 72.6** | **46.4 / 30.7** | **49.0 / 38.0** |

Only dim light on MUCT leans to Intel, by one person (−0.4 [−1.8, 0.7]). Our
detector found no face in 346 of 900 blurred LFW photographs; those are not counted. Today's model
misses 84 to 100 % of LFW in every row. Turns of 15 to 30° were measured on real photographs instead (§5.1,
and CPLFW: 67.0 / 58.8 %, difference 8.2 [3.3, 14.0]).

**Where SFace loses.** The same fringe drawn on two strangers gives SFace 198 false
matches in about 670,000 pairs, Intel 25, today's model 1. The full SFace has it
too (211). A covered face against strangers' *clean* photographs raises nothing in either
model. So the danger is a covered face being **enrolled**. With real glasses on
both strangers (MUCT, 45 people), Intel made 3 false matches and SFace none in 192,727.

### 5.3 Averaging

Each model at its own gate for averaged faces (1 in 10,000 strangers, mixed people).
The worst-group gate cannot be set on averages: FairFace has one photograph per person.

| frames averaged | LFW, other days: today / Intel / SFace | MUCT, other lighting |
|---|---|---|
| 1 | 31.5 / 2.4 / 1.5 % (clear) | 2.4 / 0.3 / 0.3 % |
| 3 | 0.6 / 0.05 / 0 % | 2.3 / 0.3 / 0 % |
| 5 | 0 / 0 / 0 % (157 people) | 2.2 / 0.3 / 0 % |

**Averaging must have its own gate.** At the single-photograph strict gate, averaging five
frames raises Intel's stranger rate from 2.5e-6 to 1.4e-5 and SFace's from 2.2e-6 to
2.5e-5. The gate for three averaged frames is 1.033 (Intel) and 1.037 (SFace) at this rate.

### 5.4 Years apart, and relatives

Ageing is the hardest honest case, and the one that matters for someone recovering an account
years later. On CALFW today's model misses 96.9 %, Intel 60.9 % and SFace 40.9 %. At the looser gate (1 in
1,000) it is 41.5 and 23.8 %. These are single press photographs; averaging was not
possible. **A person returning after years will often fail with either model**, unless the stored face is
refreshed each time they show their face.

**Relatives and twins: not measured.** No data set with usable terms was reachable.

## 6. Fairness

Stranger rates at the strict gate, with the number of false matches:

| group | today, 0.45 | Intel | compact SFace |
|---|---|---|---|
| Black | 1.6e-3 | 7.9e-5 [5.6, 10] (267) | 7.1e-5 [5.0, 9.6] (240) |
| East Asian | **1.4e-2** | 7.7e-5 [5.8, 9.8] (286) | 5.7e-5 [4.0, 7.7] (213) |
| Indian | 5.1e-4 | 5.4e-5 [3.7, 7.5] (194) | **1.0e-4** [7.8, 13] (359) |
| Latino | 9.5e-5 | 2.9e-5 [1.6, 4.3] (113) | 7.3e-5 [4.8, 10] (284) |
| Middle Eastern | 1.0e-4 | 4.6e-5 [3.0, 6.6] (128) | 8.9e-5 [6.6, 12] (250) |
| Southeast Asian | 3.5e-3 | **1.0e-4** [7.6, 13] (355) | 4.3e-5 [3.0, 5.9] (153) |
| White | 4.8e-5 | 1.5e-5 [0.9, 2.1] (68) | 3.5e-5 [2.5, 4.7] (162) |
| worst ÷ best | 283 | 6.7 | 2.8 |
| women / men | 3.8e-3 / 1.8e-3 | 8.2e-5 / 2.9e-5 | 8.8e-5 / 4.4e-5 |
| age 20–29 / 30–39 / 40–49 | | 0.9 / 0.7 / 1.4e-4 | 1.2 / 0.8 / 1.6e-4 |
| age 50–59 / 60+ | | 1.9 / 4.2e-4 | 2.4 / 4.1e-4 |

Within-race rows compare people of one sex; the age rows compare people of one race, sex and age band.

- **SFace spreads its errors more evenly**, but each model has its own worst group: Southeast Asian
  people for Intel, Indian people for SFace.
- **Women are confused more than men by all three.** The worst cells are
  Southeast Asian women for Intel and Indian women for SFace, both at 1.6e-4.
- **People over 60** look alike to both models three to six times as often as people in their twenties
  or thirties; this rests on 33 or 34 matches.

Misses on LFW, whose labels come from a noisy classifier:

| group | people | Intel | compact SFace | difference |
|---|---|---|---|---|
| White | 1,409 | 17.3 % | 7.9 % | [8.5, 10.6] |
| Asian | 133 | 12.4 % | 8.9 % | [0.8, 7.1] |
| Black | 83 | 13.2 % | 9.2 % | [−2.0, 8.9]: too few to rank |
| Indian | 46 | 10.9 % | 5.1 % | [1.0, 11.1]: clear, but few people |
| men | 1,263 | 14.4 % | 7.0 % | [6.3, 8.4] |
| women | 408 | 24.1 % | 11.3 % | [10.6, 14.9] |
| young / middle / older | 531 / 632 / 508 | 24.6 / 12.8 / 13.4 % | 12.1 / 5.7 / 6.7 % | all clear |

Intel misses fewer people in no group. In London, with race stated by the volunteers, neither missed
anyone in the non-white groups, but those have 9 to 13 people each.

## 7. Attack and capacity

**A second account within five tries.** The first report assumed that tries are
independent. They are not: some people are never missed, others often.

| enrolled with | data | today | Intel | compact SFace |
|---|---|---|---|---|
| one photograph | LFW | 99 % | **42 %** [38, 46] (independent: 62) | **24 %** [20, 27] (independent: 35) |
| one photograph | MUCT | 51 % | 1.6 % | 1.2 % |
| three averaged | LFW | 18 % | 1.8 % | 1.2 % |
| three averaged | MUCT | 1.5 % | 0.7 % | 0.8 % |

One-photograph rows use the strict gate; the others use the averaged gate of §5.3, which is looser, so the two halves
are not a pure effect of averaging. These people were not trying to look different. A mask or a fringe raises
misses to 34 to 87 % for Intel and 10 to 73 % for SFace, so a **deliberate
attacker succeeds with either** unless coverings are refused.

**Enrolled people at which 1 % / 50 % of newcomers are wrongly refused** (DERIVED, strict gate, one photograph):

| group | today, 0.45 | Intel | compact SFace |
|---|---|---|---|
| mixed world | 25 / 1,700 | 1,650 / 114,000 | 1,450 / 100,000 |
| Black | 6 / 450 | 130 / 8,800 | 140 / 9,800 |
| East Asian | 1 / 50 | 130 / 9,000 | 180 / 12,000 |
| Indian | 20 / 1,400 | 190 / 13,000 | 100 / 6,900 |
| Latino | 110 / 7,300 | 350 / 24,000 | 140 / 9,500 |
| Middle Eastern | 100 / 6,700 | 220 / 15,000 | 110 / 7,800 |
| Southeast Asian | 3 / 200 | 100 / 6,900 | 230 / 16,000 |
| White | 210 / 14,000 | 680 / 47,000 | 280 / 20,000 |

Refusing 1 % at 10¹⁰ needs a stranger rate of 1e-12. Both models are about six million times
too inaccurate (DERIVED).

## 8. Speed, memory and agreement

Chromium 161 (headless), one thread, 50 faces a run (25 when slowed), two rounds back to back.
**Slowed 4× and 6× is the browser's own CPU throttle, a stand-in and not a phone.**

| | today | Intel | compact SFace | full SFace |
|---|---|---|---|---|
| Time per face, median | 23 ms | 25 ms | 52 ms | 48 to 49 ms |
| Slowed 4× | 113 to 118 ms (one run 168) | 117 to 122 | 238 to 242 | 227 to 229 |
| Slowed 6× | 177 to 186 | 188 to 191 | 382 to 385 | 357 to 364 |
| First face, model load included | 0.14 s | 0.28 s | 0.30 s | 0.32 s |
| First face, slowed 6× | 0.9 to 1.0 s | 1.8 to 1.9 s | 1.9 s | 2.1 to 2.2 s |
| Page memory | 220 MB | 25 MB | 64 MB | 146 MB |
| Model, compressed download | 4.0 MB | 4.1 MB | 8.1 MB | 35.8 MB |
| Engine, compressed download | already shipped | 2.8 MB | 2.8 MB | 2.8 MB |

First-face times exclude the download, and today's also excludes starting its engine. Today's
model on the graphics chip, as the app runs it: 18.5 ms, first face 3.8 s. Memory is one reading each.
The engine is ONNX Runtime Web, 14.9 MB uncompressed. The 8-bit file saves download and memory, not time.

**Do two machines get the same vector?** Browser and Node gave identical numbers
for all 200 faces with every model. Node against the native engine differed by at most 2.4e-6, and today's model on the
graphics chip by 1.1e-6. A judge and a checker would therefore agree. This was one processor;
ARM was not tested. **The two SFace files must not be mixed**: the same face differs by up to 0.055 between them.

### 8.0 What ships (added 2026-12-25)

`public/models/sface-w8-1.bin` holds the same rounded weights as the file measured here, in our own layout, run by tfjs instead
of ONNX Runtime: same crop, distance at most 5e-6 (40 crops). Our own cropping and JPEG decoding move a face
by 0.036 (median of 149). Recomputing the gate table on 12,900 photographs through that path changes no conclusion;
the results are in ARCHITECTURE §10.6. No 14.8 MB engine file is needed, and a face takes about 42 ms instead of 53.

### 8.1 OpenCV's own 8-bit files (added 2026-12-25)

MEASURED on a sample of the same photographs (LFW up to six a person, 8,482 pairs; MUCT;
half of FairFace, 0.7 to 1.1 M stranger pairs a group). Each file has its own strict gate, set on
that sample. Brackets: paired difference in LFW misses from the full file, bootstrapped over people,
with the gates held fixed.

| | full | ours | OpenCV `int8bq` | OpenCV `int8` |
|---|---|---|---|---|
| size | 38.7 MB | 9.9 MB | 10.7 MB | 9.9 MB |
| time per face, WebAssembly in Node | 48 ms | 53 ms | 67 ms | 251 ms |
| misses, LFW | 7.19 % | 7.38 % [0.07, 0.31] | 7.17 % [−0.11, 0.06] | 9.64 % [2.02, 2.93] |
| misses, MUCT | 0.53 % | 0.53 % | 0.53 % | 0.57 % |
| distance from the full file, median | – | 0.030 | 0.026 | 0.24 |

- **`int8` loses on both counts**: it rounds the calculations as well as the weights.
- **`int8bq` is as accurate as the full file** but slower than ours, and ONNX Runtime refuses it
  until 29 unused input declarations are removed.
- **Ours loses about 0.2 points on LFW**, which the wider interval of §4 could not show.
- WebAssembly and native ONNX Runtime agree to 2e-6 or better for all three 8-bit files (40 faces, one processor).

SHA-256: `int8` 2b0e941e6f16cc048c20aee0c8e31f569118f65d702914540f7bfdc14048d78a,
`int8bq` fb143eea07838aa532d1c95df5f69899974ea0140e1fba05e94204be13ed74ee.

### 8.2 A check for masks and sunglasses (2026-12-25): measured, not good enough

Logistic regression on the aligned 112 px crop (14×14 grids of brightness, edges and colour), trained on masks and
sunglasses drawn on half of FairFace and LFW, tested on the other half, Georgia Tech, MUCT and real photographs. MEASURED, per
photograph; t is the score threshold.

| | caught, drawn | caught, real | wrongly flagged |
|---|---|---|---|
| Mask, t = 1 | 98 % (FairFace), 99.9 % (MUCT) | **45 %** of 248 | 3 of 3,740 MUCT |
| Mask, retrained with real masks, t = 1 | – | 82 % (5-fold) | 9 of 3,740 MUCT; 0.6–1.6 % of FairFace by group |
| Sunglasses, t = 3 | 93 % (MUCT), 85 % (Georgia Tech) | 88 % of the set-aside ones | 3 of 3,740 MUCT, all ordinary glasses |

- **Drawn masks overstate a mask detector badly.** The real ones are 556 photographs from an MIT-licensed set
  (Hugging Face `poolrf2001/FaceMask`), padded because they are tight crops. It holds repeated photographs, so 82 % is
  flattering. The set-aside sunglasses were picked by an earlier version of the same detector, so 88 % is flattering too.
- **Sunglasses errors are uneven.** Counted by eye among frontal FairFace flags at t = 3: about 5 bare or shadowed Black faces of
  1,228 (all 22 flags viewed), about 1 White face of 1,540 (32 of 46 flags viewed). Training on synthetic eye shadows did not help (Georgia Tech false flags 0 → 1, real sunglasses 88 → 57 %).
- Our detector finds a face in 45 % of the masked photographs and 92 % of the unmasked ones from the same set, so the presence
  rule already works against masks. Whether a masked or sunglassed person can finish smile, open mouth and closed eyes is NOT measured.

## 9. Key rounding

Keys use the *stored* vector, rounded to steps of 0.1 (`quantizeDescriptor`), never a live one
(CODE). That needs exact copies, not similar captures, so it works with any model.

| | today | Intel | compact SFace |
|---|---|---|---|
| Numbers equal in two photographs of one person | 69 % | 63 % | 51 % |
| Whole rounded vector equal, single photographs | 0 of 1,671 | 0 of 1,671 | 0 of 1,671 |
| Whole rounded vector equal, three averaged | 0 of 310 | 0 of 310 | 0 of 310 |
| Variety left after rounding, upper bound (DERIVED) | 156 bits | 382 bits | 241 bits |

**No model is worse here, and 0.1 can stay.** The bound adds up the numbers as if they were unrelated;
the true variety is lower. Steps of 0.05 and 0.02 do not reproduce either.
The code still assumes 128 numbers: SFace has 128, Intel 256.

## 10. Recommendation

**Compact SFace, on accuracy.** The claim survived the attempt to break it, but it is
narrower than "SFace misses half as many": that is true for hard photographs, and not visible on
webcams in one sitting. Hard photographs are what decides whether someone can come back years later, in
poor light, or on another camera. Intel's advantages, 27 ms a face and 4 MB once, are small beside that.

**The condition is the training data.** If the free licence on the model is not enough for Principle 2,
take Intel. It loses little in daily use.

Whichever is chosen:

- refuse covered foreheads, masks and sunglasses at enrolment;
- average at least three frames, with a gate set on averaged faces;
- refresh the stored face when a person returns, because ageing defeats both models;
- set the final gate on our own webcam captures from consenting people.

**What would change this:** (a) OpenCV states a training set that our rule excludes; (b) on our own
captures weeks or months apart Intel misses no more than SFace; (c) covered faces cannot be refused reliably at
enrolment; (d) on real low-end devices the second 27 ms, times the frames per session, makes enrolment fail.

## 11. Not measured, and why

- **Relatives and twins**: no data with usable terms was reachable.
- **Our own webcams and one-session video**: no captures exist and no user's face was used. MUCT is the
  nearest stand-in.
- **Webcam captures months apart**: none found. This is the gap that matters most, because it lies between the webcam tie and SFace's lead.
- **Real phones, ARM boards and small servers**: only a slowed browser.
- **Glasses on and off for one person**: nobody in MUCT appears both ways.
- **Real fringes, masks and hats**: ours were drawn on.
- **Deliberate disguise or make-up**, and **children**.
- **Worst-group gates on averaged faces**: needs several photographs per person in every group.
- **Misses for Black and Indian people** with any precision: 83 and 46 people.
- **The training data of either model.**

## 12. Reproducing it

- Same detector, landmarks and crops as the first report (§10 there). FairFace shards were read at padding 1.25.
- Compact SFace: made from OpenCV's `face_recognition_sface_2021dec.onnx` by storing each layer's weights in
  8 bits, one scale per output channel (`s/w8.py`, about 20 lines). 9,940,037 bytes, SHA-256
  beginning `511e646d`. The arithmetic still runs in 32-bit floats.
- Bootstrap: 600 draws of people, gate and misses drawn together, the same draw for every model.
- Scripts, hypotheses (`s/PREREG.txt`), vectors and logs are kept in the session scratch folder `faces`, not in the repo.
- Browser: `s/browser.cjs`; Node: `js/nodewasm.mjs`; ONNX Runtime Web 1.31.1.
