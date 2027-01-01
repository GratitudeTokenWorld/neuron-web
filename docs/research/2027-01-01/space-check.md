# Is the space somebody offers really there?

Question (Lucian, 2027-01-01): "The check for what people really keep should not happen only when the network reaches full capacity … unless there is
some minimal check, nodes have to check themselves somehow." Status: **designed, not built**. Not yet attacked by somebody else.

## The idea

A device that offers space fills the part that holds no files with **filler**: blocks it works out from its own key. A check can then ask for any of it,
so empty space is shown like files are, every day, however full the network is. When a file comes, filler goes; when a file leaves, filler is written again.

- **How much:** files kept for others and filler together up to 12.5 GB a person, what one gives for the free gigabyte (`GIVES_GB`). Not the whole offer: beyond it
  placing believes an offer only as far as passed checks show (`believedBytes`), which is enough.
- **The rule:** who shows less than 80 % of it (10 GB) is short that day. The rest stays as it is: 30 days for a new person, 20 short days of 30 before they are told, 60 days of notice
  (`content/gives.ts`). "From 80 % full on" (`JUDGED_FROM`) goes: it was there because empty space could not be shown.
- **Nothing goes on the chain.** The holder signs the number of blocks with its shelf of the day.

## A block of filler

8 MB in cells of 64 bytes. It starts from hash(device key, number of the block). In each of 48 passes, every cell in turn: mix the running state with the cell the state points at,
turn it over (ChaCha, 8 rounds), and add it to the cell. Which cell is read next is known only once the one before is done, so a block cannot be made by many cores at once.

## The question

Once a day, at a moment only the checker knows, as for files: 100 places of 1 KB. Each place follows from the bytes read at the one before. The signed hash over them must be there within 2.5 s
(`TIMED_LIMIT_MS`); the 100 pieces follow without a hurry. Then the checker draws **3** of the blocks asked about, makes them itself and compares. It draws them after the pieces are
there, or the holder would know which may be wrong. A wrong piece is a signed lie that anybody can check again.

Every day, not once a week like the free shelf: the day of that shelf is known in the morning, and 12.5 GB of filler is made in a quarter of an hour.

## Numbers

| what | value | |
|---|---|---|
| one pass over 8 MB in JavaScript, this PC, one core | 11.9 ms (91 ns a cell) | MEASURED |
| one block, 48 passes | 0.57 s | DERIVED |
| 12.5 GB (1,600 blocks), once | 15 min of one core | DERIVED |
| the same on a phone / a small board, 4 and 8 times slower | 1 h / 2 h in the background | ASSUMED factor |
| the checker's work, 3 blocks | 1.7 s on this PC, 7 s on a phone | DERIVED |
| the same block by somebody's own fast program | 0.15 s (24 ns a cell) | ASSUMED, from the 8 rounds in order and one read from the second-level cache |

What a cheat must keep to pass, when it makes a missing block in 0.12 s and keeps the rest (MEASURED in a simulation, 1,600 blocks, 100 places): 75 % to pass half the days, 84 % to pass 99 %.
At 0.25 s: 89 % and 94 %. Who keeps nothing would need to make a block in 25 ms.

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
3. **Wrong bytes in place of missing ones.** They cost no time, and can be chosen so that the next place is one that is kept. Who keeps half is then found out on about 7 days of 10 (DERIVED: a third of the places
   wrong, 3 drawn).
4. **One disk for several people.** Each device's filler follows from its own key.
5. **Making it all for the check.** The moment is not known before, and it takes a quarter of an hour.
6. **A friend answers.** The friend must keep it: the space is then there, only elsewhere.

## Not known

- Nobody proved that the chain has no shortcut. It is built like the memory-hard password functions, for which attacks that trade memory for work are known.
- Times on real phones and small boards.
- A disk that turns needs about 1 s for 100 places (ASSUMED 10 ms each), which fits.
- 12.5 GB is written once, and again what files displaced. In a browser it counts against what the browser allows the app.
