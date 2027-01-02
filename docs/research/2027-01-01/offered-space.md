# D36 (4): who gives 12.5 GB, when an offer is only a word?

> **Built 2027-01-02, with what space-check.md changed: the fill of the network plays no part, and the relays state only who has less (ARCHITECTURE §9).** Status 2027-01-01: a design, attacked on paper. Steps 1 and 2 of §6 are built the same day** (the weekly check, and offers believed in steps, by the middle of the relays' answers and not in their statements). An attack on the built steps found three things this text has wrong: a friend's gigabyte could be shown by one member after another (now only lines that still stand count), a person with several accounts lists more than one free gigabyte until the rule "all accounts together" of §2 is there, and a free day is drawn anew each day, so 14 days are too short for free files (30 now). It works out idea 4 of [more-space.md](more-space.md) and the condition in its §4.
> Numbers: [`sim/space-steps.ts`](../../../src/engine/sim/space-steps.ts) (DERIVED; its inputs are ASSUMED).

## 0. The rule in short

1. Every **person** has **100 MB free**. Who offers 12.5 GB or more, on all devices together, has **1 GB** at once.
2. Nobody can prove free space. So the relays count what a person was **shown to keep** for others: files on the owners' lists, and the check passed.
3. While the network has room (the person in the middle is less than 80 % full), the offer is enough. An empty device is then nobody's fault.
4. From 80 % on, a person must have been shown to keep **at least half of what 12.5 GB would hold by then**: 5 GB at 80 %, 6.25 GB when all is full.
5. Nobody is judged in the first 30 days, nor in a network of fewer than 20 people. Too little on 20 of 30 days, by the word of **all** relays: the app says so. **60 days later** only 100 MB are free.
6. Nothing is deleted then. The files past 100 MB become spares: not repaired, and first to go when a holder needs room. Who gives again has the gigabyte again after 7 good days.
7. For **placing files**, an offer is believed in steps: 12.5 GB at first, then 12.5 GB and four times what the device was shown to keep.
8. No new block, no new field on the chain, no reset. All relays must change at the same time.

**One thing must be built first.** Files of the free gigabyte are on no shelf today and **nobody but their owner checks them** (`relay/day-pay.ts` → `acceptShelf` refuses them). Without that, a network where nobody pays has no numbers at all.

**Questions only Lucian can decide**

| Question | Recommended |
|---|---|
| Is half enough in point 4? All of the 12.5 GB cannot be asked for: in a network that is not full nobody holds that much | Yes, half. More takes the gigabyte from more honest people (§5) |
| 60 days between the warning and the loss? | Yes. With the days before it, about three months: a broken server can be replaced |
| Somebody who gives nothing and pays: is only their first 100 MB free, or 1 GB? | 100 MB. Else a fee of a thousandth of a UNIT a day buys the free gigabyte |

## 1. What counts, case by case

"Kept": bytes of **other** people's files, on their owners' lines and on a shelf that passed its check in the last 14 days, all devices of the person together. **One owner counts for 1 GB at most**, paid or free.
"Short day": the person in the middle is 80 % full or more, and kept is under 0.5 × that fill × 12.5 GB.

| Who | What happens |
|---|---|
| Brand-new device | 1 GB at once. First 30 days not judged. A second device brings no new 30 days: they are the person's, and the relays remember them for 400 days |
| Nobody gave it files | While there is room: nothing. When others are 80 % full it has had its turn, for empty devices are drawn first. 0 to 5 % of honest people still come too short (§5); they have 60 days, and files come in that time |
| It refuses files | Nobody reports it: an owner's complaint could be a lie. It just stays empty while others fill, and that shows from 80 % on |
| It hangs up when checked | After 14 days without a pass it keeps nothing, as far as the relays know |
| It was full and deletes | What is gone is not on its shelf or fails the check. Down to 5 GB (at 80 %) it may: half is enough |
| Several devices | Added up. They count once as a person |
| Away for days | Up to 14 days: nothing. Not heard at all for longer: each further day is short, whatever the fill and however few people, for this is no question of luck. The loss comes after about 14 + 20 + 60 days |
| It takes its offer back | Its own choice: no 30 days of counting, the 60 days begin at once |

**When the surplus ends.** The relays today end **all** lines of an owner who is over the limit (`sweep`), for they cannot know which files are in it. An owner who is ill for three months would so lose the protection of the first 100 MB too. So the app gives two lines a holder: one for the oldest
files up to 100 MB, one for the rest. The name of a line has a part for the device already (`partOf`); the second line is one more such part, no new format. Only the second one ends.

## 2. Who decides, and from what

Each relay, once a day, in the statement it signs already (`DayStatement`, a new version of it):

- `kept`: for each person who offers space, the bytes counted as above.
- From all statements of a day every relay works out the same: **for losing the gigabyte the highest number counts** (one relay alone can take nothing from anybody), for placing files the middle one (with two relays: the lower).

| New or changed | Bound | What removes it |
|---|---|---|
| A second shelf for the free lines, checked **once a week** by the same drawn people (below 20 people: by the relays). Failing it costs no pay | one root a holder, 600 lines today | the next one; gone after 30 days |
| `kept` in the day's statement | 20,000 people (`MAX_STATED`, as its other lists) | with the statement, when the period is closed |
| A table person → first day, short days of the last 30, day it was told | one row of about 100 bytes a person who offers | 400 days after the last offer |
| `may` in the relays' answer (`MyPay`), sent always and not only when space is short | one number | not stored |

A relay that lost its disk takes the statements from the others. Until it has them it says "not short", and that is the harmless side.

**What a person may list** (ten copies each). F is 100 MB or 1 GB:

> all accounts of the person together: F, and for each account what its lock pays for beyond 1 GB

Today each account has its own free gigabyte, a person with 16 devices so has 17. This line ends that too. Who gives nothing and wants 2 GB reserves 2.9 GB and pays for 1.9. The chain's own rule stays as it is, and the fee is right.
The relays must then divide that fee by 2 GB and not by 2.9 (`Storer.reserved` in the statement), or a third of it would go back.

**Two accounts of one person at the same moment** can use the same free bytes, each at another relay. Neither line is then at all relays. The app sees it ("not at every relay"), takes its line back and tries later.

## 3. Every reader of the free gigabyte

`FREE_TIER_BYTES` stays 1 GB **on the chain**. There it means: below this no lock is needed. It is the most anybody can have free, not what everybody has. What one really has is the relays' matter, in the lines.

| Reader | May it depend on the relays' count? |
|---|---|
| `core/checkpoint.ts` → `storageFieldsError`; `content/escrow.ts` → `dayFee`, `keptOn`, and through `dayFee` also `raiseFee`, `lockError`, `paidOn`, `paysFor` | **Never.** A checkpoint is valid on the block, its parent and the fixed cosigners alone. Two nodes with other counts would split the chain |
| `relay/checkpoints.ts` → "reserves less than is stored" | **No.** It must refuse what the block rule refuses, and nothing else |
| `core/storage-lock.ts` → `storageLockOf`, `coveredUntil`; `engine-ledger.ts` → `storageStatus`, `checkpointStatement` | No: read from the chain alone. But "covered" then only means "the chain asks no fee"; the app must also ask `may` |
| `core/storage-lock.ts` → `lockPlan` | Yes, as an input: it is the app's wish. Who gives nothing must reserve 0.9 GB more |
| `relay/day-pay.ts` → `mayHave`, `acceptLines`, `sweep` | **Yes. This is where the rule lives** |
| `relay/day-pay-archive.ts` → `storersOn` (no direct reader; fills `reserved`) | Yes: what the fee is divided by |
| `content/storage-charge.ts` → `coveredFiles`, `chargeableBytes`, used by `storage/storage-commits.ts`, `ui/storage-view.ts` | Yes: which files the app repairs, and what it shows. Both take the free bytes as an argument already |
| `storage/owner-lines.ts` | Yes: it must plan with `may`, or the relays refuse its whole message |
| `storage/upload-room.ts` | Yes: from 80 % on "F, or a tenth of what you keep" |
| `storage/selection.ts` (does not read it) | Takes the offer as stated, 1 TB a person at most. This becomes the steps of point 7 |
| `index.html`, `README.md`, `api/docs-numbers.test.ts` | Texts: "free up to 1 GB per person" |

What stays open on the chain: a changed app may *state* 1 GB there with no lock and without giving. It gains nothing: the relays list 100 MB, the rest is spares.

## 4. Attacks

| Attack | It costs | Harm | What stops it | What remains |
|---|---|---|---|---|
| **Says 10 TB, has 1 GB** | nothing | Today: drawn as if it had 1 TB, and takes copies that vanish | It is believed 12.5 GB and four times what it shows: 16.5 GB, not 1,000. From 80 % on it loses the gigabyte | While there is room it has 1 GB free for a word. From 80 % on it still gets new files for 16.5 GB, drops them, and the owners must find out. It can leave them off its shelf without failing a check |
| **Takes files, drops them after the check** | the traffic | Copies that are not there | Checks at a time nobody knows, each week, over the whole shelf. What it leaves off does not count | Up to a week, and 14 days until it counts for nothing |
| **Offers 12.5 GB, has 5** | 5 GB of disk | It takes 10 GB of others' space (1 GB, ten copies) and gives 5 | Nothing: half is enough | **Works.** New files stop at 90 % full, so lost copies still have room. To ask for more hits honest people |
| **A closed group lists made-up files for each other** (made again when asked, no disk) | five friends who also give (fifty who have 100 MB) | Free space for nothing | One owner counts for 1 GB. What an owner lists for friends it cannot list for its own files: at 80 % full each needs 5 GB of lines, half of what a member may list | **Works in part:** each member has 0.5 GB for real files, not 0.1. Lines that are paid for raise that to the whole gigabyte, at the price of what is burned of the fee |
| **The group also wants many files sent to it** | the same | It is believed more: each GB shown opens four | Each of them must show it, 1 GB an owner at most | With free lines each member can show 10 GB and is believed 52; with paid lines, in a group of 30, up to some 130. **Not stopped**, but slower and dearer than today, where one word is enough |
| **Many devices on one disk** | nothing | Looks like more space | A person counts once, and gets one copy of a file. The same bytes on two devices of one person are no two copies | **Several people** on one disk can show one copy of the same file each. This is open already today: two are merged only when it is proven |
| **A data centre offers space for thousands of accounts** | a real human for each, and 5 GB of real disk each | One fire takes many "independent" copies. Each account takes 10 GB for the 5 to 12.5 it gives | One human, one account. The space is real, which is what was asked for | Copies that fail together. No rule here sees it, only observed failures do (ARCHITECTURE §8.2) |
| **Deregister and come back, for 30 new days each time** | nothing | 1 GB for a word | The days belong to the person, kept 400 days | About 110 days of 1 GB without giving, once a person in 400 days |
| **Others lie to harm a full honest device** | half of the people, to look fuller than they are | It must show more | The fill counts by what was shown, 30 GB a person, and the lowest relay counts. What is asked never passes 6.25 GB. A device that is really full always has that | Owners who list nobody take their own files out of the count, and theirs become spares |
| **A relay lies** | being a relay | - | To lose needs all relays | One relay alone can keep the gigabyte for a friend who gives nothing |
| **Two of three drawn checkers fail an honest device** | luck, as for the pay | One week without a pass | 14 days, then 20 of 30, then 60 | As today |
| **1 to 20 people** | - | One liar is a large share; with fewer than eleven there are not ten others anyway | The relays check, files are placed in steps | **Nobody is judged**: 1 GB for a word, except for who is not heard at all. At this size it costs little |

## 5. Numbers

300 people, 240 days, 5 % leave a month and empty ones come, 1 % of the room is asked for a day, files of 0.5 GB, half of the people offer just 12.5 GB (all ASSUMED). A liar says 10 TB, has 1 GB and says "stored" to everything; its owner finds a missing copy with a chance of 30 % a day (ASSUMED).
Mean of three seeds. "Lost": at some time no true copy was left. "Short": fewer than ten true copies, mean over the days.

| Liars | Lost, believed as stated | Lost, in steps | Short, as stated | Short, in steps | Honest 1 TB half full, as stated | in steps |
|---|---|---|---|---|---|---|
| none | 0 | 0 | 0 % | 0 % | day 58 | day 97 (79 to 132) |
| 5 % | 2.1 % | **0** | 56 % | 1.7 % | day 65 | day 92 |
| 10 % | 17 % | **0** | 76 % | 3.3 % | day 77 | day 93 |
| 30 % | 53 % | **0** | 95 % | 8 % | day 143 | day 117 |

"As stated" is worse than the real app: turns, each owner's own memory of who failed, and "no new files for who misses seven checks" are left out. Read the two columns against each other, not alone.

**How large a step?** With 10 % liars. Small steps make servers wait, large ones help a liar who has a real disk of 50 GB.

| Believed: 12.5 GB and … what is shown | Honest 1 TB half full (no liars) | Lost, liars with 1 GB | Liars with 10 GB | Liars with 50 GB |
|---|---|---|---|---|
| 2 times | two of three seeds: not in 240 days | 0 | 0 | 0 |
| **4 times** | **day 97** | **0** | **0** | **0.2 %** |
| 9 times | day 71 | 0 | 0.03 % | 4.2 % |

**Who loses the free gigabyte?** Of those there for 110 days or more, 10 % liars with 1 GB:

| Real fill people ask for | Judged at any fill: honest who lose it | Judged from 80 %: honest | Judged from 80 %: liars who keep it |
|---|---|---|---|
| 20 % | 14 % | **0** | all (there is room) |
| 50 % | 5 % | 1.2 % | in two of three seeds all, in one none |
| 65 % | 2.1 % | 2.1 % | none |
| more than there is | 0 | 0 | none |

- At 65 % with few people leaving (2 % a month) 5 % of the honest lose it: new ones get little where little moves. At 10 % a month, none.
- Asking for a third instead of half: 0.2 % of the honest at 65 %, and a liar needs 3.3 GB. Asking for three quarters: 7 %, and 7.5 GB.
- A liar with 10 GB or 50 GB always keeps the gigabyte. That is right: it gives.
- The count of the relays reads too high: 78 to 86 % when half of the real room is used. Small devices fill first, and steps make that stronger: new files can stop at 60 to 70 % of the real room. This is on the safe side, but it is space not used.
- Below 20 people the steps do little (15 people, a fifth of them liars: almost every file short either way). There are not enough honest people for ten copies.

## 6. What is not known, and the order of building

1. The second shelf and its weekly check, **only logged**. It shows what people really keep. Measure: how many lines a holder has. A shelf takes 600 (`MAX_SHELF_LINES`); with 8 MB a line that is 5 GB, **just what is asked for**. It must probably be raised first.
2. The steps in placing files (point 7). This helps most and takes nothing from anybody.
3. `kept` in the statements, and the log says who *would* lose the gigabyte. Look at it for two months with real people before it is switched on: the 0 to 5 % above are a model's.
4. Then 100 MB and 1 GB, with the texts.

Not modelled: distance, devices that are away part of the day, people with several devices, the 14 days, and the limit of 1 GB an owner: in a network of 30 people a large server could show 29 GB at most, and is believed some 130. Pieces in place of whole copies (D36, 5) change the ten, and so 12.5 GB and every number here.
