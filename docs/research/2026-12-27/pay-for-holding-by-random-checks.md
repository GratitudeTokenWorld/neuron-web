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
| The slow lock for S3 accounts | Keep every 64th locked value (1.6 % of the space) and recompute the rest when asked. Larger parts do not help | **Dropped.** The checker asks the S3 provider directly instead (*Storage on an S3 account*) |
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

## Storage on an S3 account

MEASURED, same buckets: 50 questions one after another take 9–12 s; 50 at once
take 0.23–0.25 s. So such a node must be asked all at once, and then timing no
longer catches a borrower, who can also fetch all at once.

**A slow lock made by the node itself was tried and dropped.** The node would transform its copy with its own ID, slow to
make and quick to undo (a chained modular square root, `slow-lock.py`: 4.3 s to lock 1 MB, 14 ms to undo it, MEASURED).
Each value depends only on the one before, so a cheater stores every 64th and recomputes the rest from the nearest one.
That holds whatever the speed. Known designs that resist it need much memory and time (the sealing rejected in
CUSTODY-PROOFS A5).

**Proposed instead (2026-12-27, not attacked, not tried on a real account): ask the provider, not the node.** The checker
names 100 random pieces. The node answers with 100 signed links that work for a minute and only for those pieces (S3's
ordinary presigned URLs). The checker opens them **at the provider itself**, over TLS, and compares the bytes. The node
cannot answer from anywhere else, because it does not answer at all. Timing no longer matters, and it works for private,
public and small files alike.

The provider also states when each object was stored (`Last-Modified`; MEASURED on a public bucket: present on a 1 KB
range, and readable by a browser). So filling the bucket just before a check shows: the date is new, and only the days
since it are paid. This proves more than the timed check does on a disk.

| Way around it | Closed by |
|---|---|
| Two holders point at one object | The object's name must contain the holder's own ID, so each needs its own object |
| An upload in parts keeps the date it was **started** ([S3](https://alexwlchan.net/til/2025/s3-multipart-upload-date/)): start early, send the bytes only when asked | Only objects uploaded in one piece count. The ETag of the others ends in `-<parts>` (MEASURED). Our blocks are at most 8 MB, so one piece is enough |
| A name that looks like a bucket but runs the owner's program ([Object Lambda](https://docs.aws.amazon.com/AmazonS3/latest/userguide/olap-use.html), `--ol-s3`) or points elsewhere | Names with a suffix the provider reserves are refused |
| The node runs its own "S3 provider" that lies | Only listed providers count this way. A server on the operator's own disk takes the timed check like any disk |

The cost: a list of accepted providers, changed by the vote on versions. No node needs any of them, so none is a required
party, but the proof trusts what they say. Each must be checked first: Backblaze lets approved customers
[set the date themselves](https://www.backblaze.com/blog/seamless-data-migration-with-custom-upload-timestamps/), so it
does not qualify as it is. All copies at one provider share its failures, so at most two of a file's ten should be there
(ASSUMED). The provider and the bucket's owner can see the checker's address. About 9,000 tiny reads per node per 30 days,
below one US cent at Amazon's list price (from memory).

Unknown until tried on a real account: that a signed link can be tied to one range, that the date and ETag reach a browser
on a private bucket, and the same for each other provider.

### Providers whose date cannot be trusted

Lucian, 2026-12-27: Amazon's date is good enough; for the rest, an unforgeable timestamp, a signed hash, or something only
the uploader can generate, for private and public files alike.

**A timestamp, hash or signature added to the file or its manifest proves who made it and what it says, not that the file
is still there.** It is small, so a cheater keeps it, deletes the file, and fetches the file again when asked. Two things
do work:

1. **Check without warning.** Each morning the node gives the day's three checkers, encrypted to them, a key that can only
   read and ends that day. They go to the provider at a moment of their own choosing, all pieces at once (0.25 s, MEASURED on
   Amazon). The node learns of it afterwards, so there is no time to put a file back, and no date is needed. The results
   are given out at the end of the day. Cost: a dishonest checker can download the whole shelf at the node's expense. That
   suits providers that do not charge for downloads; at Amazon, which does, the links and the date are safer. The list of
   accepted providers stays: the answer must come from a real one.
2. **Copies only the uploader can make.** Each holder gets a version of the file that needs the uploader's private key to
   make and only the public key to undo. A holder that deleted its version cannot rebuild it from anyone's copy, so no list,
   date or time limit is needed, on any provider or disk, and holders near each other cannot borrow. This is known as
   replica encoding ([Damgård, Ganesh, Orlandi 2018](https://eprint.iacr.org/2018/654); its first proof was
   [found flawed and the question reworked](https://eprint.iacr.org/2020/617) in 2020).
   - Private files: ordinary encryption with a key per holder does the same, at about 1.4 GB/s (MEASURED).
   - Public files: one pass of RSA-2048 makes 0.88 MB/s and undoes 6.2 MB/s per core on this PC (MEASURED,
     `uploader-lock.mjs`). Ten copies of 1 GB take about 3 h on one core (DERIVED); the published schemes need several passes,
     and a browser is slower.
   - Always: the uploader sends every copy itself, ten times the file, and the extra copies of a popular file cannot be made
     while it is away. A plain copy can stand in for safety, unpaid until the uploader replaces it.

**The split as it was attacked (corrected below):**

| | Method |
|---|---|
| **A. Private files, on any storage** | Each holder's copy is encrypted with a key of its own, derived from the owner's key and the copy's number. The owner signs the fingerprint of every copy. The holder answers questions about its own copy; no time limit |
| **B. Public files on an S3 account** | The checker reads the pieces at the provider. Amazon: one-minute links, one per piece, and Amazon's date. Others: a read-only key for the day, used without warning |
| **C. Public files on a disk** | The timed chain of 100 questions, copies far apart, holders drawn at random |

A string that is only added to a copy does not help: a cheater keeps the string, fetches the file and adds it. It has to
change every byte.

An S3-compatible server on the operator's own disk (Garage, SeaweedFS, RustFS)
adds nothing: the node already uses that disk directly. Floci is a local AWS
emulator for tests; it can check our client against a second implementation.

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
| **Public files on Amazon** | One-minute links with the range signed into each, one set per checker per day, plain bucket addresses only, no redirects, Amazon's date. "Could not reach Amazon" is no verdict |
| **Public files at other S3 companies** | A copy only the uploader can make (RSA). Slow: about 3 h of one core per GB for ten copies on this PC, not measured in a browser. Without it the copy is a spare and earns nothing |
| **Public files on a disk** | 100 chained questions, 2.5 s for the hash alone, proofs after. Honest devices make every read **wait 0.2 s** unless a checker of the day asks (values from *Measured*, below) |

**The wait.** Each question depends on the last answer, so a borrower waits 100 times, however many holders or accounts it
spreads over. It must then keep about 94 % itself, even with a copy next door (0 % without the wait). A reader waits
once per request and can ask for several pieces at once. What is left: a partner with changed software that really holds the
same file. The random draw makes that rare for ten copies, less so for a popular file with hundreds.

**Serving readers.** The checker also reads through someone else, who was not drawn, so that the holder cannot tell a check
from a reader. Refusing is a failed check. Not worked out: how the helper is chosen and what it costs.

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
- So the phone model above (0.94 s) was three to nine times too slow, except for small blocks in IndexedDB. No real phone or
  memory card was measured.

**Limit and wait.** An honest device needs at most about 1.2 s plus its line, so a limit of **2.5 s** leaves room for a bad
mobile connection. With a wait of **0.2 s** a borrower must then keep 94–96 % itself (`answer-delay.mjs`, DERIVED); 85–91 %
with 0.1 s. Price for readers (DERIVED from the fetch plan): a small file takes about three requests in a row, so 0.6 s more
unless the manifest and the first piece are asked for together.

**Copies only the uploader can make**, in a browser (`lock-browser.mjs`):

| | Private (AES) | Public (RSA-2048), one thread | 8 threads |
|---|---|---|---|
| Chrome | 760 MB/s | make 0.16, open 7.9 MB/s | make 0.77 MB/s |
| Firefox | 765 MB/s | make 0.06, open 2.5 MB/s | – |

Ten copies of a 3 MB photo: 39 s on 8 threads, 3 min on one. Of a 1 GB video: 3.6 h, 17 h. One pass only; the published
schemes need more. Fit for photos, not for video.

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

**Still not measured:** a real phone, a memory card, a real S3 account, a partner that helps a cheater, and how a check is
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

## Open

- Popular files: holders near each other can borrow (*What the attack broke*).
- Whether the time limit can be tighter for devices that proved fast, so a fast cheater gets less slack.
- Days without enough checkers: more candidates would help honest holders and colluders alike.
- What keeps a holder serving readers: checks that look like ordinary reads.
- A burst touches few pieces, so finding rot needs a slow scan by the device too.
- Real timings on a phone and an SD card.
