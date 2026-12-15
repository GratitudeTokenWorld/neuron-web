# Stream D — Presence scoping and the other gossip topics (Q6)

> **Status, 2026-12-15** (supersedes parts of the notes below). **The
> "residual of 2" is fixed**: attester candidates are the baked relays plus the
> same-origin relay only (`src/core/attester-candidates.ts`, `301da89`), and
> gossip can no longer grow or displace the relay table (`4145144`). Finding 3
> (no `trustedAttesters` at consensus) is still open — PROPOSALS D0. File
> references moved: topics and subscriptions are `src/network/p2p/topics.ts`
> (`startupTopics`), the relay side is `relay/p2p.ts` and
> `relay/peer-addr-cache.ts` (not `relay/server.ts ~2068`), the ledger is built
> in `src/network/node.ts`. `publishVote` is deleted (the `votes` topic is
> still subscribed). The traffic table predates the incremental publish and was
> not re-projected. Third-party lookups it may mention (ipapi.co, public STUN)
> are gone (`72346ee`). D8 is undecided.

> **Status 2026-10-17:** the shard publish is now incremental (`publishLocalData`, a WeakSet of published blocks), the `snapshots` topic is deleted and the legacy `blocks/0..3` messages are ignored. The other topics are unchanged pending D8.

> **Status, 2026-10-17** (the report below is unchanged; check the code first).
> `acceptPresence` now applies beacons to discovered providers too, and
> `PresenceStore.get` has a caller (`applyKnownPresence`, re-applied after each
> discovery refresh); the store is swept (`sweepObservations`). Security
> findings 1 and 2 are fixed (`provableOwnerOf`, fail closed — delete's
> bookkeeping gated too on 2026-10-17; keys and URLs no longer taken from
> gossip). **Residual of 2, not fixed:** a relay announcing its *own* address
> is still accepted and can be drawn as an attester candidate — the
> baked/operator-only attester rule recommended below is not implemented (ties
> to PROPOSALS D0). The M2 prediction was overtaken: after the cross-shard
> address fix, T9 steps 3+4 pass. The topology changes remain proposals.

Sim: `src/engine/sim/presence-scope.ts` + `presence-scope.test.ts` (19 tests, pass; `npm run typecheck` clean). No existing file edited.

## 1. The problem in plain language

Three people:

- **Ana** uploads a photo from her phone.
- **Bogdan's** Raspberry Pi is one of the ten providers that hold it.
- **Carmen** wants to view the photo.

Bogdan's Pi gets a new address every time its tab reloads, because the smoke address is the libp2p peerId and no key is persisted (`createLibp2p` gets no `privateKey`). To reach the Pi, Ana (to spot-check it) and Carmen (to read from it) have to learn that current address.

Today the Pi shouts the address to **the whole network** on the global `storage/receipts` topic. Every phone on Earth receives every provider's shout, whether or not it will ever talk to that provider. And the shout still fails to arrive where it is needed. A received beacon is applied only to providers whose chain the node holds (`acceptPresence` → `ledger.storageProviders` = `providerLedger.providers`, same-shard only). A provider found through `GET /providers` always has `smokeAddr: undefined` (`foldProviderBlocks`). With 4096 shards, Bogdan is almost never on Ana's shard. So:

- Ana cannot spot-check, calibrate or `proveCustody` against him (`runSpotChecks` and `calibrateProvider` both need `providerOf(pub)?.smokeAddr`).
- Her own copy is therefore never released.

This is a **regression from 2026-09-22**. Before that, discovery served the heartbeat block, and the heartbeat carried the address. T9 last passed on 2026-09-21 (TESTPLAN.md).

Carmen has **no route at all**. `retrieve()` races 8 addresses from a 256-entry LRU, and that LRU is filled by *global* gossip: peer-addrs, cache requests and receipts. Reading works in dev only because the network is small enough that everyone hears everyone. That is the free-rider CLAUDE.md warns about.

## 2. Inventory: what the code does today (verified)

The client subscribes in `Libp2pNetwork.start` (libp2p-network.ts ~779–805). The relay subscribes in `relay/server.ts` ~2068–2084, and **also mirrors every topic any peer subscribes to, and never unsubscribes** (`subscription-change`).

| Topic | Scope | Published, cadence (code) | Who actually needs it | Class / state |
|---|---|---|---|---|
| `storage/receipts`: **presence** | global | No timer. Sent at start (+5 s), register/deregister, every upload and delete (`announceFile`, `removeFileAnnouncement`, including non-providers), after every cache or replace, on rejoin, and **by every online provider on every delete request received** (`handleDeleteRequest` → `broadcastStorageStatsForLocalProviders`) | Uploader for the k it selects; owner for holders of its own CIDs; reader for holders of what it reads | **O(N²)** aggregate. `PresenceStore` is written and never read (`get` has 0 callers) and never swept |
| `storage/receipts`: cache + spot receipts | global | Self-receipt per cache or replace. Spot-check receipts for **every tracked CID × every confirmed holder** each round (`pollIntervalMs(1 h, pop)`) | Only the CID's owner (`handleReceipt` acts only `if (tracked)`). Others feed `cidToSmokeAddrs`, `addPeerFallback` and a per-provider `receipts` score map, which contradicts Fan-IN ("score only what you measured") | O(N). `receipts` and `cidToSmokeAddrs` are keyed by outsiders and have no remover |
| `storage/cache-requests` | global | Per upload; retried every 30 s with backoff; repair re-replications | The ≤30 named targets. Every other node only harvests `uploaderSmokeAddr` into its LRU (free-rider) | O(N). The signature covers only `cid:uploader:ts`, **not targets or `redundancyTarget`** |
| `storage/delete-requests` | global | Per withdrawal | Holders of those CIDs. Backstop exists: `/files` tombstone + `sweepWithdrawnContent` | O(N), and it triggers the presence storm |
| `storage/replace-requests` | global | Per edit | Holders of the old CID | O(N). **Security defect, see below** |
| `files` | global | **Every own record every 5 min**, plus a full burst on every `peer:connected`, plus the publish/confirm path | Relays only (`archiveFileRecord`). Clients discard foreign records and don't need their own echo | O(N × files) |
| `peer-addrs` | global | Every client every **15 s**, plus 3 per peer connect. The relay re-publishes **every cached connected peer on a 1.5 s debounce** whenever any peer-addrs arrives | `dialPeer` (browser mesh) and `addPeerFallback` (reader LRU). Smoke dialing uses `ws/{peerId}` and needs only the peerId | O(N), relay ×10. Relay `peerAddrCache` has no remover |
| `relays` | global | At start 1+R; **every client re-gossips every known relay every 20 min** | New clients learning relays | O(N·R). **Security defect, see below** |
| `generation` | global | Every client every **20 s** (`publishLocalData` → `publishGeneration`) | Nobody. Receivers drop anything unsigned; resets must be operator-signed | O(N), pure waste |
| `blocks/0..3`, `votes` | global | Only from the legacy receive loop (`autoReceive`, `voteIfConflict`), which nothing feeds | Nobody | **dead** |
| `lockouts` | global | On failed PIN | `isLockedOut`, read only by the legacy `voteIfConflict` and the legacy block drop | **dead** (the relay backoff is the real limit) |
| `snapshots` | global | At 1 GB of ledger growth | `applySnapshot` on an empty ledger. Superseded by the Slice 4c archive bootstrap; registers unverified account records | **dead / legacy** |
| `accounts` | publish-only | Every own account every 20 s | Relays (G1 directory) | O(1) per client; relay O(N)/20 s |
| `engine-blocks/{s}` (+ `delta-req`, `conflict`, `vote`) | shard | Writes, **plus every held block re-published every 20 s**. `publishLocalData(full)` ignores `full`, `lastPublishedAt` is never read, and a client ingests every valid block on a subscribed shard. Delta replies go out on the shard topic | Holders of that chain | O((N/S)²·online·chain), quadratic in shard size |
| `inbox/{pub16}`, `ws/{peerId}` | point-to-point | On a send; smoke WebRTC signalling | Recipient | Fine. The relay's mirror of them never unsubscribes |

**Security findings from the inventory. These are gates and come before any topology change.**

1. **Anyone can erase any file network-wide.** `handleReplaceRequest` verifies only that `ownerPub` signed the request. `ownerPub` is self-asserted, and the handler then deletes `oldCids` on **every node, holders included**, with no ownership check at all. So one message with a throwaway key removes all 10–30 replicas at once. `handleDeleteRequest` checks ownership only "if we have metadata". The uploader's own staging copy and every reader cache have none, so the same attack works on them.
2. **Gossip can redirect face enrolment.** The `relays` topic accepts **unsigned** announcements. `upsertKnownRelay` lets a new message **overwrite** `signingPub` and `faceVerifyUrl` for any address, including a real relay's. `collectAttestation` then POSTs the **raw face descriptor** to `faceVerifyUrl`. That is biometric exfiltration plus a denial of account creation. Every archive query also fans out to *every* known relay, uncapped, so fake announcements become request amplification.
3. Adjacent, outside stream D: the app's ledger is built without `trustedAttesters` (node.ts:143, `checkQuorum`), so any keypair's attestation counts. Please verify whether this is already known.

## 3. Hypotheses, inputs, results

**Inputs.**
- **MEASURED:** the byte sizes of real signed objects built with the engine keys (beacon 377 B, storage receipt 553 B, cache request 1,742 B at k=10 and 4,222 B at k=30, file announcement 370 B, peer-addrs 458 B, engine block on the wire ≈1,163 B), and the cadences listed above, read from the code and cited in the sim header. Chord lookup hops were measured on `ChordDht`: 4.0, 4.9 and 5.9 hops at 256, 1,024 and 4,096 nodes, i.e. ½·log₂n.
- **ASSUMED and swept:** online fraction 0.05 (0.01–0.2), provider fraction 0.1 (0.01–0.5), 3 sessions a day, 0.5 uploads a day, 50 own files (5–500), 0.05 deletes a day, gossip amplification 1 (1–5, where 5 is a gossipsub mesh with D=6), 3 subscribed shards, a 200-block chain, 2 posts a day.
- **DERIVED:** everything below. It is a **projection, not a measurement**.

**Results.** Bytes per day received by one online client:

| Users | Today, total | Presence (today) | peer-addrs | Shard re-publish | Recommended, non-shard | Recommended, shard residual |
|---|---|---|---|---|---|---|
| 10³ | 2.2 GB | 2.3 MB | 1.5 GB | 37 MB | 0.18 MB | 1.7 KB |
| 10⁵ | 310 GB | 1.2 GB | 150 GB | 90 GB | 0.83 MB | 0.17 MB |
| 10⁶ | 11 TB | 96 GB | 1.5 TB | 9 TB | 0.83 MB | 1.7 MB |
| 10¹⁰ | 9×10²⁰ B | 9×10¹⁸ B | 1.5×10¹⁶ B | 9×10²⁰ B | **0.83 MB** | **17 GB** |

- **H-D1 (at least linear): confirmed.** A 1 GB/day phone budget is exceeded at **~10³ users**, and at ≤10⁴ under every swept input (the test sweeps ten variants). The current topology is not phone-viable at a small town's worth of users. This is about access (P1), not only scale.
- **H-D2 (quadratic path): confirmed.** Presence grows 83× from 10⁵ to 10⁶. Set deletes to 0 and it is exactly 10×, so the delete-triggered beacon storm is the N² term.
- **H-D3 (presence isn't the biggest cost): confirmed at 10⁶.** Presence ranks at least 4th among global topics. The leaders are peer-addrs, then receipts and the file re-announce, and the shard re-publish outweighs all of them. By 10¹⁰ the N² term makes presence the largest *global* topic.
- **H-D4 (recommended topology flat outside the shard residual): confirmed** for non-shard topics, flat from 10⁵ to 10¹⁰ at 0.83 MB/day. The **shard residual is not solved.** An incremental publish still costs 17 GB/day at 10¹⁰, which is O(N/shards). Making the publish incremental is still worth ~10⁹×.
- **H-D5 (PresenceStore leak): confirmed.** As wired, 200 live providers with 20 new keys a day leave **>3×** the live count after a month. Calling its own `sweep` on a TTL keeps it at <1.2× live.
- **Relay cost of serving presence (DERIVED):** rendezvous-replicated ×3, one relay holds ~15k beacons (5.7 MB) and takes ~1.6 POST/s and ~2.5 GET/s, **flat in N**, because the fleet grows with clients.
- **Dev predictions, which Lucian can measure** (5 browsers, 1 relay): ~120 peer-addrs messages per minute per browser, of which ~20 are originals; 15 generation messages per minute, all dropped unread. Multiply the relay part by the number of relays a browser is connected to.

**Sensitivity.** The phone break-even moves between 3×10² and 3×10³ users across all swept inputs and never passes 10⁴. The ranking of presence flips only on the delete rate: at zero deletes it stays linear. The recommendation's flatness does not depend on any input, because every term in it is capped by own files, reads and selection. The DHT-to-on-demand ratio (≈8–17×) depends on log₂(provider count).

## 4. Options for presence

Who needs a provider's address: (i) an uploader, for the k providers it selects; (ii) a reader, for a few holders of a CID; (iii) an owner, for the holders of its own CIDs (spot checks, calibration, `proveCustody`).

| Option | Security | Performance per client (10¹⁰) | Decentralisation, P1/P3 | Verdict |
|---|---|---|---|---|
| **(a)** shard-scoped beacon | Same as today | **2.5 GB/day**. A shard is a partition, not an interest (ARCHITECTURE.md → Fan-IN). It still needs (b) to cross shards | Violates P3 at scale | Reject |
| **(b)** on-demand from relays: `/providers` carries the beacon, plus `GET /presence` | Signed by the provider, so a relay can withhold but not forge; union across ≥2 relays | **0.79 MB/day, flat** | Relay tier holds a rendezvous share (P3 ok). Not required: any relay works, and see (c) | **Adopt** |
| **(c)** point-to-point: the beacon rides the cache receipt and the read exchange | Same signature | 0 extra messages | Cannot serve a first contact or a reader | **Adopt as the complement** |
| **(d)** DHT provider records | Provider-signed. Kademlia Sybil/eclipse needs hardening | ~13 MB/day (½·log₂n measured). A holder republishes each CID about every 22 h (ASSUMED libp2p default), so a Pi holding 5k CIDs pays for that | Most decentralised. Today `kadDHT({clientMode:true})`, and browsers cannot be servers, so server-mode DHT nodes would be desktops, SBCs and relays | The **named long-term replacement**, not now |
| **(e)** a per-provider topic, subscribed to by interest | Same | 3.7 MB/day, but a relay mirrors O(providers) topics and never unsubscribes | Bounded per client, not per relay | Reject; (b) is cheaper and has no subscription state |

**Is a relay a required party under (b)?** No new dependency class is added. A browser already needs *a* relay for circuit relay, TURN and the `ws/{peerId}` smoke signalling. Any relay can answer; answers are self-verifying; clients ask ≥2 and take the union. Parties already in contact carry presence directly, per (c). By P3's rule this is written down (this report), structurally bounded (per-pub slot, TTL, batch cap), and has a named replacement, (d).

## 5. Recommendation: one topology — "ask, carry, tell only the parties"

**Presence.**
- A provider POSTs its signed beacon to its rendezvous relays (today, all of them). It does this at session start, on an address change, and every `PRESENCE_REFRESH_MS` (= `STORAGE_TICK_MS`, 4 h).
- A relay keeps the latest beacon per pub, only for pubs with a live register block, and expires it after `PRESENCE_TTL_MS` (= `MAX_OFFLINE_MS`, 12 h) with `PresenceStore.sweep`.
- `/providers` returns the beacon next to the register block, and `foldProviderBlocks` merges its `smokeAddr` after verifying it. This fixes the cross-shard regression.
- The cache receipt to the uploader carries the beacon.
- Client side: `acceptPresence` applies to discovered providers too; `PresenceStore.get` becomes the address source; sweep is wired.
- Presence leaves `storage/receipts` entirely.

**Reader routing.** `GET /holders?cid=` returns the owner-signed assignment (targets), the provider-signed acceptances, and each holder's presence, capped at `MAX_REPLICA_TARGET`. A holder is listed only if the owner assigned it (the owner is taken from the signed `/files` record), which prevents squatting. This replaces the LRU free-ride.

**Other topics.**
- Cache requests go point-to-point to the targets (`pushBlocksToProviders` already dials them), and the assignment is POSTed to relays.
- Cache receipts go point-to-point to the uploader, over the smoke `/receipt` path that already exists for read receipts, and are also POSTed to relays (the acceptance half of `/holders`). Spot-check receipts are **not published**.
- Delete and replace go point-to-point to the confirmed holders, plus the existing `/files` tombstone.
- `files`: clients stop subscribing; re-announce only until `confirmAnnouncement` succeeds.
- **Deleted:** `peer-addrs` (and the relay cache and re-broadcast), `generation`'s 20 s publish, `votes`, `blocks/0..3`, `lockouts`, `snapshots`, and the delete-triggered beacon storm.
- `relays`: only announcements signed by the relay itself; no client echo. Gossip never sets `signingPub` or `faceVerifyUrl`; attesters come from the baked/operator set only; known relays are capped.
- Shard topic: incremental publish (own new blocks only); delta replies over HTTP. The O(N/S) subscription is left to Phase 4, flagged.

**Migration order.**
0. **Security gates:** an ownership check on replace; delete refuses when ownership cannot be verified; the relays-topic fixes.
1. Delete the dead topics and the pure waste (generation 20 s, the delete→beacon storm, the spot-receipt gossip, clients' `files` subscription).
2. Incremental shard publish.
3. Presence endpoints; merge into discovery; remove it from gossip.
4. `/holders`, then point-to-point cache request, receipt, delete and replace; then unsubscribe from those topics.
5. Delete `peer-addrs` once `/holders` serves readers. First measure whether any browser-to-browser libp2p connections exist in dev.
6. `relays` → relay-signed only.
7. Later: DHT provider records.

Nothing here is consensus-visible and no wipe is needed. Mixed versions do break during the transition, so restart all nodes per step (dev mode).

**Enumerate the readers first.** Every broadcast to be stopped, and who reads it today:

- `storage/receipts`:
  - owner's `handleReceipt` (confirmed set, liveness, handoff/release) → point-to-point plus `/holders`;
  - `cidToSmokeAddrs` and `addPeerFallback` → `/holders`;
  - third-party `receipts` score map → dropped by design (Fan-IN; T8 already expects "—");
  - `onProviderReachable` retry → a presence refresh on dial failure.
- `cache-requests`: `handleCacheRequest` at the targets → point-to-point; every node's `addPeerFallback(uploaderSmokeAddr)` → `/holders` (a staging owner is listed as a source).
- `delete`/`replace`: holders → point-to-point plus the `/files` tombstone sweep; reader caches → the tombstone check on the `/files` lookup; the beacon storm → deleted.
- `files`: the relay archive → POST, or publish-only.
- `peer-addrs`: `dialPeer` → circuit address from (relay, peerId); `addPeerFallback` → `/holders`; the relay `peerAddrCache` → deleted.
- `generation`: nobody (unsigned is dropped).
- `lockouts`, `votes`, `blocks`, `snapshots`: legacy paths only.

**What would change my mind:**
- live measurement showing real gossipsub dedup/IDONTWANT keeping peer-addrs cheap. It would not rescue O(N);
- Stream C requiring third-party spot-check testimony for liveness. It would then need a bounded query, not a topic;
- browsers gaining server-mode DHT viability, which would bring (d) forward.

**We do not know yet** (measurements I ask Lucian to run):
- **M1:** per-topic message counts per minute in one dev browser, with 2 and 5 browsers. Prediction: ~120/min peer-addrs and 15/min generation at 5 browsers.
- **M2:** re-run T9 (`e2e/custody.spec.ts`). Prediction: "Released own copy" **never appears** when the holders are on other shards.
- **M3:** during T9, log `isAuthoritative(pub)` and the `smokeAddr` source for each confirmed holder.

## 6. Interfaces

**ADDS**
- Relay endpoints:
  - `POST /presence` — body `SignedPresence` (`presence-v1`, unchanged); per-IP and per-pub limit; accepted only for a pub with a live `storage-register`; ts ≤ now + 60 s.
  - `GET /presence?pubs=` — ≤50.
  - `GET /providers` — each row gains an optional `presence: SignedPresence`.
  - `POST /holders` — takes the assignment or an acceptance.
  - `GET /holders?cid=` — ≤`MAX_REPLICA_TARGET` holders, each with presence.
  - `GET /relays` — relay-self-signed.
- Message: the cache request's signed payload becomes `cache-v2|cid|uploaderPub|ts|sorted(targets)|redundancyTarget|additionalCids`. Today's payload leaves the targets and the target unsigned.
- Message: a cache/acceptance receipt sent point-to-point over the smoke `/receipt` route (existing route, new type), carrying the provider's `SignedPresence`.
- Constants: `PRESENCE_REFRESH_MS = STORAGE_TICK_MS`, `PRESENCE_TTL_MS = MAX_OFFLINE_MS`, `PRESENCE_BATCH = 50`.

**REMOVES**
- Gossip topics: `peer-addrs`, `generation` (periodic publish), `votes`, `blocks/0..3`, `lockouts`, `snapshots`, and clients' subscriptions to `storage/receipts`, `storage/cache-requests`, `storage/delete-requests`, `storage/replace-requests` and `files`.

**UNCHANGED**
- Blocks, `StoragePayload`, the settle block, `validate()`, identity, block timestamps. Nothing here is consensus-visible.
- The beacon's `ts` is bounded only by the receiver's `maxSkew` (60 s) and the TTL; it never enters a block.

**ASSUMES about the other streams**
- **Stream C:** liveness never consumes presence and does not need gossiped third-party spot-check receipts. Acceptance receipts reach the uploader point-to-point or via `/holders`, and C decides whether one renews anything.
- **Stream A:** `storedBytes` (in the beacon and the self-receipt) stays display-only and is never priced.
- **Streams A and B:** no stream relies on any global topic listed as removed.
