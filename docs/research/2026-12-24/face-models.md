# A better face model (D0b question 5)

> **Status, 2026-12-24.** Research for Lucian. **Nothing here is decided and
> nothing is built**: no relay or client file was changed. The measured counts are in
> `src/engine/sim/face-registry.ts` (`FACE_MODELS`):
> `npx vitest run src/engine/sim/face-registry.test.ts` (28 tests). The first
> report is [D0b-face-registry.md](D0b-face-registry.md).
>
> **Corrected 2026-12-25** by the larger second round,
> [face-models-2.md](face-models-2.md). Five things were wrong or too rough here; each is marked
> *[corrected]* where it stands: the mixed-world numbers, the five-try attack, the key rounding,
> the closeness of the 9.9 MB file, and the recommendation.

**Labels.** MEASURED = run on this machine today. PUBLISHED = measured by
others, cited. CODE = read in the repo. ASSUMED = nobody has measured it.
DERIVED = arithmetic on those.

**Two errors.** *Stranger rate*: the share of pairs of different people taken
for one person. *Miss rate*: the share of pairs of photographs of one person
taken for two people. A stricter gate lowers the first and raises the second.

---

## 0. The short answer

1. **Better models exist within the limits.** Two passed the size and speed
   limits and have a free licence on the weights: Intel's
   `face-reidentification-retail-0095` (4.4 MB, 1.1 times today's time) and
   OpenCV's SFace (38.7 MB, or 9.9 MB with weights stored in 8 bits; 2.1 to 2.2
   times today's time).
2. **They are better on both errors at once.** With the gate set so that the
   worst-served group sees one false match in 10,000 pairs, instead of today's
   one in 81, Intel misses 17.8 % and SFace 8.2 % of same-person pairs. Today's
   model misses 47.3 % on the same photographs (MEASURED, LFW).
3. **How many people that supports** (one account per face): half of newcomers
   are wrongly refused at about 1,700 enrolled people today, and at 100,000 to
   114,000 with either candidate (mixed world) *[corrected: this said 41,000 to 49,000]*. For the worst-served group: 56
   people today, about 7,000 with either.
4. **No face model reaches 10¹⁰.** The candidates are more than a million times
   too inaccurate, the best commercial algorithms about 250 times, and identical twins
   defeat all of them. A face alone cannot get there.
5. **Neither candidate's training data is fully confirmed.** For Intel's the
   evidence points to VGGFace2, which its authors released for commercial use.
   For SFace the question has been open with OpenCV since July 2026. Today's
   model fails the same test: half its training photographs were non-commercial.
6. **Switching now costs no migration**: no network runs and nobody is enrolled.
   After launch, relays would have to carry both models indefinitely (§6).

**Recommendation:** replace today's model with Intel's before the next launch,
and set its gate from our own webcam captures. If OpenCV confirms SFace's
training data, or Lucian accepts the licence on the weights alone, take SFace:
it misses about half as many people at the same protection.

*[Corrected 2026-12-25: after the second round the recommendation is the compact
SFace if the licence on the weights is enough, and Intel if the training data must be confirmed as far
as possible.]*

---

## 1. Hypotheses

| | hypothesis | falsified by | result |
|---|---|---|---|
| H1 | A freely licensed model within the limits cuts the worst group's stranger rate 10× without missing more people | a gain under 10×, or a higher miss rate | **Holds**: 119× to 128×, with fewer misses |
| H2 | It treats groups equally | worst group over 3× the best at one gate | **Fails**: about 6× (Intel) and 3× (SFace). Today it is 108× *[with more data: 6.7×, 2.8×, 283×]* |
| H3 | Averaging several captures lowers both errors | either error rising at a fixed gate | **Fails**: misses fall, stranger matches rise (§5) |
| H4 | Some permitted model reaches 10¹⁰ with 1 % refused | no measured rate near 10⁻¹² | **Fails** by over six orders of magnitude |

## 2. Candidates

### 2.1 Within the limits, with a free licence on the weights

| model | size | weights licence | training data |
|---|---|---|---|
| **Today**: dlib ResNet in face-api, 128 numbers | 6.4 MB | public domain ([dlib-models](https://github.com/davisking/dlib-models)) | About 3 M photographs, roughly half from [VGG Face](https://www.robots.ox.ac.uk/~vgg/data/vgg_face/licence.txt) (CC BY-**NC** 4.0) and FaceScrub, the rest scraped. **Fails a strict reading of our rule** |
| **Intel** `face-reidentification-retail-0095`, 256 numbers | 4.4 MB (FP16 2.2, INT8 1.2) | Apache-2.0 ([Open Model Zoo](https://github.com/openvinotoolkit/open_model_zoo/tree/master/models/intel/face-reidentification-retail-0095)) | **Not stated.** Its authors' own [training code](https://github.com/grib0ed0v/face_recognition.pytorch) (Apache-2.0) uses VGGFace2, and a model it released has the same output size and the same LFW score (0.9947). Strong evidence, not confirmation |
| **SFace** 2021dec, 128 numbers | 38.7 MB; 9.9 MB with 8-bit weights | Apache-2.0, "all files in this directory" ([OpenCV Zoo](https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface)) | **Not stated.** The paper's repository names CASIA-WebFace, VGGFace2 and MS1MV2; two of those would fail. [Issue 313](https://github.com/opencv/opencv_zoo/issues/313) asks and had no maintainer answer on 2026-12-23 |
| **FaceNet** 20180402-114759, 512 numbers | 94 MB; 23.9 MB with 8-bit weights | MIT ([facenet](https://github.com/davidsandberg/facenet), [PyTorch port](https://github.com/timesler/facenet-pytorch)) | VGGFace2, stated. **The only one with a confirmed source**, but inaccurate (§3) |

**VGGFace2.** The authors' page, [archived in 2018](https://web.archive.org/web/2018id_/http://www.robots.ox.ac.uk/~vgg/data/vgg_face2/),
offers it "for commercial/research purposes" under CC BY-SA 4.0; the licence file
beside it says CC BY 4.0. Both allow commercial use. Copyright in the
photographs stays with their owners, the download has since been withdrawn,
and one mirror labels it non-commercial. No large public face data set was collected with
the consent of the people in it.

### 2.2 Ruled out

| model | reason | published accuracy |
|---|---|---|
| AuraFace v1 ([fal](https://huggingface.co/fal/AuraFace-v1)) | Licence passes (Apache-2.0, "commercially and publicly available data", not listed). **Too big and slow**: 261 MB, 65.6 MB in 8 bits; about 19 times SFace's native time (MEASURED) | LFW 0.9965; IJB-C not found |
| EdgeFace ([paper](https://arxiv.org/abs/2307.01838)) | Weights CC BY-**NC**-SA 4.0 | IJB-C at 1e-4: S 95.63 %, XS 94.85 % |
| InsightFace packs, including the 13 MB MobileFaceNet ([repo](https://github.com/deepinsight/insightface)) | "Non-commercial research purposes only" | IJB-C at 1e-4: 95.02 %. By group: Caucasian 80.5, African 69.4, East Asian 51.0 |
| LVFace-T (ByteDance) | Tagged MIT, but its README restricts the models to non-commercial research | IJB-C: 96.67 % at 1e-4, 95.63 % at 1e-5, 88.53 % at 1e-6 |
| AdaFace R18 | Non-commercial; commercial use needs a licence from the university. 96 MB | IJB-C at 1e-4: 92.95 % |
| GhostFaceNets (MIT) | Trained on MS-Celeb-1M, which its publisher withdrew | IJB-C at 1e-4: 92.66 to 94.94 % |
| MobileFaceNet, 4 MB (Apache-2.0) | Trained on refined MS-Celeb-1M | LFW 99.48 % |
| Trained on synthetic faces: DigiFace, IDiff-Face, Vec2Face | The first two are non-commercial. Vec2Face is MIT but 175 MB, and its generator learned from restricted data | Vec2Face LFW 98.87 % |

**Not found:** IJB-B, IJB-C or RFW figures for Intel's model, for the 2021dec SFace
file or for FaceNet. Our own measurements are the only comparison we have.

## 3. Measured accuracy

Every model saw the same faces, found and landmarked by the detector we ship.

| data | used for | size |
|---|---|---|
| LFW | misses; strangers | 6,802 photographs, 2,879 people; 8,552 same-person pairs, 23.1 M stranger pairs |
| FairFace validation (CC BY 4.0) | strangers by group | 7,805 adults; 2,281,086 pairs of one race label and one sex, 30.5 M in all |
| Georgia Tech faces | misses indoors | 750 photographs, 50 people; 5,250 same-person pairs |

Gates are distances. For the candidates the vectors are first scaled to length 1. The two gates
per candidate were set on this data so that its worst group sits at 1 in 1,000
and at 1 in 10,000.

| model, gate | stranger rate, worst group | Black | White | mixed world | LFW misses [95 %] | Georgia Tech misses |
|---|---|---|---|---|---|---|
| **Today, 0.45** | **1.2e-2** (East Asian) [1.0e-2, 1.5e-2] | 1.4e-3 | 1.1e-4 | 3.9e-4 | **47.3 %** [45.3, 49.3] | 14.7 % |
| Today, 0.364 | 1e-4 | 4e-6 | 1.1e-5 | – | 85.6 % | 43.1 % |
| **Intel, 0.992** | 1e-3 (SE Asian) [0.7e-3, 1.4e-3] | 6.2e-4 | 6.4e-5 | 5.6e-5 | 7.3 % [6.4, 8.2] | 0.02 % |
| **Intel, 0.909** | 1e-4 (SE Asian) [0.4e-4, 1.8e-4] | 9.1e-5 | 1.6e-5 | 1.4e-5 | 17.8 % [16.3, 19.4] | 0.23 % |
| **SFace, 1.035** | 1e-3 (Indian) [0.7e-3, 1.3e-3] | 6.2e-4 | 1.4e-4 | 7.4e-5 | 2.8 % [2.2, 3.4] | 0 |
| **SFace, 0.961** | 1e-4 (Indian) [0.4e-4, 1.8e-4] | 8.3e-5 | 4.0e-5 | 1.7e-5 | 8.2 % [7.2, 9.3] | 0.02 % |
| FaceNet 8-bit, 0.72 | 1e-3 (SE Asian) | 3.8e-4 | 1.9e-5 | 4.3e-5 | 36.0 % | 3.8 % |
| FaceNet 8-bit, 0.62 | 1e-4 | 1.6e-5 | 3.2e-6 | 6.5e-6 | 60.8 % | 15.1 % |
| *LVFace-T, 1.06 (not permitted)* | 1e-4 (East Asian) | 8.3e-5 | 3.4e-5 | 1.9e-5 | 2.7 % | 0 |

What to read from it:

- **The licence rule has a price.** The restricted yardstick misses 2.7 % where
  the permitted models miss 8.2 % and 17.8 %.
- **Combining Intel's and SFace gives nothing** over SFace alone (8.4 % at the strict
  gate). Adding today's model as a third did not help either (9.3 %).
- **The worst-served group depends on the data.** The first report found Black
  people worst off with today's model, from published mug-shot figures. On web photographs
  through our own detector it is East Asian people, by a wide margin.
- **Misses by group**, LFW, labels from a noisy classifier: Intel at 0.992 4.6 to
  7.5 %, SFace at 1.035 2.3 to 3.0 %, with no clear order. Black 350 pairs, Indian
  175: too few to rank.
- **Our cropping explains only part of today's failure.** With dlib's own
  alignment today's model still misses 41.8 % on LFW, but 4.9 % instead of 14.7 %
  on Georgia Tech.

**Limits of these numbers.** LFW is press photographs years apart, harder than a
webcam; the *order* of the models should carry over, the percentages may not. The
strict-gate group rates rest on 6 to 30 false matches each. Rates of 1e-6 cannot
be read from this data. LFW's celebrities may be in the candidates' training
data, which would flatter their misses; Georgia Tech's volunteers are less likely to be, and
the order there is the same. We removed 1,009 FairFace pairs that two models agreed were
one person; the ones left over make the lowest rates too high, not too low.
*[Corrected: duplicates were removed only between photographs with the same race and sex label. Copies
of one person under two different labels stayed in the "mixed world" column, which made its strict figures more than twice too
high. Right values: 6.1e-6 for Intel and 7.0e-6 for SFace, not 1.4e-5 and 1.7e-5.]*
SFace's rows are the 38.7 MB file; the 9.9 MB one was checked only for
closeness to it (largest difference 0.080 over 256 faces). *[Now measured in full: equal to
within 0.4 points at the strict gate.]*

## 4. Measured speed

i7-11800H, one thread, same crops, models back to back, two rounds on a quiet
machine. "Browser engine" is WebAssembly run in Node. Median / 95th percentile.

| model | browser engine, round 1 | round 2 | **ratio to today** | native | load + first face | memory |
|---|---|---|---|---|---|---|
| Today | 23.9 / 25.2 ms | 23.8 / 37.1 ms | **1** | – | 130 ms (cold 388) | 150 MB |
| Intel | 26.4 / 27.4 | 25.7 / 27.6 | **1.1** | 7.9, 7.1 ms | 273 to 560 ms | 65 MB |
| SFace, 38.7 MB | 49.3 / 53.7 | 50.2 / 54.6 | **2.1** | 13.6, 14.3 | 329 to 364 | 231 MB |
| SFace, 9.9 MB | 54.9 / 56.3 | 54.4 / 57.0 | **2.2** | – | 314 to 339 | 112 MB |
| FaceNet, 23.9 MB | 110.6 / 115.5 | 111.8 / 115.4 | **4.7** | 36.0, 36.7 | 460 to 492 | 157 MB |
| *LVFace-T* | 66.5 / 70.7 | 67.4 / 68.9 | 2.8 | 15.1, 14.9 | 396 to 707 | 149 MB |

The 9.9 MB SFace was timed in a separate run, against today's model at 24.6 and 26.0 ms.
Detection and landmarks come on top and do not change. The candidates need
ONNX Runtime Web (MIT), whose engine file is 14.8 MB before compression: larger than
Intel's model, though the browser keeps it. Porting Intel's network to the tfjs we already
ship would avoid that; it uses only common operations, but this was not tried.
**Not measured:** phones, single-board computers, a real browser, a small VPS.

## 5. Averaging several frames

MEASURED on the 311 LFW people with six or more photographs, taken on different
days. Frames of one session resemble each other, so **this is the most averaging can give**.
Gates as in §3, Intel 0.992 and SFace 1.035.

| | one vs one | three averaged vs one | three vs three |
|---|---|---|---|
| Today, misses | 49.6 % | 7.9 % | 0 |
| Today, strangers | 3.3e-5 | 1.9e-4 | **1.2e-3** |
| Intel, misses | 7.9 % | 2.0 % | 0 |
| Intel, strangers | 2.4e-5 | 2.6e-5 | 5.7e-5 |
| SFace, misses | 2.7 % | 0.5 % | 0 |
| SFace, strangers | 3.9e-5 | 7.3e-5 | 1.6e-4 |

**Averaging removes misses but makes strangers look more alike**: 37 times more
false matches for today's model, 2.4 for Intel's, 4 for SFace. The averages all move towards a typical
face. Comparing each model at its own rate of 1 in 10,000, three against
three still wins: Intel falls from 3.9 % misses to 0, SFace from 1.9 % to 0, today's
from 37.5 % to 0.3 %. So averaging is worth keeping, but **the gate must be set on
averaged faces**. Ours (0.45) came from single captures, so the relay, which averages
at enrolment and again at each attestation (CODE), is looser in practice than §3 shows.

## 6. What it buys

### 6.1 How many people (DERIVED, one account per face)

Enrolled people at which 1 % / 50 % of honest newcomers are wrongly refused:

| group | today | Intel, strict (0.909) | SFace, strict (0.961) |
|---|---|---|---|
| mixed world *[corrected]* | 25 / 1,700 | 1,650 / 114,000 (was 710 / 49,000) | 1,450 / 100,000 (was 600 / 41,000) |
| Black | 7 / 480 | 110 / 7,600 | 120 / 8,400 |
| East Asian | 1 / 56 | 250 / 17,000 | 270 / 18,000 |
| Indian | 24 / 1,700 | 170 / 11,000 | 98 / 6,700 |
| Latino | 86 / 5,900 | 570 / 39,000 | 190 / 13,000 |
| Middle Eastern | 70 / 4,800 | 370 / 25,000 | 200 / 14,000 |
| Southeast Asian | 3 / 190 | 100 / 7,200 | 160 / 11,000 |
| White | 88 / 6,100 | 630 / 43,000 | 250 / 17,000 |

Group rows count enrolled people of the same group and sex. At the looser gates
the mixed figures are 180 / 12,000 (Intel) and 140 / 9,400 (SFace) *[more data: 200 / 14,000 and 190 / 13,000]*.
The group rows rest on 6 to 30 matches each; the second round has 68 to 359 and moves some of them by up to half.

**Towards 10¹⁰.** Refusing 1 % at 10¹⁰ needs a stranger rate of 1e-12. The
candidates stand at about 6e-6 to 7e-6 *[corrected from 1.5e-5]*. The best algorithm NIST has tested, which is
proprietary, implies about 2.5e-10, enough for 40 million people. NIST also
finds that even the most accurate algorithms are unequal: across the ten most accurate, the
worst group's stranger rate is typically 410 times the best group's
([table](https://pages.nist.gov/frvt/html/frvt_demographics.html), median DERIVED).
Identical twins, roughly 0.3 % of people, produce false matches with all of them
([NISTIR 8439](https://nvlpubs.nist.gov/nistpubs/ir/2022/NIST.IR.8439.pdf)).
**A face alone will not get there.** This is a limit of faces, not of our choice.

### 6.2 What misses cost

A person who wants a second account can keep trying until they are missed.
Chance within five tries, from the single-photograph rates and assuming the tries are
independent (DERIVED): today 96 %, Intel strict 62 % (looser gate 32 %), SFace strict 35 %
(looser 13 %). *[Corrected: tries are not independent. Measured, it is 42 % for Intel and 24 % for SFace
at the strict gate.]* Averaging lowers this; altering one's appearance on purpose raises
it, and that was not measured. A better model slows this attack and does not stop it.

An honest person recovering an account is missed at the same rate per try, and
simply tries again. At present that is the more visible improvement.

## 7. Changing the model without losing anyone's face

**Facts (CODE).** Vectors of two models cannot be compared, and relays keep no
images, so an old face cannot be converted. The account's keys are sealed with
bytes derived from the *stored* face, never from a live one. So a new model
neither locks anyone's keys nor weakens them. The live face only has to pass the
"same person?" gate, and that needs the model the stored face was made with.

| option | nobody loses their face? | cost |
|---|---|---|
| **A. Switch before the next launch** | Yes: nobody is enrolled | Free. A wipe and a new build are due anyway |
| **B. Both models side by side** | Yes | The old model (6.4 MB, about 24 ms a face) stays on every relay, and clients need it for old accounts |
| C. Everyone enrols again by a date | **No**: breaks D0b.6 | Whoever misses the date loses the account's face |
| D. Relays keep images | Yes | A store of faces that can be stolen. Rejected |

**B in detail, for any later change:**

1. Every stored face says which model made it. Each judged session computes both
   vectors from the same frames.
2. A newcomer is checked against old-only entries with the old model, and against all
   others with the new one. Otherwise everyone enrolled earlier could open a second account.
3. When a person next shows their face (attestation, face update or recovery) and
   the old model recognises them, the new vector is **added beside** the old. Nothing is deleted.
4. **People who never return** remain covered by the old model, for ever. Newcomers go on
   suffering its errors against those entries only, a set that shrinks but may never be empty.
5. At recovery the relays judge with the model of the stored face. The existing face update
   already re-seals the keys under the new face.

**Free to do before launch, whichever model is chosen:** store a model name with every
face, gate and sealed key; stop fixing the length at 128 in the code; choose the
rounding step used for key bytes per model. *[Corrected: this said that 0.1 does not fit a vector of length 1.
Measured, 0.1 leaves more variety with either candidate than with today's model, so it can stay.]*

**Also found.** Our code and ARCHITECTURE §10.6 say today's vectors have length
1. The mean over 15,357 real faces is 1.42 (MEASURED). The synthetic test face
uses length 1, so tests with it do not reflect real distances.

## 8. Recommendation

**Switch to Intel's model before the next launch, with the model name stored
beside every face.** It is smaller than today's, nearly as fast, better on both errors,
and has the best licence position of those that work well.

- **Cost:** the engine file (14.8 MB, or a port to tfjs); new alignment code; a pass over
  the relay judge, matching, key rounding and tests, all of which assume 128 numbers;
  and a gate set from our own captures.
- **The gate comes last.** Record webcam captures from consenting people of varied
  origin and set the gate on averaged faces. The gates in §3 are starting points.
- **SFace instead** if its training data is confirmed or judged acceptable. Store
  the 9.9 MB form after measuring its error rates.

**What would prove this wrong:** (a) on our own webcam captures, Intel's model misses as many people
as today's at an equal stranger rate; (b) Intel states that it was trained on
non-commercial data; (c) on a phone or single-board computer it takes over five times today's time.

## 9. What we do not know

- How any of these behave on our own webcams, on frames of one session, or against
  someone altering their appearance. No real user's face was used.
- What Intel's model and SFace were trained on, for certain.
- Speed on phones, single-board computers and small servers.
- Children: FairFace adults only.
- AuraFace's accuracy: excluded on size and speed, so not measured.
- The cost of training our own model on data with clear terms. Not researched.

## 10. Reproducing it

- LFW: Hugging Face `logasja/lfw`. FairFace: `HuggingFaceM4/FairFace`, validation, padding 1.25
  (0.25 crops cut into the face). Georgia Tech: <https://www.anefian.com/research/gt_db.zip>.
  About 1.25 GB in all; deleted afterwards.
- Detection: the TinyFaceDetector and 68 landmarks in `public/models`. SFace and
  LVFace: warp from five points to the 112-pixel ArcFace template. Intel: its own
  five-point template at 128 pixels, BGR, 0 to 255. FaceNet: 160 pixels, eye line at 0.36, eyes 0.33 apart.
- Intel's file was converted to ONNX; the largest difference from OpenVINO was 1.1e-6
  over 30 faces. FaceNet came as safetensors, checked against the original release.
- Intervals: 95 % bootstrap over people. NIST: [1:1 results](https://pages.nist.gov/frvt/html/frvt11.html).
