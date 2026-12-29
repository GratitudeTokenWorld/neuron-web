# Pay for holding, proven by random checks

> **Status, 2026-12-27: a draft. The direction is decided (DECISIONS
> 2026-12-27); the open parts are not. Nothing is built. It was attacked once by
> someone who did not design it: see *What the attack broke*.** He asked to go back from paying per read to
> proof of storage: random daily checks between devices, timed so that a holder
> cannot fetch the bytes first. Earlier evidence:
> [D22](../2026-12-21/D22-paying-for-holding.md). The tax above 2M UNIT is about
> owning UNIT and is not part of this.

## What the attack broke

2026-12-27, scripts `attack-slack.mjs` and `attack-capture.ts`; figures DERIVED from the ASSUMED speeds below.

| Part | Broken by | What replaces it |
|---|---|---|
| The timed check proves the holder **keeps** the bytes | The time limit must let the slowest honest phone pass. A fast cheater uses that slack: with a copy 10 ms away it stores **nothing** and passes; at 20 ms it must keep 50–60 %, at 40 ms 80 % or more | It proves only that the bytes are **near**. So copies of a file must sit far apart, on holders nobody chose. For private files, a different copy per holder ends borrowing altogether |
| The slow lock for S3 accounts | Keep every 64th locked value (1.6 % of the space) and recompute the rest when asked. Larger parts do not help | **Dropped**, and since then rented storage too (*Storage on an S3 account*) |
| Owners pick their holders | A group stores files it can compute from a key, on its own members: free answers that buy time to borrow the rest | A public random draw that anyone can recheck picks the holders |
| Free space and place are stated by the device | 10 liars claiming 40 TB each in remote places took **73 %** of all copies; with claims capped at 100 GB still 9 %, four times their share | Free space capped per **human**; a place counts only once proven |
| A quick answer that contradicts a claim exposes it | A liar delays its answers to fit the place it claims | Proof the other way round: quick answers to at least two checkers whose own place is proven, starting from the relays. All unproven devices together get one copy per file at most |
| Faked popularity gains at most 2 UNIT per person | True up to about 10 GB per file; 100–200 for a 100 GB file | One human counts for at most 2 GB of a file per day, and only with a receipt the holder signed too |

Not settled: a popular file has copies close to each other, so its holders can borrow from one another whatever the draw does.

## The money

The storer pays 10 UNIT per GB per 30 days beyond the free gigabyte, as today.
It is no longer burned: each of the ten holders gets 1. Reads pay nothing. A ring
that fakes holding for itself gets back only its own fee (D22 §2, simulated for
1–30 people).

## The check

1. The checker sends a nonce. The first position is a hash of it; each next
   position depends on the piece just read, across **everything** the holder keeps
   for that owner. 200 pieces.
2. A checker with the bytes compares one hash (32 B). One without them needs the
   pieces and Merkle paths against a root the owner signed: about 288 KB (DERIVED).
3. A deadline of about 2.5 s. (For the hash alone, the proofs follow untimed, and only together with the wait: *The corrected design*.)

`timed-check.mjs` prints the figures. The disk step (0.13 ms) is MEASURED on one
PC; the other devices, lines and jitter are ASSUMED.

| | seconds for 200 questions |
|---|---|
| honest: PC / SD-card board / phone browser, slowest 1 % | 1.9 / 1.7 / 2.2 |
| honest: old spinning disk, typical / slowest 1 % | 2.6 / 6.0 |
| borrower, source 20 ms away, shelf ≥ 1 GB | 4.1 |
| borrower, source 10 ms away, shelf ≥ 1 GB | 2.1 |
| borrower, source 2 ms away | 0.5 |
| borrower, one 3 MB file, any line tried | under 0.3 |

So timing works on a large shelf, and **not on one small file**: the borrower
downloads the file once and answers locally. It also does not catch:
- an accomplice that has the bytes and runs the whole chain (one extra round trip);
- a source in the same building or data centre;
- a holder that keeps about 80 % or more and borrows the rest.

It needs an owner's files grouped on the same holders, which also makes the
payment cheap on chain (D22 §6). Effect on durability: not measured.

## A different copy per holder

The owner encrypts each holder's copy with its own key, so no other holder can
answer for it, whatever the timing. Encrypting ran at about 1.4 GB/s here
(MEASURED, WebCrypto). Costs: the owner uploads ten different copies instead of
letting holders pass one on, and only a device with the key can make a new copy,
so repair waits while the owner is away. It does not fit public files, whose
readers need the key.

## The holder's own integrity check

It cannot be evidence: it runs on the machine being checked, and vendor hardware
attestation needs a required party and shuts devices out (Principles 1, 3). It is
worth having to find damage early: a holder reporting its own loss is believable.

## A gap in today's code

`runSpotChecks` (`src/network/storage/spot-checks.ts`) fetches only each file's
primary CID. For a file with a manifest that is the manifest, so a holder could drop
the data blocks and keep its lease. **Since 2026-12-27** (`storage/data-checks.ts`) the owner also
compares 16 KB at a random place in a random data block, about four times a day per file. This finds holders that
**lost** data. It does not stop one that keeps nothing on purpose: 16 KB can be fetched when asked, from another
holder or from the owner itself, because nothing is timed.

## Copies past ten

**Rule proposed:** one copy per 50 GB read a day, never fewer than ten. 50 GB a
day is about 5 Mbit/s of upload (ASSUMED). A device that just read the file keeps
it, so no new transfer is needed. Copies past ten earn the same 1 UNIT per GB per
30 days, in new UNIT, by the day, and end when demand falls.

| file | copies | new UNIT that day | paying per read |
|---|---|---|---|
| 3 MB photo, 1M readers a day | 60 | 0.01 | 3,000 |
| 1 GB video, 500 a day | 10 | 0 | 500 |
| 1 GB video, 10,000 a day | 200 | 6 | 10,000 |
| 1 GB video, 1M a day | 20,000 | 667 | 1,000,000 |

**Faking it** (DERIVED): each verified human counts once per file per day, and
for at most 100 GB a day (ASSUMED cap). A ring then gains at most 2 UNIT per
person per 30 days for files up to about 10 GB (more for larger ones: *What the attack broke*), needs over 500 people per 1 GB file before
the first extra copy, and must really hold the copies. This needs readers counted
as humans, which the code does not do (§13 S4), and signed read notes, kept as a
count of demand and no longer as money.

**Penalty** (decided 2026-12-27). Extra copies earn only when proven, so faked reads
alone earn nothing. Two limits: a group that passes the checks with one shared copy is never caught, so its penalty never
comes; the public draw covers that, because the extra copies then land mostly on strangers and the group gets only its
share of the draw. And a phone that is off looks like a cheat, so the penalty must not take an honest owner's savings:
- a failed day is not paid;
- failing for a week loses the unpaid earnings of that month, and that person's devices are not drawn for 30 days;
- nothing is taken from the balance already earned.

With the draw, the cap per person no longer protects the pay. It still stops a group from filling strangers' disks with a
file nobody wants.

Rejected: sharing the 10 UNIT among all copies (a popular file would pay each
holder less) and billing the owner (strangers could run up the bill).

## Where copies go

Lucian, 2026-12-27: an even geographic spread first, then the most free space; a popular file's extra copies where its
demand is.

**Today** (`storage/selection.ts`): one copy per time zone in turn, weighted by the space *offered* up to 100 GB. Every
zone counts as equally far, so Paris, Berlin and Bucharest are three places; the space still free is not looked at.

**Proposed rule, for the first ten copies.** The first goes to a device drawn by free space. For each further copy, draw
8 devices by free space and keep the one farthest from the copies already placed. Drawing at random also keeps one device
that claims the most space from being every file's first choice.

`src/engine/sim/placement.ts`, 1,000 devices, 30 % full. Inputs ASSUMED (23 places by rough internet population; 80 %
small devices, 15 % computers, 5 % servers), results DERIVED:

| Rule | Distance between copies | Reader to nearest copy | Files mostly on one continent | Full: small devices / servers |
|---|---|---|---|---|
| Today | 3,062 km | 1,716 km | 1 % | 70 % / 13 % |
| Most free space first | 2,016 km | 1,439 km | 29 % | 0 % / 47 % |
| Farthest apart only | 4,234 km | 961 km | 0 % | 49 % / 17 % |
| **Both: best of 8** | 3,684 km | **851 km** | 0 % | **30 % / 28 %** |

So the two wishes do not fight: every device fills in proportion to what it offers, and so earns in proportion, and the
spread stays within 13 % of the best possible. The limit is supply: the continent with the fewest devices is 84 % full while the network
is 30 % full. When a region is full, copies go to the next farthest place.

**First in, first out** (Lucian, 2026-12-28: "picking should be FIFO but respecting the uniform and high free space priority
distribution"). For each copy draw 16 devices by free space, keep those at least half as far from the copies already placed as
the farthest of them, and of these take the one that has waited longest since its last file, waiting counted times free space
(`queued` in `placement.ts`; same network as above, DERIVED):

| Rule | Between copies | Reader to nearest | Mostly on one continent | Small devices / servers | Fullest continent |
|---|---|---|---|---|---|
| Best of 8, no line | 3,684 km | 851 km | 0 % | 30 % / 28 % | 84 % |
| The line first, then distance | 2,423 km | 1,375 km | **20 %** | 29 % / 30 % | 32 % |
| Distance, free space, then plain waiting | 3,656 km | 862 km | 0 % | **69 % / 16 %** | 88 % |
| **Distance, free space, then waiting × free space** | 3,633 km | 846 km | 0 % | 26 % / 29 % | 72 % |

A line for the whole network would need a list of it, so the 16 are drawn from the devices the picker knows. The line does not
stop a group: 50 devices of 1,000 that each state 1 TB get 26 % of all copies, by their space, and at least half the copies of 8 % of files, with
or without it; none got a file whole. That is for proven space and the limit per human.

**The line cannot be built on a device's word** (2026-12-29, `ringCapture`, DERIVED). An uploader does not see when others last gave a device something. If the
device says it, the same 50 devices, claiming to have waited for ever, get **70 %** of the copies, at least half the copies of 94 % of files and 4 % of
files whole; honest about it, 29 %; without any line, 33 %. So the app now picks by distance and free space (`selection.ts` → `pickSpread`), and the
line waits for evidence: the relays could note when a device last signed for a new file, from the receipts uploaders already get, which it cannot deny. That fits the step in which
places and space are proven, (3) below. Without the line one device in twenty waits 3,150 files for its next one, with it 1,310 (`waited.mts`, 5,000 files).

**The line as built** (2026-12-29, `least`, DERIVED). The relays do see who was given what: from the owners' paid lines, which the device cannot deny. They count
bytes, halved every week, a person's devices together; of the four farthest of the 16, the person that got least for its free space is next, in steps of a twentieth of that
space. 1,000 devices filled to 30 %, then 50 of them (each stating 1 TB, a fifth of all space) joining at once:

| Rule | Between copies | Small devices / servers | Fullest continent | The 50 get | The 50, hiding what they got |
|---|---|---|---|---|---|
| Best of 16, no line | 3,933 km | 32 % / 27 % | 95 % | 28 % | – |
| **As built** | 3,644 km | 33 % / 28 % | 65 % | 32 % | 37 % |
| The same with all 16 in line and steps of a hundredth | 3,589 km | 35 % / 28 % | 65 % | 39 % | 74 % |

A plain date of the last new file, as first proposed, would let one byte send a device to the back, and would send a phone and a server there for the same file.

**Extra copies by heat.** Each goes to the place with the most reads per copy already there, to a device drawn by free
space. The first ten never move. With 100 copies and 60 % of the readers in one place, the busiest copy serves 2 times the
average, against 10 to 30 times when the extra copies are only spread evenly.

**Open:**
- **A device states its own place** (its time zone), and nothing proves it. A quick answer proves it is near whoever asked,
  since signals have a top speed; nothing proves it is far, because a device can always answer late. The daily
  checks give these times for free. A lie can crowd copies into one real place, so a place counts only once quick answers
  prove it, and unproven devices get at most one copy per file together.
- **Free space is stated too**, and claiming more captures copies (*What the attack broke*). The draw needs a ceiling per
  human (1 TB ASSUMED), on the space offered minus what the holder has signed for.
- **The heat map needs reads by region**: only a region, never a person, one count per human, and a region only once ten
  humans read there that day.
- Time zones need rough coordinates; the public time zone database has them, and no lookup service is needed.

## The free gigabyte

Ten offered gigabytes hold other people's free files, unpaid; anything beyond
them is paid. Nobody is shut out: without offering space, 1 GB costs 10 UNIT per
30 days, and the signup grant covers that for about 8,200 years (DERIVED). An
empty offer cannot be proven cheaply; a false one fails once files arrive.

## How many questions, and why more than one

One question separates a holder from a borrower by one round trip, about 20 ms,
which ordinary delays hide. Each further question adds a round trip for the
borrower and almost nothing for the holder. `question-count.mjs` (ASSUMED device
speeds and jitter; three bursts a day, the middle one counts):

| questions in a burst | honest phone, slowest 0.1 % of days | borrower 10 / 20 / 40 ms away, fastest 1 % |
|---|---|---|
| 25 | 0.65 s | 0.24 / 0.47 / 0.94 s |
| 50 | 0.92 s | 0.48 / 0.96 / 1.92 s |
| 100 | 0.94 s | 0.98 / 1.95 / 3.91 s |
| 200 | 1.64 s | 1.97 / 3.95 / 7.89 s |

**100 is enough** for a source 20 ms away or more. All 100 go over one
connection, so this is not 100 connections. Over 30 days a holder missing 0.1 %
of its data passes unnoticed with a chance of about 1 in 8,000 (DERIVED).

## Small files

MEASURED from this PC to public S3 buckets in the US (`network-speed.mjs`),
connection already open: up to 1 MB in 0.2 s, 3 MB in 0.4 s, 10 MB in 1.1–1.8 s,
30 MB in 2.8–5.5 s. A nearer source is faster. So no deadline protects a file
under about 10 MB by itself. **The burst must range over the holder's whole
shelf, for all owners**: each question then lands in a different file, and the
borrower must fetch each. The holder signs a list of what it keeps; what is not
on it is not paid. A shelf too small to protect earns next to nothing.

## Storage on an S3 account: dropped

Decided 2026-12-27: no rented storage. An S3-style server is allowed only on the operator's own machines and takes the timed
check like any disk. The methods worked out for rented accounts (links and dates at Amazon, a day's key for other
providers, a copy locked with the uploader's RSA key) are in this file's git history (`310a4d7`), with their measurements in
`uploader-lock.mjs`, `lock-browser.mjs` and `slow-lock.py`.

MEASURED on floci 2.7.0, one PC, every block on the server and none on the node's disk (`own-s3-server.mts`): 100 chained
questions take 1.05 s, slowest of nine 1.57 s. That fits the limit of 2.5 s. A server on another machine of the same house
adds its line to every question, so it should be wired (not measured).

What this gives up: nothing can prove that a server at home is not a front for a cloud. Such a node pays for 100 round trips
to that cloud in every check: 1.3 s or more from the same country, 3.0–3.4 s from Frankfurt (MEASURED, `real-delays.mjs`). So a
front with a very near cloud can pass. It really holds the file then, only not at home.

## The corrected design

After a second attack by someone who did not design it (2026-12-27, `attack-three.mjs`, `answer-delay.mjs`; figures DERIVED
from ASSUMED line speeds and online hours).

**What broke:**

- **Checks without warning do not prove storage at other S3 companies.** Cloudflare can fill a missing file on request from
  a server the operator runs ([Sippy](https://developers.cloudflare.com/r2/data-migration/sippy/)), so the bucket can be
  empty and the operator sees each read. Backblaze charges for downloads past three times the stored amount and Wasabi may
  suspend an account, so a day's key in the hands of one bad checker is a bill or a suspension. **Dropped.**
- **A holder can serve only the checkers.** The draw is public, so it knows them and can refuse all readers.
- **The time limit of 2.5 s** lets a cheater 20 ms from a copy keep nothing.
- **A phone online 4 h a day** is seldom online together with its checkers: paid on 26 % of days, and the week rule would
  punish it in 68 % of months.
- **Private copies** must never be reused: a new holder could borrow from the old one, which still has the same bytes.

**Which check for which file:**

| | Proof |
|---|---|
| **Private files, any storage** | A copy only the owner can make: key = owner, file, holder, generation. No time limit, so the holder may answer any time that day |
| **Public files, on a disk or the operator's own S3-style server** | 100 chained questions, 2.5 s for the hash alone, proofs after. Honest devices make every read **wait 0.2 s** unless a checker of the day asks (values from *Measured*, below) |

**The wait.** Each question depends on the last answer, so a borrower waits 100 times, however many holders or accounts it
spreads over. It must then keep about 94 % itself, even with a copy next door (0 % without the wait). A reader waits
once per request and can ask for several pieces at once. What is left: a partner with changed software that really holds the
same file. The random draw makes that rare for ten copies, less so for a popular file with hundreds.

**Serving readers.** The first idea, a disguised read whose refusal is a failed check, does not work (*The four open parts*, (b)).

**Days without a verdict.** A day on which holder and checkers never met is unpaid but is not a failure. Only wrong,
late or refused answers count towards the week.

**The owner away.** A new private copy needs the owner's key. The owner's own server can hold it; without one, an exact
duplicate of another holder's copy keeps the file safe and earns nothing until the owner replaces it. Without any repair,
at 30 % of holders leaving a year, all ten are gone after five years with a chance of 16 %.

**Sharing.** Anyone who can open a private copy can remake it. Among a few people that needs a drawn stranger and a member
to find each other; a file shared with a large group is treated as public.

**Few devices.** With 3–50 devices, copies cannot be far apart, most places are unproven and three independent checkers may
not exist. A starting rule is proposed below.

**Not accepted from the attack:** that a ring gains by faking reads of its own 1 TB file (12,000 UNIT a month for 300
people). It assumes the ring wins every draw in its city, while its fee of 10,000 goes to drawn strangers. Its real gain is
its share of the draw (simulated below: nothing at 300 people, but a gain at 3,000, with a fix).

## Measured, 2026-12-27

**The chain over the app's own transport** (`chain-over-webrtc.mts` + `.sh`: WebRTC between three nodes on Linux, distance
set by the kernel; Node, 1.5 GB of random data read cold). Seconds for 100 questions, as the checker sees them:

| Distance (round trip) | Honest | Borrowing, best case (changed software on both ends) | Borrowing through the app's block server | With a wait of 0.1 s |
|---|---|---|---|---|
| 0 ms | 0.02–0.03 | 0.07–0.09 | 0.20–0.23 | – |
| 10 ms | 0.04 | 1.11–1.14 | 2.2 | 11.3–12.3 |
| 20 ms | 0.04–0.09 | 2.14–2.19 | 4.3 | 12.4–14.4 |
| 40 ms | 0.10 | – | – | 14.4–18.4 |

- Honest with 500 reads a second (a slow memory card) or a tenth of one CPU core, 20 ms away: 0.15–0.25 s.
- Real lines, one open connection to servers (`real-delays.mjs`): same country 1.3–1.5 s, Frankfurt 3.0–3.4, Ireland
  4.9–5.9, US east 12.8.
- In a browser (`read-browser.mjs`): parts stored as files 0.07–0.11 s, 0.21–0.36 with Chrome's CPU slowed six times.
  Smaller blocks in IndexedDB 0.20–0.42, and **0.96–1.15 s** slowed, because each read brings the whole block.
- So the phone model above (0.94 s) was three to nine times too slow in a browser on a PC, except for small blocks in IndexedDB.
- **A real phone** (`phone-test.mjs`, MEASURED 2026-12-27: one Android phone, 8 cores, Chrome 157, which reports 4 GB of memory; the
  test alone, no line in between): parts stored as files 0.79 s, slowest 1.08; smaller blocks in IndexedDB 1.22 s, slowest 1.47.
  About ten times slower than the PC, and near the phone model after all. One phone, not an old one, no memory card, no iPhone.

**Limit and wait.** An honest device needs at most about 1.5 s plus its line (the phone above), so a limit of **2.5 s** leaves about 1 s for a bad
mobile connection and for a slower phone, less than assumed when it was chosen. With a wait of **0.2 s** a borrower must then keep 94–96 % itself (`answer-delay.mjs`, DERIVED); 85–91 %
with 0.1 s. Price for readers (DERIVED from the fetch plan): a small file takes about three requests in a row, so 0.6 s more
unless the manifest and the first piece are asked for together.

**Private copies** (`lock-browser.mjs`): AES in a browser runs at about 760 MB/s, so ten copies of a 1 GB video take 13 s.

**A busy device** (`busy-holder.mjs`, asked by Lucian: do many uploaders make the answers slower?). Checks are per device, not
per uploader: three checkers a day, 100 questions over everything it keeps, whoever uploaded it. But checks or readers that
arrive together do slow it down. Slowest answer in seconds, Chrome on this PC:

| | Files | Small blocks | Files, CPU 6 times slower | Small blocks, CPU 6 times slower |
|---|---|---|---|---|
| 1 check | 0.06 | 0.18 | 0.19 | 0.83 |
| 3 at once | 0.13 | 0.51 | 0.52 | **2.44** |
| 10 at once | 0.32 | 1.76 | 1.29 | **8.44** |
| 30 at once | 0.68 | **4.96** | **4.49** | **25.76** |
| 1 check beside 4 readers without a pause | 0.72 | 0.36 | 2.12 | 1.97 |
| 1 check beside 16 | 1.00 | 0.87 | **6.39** | **5.29** |

**Rule (decided 2026-12-27):** a device takes **one check at a time** and holds back readers while it lasts (about a second). A second
checker is told "busy" before it has shown its nonce, so the holder learns nothing it could prepare, and tries again
later. "Busy" is no verdict: a device that always says it is never paid. Only a check from one of the day's three drawn
checkers counts as one, or anyone could keep it busy. The figures then stay those of the first row.

**The owner checks grew with the number of files** (every file's root about hourly, a random part four times a day). Since
2026-12-28 they go by holder (*The four open parts*, (a)).

**Phones** (`online-hours.mjs`). Drawing checkers among devices that were online 16 h or more a day pays a phone that is on
2 h a day on 98 % of days, against 16 % when checkers are phones too. Private files need no meeting at all.

**Faked demand** (`faked-demand.mjs`). Rings of 30 or 300 people gain nothing at any network size tried. A ring of 3,000 in
one city gains 800–1,500 UNIT per person per month with 1 TB files in a network of 100,000 to 1 million people, because one
person's 2 GB of reading makes copies of the whole terabyte. **Fix: extra copies are made and paid per part that was read, not
per file.** The gain is then 0 for large files and at most about 3 UNIT per person per month.

**Few devices** (`small-network.ts`). From 10 devices up a file gets its ten copies; from 20 up 9 % or less of files sit mostly on one
continent. Copies within 1,000 km of each other are common (53 % at 10 devices), which the wait makes harmless for the
check. Below 4 people three independent checkers do not exist. **Starting rule proposed:** below 20 devices, pay with
one pass from whoever is there, and let a stated place count until quick answers contradict it.

**Still not measured:** an old phone, a memory card, an iPhone (`phone-test.mjs` is a page for all three), a partner that helps a cheater, and how a check is
hidden among ordinary reads.

## Space for space

Holders of files that were paid for with space would receive no UNIT if the two
were kept apart. One account does both: everyone earns 1 per GB held and pays 10
per GB stored, and only the difference moves. 10 GB held then pays for 1 GB
stored by itself. It counts **filled** space (decided 2026-12-27), because an
empty offer brings in nothing and cannot be proven; the signup grant bridges the
gap. Counted per human, or every extra device would add its own allowance.

## Who checks, and how a check becomes a payment (proposed)

1. **The draw.** The relays' cosigners each sign the day's number in a way that has only one valid result; the results
   together are the day's public random number. For each holder it names **three humans** (not devices: one person may have
   many) nearest to a hash of it, outside the holder's own household.
2. **The check.** Each may ask at any time that day, with retries. Its own secret nonce keeps the holder from preparing the
   answers. The holder answers 100 questions over the list of **assigned** files it signed that morning, with the pieces and
   their proofs: 130–160 KB.
3. **The result.** The checker signs pass or fail and gives it to the holder. A day with two passes out of three is paid.
4. **The payment.** Once per 30 days the holder writes one claim on its own chain, with the signed passes behind it; anyone
   can recompute the draw. The storer's fee is destroyed on the storer's chain and the same amount is created on the
   holders', never more, so nothing has to move between chains.
5. **Why check at all?** A device is paid only if it also did the checks it was drawn for.

DERIVED: about 1 MB and 20 messages per device per day, whatever the size of the network. If 10 % of all humans cheat
together, 2.8 % of the bad days pass; at 20 %, 10.4 %. If checkers answer 90 % of the time, an honest holder is paid on 97 %
of days; at 70 %, on 78 %.

## The four open parts, worked out (proposed 2026-12-28, not decided)

Rewritten twice the same day, after two attacks on the code of (a) and on the design of (b) to (d). The text below answers the
second one and has not been attacked again. Figures: `open-parts.mjs`,
and `attack-open-parts.mjs` for the attacks; all DERIVED.

**(a) Many uploaders, many files. Built 2026-12-28** (`storage/spot-checks.ts`), because it helps without any reward. An owner
asks each **holder** one question an hour about **all** its files there: 8 bytes a block, compared among the ten holders
(ARCHITECTURE §8.2, item 0). The first version, a few files an hour by turns, noticed one lost file in a week, or six in a large network; Lucian: "that downside
is really bad and we must find a solution for it". A holder with files of 100 owners, 5,000 each, now answers 1,100 questions an hour in place of
500,000 and reads about 2 GB an hour from its disk (4 KB each, DERIVED: about a minute on an SSD, **over an hour on a hard disk**: a holder that full
of small files answers part of it, and the rest is drawn again). It finds losses, not cheats: those need the timed check.

**The owner away (second design, 2026-12-28; the first one fell to an attack the same day).** The checks and the repair run on the owner's
device. A phone that opens the app ten minutes a day repairs in those ten minutes; one lost at sea repairs nothing, and ten copies melt away.
So the holders must do it.

*What fell.* The first design let one holder declare another gone and pick the replacement, on a standing order of the owner's. Nobody could
check either: a false "gone" gave an honest holder's place to a friend (F1), every device knows other providers, so no pick can be shown
wrong (F4), two replacements for one place could not be put in order, the order outlived a deletion (F3), and the owner, once back, would have
refused the new holders (F7).

*Now: the owner names the stand-ins itself, and nobody can put anybody out.* Attacked too (2026-12-29); what follows has the corrections in it.
**Built 2026-12-29** (`storage/watch.ts`, `storage/stand-in.ts`; ARCHITECTURE §8.2, item 0).
1. *The list.* The list of holders the owner signs (D32 (a)) also names **stand-ins**, picked by the owner like the holders, in an order, 30 names in all. They store
   nothing and need not know of it. The owner sends the list to the holders when it changes. For a public file the relays have it too, as today; a list of
   a private file says so in the signed part, and relays refuse it. The newest list counts: a holder shown a newer one takes it, and answers nobody whom its own does not name.
2. *Who watches, and when.* A holder that had no question from the owner for a day watches in its place: it asks the others of the file's 30 names
   the shelf question, one question a pair of devices for all the files both are named for, signed with its own key; no list travels with it, only its date. It has the file,
   so it knows the right answer. (The owner's own visit of a few minutes is enough to repair: it only sends out requests, and the new holders fetch from the old ones.)
3. *What counts as missing.* "Not here", or a wrong answer: at once. Silence: three unanswered questions in a row, over at least 3 days when eight or more
   answer, 24 hours with six or seven, 12 hours with fewer. A device that lost everything says "not here" as well. When nobody replies, stand-ins included, or more than a fifth of all the devices it
   watches (ten or more) fell silent within the same day, it waits unless five or fewer are left: that is an outage, not a loss.
   Stand-ins that have the file count like holders, so the calls end when ten are there.
4. *A deletion looks like a loss.* When more than half of the names say "not here", and always before a call, the holder first asks the relays for a withdrawal. It goes on only
   if every relay it knows answered, two at least, and none has one. If one has, it drops the file itself.
5. *What it does.* With fewer than ten it calls the next stand-in on the list, one a file and hour, and names the blocks it found missing. **It puts nobody out.**
   A stand-in still fetching says "cannot say", and is waited for half a day while five or more copies are left.
6. *The stand-in looks for itself.* It takes the file only if: the owner's list, newest it can find among those it asks, names it and the caller; the owner is
   shown to be a person; it has offered room; every relay answers and none has a withdrawal; and, for the root **and each block named by the
   caller** (which it fetches first, so it knows the right answer), fewer than ten others answer rightly. If silence alone makes them fewer than ten and more than four are left, it asks again 12 hours
   later before it takes anything. What it takes is a spare: the first to go when its owner needs the room.
7. *Readers and the owner.* A reader that finds fewer than three holders tries the stand-ins on the same list. The owner, back, repairs its short files
   at the stand-ins first, in their order: one that has the file only confirms it, and is counted after the owner's own probe, as any new holder (D7).

*What a liar can do:* call stand-ins without need. Each looks for itself, so with ten good copies nothing happens; while many are switched off for
half a day, extra copies arise, never past the 30 names. Nobody loses a place, and no place can be given to a friend.

*How long it lasts* (DERIVED, 30 % of devices leaving a year, an owner that never returns): lost after five years with a chance of 16 % without repair, 6.4 % if a
list counts for a year, 0.4 % if it counted for all five. Built: a list counts for a year after the owner last signed it (daily while it is on, weekly for a private file), and a deletion is remembered for
two. The relays' record store keeps shares per human since 2026-12-29, so a flood no longer pushes deletions out.

*Not solved:* an owner that lost its device does not know who holds its **private** files, stand-ins or not (the relays have no list of them); such a list, locked with the owner's key, could be kept there. A holder
of 500,000 small files watches slowly: about eleven days a round. Whoever holds a place and answers by asking another holder still passes; only the timed check sees that.

*Not paid.* A stand-in earns nothing until the payment is built.

**The fee in escrow** (Lucian, 2026-12-28: "should work like an escrow"; the terms below agreed the same day, not attacked yet). It replaces "only
what was already destroyed" in (d)4.
1. *Locked.* Storing 10 GB locks 100 UNIT for 30 days: the storer still owns it and cannot spend it, and the holders see that it is there. It is
   locked again each 30 days; if the balance does not suffice, the file is covered until the last lock ends.
2. *Released by the day.* A day a holder passed belongs to it for good, whatever the storer does later. The holder collects once a month
   at most; the app shows the days as they come.
3. *A day nobody earned* goes to the device that took the copy over from the day it did, or else back to the storer. This must not make
   failure pay: the storer never judges a holder's day (the drawn checkers do), or it would call its holders missing to get its money back.
4. *Deleted early:* the days not yet begun come back to the storer.
*After the attack of 2026-12-28* (the terms stay, how they are built changes): the lock takes the whole amount out of the storer's spendable balance at once, into a
record of its own that referees signed, for as many periods as the storer chooses; otherwise a storer that is away cannot lock again and its files
lose their cover after 30 days. Each day of each place is released once, against that record, so two claimants cannot both be paid for it. Days are the referees'
numbered days, never anyone's clock. A device that is told to be online and says "busy" to its checkers for a week needs a rule still: only a "busy" it signed may count against it.
Only the ten copies are in escrow. Extra copies are nobody's order, so nobody can lock money for them: they stay paid in new UNIT.

**Popular files: more than ten, for nobody knows how long** (asked by Lucian, 2026-12-28; proposed, not attacked).
1. *No duration is guessed.* An extra copy is a **one-day term**. Each day the count of real readers says how many copies the file needs; that many terms are
   renewed, and the rest end. A file popular for a year has its terms renewed 365 times.
2. *Up fast, down slowly.* New copies within the hour in which reading rises; an ended one only after demand has been lower for three days
   (ASSUMED), a tenth a day, so an evening rush does not copy and drop the same bytes every day. The first ten never end.
3. *Ended is not deleted.* The device keeps the bytes as an unpaid spare until it needs the space, as today, so a file that becomes popular
   again gets its copies back without a transfer.
4. *Who watches them.* Not the ten: a file with 20,000 copies would bury them. The day's drawn checkers, like for any copy on a holder's shelf. (A ring in
   which each holder checks the next two was dropped after the attack: everyone would need the list of all copies, and two friends next to each other vouch for one another.)
5. *A lost extra copy is not repaired.* The day's count asks for as many as are missing; only the ten are owed to somebody.
Today extra copies end at once when reading falls and never pass 30 (`MAX_REPLICA_TARGET`), because the number of readers can still be faked. The limit can
go when each verified human counts once a day per file and an extra copy earns only when it passes its check.

**(b) Serves checkers, refuses readers: seen, not punished.** The first idea was that the day's checker also reads 64 KB in
disguise, and a refusal fails the holder. It does not work:
- The holder can tell. An ordinary reader takes whole files in many requests and signs a receipt; the disguised one asks once. A
  holder that serves the first request of every stranger and refuses the rest passes always.
- It harms the honest. The read goes through a relay, and a relay that drops it makes an honest checker sign a failure. With
  two relays, one of them hostile, an honest holder is paid on 43 % of days instead of 97 %.

Proposed instead: **the ten copies are paid for keeping, not for serving.** A reader that is refused goes to the next of the ten,
so one refusing holder costs a moment, not the file. Private files have one reader, the owner, whose hourly questions are reads.

Decided since (Lucian, 2026-12-28): **a refusal means the device does not have the file.** What the owner itself is told is built. A reader's
word cannot simply count, or three strangers could cost an honest device its place by saying so. Proposed: a reader that a listed holder
refuses tells the owner, which asks that holder at once; "not here" ends it. Nothing else does. (Three humans' reports together were to be enough; dropped after
the attack: the same three could cost any holder any file, every day, for nothing.)

**(c) A partner who has the file answers for the cheater.** Timing does not see it. It is bounded for the ten copies, and
closed for the extra ones by paying for something else:
- *The first ten copies* of public files (private ones differ per holder). The cheater's shelf is drawn by strangers' files, so
  its partners must hold those too. A ring with 1 % of the space the draw sees saves 4 % of its disks, 5 % a fifth, 10 % a third;
  above that the 2.5 s run out. The share counts by what the draw believes. By **stated** space, 1 % of humans claiming the
  limit of 1 TB each against honest offers of 50 GB are 17 %. So the draw must weigh space **filled and proven**, plus
  a small allowance to start with.
- *Extra copies* stay as decided: receipts decide only **how many** are due, the draw decides **who** holds them, and each is checked
  like the ten. Paying them by bytes served was tried on paper and dropped: a receipt can be signed without a byte moving, and a
  reader chooses whom it signs for, so 1,000 cheating humans would gain 40 UNIT a month per 2 GB file they upload. One box holding
  many extra copies remains possible; the draw makes it rare.

**(d) From check to payment.**
1. *Who may check:* humans whose device was online 16 h or more the day before, by signed signs of life to their referees; one seat per
   human, whatever number of devices. A human is on the list if most of
   the referees saw them, so no single one can hold the list back.
2. *Which pool:* not the account's own group. A device's ID can be picked by trial, and a ring of 10,000 humans could
   fill half of one group. So the pool follows from the human's attested account opening and a number published **after** it, new each
   period.
3. *The draw:* the referees publish the day's number. It must come out the same whichever majority signs, or the last one to
   publish chooses between two numbers by staying silent: so a threshold signature (one shared key, any majority gives the same
   result), not the separate signatures of `consensus/vrf.ts`. How the shared key is made is to be designed. Three exact seats per holder follow, and
   anyone can recompute them from the signed list. Exact seats are needed: letting checkers draw themselves pays an honest
   holder on 75 % of days, or lets 10 % cheaters pass three times as often.
4. *What is paid: only what was already destroyed.* The owner's `storage-commit` carries the root of a list with one line per
   **file and holder**: name, size, holder, the holder's signature. At most ten holders a file, and the sizes must add up to the bytes
   the owner states, times the copies: otherwise an owner lists a friend with a huge number and gets its fee back. Each later
   block of the owner destroys the fee for the time since the block before it, and exactly **that amount** is shared among the lines in
   force in between, by size, times the holder's share of paid days. A line counts only for days on which the file was in the list the
   holder signed that morning, or it could keep one file and be paid for all. So ten lists written in an hour share one
   hour's fee, an owner that stays silent pays nothing until it writes again, and the free gigabyte needs no rule: its bytes are in the
   list, the fee does not cover them. No holder gets more than 1 UNIT per GB per 30 days. What is not claimed stays destroyed.
   (The first version paid by the list and the calendar: 100 lists in an hour would have created 100 times the fee.)
   The time between two blocks is the owner's own clock, and an owner that dates every block like the one before pays nothing. So
   the fee is settled between checkpoints, which carry the referees' time; past 30 days without one the files are not covered.
5. *The claim:* once in 30 days the holder shows its referees the signed passes and, per owner, the cosigned stretch of its chain
   with the fee and the branch. They keep, before signing, up to which block of each
   owner this holder was paid, and sign only what comes after, so no stretch is paid twice; the claim carries the root of these
   marks. They sign one number; the claim on the chain is that number, the root and their signatures, about 500 bytes. The evidence is larger than the 80 KB counted before, because it now includes the owners' chains: to be measured.
   This trusts the referees as far as checkpoints already do (2k > n).
6. *Small meanness:* a checker that is told "busy" all day has done its duty; a holder may fetch its verdict from the checker's
   referees; the owner's list goes to the holders with the commit, and a holder not given its branch by the next one drops the file.

**Not solved: who picks the holders.** The owner's device picks them. A ring can so fill half its shelves with files it can compute
from a key, whose answers cost no time, and use the time won to borrow strangers' files. A draw that anyone can recheck must not
need a list of the whole network. A first idea fell at once: 40
candidates from the file's name and today's number, of which the owner picks ten. With 10 % of a pool a ring needs about 200 tries of
the name to get ten of its own among them. What is left to try: the owner writes the name first, the candidates follow from a
number published **later**, and the ten among them follow from a fixed rule over proven places and proven filled space, not from
the owner's choice. Until the final holders are known the file sits on ordinary, unpaid copies. To be attacked before it is built.

**An answer to that without a draw of holders** (2026-12-29, proposed, attacked once in an earlier form; `../2026-12-29/burn-share.mjs`, `by-person.mjs`; ASSUMED: ten
steps of a check can be borrowed from honest sources with the 0.2 s wait; all figures DERIVED). An honest owner's app picks by spread and space, and protects its owner as well as a
draw would. A dishonest owner only moves its own money to its friends. What the draw was for is the shelf filled with self-made files, whose answers cost no time:
nothing on disk, 915 GB self-made and 84 GB of strangers' files borrowed when asked, brings 74 UNIT a month at the limit of 1,000 GB. Three rules in its place:
1. *Most steps of a check are drawn by person, the rest by size*: 75 of 100 choose an owner on the shelf, each equally often, then a place in that owner's files. Self-made files
   then dilute nothing unless the group has more people than the shelf has strangers: with 100 strangers' files and 30 or 100 people in the group the gain is 0; with 1,000 people against
   100 strangers it is still whole. An account is a person, so people cannot be made up.
2. *A tenth of the fee is burned* when a day is earned, on the gross amount also where space pays for space. Alone it is not enough (0.04 UNIT per GB left of 0.9, and nearly all with a
   partner that has the same files 40 ms away; nothing below 60 % stops that). With rule 1 it covers the case of the large group: 0.17 of 0.9 left. Decided 2026-12-29: the holders get 0.9 UNIT per GB instead of 1; but the swap of space for space comes before the burn, which takes this rule away for self-made files.
3. *The owner's own timed check decides where its copies are, never what is paid*: a holder that keeps failing it is replaced. It walks one owner's files only, so nothing dilutes it, but an owner with less than about 200 MB
   on a device can be fooled by fetching all of it first; those are the ones rule 1 covers. It needs the wait on ordinary reads, so it comes with the payment.

Also from the attack: once the number is sent, no answer in time is a failure, not "never met" (or a cheater hangs up and tries again); the paid walk covers exactly the files with
a locked fee that day, with the owner's signed sizes, since free files and spares would dilute for nothing; nothing about the check is told before the number; the checkers' exemption
from the wait holds for the check itself, never for block reads; days earned are burned even if never collected; below 20 people nothing is paid on one pass of just anybody, because two friends can pass
each other for ever (this changes the starting rule decided on 2026-12-27, decided 2026-12-29: relays are the checkers until then).
*Left:* space "filled and proven" must not weigh in the picking while owners pick, because self-made files prove it for the price of the burn: space stays stated, limited per person
(built: 1 TB of free space a person, all devices together). A liar who never admits to be filling keeps that weight; the signed list of what it holds, which the payment needs anyway, ends it. A partner that really has the same
file and answers at once still saves a group 4 % of its disks at 1 % of the space, 20 % at 5 %, 35 % at 10 %. Self-made files on top of such a partner 40 ms away bring next to nothing, with rules 1 and 2, where strangers outnumber the group three to one, and most of the pay where the group is the larger. The public number is still needed for who checks, and for extra copies, which are paid
in new UNIT.

**Order of building**, each useful alone: (1) (a), done; (2) the timed check: results
logged, nobody paid, built 2026-12-29 (`storage/timed-checks.ts`; without the wait on reads, which only slows readers until something is paid, and
without disguised reads, dropped in (b)); (3) the limit per person, built 2026-12-29; the draw of candidates replaced by the three rules above, which come with (4); (4) pay for the ten copies by rule (d)4,
needs a wipe; (5) extra copies. Nothing is paid without those rules: the attacks at the
top of this page work.

## Open

- Popular files: holders near each other can borrow (*What the attack broke*).
- Whether the time limit can be tighter for devices that proved fast, so a fast cheater gets less slack.
- Days without enough checkers: more candidates would help honest holders and colluders alike.
- A burst touches few pieces, so finding rot needs a slow scan by the device too.
- Real timings on a phone and an SD card (`phone-test.mjs`).
