# Pay for holding, proven by random checks

> **Status, 2026-12-27: a draft. The direction is decided (DECISIONS
> 2026-12-27); the open parts are not. Nothing is built, and nobody has attacked
> it yet.** He asked to go back from paying per read to
> proof of storage: random daily checks between devices, timed so that a holder
> cannot fetch the bytes first. Earlier evidence:
> [D22](../2026-12-21/D22-paying-for-holding.md). The tax above 2M UNIT is about
> owning UNIT and is not part of this.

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
3. A deadline of about 2.5 s.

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
primary CID. For a file with a manifest that is the manifest; `additionalCids`,
the data blocks, are never checked. A holder can drop them and keep its lease.
Worth fixing whatever is decided here.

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
person per 30 days, whatever its size, needs over 500 people per 1 GB file before
the first extra copy, and must really hold the copies. This needs readers counted
as humans, which the code does not do (§13 S4), and signed read notes, kept as a
count of demand and no longer as money.

Rejected: sharing the 10 UNIT among all copies (a popular file would pay each
holder less) and billing the owner (strangers could run up the bill).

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

**Slow lock (proposed, not attacked).** The node itself transforms its copy with
its own ID, in a way that is slow to make and quick to undo (a chained modular
square root), and signs the fingerprint of the result at intake. A checker undoes
the asked pieces and compares them with the owner's fingerprint of the original
and with the signed one. A borrower must redo a whole 1 MB part per question.

- MEASURED (`slow-lock.py`, Python's C arithmetic, one core): 4.3 s to lock 1 MB,
  14 ms to undo it. 50 questions cost a borrower about 215 core-seconds; the
  honest node answers in a quarter of a second.
- 100 GB takes about 15 h on 8 cores, once (DERIVED).
- Optimised code may be many times faster for both sides (not measured), which
  would need larger parts.
- Unlike a copy locked by the owner it needs no extra uploads and works for
  public and small files. Without the signed fingerprint it is worthless: a
  borrower would invent the previous link and redo one piece only.
- It differs from the sealing rejected in CUSTODY-PROOFS (A5) in needing no
  memory, and only nodes that fail the timed check need it.

An S3-compatible server on the operator's own disk (Garage, SeaweedFS, RustFS)
adds nothing: the node already uses that disk directly. Floci is a local AWS
emulator for tests; it can check our client against a second implementation.

## Space for space

Holders of files that were paid for with space would receive no UNIT if the two
were kept apart. One account does both: everyone earns 1 per GB held and pays 10
per GB stored, and only the difference moves. 10 GB held then pays for 1 GB
stored by itself. It counts **filled** space, because an empty offer brings in
nothing and cannot be proven; the signup grant bridges the gap.

## Who checks (proposed, not attacked)

Each day three devices are drawn for each holder from a public random number, so
nobody picks their checker. Each asks one burst and signs the result; two of
three decide the day. The holder is paid once per 30 days for the share of days
passed, with the signed results behind one record. A successful read is a further
sign that the file is there. A checker without the bytes needs the pieces and
their proofs, about 150 KB a burst (DERIVED, 1 KB pieces).

## Open

- An attack on all of the above by someone who did not design it.
- Whether checkers can be bought or taken offline, and what a day without
  enough checkers counts as.
- What keeps a holder serving readers: checks that look like ordinary reads.
- A burst touches few pieces, so finding rot needs a slow scan by the device too.
- Real timings on a phone and an SD card, and optimised slow-lock speed.
