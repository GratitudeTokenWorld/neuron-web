# Pay for holding, proven by random checks

> **Status, 2026-12-27: a draft for Lucian. Nothing here is decided or built,
> and nobody has attacked it yet.** He asked to go back from paying per read to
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

## Open

- Who pays for a popular file's extra copies. Newly created UNIT rewards faked
  popularity; readers' devices passing the file on, unpaid (D32 (b)), does not.
- Whether holding someone's free gigabyte pays.
- Who checks while the owner is away, and how a result becomes a payment
  without trusting one checker.
- What keeps a holder serving readers: checks that look like ordinary reads.
- Real timings on a phone, an SD card and a spinning disk.
