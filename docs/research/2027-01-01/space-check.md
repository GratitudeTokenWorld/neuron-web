# Is the space somebody offers really there?

Question (Lucian, 2027-01-01): "The check for what people really keep should not happen only when the network reaches full capacity … unless there is
some minimal check, nodes have to check themselves somehow." Status: **built 2027-01-01** (`engine/content/filler.ts`; ARCHITECTURE §9, *Empty space*), after an attack on the design had broken two
earlier forms of it; a second attack, on the built code, found ten faults, all mended the same day (*The second attack*). What follows from a short day counts since 2027-01-02 (ARCHITECTURE §9).

## The idea

A device that offers space fills the part that holds no files with **filler**: blocks it works out from its own key. A check can then ask for any of it,
so empty space is shown like files are, every day, however full the network is. Files come first: filler goes when they need the room, and is made again when they leave.

- **How much:** files kept for others and filler together are nine tenths of 12.5 GB a person, what one gives for the free gigabyte (`GIVES_GB`), or of the offer if that is less. Not the whole offer: beyond it
  placing believes an offer only as far as passed checks show (`believedBytes`), which is enough.
- **The rule:** who shows less than 10 GB (`GIVES_LEAST_GB`) is short that day. The rest stays as it was: 30 days for a new person, 20 short days of 30 before they are told, 60 days of notice
  (`content/gives.ts`). "From 80 % full on" is gone: it was there because empty space could not be shown.
- **Nothing goes on the chain.** The holder signs a shelf of its filler each day, as it does for files.

## A block of filler

8 MB in cells of 64 bytes. It starts from hash(device key, number of the block). In each of 48 passes, every cell in turn: mix the running state with the cell the state points at,
turn it over (ChaCha, 8 rounds), and add it to the cell. Which cell is read next is known only once the one before is done, so a block cannot be made by many cores at once.

## The question

Each morning the holder signs one root over all its blocks of filler, each with the root over its own pieces. Once a day, at a moment only the checker knows: 100 places of 1 KB, each following from the bytes read at
the one before. The signed hash over them must be there within 2.5 s (`TIMED_LIMIT_MS`); the 100 pieces follow without a hurry, each with its path to the signed root. Then the checker draws **one** of the
blocks walked over, makes it itself and compares. One is enough: a holder's roots are the same every day, so one wrong block in ten is found within days.

The signed root is what the second design lacked. Without it a holder could answer for a missing block with bytes of its choice, and choose them so that the walk went on over what it has: 2 GB of 12.5 were enough.

A wrong block is a **lie that proves itself**: its place on the signed shelf is all a relay needs to make the block again and see. So a checker cannot accuse anybody, and a liar is told at once, not after 20 days.

Every day, not once a week like the free shelf: the day of that shelf is known in the morning, and 12.5 GB of filler is made in a quarter of an hour.

## Numbers

| what | value | |
|---|---|---|
| one pass over 8 MB in JavaScript, this PC, one core | 11.9 ms (91 ns a cell) | MEASURED |
| one block, 48 passes | 0.57 s | DERIVED |
| 12.5 GB (1,600 blocks), once | 15 min of one core | DERIVED |
| the same on a phone / a small board, 4 and 8 times slower | 1 h / 2 h in the background | ASSUMED factor |
| one block in a browser's worker at half a processor, so that the device stays usable | 3.1 s: 11 GB in some 70 min | MEASURED on this PC; the sum DERIVED |
| the page meanwhile held up for, at most; 100 places read from the browser's directory | 77 ms; 69 ms | MEASURED on this PC |
| the checker's work, one block | 0.6 s on this PC, 2.5 s on a phone | DERIVED |
| the same block by somebody's own program | 71–81 ns a cell MEASURED in another compiled language; the best ASSUMED 35–40 ns | 0.22–0.25 s a block |

What a cheat must keep to pass, when it makes missing blocks as it goes and keeps the rest (MEASURED in a simulation, 1,600 blocks, 100 places): at 0.12 s a block 79 to 84 %, at 0.22 s 88 %. Who keeps nothing would need to make a block in 25 ms.

## What was tried against it

1. **Layers of AES over the whole block** (the first design) **is broken.** It is fast everywhere, but who keeps the state at some places of each layer, a few KB a block, makes all parts of a layer at the same
   time. A block then costs milliseconds and nothing need be kept.
2. **Saved points in the chain.** The longest run that must be done in order, when a part of a block's size is spent on saved points, spread evenly (MEASURED):

   | kept | 8 passes | 32 passes |
   |---|---|---|
   | 5 % | 6.6 % | 39 % |
   | 10 % | 2.0 % | 18 % |
   | 25 % | 0.4 % | 4.3 % |

   So passes matter more than rounds. At 32 passes, who keeps a tenth could be 5.6 times as fast **if** enough cores work on one block and wait for each other at no cost; cores need some 50 ns or more to hand
   a cell over (ASSUMED), twice the work on a cell. Better-chosen points than evenly spread ones were not tried.
3. **Wrong bytes in place of missing ones** broke the second design, as told above. Now they must be under the root signed in the morning, before the number is known, and each is a proof against its holder.
4. **One disk for several people.** Each device's filler follows from its own key. In turn within a day: see below. On alternate days some three accounts a disk are left, for 20 days of 30 may be short.
5. **Making it all for the check.** The moment is not known before, and it takes a quarter of an hour. It held only once the holder could no longer choose the moment.
6. **A friend answers.** The friend must keep it: the space is then there, only elsewhere.

## The second attack

What mattered most: **the holder chose when it was checked.** It could sign late in the evening, ask late, or hang up on a checker and be tried again within the hour; and a day shown counted for the next one too. So one disk
could fill itself for one account after the other. Now:

- a shelf of filler that comes, or is first asked about, with less than three hours of its day left is not checked;
- who does not come for the relay's number within 72 minutes of the moment drawn has missed the day;
- a drawn person tries once, whatever comes of it;
- each day counts for itself.

What it costs honest people: who is on for a few hours misses days, which the 20 short days of 30 are there for. Who is on **only** in the last three hours of the day (UTC) can never show anything: before a short day costs anybody
something, each holder's day must begin at an hour of its own, or that would be a time zone nobody may live in.

The rest: a server's disk that fills quickly (filler now gives way every ten seconds until there is room); one large customer, whose paid files counted for 1 GB only; a block laid after a file had needed its room; filler left behind
without an account; free files taken off before a relay had counted them; a lie of a device since cut off; a proof lost when too many came at once. No way was found to accuse an honest holder.

## Not known

- Nobody proved that the chain has no shortcut. It is built like the memory-hard password functions, for which attacks that trade memory for work are known.
- Times on real phones and small boards.
- A disk that turns needs about 1 s for 100 places (ASSUMED 10 ms each), which fits.
- 12.5 GB is written once, and again what files displaced. In a browser it counts against what the browser allows the app.
