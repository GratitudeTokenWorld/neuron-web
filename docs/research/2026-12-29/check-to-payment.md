# From a passed check to UNIT

> **Status, 2026-12-29: a proposal, second version, attacked too ("sound with changes"); the changes are in the text. Steps 5, 6 and 8 and the answer to hidden lines are built; 5 and 6 run since 2026-12-29 (generation 11).** The first version was attacked and broken: a cosigned unlock could be written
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
- It may reserve more than it stores only with 30 days of that fee in the lock. Without the rule an empty lock could reserve a petabyte for nothing, and every bound below is counted from what is reserved.
- `balance` and `locked` change by the same amount. Everything is checked from this block, its parent and the previous checkpoint, by every node.

**A checkpoint kept back.** An account could keep a cosigned checkpoint that takes 334 days back until a close has paid them: UNIT from nothing (shown by a
script; a crash at the wrong moment does the same). The second version let the account sign first. As built (2026-12-29) each referee instead writes down what it signs about a
lock before it signs, and a close pays each day the least of the chain's lock and of those not seen yet (`closedOn`; the simulation finds nothing gained in 25 runs, and the UNIT from nothing when
the referees forget). That needs no second round of signing and leaves no half-signed block; the referees tell each other what they remember before a close.

So the stock of a storer that stays away drains by itself, one can lock for a year ahead, and holders read the coverage from the chain. The checkpoint may
reserve more bytes than are stored: what no line covers goes back at the close. So the app reserves a quarter more, locks 90 days, refills at 30, and small uploads need no checkpoint (a smaller chain comes first, 2026-12-29). The charge of D2, taken by each block, goes.

## 2. What is paid for

Third version, 2026-12-29, written after the lock was built. The one before had each holder send a monthly report with a proof for every line, had the referees sign receipts for them, and exchange the heads of all chains. **If
the owners leave their lines with the referees, a referee can work out a holder's shelf root by itself**, and all of that goes.

- **A line** is `(owner, part, holder, number, filesRoot, bytes)`, `part` naming which of the owner's own devices published these files (each device knows only its own): this holder keeps these blocks for this owner. Nothing of it is on the chain: lines change with every copy that moves. The owner signs what changed, all its holders in one message, and
  sends it to every referee, at most about once a day. A referee keeps the newest line of each pair, and the one before it for three days; `bytes` 0 ends it. Only owners who pay have lines.
- `number` is the owner's own clock, which orders nobody's lines but its own.
- A referee refuses lines that together say more than `10 × reserved` of the owner's last checkpoint, and `reserved` counts only while the lock still pays for a whole day (`paysFor`). A line given up or made smaller takes its room for the two days a shelf
  may still name it; an owner could else hand the same room to one friend after another all day, and its real holders would share the fee with all of them. The price: a holder that takes a lost one's place may wait two days for its line. So an owner that lists a friend with a large number has no room for its real holders, who see at the referees that they have no line, and
  keep only the free gigabyte (three days of grace).
- `filesRoot` is the sum tree over `(name, root over its pieces of 1 KB, size)` of each block. The name is `hash(secret of the pair, block)`, the secret from both keys (ECDH), so neither a referee nor a checker learns which files they are. The root over the pieces comes
  with the file's manifest, 32 bytes for each 8 MB: the owner makes it at the upload and need not have the file later; the holder works it out from the bytes it got, and takes no line that is not so.
- How owner and holder come to one set: the owner asks its holder, over the connection they have, which of its blocks it keeps; only if the root is not the one of the line there is does the holder send the list.
- *Pay for a day:* `bytes ÷ (10 × reserved) × fee`, of `max(10 × reserved, all lines paid that day)` when a changed line counts beside the new one. A holder's pay never depends on another's otherwise.
- *Space for space* (decided 2026-12-27; before the burn, 2026-12-29): the burn is taken at the close, from what a person's devices earned beyond what its own storing paid others in that period (`closeRow`). Ten GB held pay for one.
  Its cost, seen after the answer: a burn on everything earned made self-made files dear, this one does not. A group that has more people than its shelves have strangers can dilute the walk with them for nothing. A line for the owner's own person never pays.
- A stand-in is paid from what the owner's holders did not earn that day (step 7).

## 3. Who checks

1. *Who is there.* Devices that hold files already send a signed sign of life every half hour (`presence.ts`). Each relay counts, by its own clock, in how many
   half hours of the day it heard each person. After midnight it signs the list of those with 16 hours or more. Eligible: named by **any** referee; a dishonest one can add friends,
   which they could do themselves by staying online, but leave nobody out. An entry needs the device's own signature under "check me on day d", given the day before, or a referee could fill the list with
   people who never check: with 300 such among 100 real ones an honest holder would be paid on 16 % of days. The counts are kept on disk, or a restart at midnight empties the day.
   Each referee looks up in its own archive whose device every entry of another's list is, and takes no list that says otherwise (attacked 2026-12-29: without it 200 made-up people took 2,932 of 3,000 seats).
2. *The day's number:* the hash of every referee's `vrfProve(day, hash of all the lists)`. Each gives its value only once it has all lists, so nobody can
   shape a list knowing the number. Each has exactly one valid value and can only withhold it (missing at the close = missing): no number, no paid day for anyone, the fees go back.
3. *Three seats per holder account:* the three people nearest on a ring to `hash(number, holder account)`, people placed by `hash(number, person)`, never the holder's own.
4. *With fewer than 20 people in the network* (counted by attested openings from before that day, not by that day's list): each referee checks every holder, and a day needs all of them (decided 2026-12-29).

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

**The shelf.** Each day a holder sends every referee its signed shelf root, that day's salt and the `(owner, number)` of the lines on it. A referee makes the root again from its own lines and takes the shelf only if it is the same: no line that is
not there, none given up more than two days ago. One a holder and day. So two referees that took the same root hold the same lines, and nothing about them has to be compared.

**Below 20 people** the referees check, and need no connection to the holder: with its half-hourly sign of life a holder asks "now?". What a relay tells a device about its lines and pay (`/my-pay`) is signed: the device counts referees, not addresses. At a moment only the referee knows it answers with its number (its one VRF value for that shelf), the hash must be there within 2.5 s, the proof after it.

**The day's statement.** An hour after midnight each referee signs, once, for the day before:
- the holders it would pay: `(holder, person, shelf root)` with two drawn passes, or its own pass below 20 people;
- the storers: `(owner, person, fee, reserved)`, the fee from its own archive and what it cosigned and has not seen (`closedOn`).

They exchange them as they do the attendance lists: on disk before it is shown, the first one stands, and a referee that lost its disk takes back from the others what it had signed. **Paid is what all statements name with the same person and root; a storer's fee is the least of them, `reserved` the most.** So a
difference between two archives costs the one account that caused it, never the others, and no heads are exchanged. A day a referee was down has no holders in its statement: the fees go back.

**The month.** What a day pays is added up for each person: earned, paid to others, back. When every day of a period is in, a row each is `closeRow`, and the referees sign the root over all rows. Kept 36 periods; the statements and shelves go once the period is closed.

**Collecting** is the statement's `paid` and `paidThrough`, exactly like `ubi`: the closed periods since the last time, 36 back at most, and never past one whose root is not signed by all. Only a person's main chain collects. What is not collected in 36 periods expires (twelve at first, three years since the evening of 2026-12-29): nothing is written for it, and the rows are dropped. A closed row can be paid once,
because `paidThrough` only rises along the chain.

As built, no block is written for pay alone: it comes in with any checkpoint written anyway. One is written for it only before a payment the balance does not cover without it, or when the oldest period is about to expire
and the sum is 0.1 UNIT or more. It may fund the lock of the same checkpoint.

No penalty for a drawn checker that does nothing, until step 4 has measured how often that happens: every rule tried lets a dishonest holder put its own refusal on an honest checker. More seats are the first answer.

## Costs, DERIVED, with one signature check at 2.96 ms (MEASURED on this laptop, plain JavaScript)

Per holder and day: a shelf of 80 bytes a line (8 KB for 100 owners), one signature check, one hash a line. Per owner and day at most one message with what changed. Per referee: about 150 bytes for each pair of owner and holder, and a statement of about 200 bytes a holder and 150 a storer a
day. 10,000 holders with 100 owners each: 150 MB of lines, 80 MB of shelves coming in and 4 MB of statement a day, half a minute of signature checks. At scale it moves to the per-account referee groups, with the list and the ring per pool, and the day's number becomes a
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
5. The chain: statement fields, D2's charge out. **A wipe. Written 2026-12-29 on the branch `storage-pay`, not deployed.** 6. Close and collect, by daily statements: **written 2026-12-29 on the same branch**, relays and devices, and pay per read removed. 7. Stand-ins paid. 8. The week rule. 9. Extra copies, their own design.
   **7 to 9 need no wipe:** they change what relays add up in a day and what devices send them, not a field of the chain. So the reset for 5 and 6 need not wait for them.

### What the attack on 5 and 6 found (2026-12-29)

One agent, with scripts that ran; each is now a test. The arithmetic of the lock, collecting once, sub-accounts and the signed rows held. What did not, and what was changed:

| found | changed |
|---|---|
| Lines handed round between friends: ten of them took ten elevenths of a fee while the real holders kept every byte | what was given up still takes its room (section 2) |
| An empty lock could reserve a petabyte; its lines then sent every other provider to the back of the line for new files | the 30 days' fee for more than is stored; a dry lock pays for no lines |
| Bytes past 2^53 made one day's sum throw at every referee, each minute: no period closed again, for anybody | sums as whole numbers of any size, 512 TB a line at most, and a day that throws pays nobody and is passed over |
| A referee whose disk was lost in the first hour of a period signed days again that the other had closed: that period paid nobody | it signs no day it has not asked the others about |
| A block of a petabyte of zeros has proofs that need no disk | no block over 16 MB on a shelf |
| A link between the referees that was down for two days cost holders those days, though they had passed at both | who passed is kept seven days |
| Any relay could say who had got files lately, unsigned | only referees, signed over the question; of their counts the least |
| Each of 200 lines in a message read the owner's whole chain since its checkpoint | read once, from the checkpoint alone |
| A holder's "now?" to one referee could be handed on to another; a device revoked in the morning voided the shelves that named it | the question names its referee; a line counts for the human its key was a device of |

### What a second attack found, on those changes (2026-12-29)

| found | changed |
|---|---|
| One person with sixteen devices, a different last one at each relay: neither took the other's list, so no day had its number again and nobody was paid | a relay asks for the first block of a device it cannot place and checks that itself, whatever its own archive holds (`/day-first`) |
| One owner, after paying for a moment, kept 20 MB of old lines in every relay; two people could fill it until nothing was saved | no lines on a dry lock; so many lines and changes a person; the state is written as changes, not as a whole each time |
| Lines given and taken back in one day cost nothing and sent 200 honest holders to the back of the line for new files | who got files lately is counted from the shelves holders sign |
| A light client refused honest checkpoints of a storer whose lock had run dry | it takes the bytes the relays signed |
| An honest owner that uploads all day had its whole message refused, a new holder's first line in it too | the count is of a person and a day, and the app changes a line that only grows every six hours at most |
| An owner could keep a holder's book of lines busy with made-up names | one question at a time per owner, and it stops after 1,000 names that are not there |
| Near 20 people two relays could check by different rules | both count the accounts opened before that day, each by its earliest opening |
| *(third look)* One person with many holders on two devices ran into the daily count of changes; after a restart one relay took what the other refused, and the holders' lines were unlike | new lines and ends are not counted, the count survives a restart, and the app paces itself over all devices |
| *(third look)* A wipe during a step wrote the old network's days into the new one | the step stops |

**The four issues left when the reset was decided, and what answers each (built 2026-12-29, no wipe needed).** Rules and limits: ARCHITECTURE §9 and §13 S36.

| issue | answer |
|---|---|
| Made-up files stored within a group cost nothing, for space swapped for space is not burned | only the first 10 GB a person are swapped unburned; the owners' own look at each file bounds what such files hide (`sim/self-made.ts`) |
| A device that hangs up is only not paid | wrong answers on seven days burn its pay of the period; on and not passed on seven of 30 days, new files go to others first |
| An owner that gives no lines gets its fee back and its files are kept | every owner gives lines, free ones too; a file on none is a spare |
| Pay under 0.1 UNIT can expire | three years instead of one, and the devices say what waits and until when |

Two of a day's three drawn checkers who work together can call a day failed; it takes seven such days in a period, and the draw is new each day.

### Step 7, stand-ins: protected, not paid (built 2026-12-29)

A stand-in takes a file over while the owner is away, so there is no line for it, and a file on no line is a spare after three days: repair would be undone. So its copy ages ten times slower (`room.ts` → `tookOver`): a month
in its place, then among the first to go for a file that needs the room. Not for as long as the absence lasts: an owner with one friend among its holders can have stand-ins called whenever it likes.

**Paying it was attacked before it was built, and broken.** The design: the owner signs a ticket beside each file's list of holders, with which a stand-in goes to the referees and is paid from what the holders did not earn that day.
- What is left of a day's fee is the whole account's, not the file's, and there is always some, for the app reserves a quarter more than it stores. A stand-in for a file with ten good copies would be paid.
- The referees cannot see how many copies a file has: names in lines and tickets are under different secrets.
- A ticket of a deleted private file goes on paying, for no relay hears of the deletion.
- 10,000 files are 10,000 signatures and up to 30 MB for the owner (DERIVED).

A repaired version could pay a stand-in only in place of a line all referees saw unpaid for some days running, with one leaf a file and stand-in. It is worth building only if stand-ins keep a large share of the paid copies. That share depends
on how long owners are away and how often holders leave for good, and neither has been measured. Until then a stand-in earns nothing, and the fee of a copy that is gone goes back to the owner.

### Step 8, what the week rule can reach (built)

A failure needs the holder's own signature under a wrong answer. A device that knows what it lacks hangs up instead, and is only unpaid; so the rule reaches broken disks and careless cheats, not careful ones. What keeps a careful one from
gaining is that an unpaid day is unpaid, and that its owners see for themselves what it lacks and move the copy.

### Step 9, extra copies: what paying them would buy (2026-12-29, a proposal, nothing built)

**Paying a popular copy as a quiet one does not bring what a popular file lacks.** It lacks upload, not disk. At 1 UNIT per GB per 30 days a 1 GB file earns its holder 0.033 UNIT a day, whether nobody reads it or it is sent 50 times that
day (50 GB, the load at which the draft asks for one more copy). So a device that chooses gains by holding quiet files. For a photo of 3 MB the 60 extra copies of a million readers share 0.01 UNIT a day (DERIVED).

**And the count of readers has a price.** To say how many copies are due, the relays would learn from signed notes which person opened which file, every day. Nothing today tells them that.

**What does bring upload is readers passing the file on** (D32 (b), decided, not built). `sim/popular-file.ts`, a 1 MB image, readers arriving over ten minutes, 30 copies, one reader in ten passing it on (a device that offers storage, a quarter of
its upload, for an hour; ASSUMED), the longest wait (DERIVED):

| readers | nobody passes it on | one in ten does |
|---|---|---|
| 1,000 | under 1 s | under 1 s |
| 100,000 | 20 min | 23 s |
| 1,000,000 | 6.6 h | 91 s |

The model leaves out the 1.6 to 2 s a new connection takes, so these are lower bounds. Below some 20,000 readers in ten minutes the 30 copies suffice and nothing is gained.

**How it could work without telling anybody in quiet times:** a holder that was asked for a public block ten times in ten minutes says so in its answer; a device that offers storage and kept the block tells that holder, which checks it with one small
question; and only while it is busy does it name a few of them to the next readers. By key, never by address, as in the owner's list, or a holder could aim a crowd at anybody. Other readers of that file then see that the device has it, which
was put to Lucian with D32 (b).

**Recommended:** no pay for extra copies; passing on instead, built when a file first has readers enough to need it; the limit of 30 stays until then. This would change the decision of 2026-12-27 that copies past ten are paid in new UNIT, so it is his.
