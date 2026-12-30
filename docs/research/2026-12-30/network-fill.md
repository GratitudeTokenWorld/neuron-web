# How full is the network, and what to do before it is full

> **Status, 2026-12-30: a proposal. Nothing is built.** It carries out what Lucian decided on 2026-12-29 (DECISIONS, that night): copies of a popular file past the ten live
> in spare space; near a critical point everybody is asked to offer more; then the 10 GB kept for 1 GB stored costs what paid space does. For Lucian to decide, and for whoever builds it.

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
| 2 | 92 % full (about 85 %), on 20 days of the 30 | What you keep no longer pays for what you store free of the burned tenth: 11.1 GB kept for 1 GB, not 10 | relays only |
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

## 4. For Lucian

1. **Steps 1 and 2 as above, now?** Recommended: yes. No reset, a small change.
2. **Step 3, a fee that rises while space is short?** Recommended: yes, but with the next reset there is for another reason, and after its own attack.
