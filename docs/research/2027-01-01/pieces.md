# Pieces in place of ten whole copies: a design

> **Status 2027-01-01, evening:** wanted (DECISIONS), without a month of measuring first. Built: the code itself (`engine/content/slices.ts`; a piece of this text is a *slice* there) and a simulation of a whole
> network (§9), which replaces points 3 and 4 of the recommendation and all of §6 as the condition. It works out D36 (5) ([more-space.md](more-space.md)). Numbers: [`erasure_bench.mts`](erasure_bench.mts) (about half a minute).
> MEASURED = run on this laptop or in an earlier test here. DERIVED = calculated. ASSUMED = not known. How much of the time real devices are there is ASSUMED everywhere.

## Recommendation

1. **Any 10 of 50 pieces, and lost ones are made again when 40 are left.** Space: 4 to 5 times the file, not 10. So the same disks hold **2 to 2.5 times as much**.
   Not 10 of 40: with repair at 30 left it is worse than ten copies unless devices are there more than 67 % of the time, and worse still if many go at once.
2. **Whole copies stay** for files under 1 MB, and for every file while fewer than 60 people offer space.
3. **Build nothing yet.** Record first, for 30 days and at least 60 people's devices, in which half hours each was there (§6). It is a small change at the relays and needs no reset.
4. **Change over only if that record says so:** replayed on it, 40 pieces must be unreadable no more often than nine copies. Roughly: devices there 75 % of the time, and not all away at the same hours.
5. **Checking works as well as today**, with one new part: the hourly question needs another check word (§4, tried out, it works). Nobody can prove free space, as before.
6. **The chain does not grow:** no new block, no new transaction, no new field. The price rule changes, so it needs a reset.
7. No new dependency: our own code is fast enough (64 MB cut into 50 pieces in 2.6 s, MEASURED on this laptop).

## Questions only Lucian can decide

| | Question | Recommended |
|---|---|---|
| 1 | 10 of 50 in place of the 10 of 40 you agreed to? It gives 2 to 2.5 times the space, not always 2.5 | **Yes.** 10 of 40 is safe only with devices that are nearly always on |
| 2 | What does a storer pay? | **1 UNIT for each GB really kept on others' disks, for 30 days, as now.** A GB in 50 pieces then costs 5 UNIT; in ten copies 10, as today. A holder earns the same for each GB it keeps |
| 3 | What is the free gigabyte then? | **10 GB kept on others' disks:** 1 GB of files in copies (as today), 2 GB in pieces. It fits "who gives 12.5 GB" |
| 4 | May phones that are seldom on keep pieces? | **Yes, but beyond the 50, and such a piece does not count for safety.** They also keep small files, as now. Nobody is shut out. Whether these extra pieces are paid: not before it is measured |

---

## 1. Which numbers

**Not readable at a given moment**, if each holder comes and goes on its own (DERIVED):

| Scheme | Space | There 30 % | 50 % | 70 % | 90 % | People needed |
|---|---|---|---|---|---|---|
| **10 copies (today)** | 10 | 2.8 % | 0.1 % | 0.0006 % | ~0 | 1 and up |
| 4 copies | 4 | 24 % | 6 % | 0.8 % | 0.01 % | 1 and up |
| 5 of 20 | 4 | 24 % | 0.6 % | 0.0006 % | ~0 | 20 |
| 8 of 32 | 4 | 21 % | 0.1 % | ~0 | ~0 | 32 |
| 10 of 40 | 4 | 20 % | 0.03 % | ~0 | ~0 | 40 |
| 16 of 48 | 3 | 64 % | 0.7 % | ~0 | ~0 | 48 |
| **10 of 50** | 5 | 4 % | 0.0003 % | ~0 | ~0 | 50 |
| 1 copy + 10 of 30 | 4 | 41 % | 1.1 % | 0.0002 % | ~0 | 31 |
| 2 copies + 10 of 30 | 5 | 29 % | 0.5 % | ~0 | ~0 | 32 |

**When many go at once** (DERIVED). "Together": all holders rise and fall together, as with night and day; correlation 0.1 means that with 70 % on average, the share there is mostly between 55 and 85 %.

| Scheme | A country with 20 % of them gone: 50 % / 70 % | 40 % gone: 50 % / 70 % | Together: 50 % / 70 % / 90 % |
|---|---|---|---|
| 10 copies | 0.4 % / 0.007 % | 1.6 % / 0.07 % | 1.3 % / 0.09 % / 0.002 % |
| 5 of 20 | 3.8 % / 0.03 % | 19 % / 0.95 % | 7.9 % / 0.7 % / 0.01 % |
| 8 of 32 | 1.4 % / 0.0007 % | 18 % / 0.3 % | 7.3 % / 0.5 % / 0.006 % |
| 10 of 40 | 1.0 % / 0.0001 % | 15 % / 0.1 % | 7.0 % / 0.4 % / 0.005 % |
| 16 of 48 | 13 % / 0.009 % | 64 % / 2.9 % | 16 % / 1.6 % / 0.03 % |
| **10 of 50** | 0.03 % / ~0 | 2.1 % / 0.0007 % | 3.3 % / 0.13 % / 0.0009 % |
| 1 copy + 10 of 30 | 7.7 % / 0.03 % | 30 % / 1.8 % | 12 % / 1.2 % / 0.02 % |
| 2 copies + 10 of 30 | 3.8 % / 0.009 % | 30 % / 1.8 % | 8.5 % / 0.8 % / 0.01 % |

What follows:

- **Going away together hurts pieces more than copies.** One copy left is enough; of pieces ten must be left. The table in more-space.md assumed independent holders, so "better from about half of the time" was too kind.
- **From which presence on pieces are better than copies** (DERIVED). The fair comparison is the worst moment, just before repair:

  | Correlation | 30 of 40 left, against 9 copies | **40 of 50 left, against 9 copies** |
  |---|---|---|
  | 0 | 67 % | **43 %** |
  | 0.02 | 82 % | **54 %** |
  | 0.05 | not below 95 % | **70 %** |
  | 0.1 | not below 95 % | not below 95 % |

- **A whole copy beside the pieces is not worth it.** It takes the space of ten pieces and is there only when one device is. Readers keep popular files anyway and pass them on; that stays.
- Others: [Storj](https://docs.storj.io/dcs/concepts/file-redundancy) uses 29 of 80 on servers, and [repairs](https://docs.storj.io/dcs/concepts/file-repair) before too few are left; [Sia](https://sia.tech/blog/reed-solomon-rust) 10 of 30;
  [Tahoe-LAFS](https://github.com/tahoe-lafs/tahoe-lafs/blob/tahoe-lafs-1.13.0/docs/architecture.rst) 3 of 10. All expect machines that are nearly always on. [Rodrigues and Liskov](https://pmg.csail.mit.edu/pubs/IPTPS05-abstract.html) found that for some networks the gain is too small for the trouble.

### Repair traffic

To make one piece, a device must read ten. So one waits until ten are missing, and one device makes them all (DERIVED):

| | Read and sent for each byte lost | Lost a day, for 1 GB of files, if 1 % of the devices leave for good | Traffic |
|---|---|---|---|
| Ten copies | 1 | 100 MB | 100 MB |
| Pieces, each made at once | 11 | 45 MB | 495 MB |
| **Pieces, ten together** | **2** | 45 MB | **90 MB** |

So waiting makes it as cheap as copies. It also saves work: many of those silent for a day come back, and count again.

### Reading

Ten holders must answer. A reader that knows nothing must ask 21 at once for ten answers 99 times of 100 when holders are there 70 % of the time; 14 when it asks those heard from in the last half hour (90 %, ASSUMED).

| | Ten copies | Pieces |
|---|---|---|
| Connections for a file | 1, at most 8 asked at once (`MAX_PARALLEL_FETCH`) | 10 used, 14 asked |
| Time to open one | 1.4 to 1.7 s in the middle; given up at 4 s (MEASURED 2026-12-26, one PC and a Linux server) | the same, all at once, but the **tenth** answer counts: nearer to 4 s (not measured) |
| Speed, 50 ms away | about 2 MB/s for each (MEASURED) | up to ten times that, if the reader's line can do it (DERIVED) |
| A large file or film | one connection | the same ten stay open for the whole file |
| Load on relays | 1 to 8 introductions | 14 |

For a phone: a small photo would start slower, a film faster. **Ten to fourteen open connections on a real phone were never measured** (memory, battery, mobile networks). So files under 1 MB stay whole. That limit is ASSUMED; they should take little space.

### Small networks

| People offering space | What happens |
|---|---|
| 1 | The storer's device keeps the file; there is nobody else |
| 5 | Whole copies at the 4 others, as now |
| 10 | 9 whole copies, as now |
| 20 | 10 whole copies, as now |
| 60, for 7 days in a row | New files go out in pieces, one a person. Old files change over slowly, those of 10 MB and more first |
| Falls below 50 | Two pieces a person, down to 25 people. New files go out whole again |

Two or more pieces a person from the start would also work, but worse: with 10 people four pieces each, any 3 of 10 people are needed, 0.16 % unreadable at 70 %, against 0.0006 % for copies. Small networks are not short of space, so there is no reason.

**Changing a file over:** the 40 holders without it get their pieces first. Once those are checked, each of the ten cuts its own copy down to its piece. Traffic: about 4 times the file, once. It needs up to 14 times the file's space for a short while, so it must begin before the network is full.

## 2. How a file is cut

- A file is cut in parts of 8 MB, as today; private ones are encrypted first. **Each part is cut in ten and gets 40 more pieces**, 839 KB each. That is below 1 MB, so it can be pushed to a phone behind a strict router (`MAX_PUSH_BYTES`).
- The first ten pieces are the part itself. If their holders are there, nothing has to be calculated, and jumping in a film works.
- A holder has one number, 1 to 70, and keeps the piece of that number of every part. 50 are in use; **20 numbers are spare** for holders that take over. A new number each time, for the old holder may come back.
- The manifest (the file's own list) names each part, as now, and its 70 pieces: 4.5 KB for 8 MB in place of 64 bytes, 0.05 % of the file. Every holder keeps it whole. **It carries the file's address, so it is the owner's word for every piece.**
- **Gaps are filled, as you said.** A film of 4 GB needs today ten people with 4 GB free each; in pieces, 50 people with 400 MB each.

## 3. What changes in the code

| Today | Where it is read | Becomes |
|---|---|---|
| `REDUNDANCY_TARGET` 10 | `custody.ts` (`planRepair`, `replicaTarget`), `storage-manager.ts`, `receipts.ts`, `spot-checks.ts`, `holder-list-publisher.ts` | A plan for each file: copies, or k 10, aim 50, repair at 40. Counts **different numbers at different people** |
| `MIN_REPLICAS` 2: the page may be closed | `custody.ts`, `storage-manager.ts` | 20 pieces proven |
| `RELEASE_AT` 5: the storer's own copy may go | `mayReleasePublisherCopy`, `handoff.ts` | **26 pieces** proven: 0.3 % lost, against 0.7 % for 5 copies, if a tenth are an attacker's and 30 % of the others leave (DERIVED) |
| `MAX_REPLICA_TARGET` 30 | `holder-list.ts`, `confirmed-holders.ts`, `gossip-observations.ts`, `nominations.ts`, `receipts.ts` | 70 names. A popular file gets whole copies as unpaid spares, as now |
| `STAND_INS` 20 | `holder-list-publisher.ts`, `watch.ts`, `stand-in.ts` | 20, each with its spare number |
| `PAID_COPIES` 10 | `escrow.ts` (`splitDay`), `day-pay.ts`, `relay/day-pay.ts`, `owner-lines.ts` (`planLines`) | Gone: see below |
| `COPIES_CHARGED` 10 | `storage-price.ts`, `storage-charge.ts` | Gone |
| "Ten people must have room for the whole file", "a tenth of what you keep" | `upload-room.ts` | 50 people with room for a piece; what you keep for others against what they keep for you |
| A holder fetches every block of the file | `cache-intake.ts`, `payloads.ts`, `claims.ts` | The manifest and the pieces of its number |
| One source gives a whole block | `peer-fetch.ts`, `smoke-store.ts` | Ten sources, then put together; checked against the part's own hash |
| All holders must give the same answer | `shelf-checks.ts`, `watch.ts`, `stand-in.ts` | §4 |
| One file, one set of blocks | `pieces.ts` (`fileBlocks`), `line-names.ts`, `line-book.ts` | One set for each number. **The form of a line stays** |

**Pay and the chain.** One number on the chain changes its meaning: `storedBytes` counts what others keep, not the size of the files. Price 1 UNIT a GB of that, free 10 GB of that. The lines may then say no more than this number, and the factor ten disappears from every rule.
Each piece there is earns its own share from the first day, whatever becomes of the others, as decided. When a file changes over, the number on the chain is too high for a while: what no holder earns goes back at the close, so **no block is written for it**. The next ordinary `storage-commit` corrects it.
Note: from the first piece on the storer pays, but only from the tenth on can the file be read from the network. Until 26 are proven the storer's device keeps the file.

**Who makes lost pieces again**

- *Owner there:* its device reads ten pieces, makes the missing ones, gives them out.
- *Owner away:* the holders call a stand-in from the signed list, as today. New: **the first one makes all missing pieces and passes them on** to the next stand-ins; else each would read the whole file for one piece.
- *Private files:* pieces are cut from the encrypted file, so anybody can make one and nobody can read it. No key is needed.
- Nobody must be trusted: a piece that does not have the hash in the manifest is not taken.

## 4. Checking, piece by piece

| Check | With pieces |
|---|---|
| **The daily timed walk, which pays** (`shelf-root.ts`, `day-check.ts`) | **Unchanged.** It reads 1 KB at a hundred places that nobody can know before, with proofs up to what the holder signed. A piece is a block like any other. A relay needs no file: it makes the shelf's root from the owners' lines |
| Reading whole blocks (`spot-checks.ts`) | Unchanged: the piece must have its hash |
| A read by a person | Every piece is checked when it comes; a wrong one is known at once, and whose it is |
| **The hourly question for every file** (`shelf-checks.ts`) | **Breaks.** Today holders of one file give the same 8 bytes, so the owner compares them and needs no copy. Two pieces are never the same |

**The fix.** The 8 bytes become a sum that fits the way pieces are made: from the answers of any ten holders follows what each of the others must say. One wrong answer among 40 was found in the test (MEASURED: 0.15 ms an answer, 8 bytes as now).
With eleven answers one sees that something is wrong; with more, whose it is. As today nobody loses a place on that alone: the piece is fetched and hashed. With fewer than eleven, pieces are fetched.

**It was attacked on its own before anything used it (2027-01-01), and two things in it were wrong:**

- *A few liars made honest holders look wrong:* 2 of 12 every time, 15 of 40 now and then. They pick another answer that fits nine honest ones too. Now (answers + 10) / 2 must agree, which two different solutions never both
  reach: up to 15 liars of 40, or 20 of 50, can do nothing. A piece the asker has proven holds the answer fast, and ten of those decide against any number. And if a piece of one called wrong turns out right, the whole word is void.
- *A holder with nothing answered rightly:* it put the owner's question to ten others, as one of those who watch the file, and added up its answer from 80 bytes. Now who asks is in the word, so an answer given to one is of no use to
  another. The question for whole copies had the same hole with a single other holder, and is mended too. Reading the real bytes from ten others, or ten friends, remain: only the timed walk answers that.
- Finding the liars costs milliseconds in place of half a second. The way pieces are made and put together was checked with 42,000 choices of ten: no fault.

**To keep the traffic where it is:** five times as many holders a file means each file is asked about every 5 hours, all its holders in the same round. While the owner is away the holders take turns, one an hour, or 50 would each ask 49.

**Who is blamed.** The manifest names every piece, and the holder agreed to those names when it took the line. A wrong byte in the walk is a failed day, as now. If a stand-in puts a part together rightly and a piece still has another hash than the manifest says, the **owner** made it wrong: the piece is not made, and no holder is blamed.

### Size of lines and shelves

A line is for an owner and a holder, **not for a file**. So 50 pieces do not make 50 lines a file, but an owner meets more different holders (DERIVED):

| Devices | Files of an owner | Holders with 10 copies | With 40 pieces |
|---|---|---|---|
| 1,000 | 30 | 260 | 706 |
| 1,000 | 300 | 951 | 1,000 |
| 10,000 | 1,000 | 6,323 | 9,818 |

The limits are 2,000 holders an owner, 4,000 lines a person and 600 lines on a shelf. **The last row breaks them already with copies.** The cure is for both: **an owner keeps to a circle of about 100 holders**, more only above 100 GB kept, and every file goes to 50 of them.

| MEASURED with the app's own encoders | Bytes |
|---|---|
| A line in an owner's message | 177 |
| An owner's message for 10 / 50 / 100 holders | 2 KB / 9 KB / 18 KB, only when something changed |
| A line on a holder's daily shelf | 96 |
| A holder in a relay's daily statement | 232, unchanged |
| A file's signed holder list, 10 + 20 names / 50 + 20 names | 2.5 KB / 5.2 KB (limit today 2.7 KB) |

With a circle of 100, and one person in four offering space, a holder has 400 lines: 38 KB a day to each relay (DERIVED). `MAX_LINES` (200 a message) and 4,000 a person are enough; 600 on a shelf is not when fewer than one in six offer, and should be 2,000.
A circle also means fewer connections for who opens many files of one person. Its price: a bad circle is bad for all files of that owner, so it must be spread over the world and change slowly, and it must be tried against "whose turn is it" (`pickSpread`).

## 5. Attacks

| Attack | With ten copies | With 10 of 50 pieces | Left open? |
|---|---|---|---|
| **One person holds several pieces** | One copy a person, by proven person | The same rule: one number a person (two below 50 people) | No |
| **A group keeps less than it is paid for.** From ten pieces all others can be made | Two friends with a copy each keep one. A group with 10 % of all holders saves 35 % of its disk | It gains only from the 11th piece of a file on. At 10 %: **0.3 %**. At 20 %: 11 % (copies 55 %). At 30 %: 34 % (68 %) | Much smaller, not gone |
| **Borrowing in the timed check** | The walk has 2.5 s for 100 steps. At 50 ms away, one who lacks up to about **45 %** of its shelf can borrow every missing step in time (DERIVED) | The same limit, but each step needs **ten** others at once, and waits for the slowest | **Yes, as today.** Pieces make it harder. Cure for both: a shorter limit once real times are measured, and a wait on small reads by strangers |
| **Wrong pieces from the owner** | Does not exist | The manifest may list pieces that do not fit together. Readers see it, for the part has its own hash; some can read the file and others not. Only the owner's own file is hurt, and it still pays | Yes, harmless. No holder may be blamed for it |
| **Holding back:** passes checks, serves no reader | All 10 must do it | 41 of 50. But those who hold back count as away: a third of them makes 70 % presence 47 % | Yes: count presence by successful reads, not by signs of life |
| **Deleting a file** | All 10 must obey | Gone once 41 of 50 have deleted | Better than today |
| **False calls to stand-ins** | One needless copy | One needless reading of the file | Yes, limited: one call a file and hour, and it looks for itself first |
| **Hiding in the sum of the hourly question** | – | Ten friends know what all others must say. They then know it from real pieces; the walk decides about pay | Attacked and mended, §4 |

"Stored" means, as today, "can show the bytes in time", not "has them on its own disk". Nothing that runs on a phone can prove more (CUSTODY-PROOFS, attack 1).

## 6. What to measure first

**What the relays have today** (`relay/attendance.ts`, read from code, not from a running relay):

| There | Missing |
|---|---|
| For each storing device and day: **in how many** of 48 half hours it was heard | **Which** half hours. Without them nobody can say who is away at the same time, and that decides everything (§1) |
| Today and yesterday | Anything older: it is deleted |
| A time zone in the sign of life | It is not kept with the counts |
| A field `deviceClass` (phone, laptop, server) in the registration | **No part of the app fills it in** |
| "I am there" | Whether anybody can connect to it |
| The signed list of who was there 16 hours | It goes to other relays only; those with fewer hours are on no list |

**To build** (relays and app, no reset, nothing on the chain):

1. 48 bits a device and day in place of a count: 6 bytes. Kept 35 days: 210 bytes a device. Only on the relays; out goes only the sum.
2. The kind of device, stated by the app in its sign of life. Optional and unproven; for this measurement only.
3. Once a day one line in the relay's log: hours a day by kind of device; the share there in each half hour; and **the replay: 10,000 times draw 9 people's devices and 40 people's devices, and count the half hours with none of the 9, and with fewer than 10 of the 40.** That answers the question directly, with night, day and failures in it.
4. Readers and daily checkers note how many connections open, and after how long, by kind of device. And once by hand: 14 connections on a cheap phone.
5. The sizes of stored files: how much of the space is in files over 1 MB. If it is less than half, pieces are not worth it.

**Change over when all of this holds for 30 days:** 60 people or more with room; in the replay 40 pieces fail no more often than 9 copies, and no more than once in 10,000 half hours; nine of ten reads find ten holders within 4 s.
If only servers and always-on computers pass, pieces can go to those alone, and the others keep what they keep now.

## 7. Speed

Reed-Solomon in plain TypeScript, 64 MB in parts of 8 MB, one thread, this laptop, Node (MEASURED; two runs differed by up to a third):

| | Simple loop | Four rows at once | Reading, all ten data pieces missing | Three missing |
|---|---|---|---|---|
| 10 of 40 | 15–23 MB/s | 38 MB/s, **1.7 s** | 119 MB/s | 400 MB/s |
| 16 of 48 | 12 MB/s | 37 MB/s, **1.7 s** | 67 MB/s | 237 MB/s |
| **10 of 50** | – | 24 MB/s, **2.6 s** | 114 MB/s | 325 MB/s |

- **Hashing the pieces costs more than making them:** the hashes over 1 KB take 3 to 5 s for the 40 pieces of 64 MB, with the code the app has; about 6 to 9 s for 70 numbers (DERIVED).
- All of it is about 10 s for 64 MB on this laptop, perhaps 30 to 50 s on a cheap phone (ASSUMED 3 to 5 times slower), beside the page in a worker. Sending 320 MB at 10 Mbit/s takes more than 4 minutes, so the line is the limit. **That is the real cost for a phone: it sends 5 times the file itself**, for no holder has a whole one to pass on.
- A browser was not measured; it runs the same kind of engine.
- So no dependency is needed. If it must be faster: [`@subspace/reed-solomon-erasure.wasm`](https://npmjs.com/package/@subspace/reed-solomon-erasure.wasm) (MIT, WebAssembly, runs in browsers), or the plain JavaScript [`reed-solomon`](https://socket.dev/npm/package/reed-solomon/overview/1.1.2) (MIT). Neither was installed or tried. About 60 lines of our own are easier to check.

## 8. Order of building, once the measurement says yes

1. The code itself and the new check word in `src/engine/content/`, with an attack on the word. 2. A simulation of the whole network, with people coming, going and sleeping as recorded, for repair, the circle and the change-over (SCREENING §41: each part can look fine and the whole fail).
3. Manifest, holders with numbers, reading from ten. 4. Checks, watch, stand-ins. 5. Price and free space: **the reset**. 6. New files first; old ones change over later.

The circle of holders (§4) and the 48 bits (§6) are worth building before all this, for they help with copies too.

## 9. A whole network in a simulation (2027-01-01, evening)

`engine/sim/slices-network.ts`: people of four kinds (servers, computers left on, computers used in the evening, phones), files given out and made again by the app's own numbers, 10 % of the people replaced
each month, a fifth of them cut off for 30 hours. DERIVED; how much people are on is ASSUMED.

| 400 people, 28 to 80 % on in the middle | ten copies | 10 of 50 |
|---|---|---|
| Room taken, for each byte of a file | 11 to 16 | 5.1 to 5.4 |
| Half hours in which a file could not be read, also while a fifth was cut off | none | none |
| Files lost | none | none |
| Sent a day for repair, for each byte | 0.10 to 0.29 | 0.06 to 0.07 |

- **Copies take more than ten times the room** where many are on only in the evening: who is silent for twelve hours is replaced, and comes back with what they kept.
- **Both are safer than §1 says.** That table asks how ten or fifty people drawn once would do. In a network that replaces who is silent, files end up at those who are on, within days.
- **Pieces need steady people, not many people.** Given only to people who were on for 60 % of the last week, they need some **80** of those. With 40, files are made again all day and the repair takes up to 24 times the file's size a day;
  given to anybody in a network of 60, half the files could not be read during the cut.

So nothing need be measured for a month. The condition is a number the relays can count every day from the signs of life they keep anyway: **how many people were on for 60 % of the last week.** From 80 on new files go out in pieces,
below that as whole copies, and the network finds its way by itself in both directions. And repair must not read a file again when nobody can take what it would make.

## 10. How it goes into the app (2027-01-01, night)

Nothing changes for anybody until the relays count 80 steady people, and then only for new files. So each step below can be built, tested and attacked by itself.

**The idea that keeps it small.** What a holder keeps of a file is today a list of blocks under the file's address, and the owner names them in its request. In slices only that list differs from holder to holder:

| Block | Who has it |
|---|---|
| The manifest, as today (private: encrypted) | every holder |
| **The slice list**, new: for each part its size and the names of its 70 slices, each with the root over its pieces. Names of encrypted bytes, so it is open also for a private file | every holder |
| Slice *n* of each part | the holder with number *n* |

So requests, lines, shelves, the daily walk, the pay and eviction need no word about slices. The number matters in four places only: counting (different numbers at different people), the hourly word, who has what for a reader,
and who makes lost ones.

**The manifest does not name the slice list** (changed the same night; §5 had it there). A file's address is the hash of its manifest, so an old file could go over to slices, or back, only under a new address, and every link to it
would break; and a film would have to be cut for minutes before anybody could be told of it. The list follows from the stored parts alone, so the owner adds nothing by it that a reader could not check: it goes by its own name in the
owner's signed request to each holder and in its signed list of holders, where a reader needs the numbers anyway. A wrong list hurts the owner's own file only: a part put together is held against the name in the manifest.

**How a holder gets its slice.** It asks for the block by its name, as today, and adds where it is from: `/block/<name>?of=<slice list>.<part>.<number>`. Who has the block answers as always; the storer, who has the part, makes it then.

**Built first** (the same night; in use since generation 14): 1; 2, with a list for every 256 parts (2 GB), for the names of a large file would fill a phone's memory; the storer's side of 3 (`smoke/slice-maker.ts`, `slice-source.ts`): naming takes 3.2 s
of a laptop for 8 MB (MEASURED, in Node) and goes on after a restart, making four slices 0.14 s; 4, reading: a part is put together from ten holders, others are asked when some are slow or silent, and a whole copy is the way back (`smoke/slice-reads.ts`; 98 ms to put 8 MB together, MEASURED, in Node); of 5 the formats: the request to a holder carries its
number (`cache-v3`), the signed list of holders everybody's (`holders-v3`), and a holder fetches its slices by it; and the owner's side of 5 (`storage/slice-files.ts`, `engine/content/slice-plan.ts`): it names the slices, gives
fifty people a number each, asks a new holder for one of its own slices before it counts, makes up for lost ones once ten are gone, and gives each holder a pay line over its own blocks; and the owner's half of 6 (`storage/slice-checks.ts`): in the hourly question everybody is asked for the same range of its own slice of one drawn part. The answers must fit each other as slices of one part do, so the owner needs no whole copy to judge them. The data check fetches from each holder a slice of its own; and the rest of 6, and 7:

- **With the owner away** each holder asks the others in one round of five about its own slice of the same part (`storage/watch.ts`). It knows its own is right, and the others must fit it. Where too many lie to tell who, it counts
  as many as could be right at most. With forty or fewer left the next stand-in of the list is called. It asks for itself, about the part the caller names, and makes its own slice from ten others.
- **The owner lets its whole copy go** (`storage-manager.ts` → `letPartsGo`) once it was given out to fifty and 41 people have shown their slices in one hourly question, and keeps the root and the lists. For a new holder it puts a part together
  again, keeps it until the holder has shown its slice, and lets it go. It does so for a number it has just given to somebody, and for no other, or anybody could have it fetch its files all day.

**9, changing over** (`storage/change-over.ts`): an old file goes over when 80 people are steady, one file at a time, and back to whole copies when thirty slices or fewer are left and nobody can take more. The owner fetches what it has let go. The old list
stands until fifty have a slice, or ten a whole copy: readers go by it, the old holders look after the file if the owner leaves half-way, and none of them is given a slice before that. Then the new list goes to them too, and what they have becomes a spare.
If fifty do not take one within a day, the file stays as it was for a week. Going back waits for no week and for no other file, the one with the fewest slices left first; and when nobody is left to ask, two whole copies or more count after a day.

**Attacked on 2027-01-02** by somebody who had not written it, with whole devices. Three ways to lose a file were found, and are closed (each has a test in `slices-devices.test.ts`, `change-over.test.ts` or `delete-replace.test.ts`):

- On the way back, holders of a slice were counted as whole copies, for everybody has the root, and the owner let the only whole copy go. Now a holder of a whole file shows a few bytes at a random place of a random part too, before it counts and before the owner lets go.
- A damaged part of the owner's own was cut into slices that all fit each other. Now only a part that bears its name is cut; a damaged one is fetched from a whole holder first.
- "Drop my copy" took the slice lists too, and lost slices were never made again. Now the root and the lists stay, and a lost list is fetched from the holders.

And: one file that could not finish going back stopped all others; a failed try cost a week; the old holders lost their pay lines during a change; the same bytes stored again could be deleted for the older file; two files of the same bytes kept them for each other for ever; a change to slices hid another owner's parts of the same file; an older request, sent again by anybody, had a holder fetch the whole file. All closed. A slice is now made only for whom it was given to and who has not shown it: strangers could hold all eight places.

Tested between 56 whole devices and two relays' own code
(`slices-devices.test.ts`, `relay/day-pay-devices.test.ts`), not in a browser.


**Known costs and limits** (the defects found while the switch was off are fixed):

- Each stand-in reads a whole file for a tenth of it. That is what making a lost copy costs too, and only while an owner is away. One that made ten slices and passed nine on would cost the network a fifth (DERIVED): worth building when it shows.
- A holder asks 200 devices in an hour. With many files at many people it comes to each file about every ten days (DERIVED, 10 GB of files of 100 MB). Who says "not here" counts at once; a file with somebody silent is asked about again in the next rounds, half of a round at most, and once more when the silence counts, after three days at the longest (`watch.ts` → `lookAgain`).
- Going back to copies when the network is full: the relays then take no more lines than what was paid for when it filled up, which is the room of five copies. So half of the ten have no line and go first when room is needed. Nothing is lost by that alone, for five copies are made good again, but the file rests on fewer than ten.
- Who stays within the free 10 GB with nearly 2 GB of files in slices is over it when they go back to copies. The file is finished (`isChanging`), and then only the oldest gigabyte is looked after unless the balance pays.

**The slice list is open** because a stand-in must make slices of a private file while its owner is away, and cannot read the manifest. It says how large the file is and nothing else, which the holders know anyway.

**Over real connections** (MEASURED 2027-01-02, `network/storage/slices-rtc.test.ts`: 68 devices in one process on a laptop, joined by real WebRTC, a file of two 8 MB parts). Fifty have their slices after about 30 seconds. With the storer's own copy gone and ten holders hung up, lost slices are made again. With the storer gone too, a stranger reads the 16 MB in under a second. One process on one computer says nothing of slow lines or of browsers.

It showed two faults, both mended: a storer that could not keep the part it had brought back (a full disk) made no slices from it, and holders who found the storer busy waited for its next round, minutes later.

**The storer keeps no slices.** Fifty slices of a film would take five times its room. Its device works them out once for their names and again, a part at a time, when a holder fetches one.

| Step | What | Needs a reset |
|---|---|---|
| 1 | The relays count steady people and say, under their signature, how many there are and whether the devices asked about are among them | no |
| 2 | The slice list: its form, its limits, the blocks of a number (`network/smoke/slice-list.ts`) | no |
| 3 | Cutting a file in a worker; slices made when they are fetched | no |
| 4 | Reading from ten, with more asked than needed | no |
| 5 | Placing and counting by number; the numbers in the signed list of holders | no |
| 6 | The hourly word, for the owner and for holders watching each other | no |
| 7 | Making lost slices: the owner's device, and the first stand-in for the others | no |
| 8 | The price: bytes really kept in place of ten times the file; the free gigabyte as 10 GB kept. Built on the branch `price-by-kept` | **yes** |
| 9 | Old files change over, and back when there are too few people | no |

Step 8 and the switch went on together, with generation 14 (2027-01-02): without the price a file in slices would be charged as ten copies.

**8, the price** (2027-01-02, branch `price-by-kept`). `storedBytes` on the chain is now what others keep, ten times the file in copies and 5.03 times in slices, at 1 UNIT for a GB and month with ten free. So every rule that said "ten times" says "no more than", and for
copies every amount stays what it was to the milli: all tests of the fee pass with their old amounts once the sizes in them are ten times as large. Each file's record says in which way it is kept, signed by the owner (`slices`, `formAt`); the
bytes follow from its size alone (`network/storage/kept.ts`), so no number of anybody's choice is signed. A commit is written when that makes the sum larger than the chain says, and none when it makes it smaller.

What that costs: after files went over to slices the chain still says ten copies until the next commit, and the storer pays up to an eighth too much (DERIVED, 5 GB). So the smaller sum is stated just before the lock is refilled, a month before it runs out, and at once where it ends the fee. The device that wrote the account's last commit does that, as it states more when files go back; another device waits two weeks and some days of its own, or two would write at the same place and the account be frozen (`storage-commits.ts` → `settle`). Going back to copies, for want of people, states twice as much and so burns three days of the difference.

**What step 1 gives away.** A relay says of a device whether it was on for 60 % of the last week, and no more than that. Who asks for its address learns today whether it is there now.
