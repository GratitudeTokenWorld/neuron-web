# From a passed check to UNIT

> **Status, 2026-12-29: a proposal, second version, attacked too ("sound with changes"); the changes are in the text. Nothing with money in it is built.** The first version was attacked and broken: a cosigned unlock could be written
> into a chain several times (UNIT from nothing, shown with real signatures), and money kept in a table at each referee split the referees for good
> after one half-signed request or one late report. This version keeps no money outside the chains. The terms are those of DECISIONS 2026-12-27 and
> 2026-12-28; who picks the holders, the burn and the draw by person are in [the draft](../2026-12-27/pay-for-holding-by-random-checks.md).

**The idea.** Checkpoints already are the one place where k referees state amounts for an account: bound to its parent, dated in the referees' window, replayed from the
chain, with a counter that only rises (`ubi`, `ubiThrough`). The storer's lock and everybody's pay become fields of that statement. No new block type
for money, no new table of balances, no trust beyond what a checkpoint has today.

A **day** is `floor(checkpoint time / storage day)`, a **period** 30 of them, both from the storage clock's profile. Never a storer's or a holder's own time.

## 1. The lock

The statement gains `locked`: what the storer has in escrow after this checkpoint. Let `L0, B0, D0` be the previous checkpoint's locked amount, stored
bytes and day, `D1` this one's day, `fee(B)` = 1/30 of 10 UNIT per GiB beyond the free one.

- *Days that passed:* the days D0+1 … D1 cost `fee(B0)`: what the last checkpoint said is stored, and nothing later changes it. What L0 no longer pays in full is not covered; the last piece of a
  day drains with it.
- *What is added in between* earns no holder anything until the next checkpoint, but copies must not wait for one: holders keep it for three days of grace, the day of the first commit above B0 included. **The commit
  that states more than its parent burns those three days of the difference from the balance**, and is not valid without it (`raiseFee`): an upload costs a tenth more in its first month. Without it 1,000 GiB could be stored for three
  days, deleted, and stored again. A lock run dry gets no grace: holders then count only the free gigabyte (`keptOn`).
- *Two earlier forms fell on 2026-12-29.* All days at the most bytes stated since: a later commit contradicted a close that had already paid the month, and an upload after a quiet month cost that month too (found while writing `escrow.ts`). The
  grace burned at the next checkpoint: nothing with two checkpoints on one day, or with an empty lock (found by the attack). The simulation now looks for the cheapest storer as well: of 5,000 tried at random none had more kept than it paid for.
- *Then the storer adds or takes back:* `locked` is the rest plus what moves in from the balance, or less what moves out. It may take back anything above
  `30 × fee(B1)`, with B1 the bytes now stored. After a deletion B1 is smaller, so the days not yet begun come back; the day begun is paid.
- It may add at most `balance − pending` of the same statement: credit not shown yet (D16) could otherwise be paid out to friends as good UNIT.
- `balance` and `locked` change by the same amount. Everything is checked from this block, its parent and the previous checkpoint, by every node.

**A checkpoint kept back.** An account could keep a cosigned checkpoint that takes 334 days back until a close has paid them: UNIT from nothing (shown by a
script; a crash at the wrong moment does the same). The second version let the account sign first. As built (2026-12-29) each referee instead writes down what it signs about a
lock before it signs, and a close pays each day the least of the chain's lock and of those not seen yet (`closedOn`; the simulation finds nothing gained in 25 runs, and the UNIT from nothing when
the referees forget). That needs no second round of signing and leaves no half-signed block; the referees tell each other what they remember before a close.

So the stock of a storer that stays away drains by itself, one can lock for a year ahead, and holders read the coverage from the chain. The checkpoint may
reserve more bytes than are stored: what no line covers goes back at the close. So the app reserves a quarter more, locks 90 days, refills at 30, and small uploads need no checkpoint (a smaller chain comes first, 2026-12-29). The charge of D2, taken by each block, goes.

## 2. What is paid for

**Not on the chain (2026-12-29):** the lines change with every copy that moves, and a block for each would be the largest cost of all this. The owner signs `(day, number, linesRoot, linesTotal)` and leaves it with every referee; a referee takes one root per number, and a close counts those all of them have. Valid only if `linesTotal ≤ 10 × reserved`. It is the Merkle sum tree there is (`publish-commitment.ts`: each node hashes **both** sums below it; one that
hashes only their total lets one fee pay any number of lines); one leaf per holder: `(holder account, filesRoot, bytes)`. `filesRoot` is the same kind of tree over `(block name, size)` of all this holder
keeps for this owner, and `bytes` is its sum. A block's name is the hash of the whole block and proves no piece of it, so its leaf also has the root over its pieces of 1 KB; the holder works that out itself before it accepts the line. Because of the total, a holder's pay for a day, `bytes ÷ (10 × storedBytes) × fee`, never depends on another's.

- Space for space (decided 2026-12-27; before the burn, 2026-12-29): the burn is taken at the close, from what a person's devices earned beyond what its own storing paid others in that period (`closeRow`). Ten GB held pay for one.
  Its cost, seen after the answer: a burn on everything earned made self-made files dear, this one does not. A group that has more people than its shelves have strangers can dilute the walk with them for nothing. A line for the owner's own person never pays.
- The owner sends each holder its leaf and branch. A holder's app keeps an owner's files only while its line covers what it keeps (three days of grace). An
  owner that lists a friend with a large number has no room left for its real holders, and loses its copies.
- A stand-in has a line in a second tree of the same commit, in order; it is paid from what the owner's holders did not earn that day.
- Private files: relays see names of encrypted blocks, holder accounts and sizes, not file names. Every holder keeps the same encrypted bytes today
  (a copy that differs per holder, agreed on 2026-12-27, would keep stand-ins from repairing): so private files take the timed check like public ones.

## 3. Who checks

1. *Who is there.* Devices that hold files already send a signed sign of life every half hour (`presence.ts`). Each relay counts, by its own clock, in how many
   half hours of the day it heard each person. After midnight it signs the list of those with 16 hours or more. Eligible: named by **any** referee; a dishonest one can add friends,
   which they could do themselves by staying online, but leave nobody out. An entry needs the device's own signature under "check me on day d", given the day before, or a referee could fill the list with
   people who never check: with 300 such among 100 real ones an honest holder would be paid on 16 % of days. The counts are kept on disk, or a restart at midnight empties the day.
   Each referee looks up in its own archive whose device every entry of another's list is, and takes no list that says otherwise (attacked 2026-12-29: without it 200 made-up people took 2,932 of 3,000 seats).
2. *The day's number:* the hash of every referee's `vrfProve(day, hash of all the lists)`. Each gives its value only once it has all lists, so nobody can
   shape a list knowing the number. Each has exactly one valid value and can only withhold it (missing at the close = missing): no number, no paid day for anyone, the fees go back.
3. *Three seats per holder account:* the three people nearest on a ring to `hash(number, holder account)`, people placed by `hash(number, person)`, never the holder's own.
4. *With fewer than 20 people in the network* (counted by attested openings, not by that day's list): each referee checks every holder, and a day needs all of them (decided 2026-12-29).

## 4. The check

The holder signs one **shelf root** in the morning: a tree over `(owner's person, owner, filesRoot, bytes, commit)`. The walk of `timed.ts` runs over it, 75 of 100 steps by person (`shelf-root.ts`: the people are in it twice, by number and by bytes; a referee makes the root again from the report's lines, so both are the same people).
The number is the checker's own `vrfProve(day, holder account, shelf root)`: one per seat, and the holder cannot know it before.
The **holder signs** what it answers: the hash with the number, "not here", a refusal. Results, signed by the checker over day, holder, shelf root:
- **pass**: the hash within 2.5 s of the number, and the pieces, with proofs up to the shelf root, lead to it;
- **fail**: a wrong piece or proof, or "not here" for something on the shelf, with the holder's signature under it: two dishonest checkers of three could else burn an honest month;
- **nothing**: no answer, too late, or never met. One number per seat and day, so hanging up buys no second try. It is not a failure, because a relay in
  between could cause it; the day is only not paid.

Two passes that name the same shelf root make a paid day. Two shelf roots signed for one day make a failed one, and so do two fails. Seven failed days of one holder account in a period: that account's pay for it is burned (not the person's other
devices': with 100 servers one in a hundred days each, somebody would lose every month), and no new files for 30 days for all the person's devices. A cheat that knows what it lacks escapes this by hanging up; it is only never paid for that day.
The shelf root is written to disk before it is signed, or a restart would sign two.

## 5. The close

In the period after, a holder sends **every** referee its report: the shelf roots, the leaves with their branches (changes after the first), the results about it and those it gave as a checker. Each referee signs
a receipt. At the end:
1. each publishes the signed list of reports it has receipted; those on **all** lists count, so all count the same. In the same step they exchange the head of every account that counts, and fetch what they lack: a block that reached only one of them would give two results. Of a fork the common part counts. Left out in spite of a receipt: that is proof against that referee.
2. each computes, for every storer and day covered by its chain: each line whose holder's day was paid and whose `filesRoot` is on that day's shelf (the previous commit's
   line counts too, the smaller of the two, since a commit may arrive after the morning); then stand-ins; the rest is the storer's again. A shelf leaf the holder cannot
   show to be a line of some commit of that owner of the last three days makes its whole day unpaid, or self-made owners would dilute the walk; one that is only outdated is just not paid;
3. one row per **person**: `(earned, given back)`, a tenth burned of what was earned beyond what its own storing paid, all their devices together, so a stolen server cannot collect. The rows' root is signed by k referees and archived with the rows. Only then the reports are dropped.
   A referee that lost its disk reads the rows again.

No penalty for a drawn checker that does nothing, until step 4 has measured how often that happens: every rule tried lets a dishonest holder put its own refusal on an honest checker. More seats are the first answer.

**Collecting** is the statement's `paid` and `paidThrough`, exactly like `ubi`: the closed periods since the last time, twelve back at most, and never past one whose root is not signed yet. Only a person's main chain collects. What is not collected in twelve periods expires (2026-12-29): nothing is written for it, and the rows are dropped. A closed row can be paid once,
because `paidThrough` only rises along the chain.

## Costs, DERIVED, with one signature check at 2.96 ms (MEASURED on this laptop, plain JavaScript)

Per holder and month: a report of 40 to 550 KB (10 owners to 1,000 that change often), about 0.6 s of referee time. Signs of life are checked today already. Referees do this for the whole network, as with checkpoints
today: 10,000 holders are about 2 hours of one core and up to 5 GB a month. At scale it moves to the per-account referee groups, with the list and the ring per pool, and the day's number becomes a
threshold signature so that one absent referee stops nothing.

## Known and left

A light client cannot check the lock arithmetic from one block: the anchor needs the previous checkpoint's time, bytes, `locked` and `paidThrough`. A frozen account's lock stays locked; a revoked device's goes to its
main. Every lock, take-back and collection needs both relays while k = n = 2. A checker sees whose files a holder has: owners go on the shelf under `hash(number, person)`, which hides them from strangers but not from the referees. At scale the referees sign a root of the
day's ring and send each checker its seats with the neighbours' proofs, or every device would download the list.

## Order of building

1. `engine/content/escrow.ts`: sections 1, 2 and 5.2 as pure arithmetic, with a simulation in which not a milli is lost or made (`engine/sim/escrow.ts`; it finds the hidden checkpoint and the referees that do not exchange heads when
   they are put back, and that nobody stores for less than the price). No wipe. **Written 2026-12-29, read by nothing.**
2. `engine/content/shelf-root.ts`: the shelf's tree and its proofs, on the sum tree there is. No wipe. **Written 2026-12-29, read by nothing.** MEASURED (`shelf-cost.mts`, this laptop): 8 MB of a block give their root in 78 ms; 1,000 people with 125,000
   blocks a shelf root in 1.1 s; a checker follows 100 steps in about 20 ms. The proofs are 210 to 234 KB (DERIVED), not the 130 to 160 KB assumed before. A path needs the whole block, 100 of them about 8 s: step 4 keeps the hashes over each 64 KB.
3. Signs of life counted, lists, the day's number, seats: at the relays, only logged. No wipe. **Built 2026-12-29** (`engine/content/checker-draw.ts`, `relay/attendance.ts`).
4. Drawn checkers with proofs in place of the owner's timing; results and reports, only logged: this measures how many honest days would be paid, before any money is in it. No wipe.
   **Built 2026-12-29** (`engine/content/day-check.ts`, `network/storage/day-shelf.ts`, `network/storage/day-checks.ts`, `relay/day-checks.ts`). Not in it yet: the owner's own timing stays beside it, and a shelf's lines name no commit, for there is none before step 5.
   MEASURED between two Chromium pages on one PC (`day-live.mjs`): a shelf of 60 MB for 25 people, 60 blocks: hashed and signed in 1.6 s, opened again in 0.07 s, walked in 0.14 s; the proof as sent was 299 KB.
   What building it showed must be there before a result costs or pays anything:
   - *The holder signs its proof too.* A checker could change a byte in it and report a failure.
   - *A file its owner deletes during the day* is still on the shelf signed that morning: an honest holder then cannot read it. It keeps the bytes until the day ends, or the walk is of no account.
   - *A restart opens the same shelf again*, or there would be two signed for a day; and a block is only on it once its hashes are beside it, so what came today counts from tomorrow.
   - *Block names are hidden from the checker* as owners are: a relay tells anybody whose file a name is. So the owner's line (step 5) needs a secret name for each block too, which the owner sends its holder.
   - *The holder answers for each person once a day*, or a checker could have a phone prove itself every ten minutes.
   - *A checker writes down that it gave its number before it gives it*, or a restart would give the holder a second try.
5. The chain: statement fields, D2's charge out. **A wipe. Written 2026-12-29 on the branch `storage-pay`, not deployed.** 6. Close and collect. 7. Stand-ins paid. 8. The week rule. 9. Extra copies, their own design.
