# How full is the network, and what to do before it is full

> **Status, 2026-12-30 (evening).** Lucian answered: step 2 needs a better answer than the lost discount, the rising fee makes sense, and refusing uploads
> when there is no room "might just be the main safety. Find the best solution." **§0 is that solution. Its first half is built** (`network/storage/upload-room.ts`);
> the second half, the rising fee and the relays' own check, comes with the next reset. §1 to §4 are the proposal he answered, kept for the measure and the attacks; its step 2 is dropped.

## 0. The answer: stop new files while there is still room to repair

**What happens without it.** DERIVED with [`sim/upload-refusal.ts`](../../../src/engine/sim/upload-refusal.ts): 300 people, 24 months, more asked for than fits, one device in ten leaving a month and
an empty one coming for it, eight seeds each (sizes, churn and demand ASSUMED). "Short": stored files with fewer than ten copies at the end; mean of the seeds, worst in brackets.

| Rule | Files lost for good | Short | Short, after a tenth of all left at once | Short, after a fifth left at once |
|---|---|---|---|---|
| Nothing refused (until today) | 1.2 % | 76 % (85) | 82 % (92) | 92 % (94) |
| Each device keeps its last fifth for repair | 0 | 30 % (65) | 50 % (75) | 73 % (88) |
| **New files stop when the middle device is 80 % full** | **0** | **0 (0)** | **0 (0)** | 8 % (47) |
| The same at 90 % | 0 | 0 (0) | 12 % (59) | 54 % (74) |
| At 80 %, 10 % of the people claim to be empty | 0 | 0 (0) | 0 (0) | 37 % (75) |
| At 80 %, 30 % of the people claim to be empty | 0 | 16 % (43) | 28 % (48) | 65 % (82) |

- **Refusing costs little**: where nothing is refused, some 65 % of what is asked for finds no place anyway; with the rule about 77 %.
- **A reserve on each device is not a reserve of the network.** Repair fills the old devices, new files all the room that newcomers bring, and it ends full. The decision has to look at the middle of all.
- **What it cannot do**: in a network that shrinks for good (half of those who leave are replaced) most files end short under every rule, though almost none are lost. Only more space helps there: the notice, and the fee.
- Small networks swing more: one run with 200 people had 13 % short where 300 had none.

**The rules, as built.**

| The person in the middle is | New files | Lost copies |
|---|---|---|
| under 80 % full | anybody's | always |
| 80 to 90 % | **who gives, may store**: up to the free gigabyte, or a tenth of what the person keeps for others | always |
| 90 % or more | none | always |

This replaces "the swap loses its discount": giving space is then not 11 % dearer, it is the way to go on storing. The app asks the devices it knows, one voice a person, before anything is stored, signed or paid, and says what helps.
A file must also fit: ten people need room for the whole of it on one device (of fewer than twenty, half of them). A file in place of one as large is never refused. From 80 % on the Storage tab asks everybody to offer more.
A device now also refuses a file larger than the space it has left; until today it looked only at whether any was left.

**What it does not stop** (ARCHITECTURE §13 S86): a changed app that does not ask, and what a device keeps is its own word here. **With the next reset**, both built on the relays' count of §1:

1. *The relays' own check*: while the relays count the network as short, a referee takes no line that raises what an owner has kept ten times above what its lock paid for when the shortage began. A file on no line is a spare: not paid, first to go when a lost copy needs the room. So a changed app gains nothing that lasts.
2. *The fee rises* with the same count, from 80 % on, up to three times, all of it to those who keep files (§2, step 3). To be attacked by itself first.

## 1. The measure

What is offered is only a device's word. Adding up the offers fails at once: **1 person in 20 who states a hundred times their space makes a network that is 85 % full look 14 % full.**

So: **the fill of the device in the middle**. Each device counts by what it was *shown* to keep (on its owners' lines, and passed that day), a person for at most 30 GB. Whoever wants to move it needs
about half of the people, not a big number in a form.

DERIVED with [`sim/network-fill.ts`](../../../src/engine/sim/network-fill.ts) (2,000 to 3,000 people, three seeds; the sizes of the offers and the coming and going are ASSUMED):

| Truth | What is done to it | Sum of the offers | Middle device, 30 GB a person |
|---|---|---|---|
| 50 % full | nothing | 50 % | 58 % |
| 70 % | nothing | 70 % | 79 % (86 to 87 % when many people come and go) |
| 85 % | nothing | 85 % | 92 % |
| 85 % | 30 % of the people hide it | 3 % | 88 % |
| 85 % | 30 % hide it and keep a terabyte of made-up files each | - | 88 % (with 1 TB a person: 1 %) |
| 50 % | 30 % say they are full | 58 % | 58 % |

It reads 7 to 17 points too high, for the empty devices of those who just came hardly count. That is the safe side: it warns early. The marks are set on what it reads.

**Who works it out.** Each relay, once a day, from what it has already: the lines, who passed, and the offer on each device's chain. One number more in its daily statement. No new messages between devices, nothing on
the chain, nothing that grows. The lowest number of the relays counts, so one relay alone can hold a step back but never cause one.
Below 20 people there is no number, for then only the relays check.

## 2. The steps

| | When the middle device is | What happens | Needs |
|---|---|---|---|
| 1 | 80 % full (about 70 % in truth) | Every app says: *Storage space is getting short. If you have room, offer more.* | app and relays |
| ~~2~~ (dropped, §0) | 92 % full (about 85 %), on 20 days of the 30 | What you keep no longer pays for what you store free of the burned tenth: 11.1 GB kept for 1 GB, not 10 | relays only |
| 3 | from 80 % on, rising | The fee for paid space rises, up to three times, and all of it goes to those who keep files | a new field in the checkpoints: a **reset** |

A step ends ten points below where it began, so it does not go on and off.

**Step 2 is weak.** It asks for 11 % more space of those who swap, and only of them. It is what was decided, costs little and does no harm, but it does not keep a network from filling.
**Step 3 is what would.** Storing more gets dearer and keeping files pays better, at the moment it is needed, and nobody has to decide it. But it makes the price move, which people dislike,
and it changes the chain's rules.

## 3. How it can be attacked

- **Hiding a shortage**, to go on swapping without the burn: about half of the people are needed (table). A device that states too much also gets files it has no room for, refuses, and is no longer asked.
- **Pretending one**, so that keeping files pays more (step 3): the same half. A device that states little gets few files, and earns less.
- **Made-up files**, computed again when asked, make a person count for more: this is why the limit is 30 GB and not a terabyte.
- **A relay that lies** can hold a step back, not cause one. It could so keep the network from warning people. All relays' numbers are shown side by side.
- **One person with many devices** counts once.
- **Not covered:** a real shortage that comes within days, for example when one large server that keeps a third of everything leaves. No measure of yesterday warns of that; the repair of copies has to.

## 4. What Lucian said

Step 1: built with §0. Step 2: "Find a fix": §0. Step 3: "I guess that makes sense": with the next reset, after its own attack.
