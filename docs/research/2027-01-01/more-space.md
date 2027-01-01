# D36: how the network gets more space before it runs short

> **Status 2027-01-01: agreed, all five (DECISIONS), on the condition that free space and stored files can really be checked (§4).** Lucian, earlier the same day: no rising fee, "because that does not fix the problem, only more space does."
> Numbers: [`space_supply.py`](space_supply.py). DERIVED unless marked; how much people store and offer is ASSUMED.

## 1. Why it runs short

One stored gigabyte takes ten on other people's devices. To stay under 80 % full, where anybody may store, somebody must so offer **12.5 GB for each gigabyte stored**. The share of the people who must offer, by what an average person stores:

| Stored a person | Each offers 10 GB | 25 GB | 50 GB | 100 GB |
|---|---|---|---|---|
| 0.1 GB | 12 % | 5 % | 3 % | 1 % |
| 0.3 GB | 38 % | 15 % | 7 % | 4 % |
| 0.5 GB | 62 % | 25 % | 12 % | 6 % |
| 1 GB (the whole free gigabyte) | not enough, whoever offers | 50 % | 25 % | 12 % |

Today the free gigabyte asks for nothing in return. "In order to have 1 free GB you need to have 10GB free space yourself to offer" (DECISIONS 2026-12-27) is decided and not built.

## 2. What would bring more

1. **Keep what is offered.** The app never calls `navigator.storage.persist()` (checked: no caller in `src/`). Without it a browser may delete everything a site stored when the disk gets tight
   ([MDN](https://developer.mozilla.org/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)). Chrome decides by itself, Firefox asks the person. The form also takes any number up to 10,000 GB without asking the browser how much it allows
   (`navigator.storage.estimate()`). How often browsers really delete files here: not measured.
   **Corrected when built, the same day:** the browser's number is no measure. To stop tracking, Chromium plans to answer "used + 10 GB" whatever the disk has
   ([announcement](https://groups.google.com/a/chromium.org/g/blink-dev/c/7q0YGQNVkjs)), and it enforces another limit. So no offer is refused on it; it only helps to suggest a number. What a device really has shows when a write fails:
   it then takes in no more for a day, and its person is told (`app/device-space.ts`, `storage/room.ts`).
2. **Ask when it is easy.** A new person is asked once, right after sign-up, with a number filled in from the space the device has. Today one has to find the Storage tab and type a number.
3. **An offer with room to grow.** "Up to 50 GB; start with 15": the app raises the offer itself, within what the person allowed, when space gets short. The space is there before anybody is asked. It writes a registration to the chain each time it grows, so in few large steps.
4. **The free gigabyte for who gives space**, as decided, with two changes: **12.5 GB and not 10** (at ten, with everything used, the network is exactly full, and lost copies have nowhere to go), and **a small free part for everybody**, 100 MB say, for a phone often cannot give 12.5 GB,
   and nobody may be kept out for the device they own (PRINCIPLES 1). Per person, not per account as today.
   Attack: an offer is only a word. What counts must be what the device was shown to keep or to take in when asked; a new one gets the gigabyte at once and loses the surplus if it refuses files it said it had room for. To be attacked before it is built.
5. **Pieces in place of whole copies** (erasure coding). A file is cut so that any 10 of 40 pieces give it back: 4 times its size on other devices, not 10, so the same disks hold **2.5 times as much**.

   | A holder is there | Ten copies: file not readable | 10 of 40 pieces |
   |---|---|---|
   | 30 % of the time | 3 % | 20 % |
   | 50 % | 0.1 % | 0.03 % |
   | 70 % | 0.0006 % | under 0.000001 % |

   (Holders independent of each other: ASSUMED.) So it is better only where holders are there more than about half of the time; for phones it is worse. Every read then needs ten devices at once, and a lost piece costs reading ten others. It changes the ten copies, the lines, the checks, the pay and the reading: the largest change
   since the storage was built, and a reset. Others do it ([Storj](https://docs.storj.io/dcs/concepts/file-redundancy)). To decide on it, measure first how much of the time real devices are there; the relays count that already (`relay/attendance.ts`).

## 3. Recommended

1 and 2 now (no rule of the network changes), then 3. 4 after an attack on paper, with the next reset if it touches what the relays list. 5 not now: measure the devices' presence with real people first.

## 4. What can be checked, and what cannot (his condition)

- **Stored files: yes.** Random timed questions over the signed shelf, by drawn checkers and by the relays, that a device without the bytes cannot answer in time; and every read that succeeds (ARCHITECTURE §9).
- **Free space: no, not from a distance.** A device that says it has 1 TB left and one that has it answer alike until something is written there. The browser's own number helps an honest person only: it is an upper limit, and it says nothing to others.
  Filling the space with made-up data to prove it wears the disk, costs the traffic, and made-up data that can be computed again proves nothing.
- **So no rule may pay or trust a number a device states.** What counts is what it was shown to keep. An offer is believed a step at a time: each step taken and proven opens the next. Ideas 3 and 4 are to be built on that, and attacked with devices that state too much.
