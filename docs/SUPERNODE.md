# Super-node / relay operations

> **Current topology (2026-12-26): two cloudify relays**, `neuron-relay-1` and
> `neuron-relay-2` ([CLOUD.md → Relay boxes](CLOUD.md#relay-boxes)), rebuilt from
> zero that day. A rebuild
> ([CLOUD.md → Rebuild checklist](CLOUD.md#rebuild-checklist)) gets new IPs and
> new identities, so every IP and peerId below is a placeholder. `npm run dev`
> adds its own local relay; `LOCAL_ONLY=1` makes that the whole network.
>
> **Shape (since 2026-12-19): TLS on a nip.io name, federation on raw TCP.**
> Provisioning is [`scripts/setup-relay-box.sh`](../scripts/setup-relay-box.sh),
> which also puts Caddy on 443 (*TLS termination* below): browsers dial
> `/dns4/<a-b-c-d>.nip.io/tcp/443/wss/http-path/relay-ws/p2p/<id>` and call
> `https://<a-b-c-d>.nip.io`, from `http://localhost` and https pages alike;
> relays federate over `/ip4/<ip>/tcp/9091` and reach each other's API at
> `http://<ip>:9092`. The plain ports are still public. A real domain only
> changes the hostname. Test matrix: [TESTPLAN.md](TESTPLAN.md).

One process (`relay/server.ts`, a short entry that wires one module per concern
under `relay/`) plays three roles:

| Role | What it does |
|------|--------------|
| **Relay** | libp2p circuit-relay v2 + GossipSub routing so browsers behind NAT reach each other. Mirrors every `neuronchain/<ver>/*` topic a peer subscribes to, so it forwards the dynamic per-shard + inbox topics. |
| **Attester** | Judges a streamed camera session or spot-checks another relay's (`/judge/*`, D14) and signs engine personhood attestations over `deriveCommitment(nullifier, accountId)`, and custodies one Shamir share of each attested account's recovery secret. One-human-one-account via face match + nullifier. |
| **Archival super-node** | Persists every engine block, account record and file record it sees (`ARCHIVE`), and serves them through the verified archive queries and account-chain **delta requests** — the durable holder that makes recovery-after-wipe work. |

> **No relay is canonical.** Every relay is an opt-in archive; a full mirror is
> a durability bonus, never load-bearing (see *Scaling*).

Where things live:

| Module(s) | Owns |
|---|---|
| `config.ts` | every environment variable and shared constant |
| `http.ts`, `routes-archive.ts`, `routes-identity.ts`, `http-util.ts` | the HTTP API (router, archive queries, attestation/recovery/key-blob, body parsing) |
| `rate-limit.ts` | client IP and the per-IP windows |
| `face.ts`, `face-slots.ts`, `face-rebind.ts`, `usernames.ts`, `attest.ts` | face DB + the raw-descriptor match gates, provisional slots, the face rebind, username registry, issuing an attestation |
| `judge/` | the D14 liveness judge and spot-check: tickets, sessions, detector workers |
| `recovery.ts`, `keyblobs.ts` | recovery shares + release backoff, key-blob archive |
| `accounts.ts`, `files.ts`, `engine-blocks.ts`, `engine-row-store.ts`, `block-queries.ts` | the three archives, the block store's indexes and the queries over them |
| `checkpoints.ts`, `send-outcomes.ts`, `sub-cuts.ts`, `ubi-pot.ts` | checkpoint cosigning and the referee's records (D19, D21, D25, the UBI pot) |
| `holder-lists.ts` | owners' signed lists of who holds a public file (D32 (a)) |
| `backfill.ts`, `backfill-limiter.ts`, `generation.ts` | demand-driven backfill, operators + reset epoch + the wipe |
| `presence.ts` | providers' signed presence beacons (in memory) and `/presence` |
| `attendance.ts` | which devices were there each day, and the day's number that will draw the checkers, `/day` (ARCHITECTURE §8.2; logged only) |
| `day-checks.ts` | which holders a drawn person's device checks today, `/seats`; their signed results, `/check-result`; once a day, how many holders would have been paid (logged only) |
| `calibration.ts` | probers' signed calibration results and their open blocks (in memory) and `/calibration` (D11) |
| `p2p.ts`, `topic-mirror.ts`, `smoke-hub.ts`, `turn.ts` | libp2p node and gossip handlers, which peer topics are mirrored (and dropped), the `/smoke-hub` WebSocket, TURN credentials |
| `persist.ts`, `identity-keys.ts` | crash-safe writes, peer / signing / attester keys |

`relay/` is typechecked (`tsconfig.relay.json`, part of `npm run typecheck`) and
its pure parts are unit-tested (`relay/*.test.ts`). The HTTP routes and the p2p
wiring are exercised only by the live probes (`scripts/g1-resolve-smoke.mts`,
`scripts/backfill-smoke.mts`).

---

## Ports

| Port | Purpose | The boxes today | Target |
|------|---------|-----------------|--------|
| `80/tcp` | Caddy: ACME HTTP-01 + redirect to https | public | public |
| `443/tcp` | Caddy: `https://<host>` → 9092, `wss://<host>/relay-ws` → 9090 — what browsers use | public | public |
| `9090/tcp` (`PORT`) | libp2p **WebSocket** listener (plain `ws`) | public (only stale cached addrs use it) | localhost-only |
| `9091/tcp` (`PORT+1`) | libp2p **plain TCP** listener — relay-to-relay federation (`PEER_RELAYS` = `/ip4/<ip>/tcp/9091/p2p/<peerId>`) | public (the other relays must reach it) | open to peer relays only, or federate over the `wss` path instead |
| `9092/tcp` (`PORT+2`) | HTTP API (below) + the `/smoke-hub` WS | public — **peer relays still call it** (*TLS termination*) | localhost-only |
| `3478/udp+tcp` | **STUN + TURN** (coturn, a separate daemon installed by `setup-relay-box.sh`) | public | public |
| `49160–49200/udp` | TURN relay ports | public | public |

Security group `neuron-relay` opens all of the above (CLOUD.md). **coturn is
the clients' STUN server as well as their TURN**: a client derives
`stun:<relay-host>:3478` from each baked bootstrap address
(`src/network/smoke/ice.ts`) and uses no third party. A box set up with
`SETUP_TURN=0` therefore offers neither — `/turn-credentials` answers 404 and
that host's STUN URL goes unanswered. The target is 9090/9092
**localhost-only** with only Caddy (80/443) facing the public — *TLS
termination* lists what that still needs.

**A port conflict is fatal, on purpose.** The relay takes `PORT+2` before it opens any
file, answers nobody until its stores are loaded, and keeps the port until the process
ends. If it cannot bind it, it logs `[Relay] FATAL: HTTP API cannot listen on port …` and exits 1
(usually a second relay instance holds the ports); pm2 restarts it, and a
persistent conflict shows as a climbing restart count, then status `errored`.
A *libp2p* start failure is not fatal: the HTTP API stays up and `/relay-info`
reports `ready: false`.

---

## HTTP API (port 9092)

Everything a client needs that gossip cannot give it on demand. **All of it is
untrusted**: every response is self-certifying (account-signed records,
account-signed blocks, Merkle inclusion proofs) and re-verified client-side, so
a relay can *serve* or *withhold*, never forge. That is what lets the archive
tier answer queries without becoming an authority. (The one exception is the
recovery-share release, a judged session with purpose `recovery`, below.)

GET routes take query parameters only (no CORS preflight); `network` is
`mainnet` or, for any other value, `testnet`. The JSON POST routes take the
network in an `x-network` header.

| Route | Answers | Verified by the client with |
|---|---|---|
| `GET /relay-info` (exact path) | `ready` (p2p layer dialable yet), `peerId`, `multiaddrs`, `wsPort`, `signingPub`, `bootstrapAddr` + `faceVerifyUrl` (the wss address and `https://<host>` when `TLS_HOST` is set, else empty — informational, see *TLS termination*), `operators`, `generation`. Always 200 | — (bootstrap/discovery; the reset epoch is cross-checked against the other relays, see *Resets*) |
| `GET /resolve?username=\|pub=&network=` | one account record (**G1** directory tier), else 404. The directory holds a record only for an account whose **attested open this relay has archived** (S40 (c), since 2026-12-20); one that arrives first waits in a bounded pending set and is admitted when the open lands, and a pending record is never served. By `pub`: that record. By `username`: if this relay's **attested registry** names an account for it, that account's record and no other (final — a gossiped self-signed record for the same name is never served in its place); if the name is not attested here, a record only when **exactly one** account claims it, and nothing when two or more do | record self-signs `account:{pub}:{username}:{createdAt}:{faceMapHash}` with the account's engine key |
| `GET /pending-sends?pub=&network=&of=…` | `{ headIndex, whole, sends[], devices? }` — transfers addressed to `pub` that its chain here has not claimed, at most 200 and shared out between the people who sent them (ARCHITECTURE §11.1), and the claimed ones named by `of` (at most 50: a recovered device needs their senders), plus the archive's head index for `pub`'s own chain, how far that chain is here without a gap (its owner sends again what is missing), and the keys of `pub`'s devices (at most 16; absent if none), so an owner learns of one added elsewhere | a hint only: each send is then pulled/proven; `headIndex` gates claiming (see below); a device is taken only on its first block, fetched with `/providers?pub=`, which the owner's key signed (`network/node/own-devices.ts`) |
| `GET /claims?network=&of=…` | `{ claims[] }` — for a sender: of the sends named by `of` (at most 50), the recipients' own receives (base64 of the binary encoding), so its app stops listing them as waiting |
| `GET /head-proof?pub=&send=&network=` | counterparty proof packet (**G2**): `{open, head, send, history[], anchorParent?, custody?}` blocks (base64 of the binary encoding) with two RFC-6962 audit paths (hex) — `history` runs from the sender's latest checkpoint (or open) through the send's parent; 404 `chain incomplete or send unknown`; 409 when that history exceeds 1,024 blocks (the sender must checkpoint); 410 when this referee recalled or pooled the send (D21; `/pending-sends` omits such sends) | `verifyPacket` — verified-human genesis, signed head, send inclusion, every step since the anchor, the send covered by the anchor's cosigned credit (D19); for an `nft-send`, custody of the token (`custody`: its inclusion in the anchor's `tokensRoot`, D24) |
| `POST /checkpoint` `{network, pub, through, hash, reserved?, locked?, from, ts, sig}` | signed by the account alone (`checkpointAskPayload`), since what is signed about its storage lock is remembered (`.relay-unseen-locks.json`). This relay's cosignature on `pub`'s chain through its head (ARCHITECTURE §4.6): `{statement (base64), cosig}` computed by the relay's OWN replay of its archive (full holder rules, D16, its own D21 commitments voiding receives), with D21's `pooled` (own sends unclaimed for 10 years, committed as pool before signing) and `ubi`/`ubiThrough` (its pot table), signed with its baked attester key. `reserved` and `locked` are what the lock should be; without them it stays. 400 malformed or not fresh; 403 not the account's signature; 404 not validated that far (frozen, refused, not archived); 409 another block at that index or a later block archived (a checkpoint there would fork its author), a lock the rule refuses, or another device of the account asked within a minute; 429 over 10/min per IP | the client combines only identical statements from distinct designated signers; `checkLinkedBlock` → `checkpointBlockError` on every holder |
| `GET /checkpoint-start?pub=&network=`, `GET /checkpoint-earlier?hash=&network=` | what a node needs to hold `pub`'s chain from its latest permanent checkpoint on, and one earlier block with its proof (ARCHITECTURE §4.6). Shares `/checkpoint`'s 10/min per IP |
| `POST /recall` `{network, sendHash, ts, sig}` | D21 referee (ARCHITECTURE §4.6 *D21*): this relay's cosignature on a recall outcome for the sender's own send, `{cosig}`. Checked before anything is committed: policy can referee (2k > n, else 503); the send archived here (404); `sig` by the send's author over `recallRequestPayload`, `ts` within 5 min (403/400); no claim or pool committed here (409 `{kind}`); `now ≥ max(send.ts, first sight here) + 360 days` (425 `{eligibleAt}`). The recall is persisted (`.relay-send-outcomes.log`) BEFORE the cosignature is returned; re-asking re-signs. 429 shared with `/checkpoint` | `recallBlockError` on every holder (k cosignatures, horizon by the sender's own timestamps) |
| `POST /sub-cut` `{network, main, sub, cutIndex, cutHash, ts, sig}` | D25 referee (ARCHITECTURE §10.7): this relay's cosignature on where a main cuts its sub-account, `{cosig}`. Checked before anything is committed: policy can referee (else 503); `sig` by the main over `subCutRequestPayload`, `ts` within 5 min (403/400); the sub is that main's and the cut block is archived here (404); nothing this relay checkpointed or saw claimed lies above the cut (409 `{floor}` — the client catches up on the sub and asks again). Persisted (`.relay-sub-cuts.json`) BEFORE the cosignature is returned, 503 if it cannot be. 429 shared with `/checkpoint` | `subCutBlockError` on every holder |
| `GET /outcome?network=&send=` | this referee's signed answer `{network, sendHash, kind: none\|claim\|recall\|pool, at, signer, sig}`. Peers read it to convert a tentative recall/pool that can no longer reach k to claim (5-min sweep, ≤ 64 per sweep); clients read it before claiming a send past the recall horizon. What it tells is on disk before it leaves (503 if it cannot be). 429 over 120/min per IP | `outcomeAnswerValid`: designated signer, signature over the rebuilt payload |
| `GET /token?id=&network=` | an NFT's mint proof (**G2**): the MINTER's open + head + `nft-mint` blocks with audit paths; 404 when unknown | `verifyMintProof` — token id match, mint inclusion on a verified-human chain |
| `GET /block?hash=&network=` | one archived block (`{ block }`, base64 of its binary encoding — ARCHITECTURE §4.1.1), for explorer search; 404 when unknown | content hash + account signature; display-only, never applied to the ledger |
| `GET /providers?network=&limit=&salt=` | storage providers this archive **lists** — registered, its attested open archived here, and a presence beacon heard within `DISCOVERY_LISTED_MS` (90 min; the 10-min presence sweep unlists the silent, the next beacon relists, the register block stays archived; empty after a restart until providers re-post) — `limit` of them from the asker's `salt` on the keyed ring (T4): each one's latest `storage-register`, base64 of the binary block, plus recent `storage-deregister` **tombstones** (clients take the union across relays, so omitting a departed provider is not enough — one relay still serving the stale register would resurrect it). Default 20, cap 50; departures take no slot and stop being served after 2 × `MAX_OFFLINE_MS`. Only these two block types are decoded — `storage-settle` blocks carry receipts, and decoding them per request would be an amplifier. Addresses and bytes held are not here: they travel in the provider's signed off-chain **presence beacon** (`content/presence.ts`) | each block verified client-side (`foldProviderBlocks`) — the relay serves the PROVIDER's own signatures, so it can choose what to show but cannot invent, inflate or forge. Ask several relays for the union |
| `GET /providers?network=&pub=…&pub=…` | `{ blocks: [], genesis }` — which human is behind each named account: its genesis block, and its main's for a sub-account; ≤ 50 names (400 otherwise). Clients count a provider as a copy only once this is shown (D33.2) | `content/holder-proof.ts`: the open rule and the main key's delegation. A relay that leaves one out only delays the count; all are asked |
| `GET /files?network=[&cid=][&owner=][&withdrawn=1][&limit=][&holders=1]` | `{ records, total }`, and with `cid` + `holders=1` also `lists` (≤ 5 holder lists of live uploaders, one per human, whose records are added to `records`) — file records this archive holds; `total` is **this archive's** live-file count, never a network total. Default 50, cap 200. Withdrawals are served as tombstones (`removed: true`), because absence cannot tell a holder a file was withdrawn; `withdrawn=1` returns ONLY those — how a provider learns to drop content the owner deleted while it was not listening. A tombstone is retained for 730 × `STORAGE_EPOCH_MS` (two years at production timing) and then retired | each record verified client-side (`foldFileRecords`), which REBUILDS the signed payload from the record's own fields — so a relay cannot invent a file, inflate a size, or attribute one to the wrong account |
| `POST /holders` | store an owner's signed holder list `{ cid, owner, timestamp, holders, standIns, parts, signature }` (+ `x-network`; D32 (a), ARCHITECTURE §8.5): at least one holder in ascending order, 30 engine keys with the stand-ins, ≤ 2,688 B. Newest per (network, CID, owner) wins (older = 200 `stored: false`). 400 malformed, marked private, dated > 5 min ahead or older than a year; 403 bad signature; 404 when the owner's live file record or attested open is not archived here (the client tries again on its own tick). A 200 is said once the list is on disk; 503 if it could not be written. ≤ 20,000 lists, evicted from the humans holding most (sub-accounts count as their main); erased with the file's withdrawal, at a year, or by a wipe | the client verifies the signature and the owner's record again: a relay can withhold a list, never forge one |
| `POST /presence` | store a holder's own signed presence beacon `{ beacon: { pub, smokeAddr?, countryCode?, capacityGB?, storedBytes?, ts }, signature }` (D8 — this replaced the global `storage/receipts` topic). Only the signed fields are kept; `backings` + `backingsSignature` beside the beacon (the device keys that prove two accounts share one device) are kept only if the provider signed them; newest `ts` per signer wins (an older one is a 200 no-op); held in memory for `MAX_OFFLINE_MS` (one lease), at most 100,000 beacons (oldest evicted), cleared by a wipe. 400 malformed, more than 60 s ahead, or older than one lease; 403 not signed by `pub`; **404 `{ code: 'no-attested-open' }`** — `pub`'s attested open is not archived here (yet): since 2026-12-20 (§13 S40) a beacon is held only for an account whose index-0 open passed the open rule on this relay (or a device whose sub-open its attested main signed, ≤ 16 per main), not for a self-signed directory record. The client re-posts the same envelope to that relay after 15 s, 60 s and 5 min; if this relay holds the account's directory record but not its open, it also asks peers for the chain (backfill limiter). Each sweep (10 min) logs `[Presence] posts: <result> <count>… \| held N \| re-post gaps (periods): n= p50= p90= p99= max= >1.5: >2: >3:` — counts only, the `DISCOVERY_LISTED_MS` measurement | — (the client re-verifies every beacon it is served) |
| `GET /presence?network=&pub=…&pub=…` | `{ beacons, got? }` — the newest beacon held for each named account, 1–64 accounts per request (400 otherwise); nothing for an account with no beacon. `got` is `{ by, ts, of: [[pub, bytes], …], out, kept, sig }`; `of`: what newly came onto the signed shelves of the person behind each lately, halved every week, signed over the question by a relay that is a referee and has counted something (`day-pay.ts` → `gotAnswer`), so that picking is first in, first out; it proves nothing and only orders. `out` names those that were on and did not pass on seven of the last 30 days: the app gives them new files last, when every referee says so. `kept`: what the person behind each was lately shown to keep for others, which is how far its offer is believed. Never enumerable: a caller must name whom it asks about | `verifyStorageMsg` over `presencePayload` against the named account's engine key (`ProviderPresence.accept`) — a relay can withhold a beacon or serve an older one, never forge one. Ask several relays |
| `GET /day?network=&day=` | `{ list, value? }` — the devices this relay heard for 16 hours of the day before (day = days since 1970), each with its person and its signed offer to check, signed by the relay; and its VRF value, once it holds every other relay's list. 404 for a day it signed nothing on; three days are kept. **For the relays in `PEER_RELAYS` only** (403): it says who was on for most of a day | the peers, each minute until the day has its number (`relay/attendance.ts`) |
| `GET /day-first?network=&pub=…` | the first block of each named device, as archived here (its opening, which says whose it is): for a relay that finds a device on this one's list which it does not know. It checks the block itself. **For the relays in `PEER_RELAYS` only** (403) | the peers, when a list names somebody they cannot place (`relay/attendance.ts`) |
| `GET /open-log?network=&day=[&leaf=\|&pub=][&by=]` | this relay's signed head `{network, attester, period, size, root, sig}` of the log of accounts it judged, as the day began (60 days back); with `leaf` or `pub` also one entry, `{index, open, proof}`. 60/min per IP, other relays uncounted | the other relays, once a day; an auditor; a person who wants to see that they are counted (`relay/open-log.ts`) |
| `POST /link` `{id, box}`, `GET /link?id=` | a sealed note between two devices of one person, while one is added to the other's account; `{box}`, or `{}` while there is none. In memory for 10 minutes, 1,000 characters, 5,000 at most and 12 of one address; the first under an id stands (409). 20 and 150 a minute per IP | the two devices (`src/app/device-link.ts`) |
| `GET /votes?network=&ts=` | what is being voted on, what waits for backers and how votes ended, signed over the asker's `ts` (`x-referee`, `x-referee-sig`). With `vote=&person=&sig=` also: how this relay counted that person, with its proof, told only to who signs with that account's key (403), for 30 days. 60/min per IP | every app, at its start and every 3 hours (`relay/votes.ts`, D30) |
| `POST /vote` `{network, proposal?, backing?, ballot?, used?}` | each is signed by the one it speaks for; 400 says what is wrong. 60/min per IP | the app, when its person votes, proposes or backs; while a vote is open also once a day |
| `GET /vote-sync?network=[&part=&after=[&day=][&vote=]]` | picks, counts and what is open; with `part`, a page of the `proposals`, the `backing`, the `ballots` and "used today" statements of a day (`used`; `seen`: only who it was), the people this relay counts as its own in a vote (`mine`), or the first blocks of some accounts (`opens`). **For the relays in `PEER_RELAYS` only** (403): it says who used the software | the other relays, every 10 minutes, and once for each day |
| `GET /labels?network=&ts=&of=…` | how many people say what about 1 to 50 accounts (`a:<pub>`) and public files (`f:<cid>`): `{ day, of: [[subject, [{ label, people, lately, self }]], …] }`, signed over the asker's `ts` (`x-referee`, `x-referee-sig`); 1 stands for fewer than five, and what is not known here is left out. Counted once a day; 503 before the first count. 60/min per IP, together with `/my-labels` | every app, where it shows an account or a public file (`relay/labels.ts`, D37) |
| `POST /label` `{network, label}` | a person's signed label, or taking it back; 400 says what is wrong. 60/min per IP | the app, when its person says something |
| `GET /my-labels?network=&pub=&ts=&sig=` | what this person has said, from any of their devices; signed by one of them within five minutes, and told to nobody else (403) | the app, under Accounts |
| `GET /label-sync?network=&after=` | what came or changed after that number, each as it was signed. **For the relays in `PEER_RELAYS` only** (403): it says who said what | the other relays, every 10 minutes, and once a day from the beginning |
| `GET /seats?network=&pub=&ts=&sig=` | `{ seats: [{ network, day, holder, checker, person, referee, sig }] }` — the holders this device's person is drawn to check today, at most 50 at once, each signed by this relay's attester key; those already reported are left out. The question is signed by the device itself (403), for who checks whom is told to nobody else. 30 a minute and address, together with the next | each storing device, hourly (`network/storage/day-checks.ts`) |
| `POST /check-result` | one checker's signed result for one holder and day: `pass`, `fail` or `nothing`. Taken only from a person drawn for that holder, for today or yesterday; the first of each person stands. 503 while this relay, a referee, has not worked out yet who was drawn, as just after a start: the checker keeps the result and tells it again in its next hour. 403 (not drawn) and 400 are final; a relay that is no referee, or that was off when the day began and so signed no list for it, answers 403. An hour after midnight UTC, or later after a start or a cut line (22:30 at the latest; *After an outage over midnight*, below), the log says `[Checks] <network> <day>: n of m checked holder(s) would be paid…`, and how many more offered space and have no result. From 20 people on, two passes and no fail make a day the statement pays | the same |
| `POST /lines` | an owner's signed lines (+ `x-network`): per holder, how many bytes of its files that one keeps and the root over their names, never a name. No more together than what the owner's lock still pays for, or the free 10 GB if that is more, lines given up in the last two days included; once the lock pays nothing, lines end when together over the free 10 GB or older than 400 days; 2,000 holders an owner and 4,000 lines a person (409); one person changes at most 6,000 lines a day, new ones and ends not counted; dated within ten minutes of this clock (400). On disk before the answer, or 503. 30 a minute and address, together with the next three | owners' devices; the daily statement (`relay/day-pay.ts`) |
| `POST /shelf` | a holder's signed root of the day over all its lines, one a day; another for the same day, or a line no owner gave, is refused (409) | the checks of that day |
| `GET /my-pay?network=&pub=&ts=&sig=` | `{ held, given, shelf, since, pay? }` — a device's lines, those it gave, since when this relay keeps lines, and its person's pay by period and the last one collected (`through`). `held=0` leaves the lines out. The question is signed by the device (403) and the answer by this relay (`x-referee`, `x-referee-sig`), for a device counts referees, not addresses | each storing device (`network/storage/pay-relays.ts`) |
| `GET /day-pay?…`, `GET /shelf-day?…` | the referees' daily statements and closed periods; a shelf with its lines, for one whose disk lost it. **For the relays in `PEER_RELAYS` only** (403) | the peers, each minute (`relay/day-pay.ts`) |
| `POST /own-…` | below 20 people: this relay's own check of a holder's shelf (`relay/own-checks.ts`) | storing devices |
| `POST /calibration` | a prober's signed result `{ result: { network, prober, provider, size: 'small', knee, ceiling, judged, samples, ts[, throughput: { bytesPerSec, bytes, samples }] }, signature, open }` (+ `x-network`; D11). `throughput` is the large-file half (signed as `probe-result-v2`; integers; `bytes` ≥ 128 KiB, ≤ one block; `samples` ≥ 3) — held and served with the rest of the result, counted by the client under the same rules. `open` is the prober's own open block (base64 binary), checked under the admission rule (`attestedOpenFor`); a prober whose open is already held may omit it. Refused: malformed (400), another network (400), a provider probing itself (400), dated > 60 s ahead (400), older than one window — 24 h (400), bad signature (403), unattested (403). Newest `ts` per (provider, prober) wins (older = 200 no-op); ≤ 8 probers per provider, the lowest `H(salt ‖ provider ‖ prober)` under this relay's secret per-process salt — a better-ranked prober displaces the worst, never a fresher result (200 `stored:false` when crowded; S39 (b)); ≤ 512 results held per prober (429 past it — one attested account cannot fill the store with made-up provider keys); ≤ 50,000 results in all; swept on the 10-min timer; cleared by a wipe | `checkSignedProbeResult` + `attestedOpenText` again on the client (`CalibrationBook.ingest`) — a relay can withhold a result, never forge one |
| `GET /calibration?network=&provider=…&provider=…` | `{ results, opens }` — the held results about each named provider (still in the window) and the open block of each prober they name; 1–64 providers per request (400 otherwise). Never enumerable | as above; the client unions every relay's answer and tries every relay's candidate open per prober |
| `POST /judge/ticket` | **open:** `{ accountId, requestCommit, ts, sig }` (+ `x-network`; `sig` = the ACCOUNT key's signature over (network, accountId, requestCommit, ts), `ts` within ±2 min — S38 (f)) → this relay's signed pick ticket `{ attesterPub, purpose: 'open', network, accountId, requestCommit, nonce, issuedAt, expiresAt, ephPub: '', sig }` (D14). One live open ticket per account (a new signed request replaces it; a repeat of the live request returns the same ticket). 403 when the signature is not the account key's. **recovery:** `{ purpose: 'recovery', accountId, requestCommit, ephPub }` — unsigned (the person recovering holds no key), `ephPub` an uncompressed P-256 key the share will be wrapped to, signed into the ticket; issued only when this relay holds a share for the account (404 otherwise) that is not locked (429 + `retryAfterS`); keyed by (account, requestCommit), so it replaces nothing. Both: 400 malformed, 403 not an attester on that network, 429 over the per-address cap (one shared bucket), 503 at the ticket ceiling or when this relay does not judge | `verifyTicket` (`src/core/judge-protocol.ts`) for the purpose asked; the pick is recomputed by the client and both relays |
| `POST /judge/absent` | a session hello's body (+ `x-network`), sent to both picked relays when some attester gave no ticket → `{ ok: true }` once this relay finds the missing ones unable to take part, else 409 `{ ok: false, error }`; at most 3 asks per ticket; 60 per IP per minute (shared with `/judge/held`). Needs `PEER_RELAYS` to name every other attester | recorded on this relay's own ticket, checked again at the hello |
| `GET /judge/able?account=&purpose=&challenge=` | (+ `x-network`) this relay's signed word on whether it can judge for that account; same per-IP limit | `absenceProblem` (`relay/judge/absence.ts`): the asker's own fresh challenge |
| `GET /judge/status` | `{ judging, slots, running, waiting, queueMax, frameMs }` — ops only | — |
| `GET /judge/held?account=<id>` | (+ `x-network`) this relay's statement about one account key, signed by its attester key: `{ attesterPub, network, accountId, spotcheck, any, inflight, at, sig }` — does it hold (or, for a binding of unknown role, may it hold) the spotcheck half of a pair, any face binding at all, an open-purpose judge/spot session for the key still admitted. A peer reads it before giving a judge-only face slot back (`relay/face-slots.ts`); 400 malformed account, 429 over 60 per IP per minute | `verifyHeld` against the baked attester set; the asker accepts it only if `at` is later than its own attestation's window |
| `WS /judge/session` | the picked **judge**: hello `{type:'hello', purpose?, network, accountId, requestId, tickets, username}` (absent purpose = `open`) → `queue {ahead}` … `start {inFlight}`; the client streams binary JPEG frames, each acked once `got {seq, used}`; the relay sends `cue` / `steps`, then `result {ok, attestation, nullifier, receipt}` or `{ok:false, failure \| refusal, error}`. **Purpose `recovery`:** the hello is refused up front when this relay holds no share for the account or it is locked (`retryAfterS`); on a passed session the relay matches ITS OWN descriptor (sample average) 1:1 against the account's bound `nid` (`matchesHuman`) and answers `result {ok, receipt, share}` — `share` = `{ephPub, iv, ct, x, ts}`, ECDH-wrapped to the `ephPub` in this relay's own ticket — or `{ok:false, refusal:'face', error:'face does not match this account'}` (one backoff step); nothing is attested. **Purpose `rebind`** (ticket signed by the account key, `relay/face-rebind.ts`): on a passed session the relay adds the face it judged beside the account's bound face if it still matches; nothing is attested or released. Close codes: 4001 no hello, 4002 waited too long, 4003 idle, 4000 time up, 4403 refused, 4409 one check per address, 4429 rate, 4503 queue full | the `personhood-judged` attestation (v2) + quorum on the open block; the receipt is checked by the checker |
| `WS /judge/spot` | the picked **checker**: hello also carries the judge's `receipt` (its signed `purpose` must be the hello's); after `start` the relay sends `need {indices}` and the client sends those frames in that order; `result {ok, attestation, nullifier}`. **Purpose `recovery`:** after its own spot-check, the checker matches its OWN canonical against the account's `nid` and answers `result {ok, share}` (wrapped to its own ticket's `ephPub`); a failed spot-check or a mismatch is one backoff step | each frame hashed against the receipt before decoding; `personhood-spotcheck` (v2) over the judge's nullifier; a recovery share opens only with the attempt's ephemeral key |
| `POST /judge/dev-synthetic` | ⚠ **dev only** — attests a synthetic descriptor, or with recovery tickets releases a share on one (the release gate's match still runs): exists only on a `LOCAL_ONLY` + `TEST_FACE=1` relay whose key is in no baked set, and answers only a raw loopback socket without `X-Forwarded-For`; 404 everywhere else (the deploy probe checks it) | — |
| `POST /keyblob` \| `GET /keyblob?username=\|pub=&network=` | targeted key-blob store/fetch (there is no `keyblobs` gossip topic). **`POST` takes owner-signed blobs only** (since 2026-12-15): `blob.sig` is the account's engine key over `keyblob:{network}:{pub}:{username}:{ts}:{sha256(covered fields)}` (`src/engine/core/key-blob-sig.ts`), and only the signed fields are stored. 403 unsigned or bad signature; 409 `username belongs to another account` (another pub under a name this relay has attested, or already held here by another verified pub); 400 malformed or `ts` more than 5 min ahead; an older `ts` from the same owner is a 200 no-op; any 200 is said once the blob is on disk, 503 if it could not be written. `GET` by `pub` is keyed; by `username` it answers with the one holder of the name, never a non-claimant of an attested name | the client verifies the same signature on every fetched blob and prefers the pub `/resolve` names; the blob opens only with face+PIN+share (v3); `linkedAnchor` re-checked against the on-chain record at recovery. A relay can still withhold a blob or serve an older signed one — ask several |
| `POST /recovery-share` | store this relay's **Shamir 2-of-n share** of the account's v3 secret, bound to the owner's `nid` — from this relay's own attestation of the account (or an existing binding); never from a client descriptor (removed with the D14 recovery step). 200 once it is on disk; 503 if it could not be written, and the share before it stands; 403 bad signature; 409 stale `ts`, or no attested identity for the account on this relay. Released only through a judged recovery session (`WS /judge/session`, `WS /judge/spot`) | signed `recovery-share:{accountId}:{network}:{x}:{share}:{ts}` by the account's engine key (the x-coordinate is inside the signature so it cannot be stripped/renumbered); newest signed `ts` wins |
| `GET /recovery-share/status?accountId=&network=` | `{has, x, ts}` — whether this relay holds a share, on disk, and from which split; 503 if it cannot write. **No secret material** | client-side only: feeds `planShareRefresh`, which decides whether custody redundancy has degraded |
| `GET /turn-credentials` | time-limited TURN credentials, coturn REST scheme: `username = <unix-expiry>:neuron`, `credential = base64(HMAC-SHA1(secret, username))`, 1 h ttl, `urls` for udp + tcp on `TURN_PORT` at `PUBLIC_HOST` (default: the Host header the client used). **404** when this relay has no `.relay-turn-secret` | — the secret never leaves the box. Unauthenticated on purpose: coturn's `total-quota` caps allocations and the credential expires within the hour; gate it on an account signature if that stops being enough |
| `POST /log-reload` | dev telemetry sink, appended to `reload.log`; always 204 | — |
| `WS /smoke-hub` | signalling for the smoke-store content CDN: the address is a key the client mints per connection, and a register counts only signed by that key over this socket's nonce (else close 4401); messages are forwarded by address. **First holder wins** — a register for an address a live socket holds is refused and that socket closed (code 4409); an address over 128 chars is refused; a message over 16 MiB closes the socket (each socket has an `'error'` listener, S67). Any other upgrade path is destroyed | unauthenticated signalling only; content is verified by CID |

### Mixed versions: who counts as a copy (2026-12-26)

**Update the relays before the clients.** No block rule changed and nothing needs a wipe.

| relay | client | what happens |
|---|---|---|
| new | old | works as before: `/providers` pages and beacons are unchanged, the extra fields are ignored |
| old | new | `/providers?pub=` answers an ordinary page without `genesis`, so a provider whose chain the client does not hold is **not counted**: new files stay on their owner's device ("staging"), nothing is dropped or placed again. Old relays drop `backings` and keep the beacon |
| mixed | new | one updated relay is enough: every relay is asked, and the same beacon with its `backings` is taken from whichever has it |
| new | new owner, old provider | the provider counts (its genesis comes from the relay). Two accounts on one old device are not merged; their equal `deviceId` still keeps both off one file |

### Limits and refusals

Per-IP windows are 24 h, in memory (a relay restart resets them) and swept
every 10 min (`relay/rate-limit.ts`). **Only loopback is exempt**
(`isLoopbackIp`: `127.0.0.0/8`, `::1`) — a LAN address is limited like any
other, and requests with no socket address share one `unknown` bucket. One
judge limit differs: one live check per address applies to loopback too.

| What | Limit | Refusal |
|---|---|---|
| Attestations recorded (judge and checker each record their own; also checked at hello) | 24 per IP testnet, 12 mainnet | result `refusal: 'rate'` + close 4429 |
| Judge tickets issued (`POST /judge/ticket`) | 40 per address per day; IPv6 counted by /64 (`ipBucket`) | 429 `… judge tickets per address per 24h` |
| Live judge tickets (`MAX_TICKETS`, `relay/judge/tickets.ts`) | 10,000; one per account; 30 min TTL (ASSUMED) is the remover | 503 + `Retry-After: 60` — never evicts a live one |
| Judged checks at once | slots = worker processes (`JUDGE_WORKERS`); queue `slots × 10` (`JUDGE_QUEUE_MAX`), 10 min in line; one live check (queued or running) per address /64 | close 4503 / 4002 / 4409 |
| A judged session | hello 10 s; no frame for 5 s; setup 70 s; actions 135 s; spot upload 60 s; ten byte-identical frames end it (`static`) | close 4001 / 4003 / 4000; `result` failure |
| A streamed frame | ≤ 256 KB and its own JPEG header ≤ 640×1280, checked before any decoder sees it; the worker's decoder refuses > 1 MP again | acked `used: false`, never analysed |
| A detector worker | one frame at a time; 10 s per frame or it is killed and replaced | the frame counts as missed |
| Release decisions (a judged recovery session or spot-check reaching the share's 1:1 match) | 30 per IP; per account: 3 free failures, then 30 s·4ⁿ⁻⁴ for failure n, up to 24 h, persisted in the share record — checked at ticket, hello and release | `result` refusal `rate`; 429 `locked - try again in Ns` / refused hello with `retryAfterS` |
| Key-blob reads + writes (`/keyblob`, one shared bucket) | 60 per IP | 429 |
| Presence beacons posted (`POST /presence`) | 30 per IP **per minute** (a 60 s window, unlike the 24 h ones) | 429 `… beacons per IP per minute` |
| Presence queries (`GET /presence`) | 120 per IP **per minute**, ≤ 64 accounts each | 429 / 400 |
| Holder lists posted (`POST /holders`) | 60 per IP **per minute** | 429 |
| The day's list (`GET /day`) | the relays in `PEER_RELAYS` only | 403 |
| Calibration results posted (`POST /calibration`) | 30 per IP **per minute** | 429 `… results per IP per minute` |
| Calibration queries (`GET /calibration`) | 60 per IP **per minute**, ≤ 64 providers each | 429 / 400 |
| Checkpoint cosigning (`POST /checkpoint`) | 10 per IP **per minute**; the cosigner's archive replay (O(archive)) at most once per network per 5 s and only when the archive moved (`REBUILD_MIN_MS`) | 429; a stale replay answers 404 until the next rebuild |
| D21 / D25 referee (`POST /recall`, `POST /sub-cut`, `GET /outcome`) | `/recall` and `/sub-cut` share `/checkpoint`'s 10/min per IP; `/outcome` 120/min per IP (`OUTCOME_IP_MAX`). The outcome table is one entry per archived send — O(archive), removed by a wipe; `forgetFinalSends` folds finished ones into one number per account, for the pruning step (nothing calls it yet) | 429 |
| Key blobs stored (`MAX_KEY_BLOBS`, `relay/keyblobs.ts`) | 100,000 | none — at the cap the oldest are evicted, **unattested rows before attested ones** |
| Key-blob write not signed by the account key / name held by another account / `ts` > 5 min ahead | — | 403 / 409 / 400 |
| Accounts per face (`FACE_MAX`) | 3 testnet (`FACE_MAX_TESTNET`), 1 mainnet — every bound key counts, provisional or not | 429 `Face limit reached (k/N on <network>)`, plus how many are from attempts that have not become accounts |
| Username held by another human | the first attested human keeps it | 409 `username taken` |
| JSON body | 64 KiB, and it must be a JSON **object** | 400 (`Request too large`, `Invalid JSON`, `JSON body must be an object`) |
| File records archived | 200,000; past it the oldest are dropped in batches of 2,000, **with a log line** | — |
| A file record's timestamp | at most 5 min in the future on first sight | not archived |
| Peer-address cache (replayed to new subscribers) | 2,048 entries, 8 KiB each, 3 min ttl | — |
| Provisional username | released after 15 min (`FACE_USE_TTL_MS`) if no open block follows | — |
| Provisional face slot (this relay JUDGED the key and signed nothing else for it) | given back when its window + 60 s has passed, no open is archived here, and **every** other attester signs (`/judge/held`, after that window) that it holds no spotcheck for the key and has no session for it in flight; at most one per face per 24 h; ≤ 16 peer questions per 60-s sweep. A slot this relay earned as CHECKER is never given back | — (the next attempt finds the slot free) |
| `GET /judge/held` | 60 per IP **per minute** | 429 |
| Directory records (`/accounts` gossip, peer backfill, boot file) | ≤ 16 KB of JSON each (`MAX_ACCOUNT_RECORD_BYTES`); stored only with the account's attested open archived here; otherwise pending — 10,000 in total, 32 per originating gossip peer (a libp2p key, free to mint: the total is the bound), 5-min TTL; removers: the open arriving, the TTL, a wipe; a full set refuses new records and never evicts | dropped (counted, one log line per minute while it happens) |

**Two relays must release before an account recovers.** The secret is Shamir
2-of-n across the attesters, so this box's `.relay-recovery-shares.json` is
information-theoretically independent of it: reading the file yields nothing,
and a single rogue relay cannot reconstruct. Any 2 of n suffice, so one relay
being down blocks recovery only when n = 2 — which it is for a production build
against the two current cloud relays (`npm run dev` adds the local relay: n = 3).

**Share sets self-heal (`GET /recovery-share/status` + client refresh).** The
client re-splits across every reachable attester whenever it legitimately holds
the secret: after creation, after a successful recovery, and once per session
for any local account with the secret cached — so an account created while only
two attesters were reachable does not stay 2-of-2. The relays'
newest-signed-`ts`-wins rule makes that a rotation, not a new mechanism.

The refresh is **expand-only** and counts only current-generation holders
(`planShareRefresh`, unit-tested): re-splitting across *fewer* relays than
currently hold shares would overwrite good custodians with a smaller set, so a
transient outage during a refresh must never be able to reduce durability. A
relay still holding an older split is not a usable custodian (shares from
different splits do not combine) and is counted as missing.

**Write order is the safety property** (`refreshShareRedundancy` /
`orderRefreshTargets`, `src/network/recovery-share.ts`). Writing a new-split
share to a relay invalidates the old share it held, so a "write to everyone at
once" that partly fails can strand one new share and leave the old holders one
short. The refresh therefore runs in two phases under one invariant: **at every
moment either the old generation or the new one has ≥2 holders.** (1)
Non-holders first (including stale-split holders, which have nothing usable to
lose); if **none** accepts, abort without touching the holders. (2) Then convert
the holders one at a time — a failed conversion leaves that relay's old share
intact — and convert all of them, so the next session sees one consistent
generation. Unreachable relays are left out of the count rather than counted as
non-holders. A relay can only custody for a human it has attested (it binds
`accountId → nid` at store time), so one that was down at creation refuses with
409 and cannot be healed onto by a session sweep, which has no live descriptor;
creation and recovery, which do, can.

**Shares and descriptors go only to baked relays.** The client's attester
candidates are the relays baked into its build plus the same-origin relay
(`src/core/attester-candidates.ts`); a relay learned from gossip is used for
verified archive queries only.

**The recovery-share release is the exception to "a relay can serve or withhold,
never forge".** The share is not client-verifiable content — it is a secret the
relay custodies, and both the liveness judgement and the face match that gate it
run ON the relay (D14: as the judge of the whole session or the checker of its
own draw; the match against its own face DB, read-only). That makes this the one endpoint where the relay is an
*authority*, which is deliberate: the whole point is rate limiting that an
attacker cannot reset, and only a party the attacker must talk to can provide
that. The blast radius of a rogue relay stays bounded — share + blob still
needs the PIN (600k-iteration PBKDF2 per guess), i.e. exactly the pre-v3 bar.

Two subtleties worth knowing before changing any of this:

- **`headIndex` is a safety interlock, not a convenience.** A client whose own
  chain trails the archive must finish syncing before it claims anything: a
  receive built on a stale head forks the claimant's *own* chain, which is
  cryptographically indistinguishable from a deliberate double-spend and gets
  the account frozen network-wide (a wiped-device recovery did exactly that
  before the interlock existed).
- **`/head-proof` refuses a gappy or forked archive** (it requires the
  contiguous chain `0..head`, since the accumulator commits every leaf). The
  client then falls back to the delta chain-pull, where a conflict surfaces as
  evidence instead of a bad proof.

---

## Runtime files (in `.relay-data/` under the repo root)

All relay runtime state lives in the gitignored **`.relay-data/`** directory
(override with `RELAY_DATA_DIR`; per-file `*_FILE` env overrides still win).
**Never commit, print or copy these.** Nothing is backed up: a rebuilt box
generates fresh identities and the baked addresses are updated to match
(CLOUD.md → *Baked addresses*).

| File | Contents | If lost |
|------|----------|---------|
| `.relay-peer-id.json` | libp2p identity → this box's peerId | a new peerId: every baked address naming the old one stops resolving until updated |
| `.relay-attester-key.json` | attester signing key (`0600`) | existing attestations no longer verify against this attester |
| `.relay-signing-key.json` | relay signing key (`signingPub` in `/relay-info`; `0600`) | a new key is generated and announced |
| `.relay-face-db.json` | enrolled face descriptors (biometric), each with its `nid` and per-face account count | the face limit resets, and every human gets a new `nid` here — shares bound to the old ones can no longer be released by this relay |
| `.relay-engine-blocks-testnet.bin`, `.relay-engine-blocks-mainnet.bin` | archived engine blocks (the archive), one file per network, which only grows: new blocks are appended in checked frames (`relay/append-log.ts`), each `u32 BE length, binary block` (ARCHITECTURE §4.1.1). Every block is re-verified on load. An append cut short by a crash is moved to `.dropped`; any other damage, or a block this version cannot read, and the relay refuses to start. A testnet reset moves the testnet's file to `.bak` and never opens mainnet's. A `.relay-engine-blocks.bin` without a network is of an older version: not read, delete it | re-fills from gossip and backfill-on-miss, but recovery durability is degraded until it does |
| `.relay-keyblobs.json` | archived encrypted key-blobs (arrive via `POST /keyblob`, owner-signed; a row with no signature is dropped on load). Capped at 100,000 | recovery from this relay impossible until the owner's next blob update re-stores it — the other relays' copies are the redundancy |
| `.relay-recovery-shares.json` | **v3 recovery shares** — this relay's Shamir 2-of-n share of each account's third key factor, nid-bound, with server-side backoff state. Written `0600`; **never** logged or served except via the face-gated release. One share alone reveals nothing about the secret | affected accounts can never complete a fresh-device recovery again once fewer than 2 relays hold a share (devices with the secret cached still work, and re-split on their next session) |
| `.relay-usernames.json` | `network:username` → `{accountId, nid}` registry (the first attested human wins) | username uniqueness resets on this relay — duplicates could be attested, and `/resolve` falls back to its single-claimant rule |
| `.relay-accounts.json` | account-record archive (G1 directory tier): engine-verified records of accounts whose attested open is archived here, served via `/resolve`; loaded through the same gate (after the engine archive) | re-fills from owners' 20 s publish ticks and backfill-on-miss |
| `.relay-files.json` | file-record archive: uploader-signed records served via `/files`. Verified on ingest (payload rebuilt from the record's fields) and keyed per (network, CID, uploader), so a forged or foreign record cannot evict a real one. Capped at 200k records | re-fills from owners' re-announcements (every 5 min); until then the Storage tab's file count reads low on this relay |
| `.relay-holder-lists.json` | owners' signed holder lists (`/files?holders=1`), on disk before the owner is told so | re-fills from peers on a miss, and from owners, who post again daily; until then readers fall back to the providers they know. Unreadable = the relay refuses to start; delete it to re-fill |
| `.relay-send-outcomes.snap`, `.relay-send-outcomes.log`, `.relay-sub-cuts.json` | what this relay committed to as a referee: one outcome per send (written as changes, not as a whole; the two files belong together), and the checkpoint floor and lowest cut per device | **do not delete while the network lives**: the relay would forget what it signed and could sign the opposite. Unreadable = the relay refuses to start |
| `.relay-attendance.json` | the attendance list and the value this relay signed for each of the last three days | **do not delete**: it could sign a second list for the same day, and that day has no number then. Unreadable = the relay refuses to start |
| `.relay-presence-history.json` | in which half hours of the last 35 days each storing device was heard, and when this relay was up. **It says when a person's device is on: as private as the faces' file.** Served to nobody; the log has one line of sums a day (`[Presence]`) | the measurement begins again. Unreadable = the relay refuses to start; delete it |
| `.relay-gives.json` | of each person who offers 12.5 GB or more: the first and last day of it, the days of the last 30 on which they were shown to keep too little, and the day their notice began (for who had only 100 MB free before, a day already past: a week of space shown ends it). Who has only 100 MB free is read from it, and holds when all relays state it; once a day the log says sums (`[Gives]`, `gives.ts`). Erased by a wipe |
| `.relay-open-log.json` | the accounts this relay judged, in the order they arrived, and how long that log was on each of the last 60 days. Public facts. The order must not change: a log written anew could sign a second root for the same length. Erased by a wipe | filled again from the archive, perhaps in another order; the days before are gone. Unreadable = the relay refuses to start |
| `.relay-votes.json` | while a vote is open: who voted what, and who used the software on which day; then only the proposal, the counts, and how this relay counted each of its people. Erased by a wipe | the vote under way is lost here: ballots come again from the apps and the other relays, of days older than three only who was there. Unreadable = the relay refuses to start |
| `.relay-heard.json` | in which half hours of today and yesterday each storing device was heard, saved each minute | tomorrow's list lacks who was heard before. Unreadable = the relay refuses to start; delete it to start counting again |
| `.relay-day-pay.snap`, `.relay-day-pay.log` | owners' lines, holders' shelves, the daily statements, closed periods and who got files lately; written as changes, not as a whole | **do not delete**: the other relays give back what this one signed, the lines come again within a day, but the days until then may pay nobody |
| `.relay-day-checks.json` | the drawn checkers' results of today and yesterday | those days are counted without them. Unreadable = the relay refuses to start; delete it to start without |
| `.relay-ubi-pot.json` | the UBI pot: opens, claimed periods, pooled sends (ARCHITECTURE §4.6) | re-fills from the archive while nothing is pruned. Unreadable = the relay refuses to start; delete it to re-fill |
| `.relay-operators.json` | the first 3 accountIds attested — the only accounts allowed to wipe this relay | the next 3 accounts attested become operators. Cleared by a reset too (see *Resets*) |
| `.relay-generation.json` | the reset epoch (a bare number), served in `/relay-info`. While a wipe is under way `{"generation":g,"wipingTo":n}`: the next start finishes it | reads as 0: this relay then follows any peer reporting higher within 60 s, but clients that already hold a higher generation will not be told to wipe by it |
| `.relay-turn-secret` | coturn shared secret (hex), generated by `setup-relay-box.sh`, which also writes it into `/etc/turnserver.conf`; kept across re-runs. `0600` | `/turn-credentials` 404s and clients get no TURN from this relay; re-run the setup script (it writes a new secret to both places) |
| `reload.log` | dev telemetry appended by `POST /log-reload` | nothing — diagnostic only. Remotely appendable but bounded: each line is cut to 1 KiB, and the file is rotated to `reload.log.1` once it passes 1 MiB (one old file kept) |

Every store file also has `.tmp` / `.bak` sidecars (see *Data integrity*).

---

## Environment variables

All are read once at start, in `relay/config.ts` — a restart is the only way to
change one.

| Var | Default | Notes |
|-----|---------|-------|
| `PORT` | `9090` | WS listener; plain TCP (federation) is `PORT+1`, HTTP is `PORT+2` |
| `RELAY_LISTEN` | empty (every address) | the one address all three ports listen on. `127.0.0.1` for a network on one computer (`npm run devnet`); on a box leave it unset, or the other relays cannot reach it |
| `PEER_RELAYS` | empty | comma-separated multiaddrs of the *other* relays, each ending `/p2p/<peerId>`. Dev boxes: `/ip4/<ip>/tcp/9091/p2p/<peerId>`, one per other box. Drives federation **and** the 60 s generation follower **and** backfill — an unset value fails silently (see ⚠ below) |
| `ARCHIVE` | on | `ARCHIVE=0` → pure relay: no engine-block, account, file or key-blob archival (recovery shares are still held) |
| `DEBUG_ARCHIVE` | off | `1` → per-block / per-request `[Archive]`, `[Backfill]` and `[Limits]` lines |
| `RELAY_DATA_DIR` | `.relay-data` | base directory for every file below. One relay per directory: a second on the same `PORT` ends before it opens a file, but one on ANOTHER `PORT` is not noticed (on Windows neither is one with another `RELAY_LISTEN`), and two writers damage the archive and the send outcomes |
| `PEER_ID_FILE` / `SIGNING_KEY_FILE` / `ATTESTER_KEY_FILE` | `.relay-peer-id.json` / `.relay-signing-key.json` / `.relay-attester-key.json` | identity (generated on first start) |
| `FACE_DB_FILE` | `.relay-face-db.json` | |
| `ENGINE_BLOCKS_FILE` | `.relay-engine-blocks.bin`: the files are named after it, with `-testnet` and `-mainnet` before `.bin` | the archive |
| `KEYBLOBS_FILE` | `.relay-keyblobs.json` | |
| `RECOVERY_SHARES_FILE` | `.relay-recovery-shares.json` | secret — see *Runtime files* |
| `ACCOUNTS_FILE` | `.relay-accounts.json` | G1 directory |
| `JUDGE` | on | `JUDGE=0` → no detector workers: tickets 503, `/judge/*` sockets refused. This relay can then neither judge nor spot-check, so no account can open while it is in the baked set |
| `JUDGE_WORKERS` | `1` | detector processes = concurrent judged checks. MEASURED 326–345 MB each on a 2 GB box beside the relay (~1.16 GB stays available): keep 1 there |
| `JUDGE_QUEUE_MAX` | `slots × 10` | clients waiting in line |
| `USERNAMES_FILE` | `.relay-usernames.json` | |
| `FILES_FILE` | `.relay-files.json` | file-record archive |
| `HOLDER_LISTS_FILE` | `.relay-holder-lists.json` | holder lists |
| `SEND_OUTCOMES_FILE` / `SUB_CUTS_FILE` / `UBI_POT_FILE` | `.relay-send-outcomes.json` (only the name is used, the files end in `.snap` and `.log`) / `.relay-sub-cuts.json` / `.relay-ubi-pot.json` | referee records and the UBI pot — see *Runtime files* |
| `ATTENDANCE_FILE` / `HEARD_FILE` / `PRESENCE_HISTORY_FILE` / `GIVES_FILE` / `OPEN_LOG_FILE` / `VOTES_FILE` / `DAY_CHECKS_FILE` | `.relay-attendance.json` / `.relay-heard.json` / `.relay-presence-history.json` / `.relay-gives.json` / `.relay-open-log.json` / `.relay-votes.json` / `.relay-day-checks.json` | see *Runtime files* |
| `DAY_PAY_FILE` | `.relay-day-pay.json`: only the name is used, the files end in `.snap` and `.log` | see *Runtime files* |
| `OPERATORS_FILE` | `.relay-operators.json` | |
| `GENERATION_FILE` | `.relay-generation.json` | reset epoch |
| `RELOAD_LOG_FILE` | `reload.log` | `/log-reload` sink |
| `TURN_SECRET_FILE` | `.relay-turn-secret` | absent → `/turn-credentials` 404s |
| `TURN_PORT` | `3478` | advertised in `/turn-credentials`; must match coturn's `listening-port` |
| `PUBLIC_HOST` | empty (= the request's Host header) | address advertised for TURN; set it if the relay sits behind a proxy under a different name |
| `TLS_HOST` | empty | hostname the TLS proxy on 443 serves this relay under; announced as the libp2p addr `/dns4/<host>/tcp/443/wss/http-path/relay-ws` and in `/relay-info`. `setup-relay-box.sh` writes it to `~/.relay-env`. It only advertises — the proxy must exist |
| `TRUSTED_PROXIES` | empty | comma-separated IPs of reverse proxies whose `X-Forwarded-For` is honoured. Loopback is always trusted; from any other peer the header is ignored and the socket address counts (see *TLS termination* → per-IP limits) |
| `FACE_MAX_TESTNET` | `3` | accounts per face on testnet (mainnet is fixed at 1); `2` makes the limit testable in 3 enrolments |
| `RELAY_MAX_MEMORY` | `1G` | read by `relay/ecosystem.config.cjs` → pm2 `max_memory_restart` (leak backstop, not a throughput cap). `setup-relay-box.sh` defaults it to `1500M` when `~/.relay-env` sets none |

All `*_FILE` paths default to `$RELAY_DATA_DIR/<name>`; an explicit `*_FILE`
override wins. `setup-relay-box.sh` reads five variables of its own:
`RELAY_USER` (default `ubuntu`), `SETUP_TURN` (`0` skips coturn), `PUBLIC_IP`
(coturn's `external-ip` and the default TLS name; default: the box's outbound
IPv4, which is right for a box sitting directly on the `public` network),
`SETUP_TLS` (`0` skips Caddy) and `TLS_HOST` (default `<a-b-c-d>.nip.io`).

> ⚠ **Starting the relay without `PEER_RELAYS` silently DE-FEDERATES it.**
> `ecosystem.config.cjs` has no `env` block on purpose — it inherits
> `PEER_RELAYS` from the shell that runs `pm2 start` / `pm2 restart --update-env`
> — and a non-interactive `ssh host "pm2 …"` has no login shell, so it reads
> neither `~/.profile` nor anything it sources. The relay then comes up
> perfectly healthy: `/relay-info` answers 200, the archive loads, clients
> connect. It simply never talks to the other relays again, so nothing
> federates, the generation follower and backfill go quiet, and every
> cross-relay behaviour fails for a reason nothing logs.
>
> **Where the value lives: `~/.relay-env`** (beside `TLS_HOST`, which the setup
> script writes — replace the `PEER_RELAYS` line, never `>` the file).
> `setup-relay-box.sh` creates it,
> appends a line to `~/.profile` that sources it (so interactive logins get
> it), and sources it **explicitly** itself before `pm2 start`. Put
> `PEER_RELAYS` there, not in `~/.profile` directly: re-running the setup script
> sources only `~/.relay-env`, then does `pm2 restart --update-env`, so a value
> that lives only in `~/.profile` is dropped by the very script meant to repair
> the box.
>
> **Use `pm2 restart neuron-relay`** (which keeps the env the process already
> has). Whenever you pass `--update-env` or recreate the process, source the
> file in the same command:
>
> ```sh
> cd ~/neuron-web && set -a && . ~/.relay-env && set +a
> pm2 restart neuron-relay --update-env && pm2 save   # or: pm2 start relay/ecosystem.config.cjs
> ```
>
> Check it took: `pm2 jlist` → the app's `pm2_env.PEER_RELAYS` must be set, and
> `pm2 logs` shows `[Relay] Connected to peer relay: …` for each peer.
> `pm2 save` persists the process list so a reboot restores it.

`LOCAL_ONLY` is a **dev-only** flag. Besides the Vite dev plugin and client
build, the relay itself reads it (`relay/server.ts`): it then admits opens it
attested itself (k from `REQUIRED_ATTESTERS`, default 1), honours
`RECALL_AFTER_MS`, and with `TEST_FACE=1` serves `/judge/dev-synthetic`. **Never
set `LOCAL_ONLY`, `TEST_FACE`, `REQUIRED_ATTESTERS` or `RECALL_AFTER_MS` on a
relay box** (CLAUDE.md → *Remove before production*).

---

## Setup and updates

The relay is **`relay/server.ts`, run via `tsx`** (`npm run relay`) under pm2 as
`neuron-relay`, and needs `relay/`, `src/` + `node_modules` — it is the repo,
not a standalone file.

- **A new box:** [CLOUD.md → Building or rebuilding a relay](CLOUD.md#building-or-rebuilding-a-relay)
  owns the procedure — create, provision with `setup-relay-box.sh` (Node 26,
  pm2 + logrotate, fd limits, coturn, `npm ci`, start), federate, update the
  baked addresses, verify in order. Identities are generated on first start;
  there is nothing to restore.
- **Updates:** `git pull && npm ci && pm2 restart neuron-relay` per box
  (`npm ci`, not `npm install`: a lockfile rewritten on the box silently aborts
  the next `git pull`; re-running `setup-relay-box.sh` does the same thing
  idempotently). A box cloned from a bundle pulls from the bundle instead; if the
  bundle is gone the script warns and keeps the checkout it has, so the code is
  **not** updated — CLOUD.md. Then check `pm2 jlist` restart counts **after 60 s** (some failures
  only show on a 60 s timer; a crash-loop once ran 47 restarts unnoticed) and
  run both probes: `npx tsx scripts/g1-resolve-smoke.mts` and
  `npx tsx scripts/backfill-smoke.mts` (each ends `ALL CHECKS PASSED`).
- `pm2 logs neuron-relay` on boot should show `[Archive] Loaded N engine block(s)`
  and `[Relay] HTTP/face-verify server listening on port 9092`.

> **Security:** run as a normal user (not root; the dev boxes use `ubuntu`).
> Ports 9090–9092 are >1024 so no root is needed; Caddy (its own `caddy`
> user, via the service's bind capability) owns 80 and 443.

---

## TLS termination (Caddy) — what the boxes run

Since 2026-12-19 every box runs **Caddy** on 443 in front of the relay,
installed and configured by `setup-relay-box.sh` (official Caddy apt repo;
`SETUP_TLS=0` skips it). The hostname defaults to the box's IPv4 with dashes
under nip.io (`TLS_HOST`; CLOUD.md → *Relay boxes* for why not sslip.io). It is
what lets an `https` page — the phone tunnel, or the app served over TLS — reach
the relays at all: mixed content blocks `ws://` and `http://` from one.

```caddy
{
	servers {
		protocols h1 h2          # UDP 443 is closed; advertising h3 only sends browsers to a dead port
	}
}
<a-b-c-d>.nip.io {
	handle_path /relay-ws* {     # libp2p WebSocket: /dns4/<host>/tcp/443/wss/http-path/relay-ws/p2p/<id>
		reverse_proxy 127.0.0.1:9090
	}
	@app file {                  # the built client (CLOUD.md → App): a path naming a file there
		root /var/www/neuron-app
		try_files {path} {path}/index.html
	}
	handle @app {
		header Cache-Control "no-cache"
		root * /var/www/neuron-app
		try_files {path} {path}/index.html
		file_server
	}
	handle {                     # everything else: the HTTP API, incl. the /smoke-hub WebSocket
		reverse_proxy 127.0.0.1:9092
	}
}
```

- **Everything is proxied**, never a per-route allowlist: a missing route is a
  silent 404 that clients read as "this relay does not have it".
- **Certificates** come from Let's Encrypt (ZeroSSL as Caddy's fallback), over
  HTTP-01 on port 80 or TLS-ALPN-01 on 443, and Caddy renews them itself about
  30 days before expiry — there is no cron or certbot to arm. Port 80 must stay
  open for that and serves only the challenge and a redirect to https.
- **`TLS_HOST`** in `~/.relay-env` tells the relay its public name: it appends
  `/dns4/<host>/tcp/443/wss/http-path/relay-ws` to its announced libp2p addrs
  (without it the relay advertises only loopback — public listen addrs stay
  unverified) and reports it in `/relay-info` as `bootstrapAddr` and
  `faceVerifyUrl`. Clients never follow an announced URL for attestation: they
  derive `https://<host>` from the baked address (`relayHttpBase`).
- WebSocket upgrades are proxied natively. A Caddy *config reload* closes open
  WebSockets (browsers redial); a relay restart does the same anyway.

**Per-IP limits need the real client address.** `getClientIp`
(`relay/rate-limit.ts`) honours the first `X-Forwarded-For` entry **only** when
the socket peer is loopback or listed in `TRUSTED_PROXIES`; from anyone else the
header is ignored and the socket address counts. Only loopback is exempt from
the limits (`isLoopbackIp`). Caddy **overwrites** `X-Forwarded-For` with the
connecting address and ignores a client-supplied one (measured 2026-12-19: a
request carrying `X-Forwarded-For: 6.6.6.6` reached the upstream as the real
peer; `X-Real-IP` passes through untouched, and nothing in the relay reads it).
Any other proxy must do the same:

- Without an overwritten `X-Forwarded-For`, every request arrives from
  `127.0.0.1` and is exempt — the proxy silently switches the per-IP limits off.
  (nginx: `proxy_set_header X-Forwarded-For $remote_addr;`, never
  `$proxy_add_x_forwarded_for`.)
- A proxy on **another host** must be listed in `TRUSTED_PROXIES`, or every
  request is keyed on the proxy's address — all clients share one bucket.
  The per-account recovery backoff is unaffected — it is keyed on the account.

⚠ **libp2p cannot see client addresses behind the proxy.** Every browser that
dials `wss://<host>/relay-ws` reaches libp2p from `127.0.0.1`, so libp2p's limits per
address are **one limit for all**: by its defaults ten silent connections kept
everybody out (ARCHITECTURE §13 S91). So the limit per person is the
firewall's: `scripts/neuron-door.nft`, installed by the setup script
(`sudo bash scripts/install-door.sh` on a box that is up; it survives a reboot).
One address may hold 128 connections to 443, 9090, 9091 and 9092 together and
open 20 a second; ssh is never looked at. libp2p's own limits are set for the
whole box in `relay/door.ts`. **A relay without the firewall rules lets one
address fill it.** What was refused: `sudo nft list table inet neuron_door`.
Undo: `sudo systemctl disable --now neuron-door`.

**Closing plain 9090 / 9092 to the public** (not done):

- **9092** is still how relays reach each other's HTTP API:
  `peerRelayHttpBase` maps a tcp `PEER_RELAYS` entry to `http://<ip>:9092`
  (backfill, the generation follower), and the `npm run dev` relay does the
  same. Close it only after those use `https://<host>` (e.g. list the wss
  multiaddr in `PEER_RELAYS`, which `peerRelayHttpBase` already maps to https
  and `relay/p2p.ts` can dial) or after restricting it to the peer relays' IPs.
- **9090** has no remaining in-repo user once clients bake wss; only browsers
  holding a cached `/ip4/…/tcp/9090/ws` known-relay record still try it (they
  retire it after repeated failures). Still open on purpose until the 9092 move.
- **9091** stays: relay↔relay federation and the probes dial it.

The boxes also serve the **web app** from `/var/www/neuron-app` (the `@app`
block above); CLOUD.md → *App* has the update steps. Build it **without**
`LOCAL_ONLY`, so the bootstrap addrs stay baked, and check the
remove-before-production list in CLAUDE.md first.

---

## Judge service (D14) — what runs and how to watch it

Each relay judges camera sessions in `JUDGE_WORKERS` detector processes
(`relay/judge/detect-worker.ts`, detector + face model on tfjs-wasm + jpeg-js, the same
weights as the client's `public/models`), forked at start under Node's
permission model: read access to the worker file, `src/core/face/sface.ts` and `eye-patch.ts`, `node_modules`, the models
and `package.json` only; no writes, child processes, worker threads or addons;
an empty environment. A worker that dies is replaced; one that takes over 10 s
on a frame is killed. Start-up logs `[Judge] N worker process(es) ready`; if the
models cannot load, the relay logs it loudly and runs without judging (tickets
503) rather than not at all.

Caddy needs nothing new: the catch-all `reverse_proxy 127.0.0.1:9092` carries
the `/judge/session` and `/judge/spot` websocket upgrades.

Watch: `curl https://<host>/judge/status` (`running`, `waiting`, `frameMs` —
the moving average per frame), and the
log lines `[Judge] judged acct=…`, `[Judge] spot-checked …`, `[Judge]
check failed: <kind>…` / `spot-check failed: <reason>` (counts, sizes, timings
and distances only — never a picture, a descriptor or a username). Cost per frame, memory and
determinism: `npx tsx scripts/judge-bench.mts <640×480 JPEGs…>` on the box.

Deploy probes cannot be judged (no camera): `scripts/probe-identity.mts` asks
each box over ssh to sign one probe attestation with its own key
(`scripts/probe-attest.mts`, prints only the attestation), so running the
probes needs the ops ssh key (`PROBE_SSH_KEY`, default `~/.ssh/neuron-ops`).

## Monitoring

`pm2 logs neuron-relay` — useful lines:
- `[Archive] Loaded N engine block(s)` (likewise `account record(s)`, `file record(s)`, `key-blob(s)`, and `[Recovery] Loaded N recovery share(s)`) — on boot.
- `[Relay] FATAL: HTTP API cannot listen on port …` — port conflict; the process exits 1.
- `[Relay] FATAL: not started: …` — a store it cannot read, or another failure before HTTP is up; the process exits 1 and pm2 starts it again, without end if each start lasts over 30 s (a large archive is verified before the later stores are read). So the sign is this line with a climbing restart count; `errored` comes only when it fails sooner. No store was overwritten: read which file it names, and `pm2 stop neuron-relay` until it is settled.
- `[Archive] blocks not persisted, tried again in 5 s` — the disk takes no blocks; `/checkpoint` answers 503 meanwhile.
- `[Relay] libp2p failed to start — HTTP/face-verify server remains available` — an HTTP-only relay, `ready: false`.
- `[Relay] Connected to peer relay: …` / `Could not reach peer relay …` — federation (re-dialled every 60 s).
- `[Attester] personhood-judged|personhood-spotcheck acct=… face=k/MAX` — an account key was attested; `[Attester] released unused username …` — its open block did not arrive within 15 min; `[Attester] released face slot acct=… — judged here, never spot-checked …` — the peers signed that the attempt never completed, so the face may try again.
- `[Attester] ⚠ an open arrived for acct=… whose face slot was given back …` — a peer's signed "no spotcheck" was false: the slot is re-taken (the count may then exceed FACE_MAX) and **every further release stops** — re-armed at every boot from the kept tombstone, until a wipe. Investigate the peer.
- `[Recovery] share stored …`, `share released by <judge|checker> acct=… x=N`, `release DENIED … (reason)`.
- `[Archive] Delta req acct=… shard=… have=… → served N/total` — a peer pulled a chain.
- `[Archive] CONFLICT acct=… idx=… — publishing evidence` — two blocks at one index; the evidence is gossiped.
- `[Backfill] healed …` / `asked peers for …` / `a peer knows N sender(s) …` — a miss was repaired from a peer.
- `[Archive] Retired N expired tombstone(s)` (60 s sweep) and `[Archive] File store at cap — dropped N oldest record(s)`.
- `[SmokeHub] Refused register for … (address in use or invalid)`.
- `[Relay] <what> not persisted, tried again` — a store write failed; look at once (disk full?). Meanwhile
  `[Attester] NOT attested…`, `[Rebind] NOT added…` and `… NOT stored…` say what this relay refused because it could not write it down.
- `[Relay] HTTP error: …` — a route handler threw; the request got a 500.
- `[Archive] testnet WIPED by … → generation N` — an operator reset, or the follower
  catching up with a peer; `[Archive] Ignored reset — not an authorized operator`.

`DEBUG_ARCHIVE=1` adds the per-item lines: `[Archive] Stored <type> acct=… idx=… shard=…`,
`[Archive] Stored account record …` / `file record …` / `key-blob …`, `Delta req`
lines that served 0 blocks, `[Backfill] not asking …` decisions and
`[Limits] swept …`.

---

## Data integrity & permissions

The relay is a **cache, not the source of truth** — engine blocks are
account-signed + accumulator-committed, key-blobs open only with face+PIN+share
(v3), and any loss re-derives from clients + gossip + the other super-nodes. So
tampering with a store file is mostly *detectable denial*, not theft. The
exceptions are `.relay-recovery-shares.json` — custody, not cache: a secret per
account, replicated only on the attester relays, and reading it is the "rogue
relay" case in the threat model (still PIN-gated) — and `.relay-face-db.json`,
which holds biometrics. Treat both like the identity keys.

- **Atomic writes** (`relay/persist.ts`). Every store file but the archive and the two journals (`.snap` + `.log`) is written via temp →
  `fsync` → `.bak` copy of the previous file → atomic `rename` → `fsync` of the directory, so a
  crash/power-loss mid-write can't truncate or corrupt it. The archive is only appended to, each append
  flushed before the next; it has a `.bak` only after a reset. A write that failed is logged and tried again every 5 s.
  An attestation, a rebind, and a yes to a posted share or key blob leave only once what they rest on is on disk;
  if it cannot be written they are refused, and a face, a name or a share that was noted for them is taken back.
  The same holds for a posted holder list. Account and file records come by gossip, which is not answered: they are
  written within 5 s, and one lost in a crash is told again by its owner. A clean stop writes them all. The `.tmp`/`.bak` sidecars are gitignored.
- **Verify-on-load.** The engine-block archive re-decodes + hash/signature-checks
  every entry on boot. One that fails stops the relay (`[Relay] FATAL: not started: …`, exit 1): the file's own
  checks held, so the software is wrong. An opening that today's attester set does not vouch for is not
  loaded, never served, and stays in the file (`Loaded N engine block(s) (X refused by today's rules, kept in the file)`).
- **Every relay state file is written `0o600`** (owner-only) — the default of
  `writeDurably` (`relay/persist.ts`).
  The attester key is consensus-critical (it signs personhood) — guard it, and
  let the **2-attester quorum** (`REQUIRED_ATTESTERS`, floored at 2 in any
  build) be the structural defense so one stolen key isn't enough.

**Recommended (optional):** run the relay as a **dedicated non-root user** if
the box ever hosts anything else — it contains the blast radius of a remote
exploit. `adduser`, `chown` the relay folder, re-register pm2 under that user.

**Deferred hardening:** HMAC-tag the non-self-authenticating bookkeeping files
(`operators`/`usernames`/`generation`) so external/accidental edits are detected
(Tier 2); migrate the JSON stores to a checksummed, crash-safe LSM store
(LevelDB/RocksDB or SQLite-WAL) — robustness + TB-scale in one (Tier 3, see
*Scaling*).

---

## Operational hardening (logs, memory, limits)

These keep the box healthy under load **without** capping how large the network
can grow — every limit below is either a *safety backstop* (triggers only on a
leak/crash) or *per-IP* (stops one abuser; more users = more IPs, so it never
throttles legitimate growth). The relay is also designed to scale **horizontally**
(add more relays), not by uncapping a single box. `setup-relay-box.sh` already
applies 1–3.

**1. Log rotation** (pm2 logs grow unbounded otherwise — eventual disk-fill = outage):
```bash
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 50M
pm2 set pm2-logrotate:retain 10
pm2 set pm2-logrotate:compress true
```
(Per-block/per-request archive logging is already quiet unless `DEBUG_ARCHIVE=1`.)

**2. Memory backstop via the ecosystem file** (`relay/ecosystem.config.cjs`, committed).
`max_memory_restart` is a runaway/leak backstop, **not** a throughput cap — it
never throttles requests/connections. The setup script starts the relay through
it with `RELAY_MAX_MEMORY=1500M` (2 GB boxes) unless `~/.relay-env` sets a
value, which wins. To change the value, put it in `~/.relay-env` next to
`PEER_RELAYS` and restart with the file sourced — never `pm2 delete` +
`pm2 start` from a shell that lacks it (the ⚠ under *Environment variables*):
```bash
echo 'export RELAY_MAX_MEMORY=1500M' >> ~/.relay-env   # ≈70–80% of box RAM
cd ~/neuron-web && set -a && . ~/.relay-env && set +a
pm2 delete neuron-relay && pm2 start relay/ecosystem.config.cjs && pm2 save
pm2 jlist    # confirm pm2_env.PEER_RELAYS survived
```
The archive lives in RAM today, so the real fix for memory-at-scale is the
on-disk LSM store (Tier 3 / *Scaling*), not a tighter cap. The same file sets
the crash policy: up to 15 restarts, and a start counts as healthy after 30 s.
Told to stop (`SIGINT`, `SIGTERM`), the relay hangs up on callers, stops libp2p (5 s at most) and then writes every store.
The file gives it 15 s for that (`kill_timeout`; ASSUMED, no large store was measured) before pm2 kills it. A
box whose relay was started from an older copy of the file has pm2's own, shorter limit until `pm2 delete` and `pm2 start`.

**3. Raise the file-descriptor limit** (this *helps* scaling — libp2p opens many
fds; the default 1024 is exhausted as connections grow):
```bash
# /etc/security/limits.conf (the setup script appends these for RELAY_USER):
#   <user>  soft  nofile  65535
#   <user>  hard  nofile  65535
ulimit -n        # verify in the relay's shell after re-login
```

**4. Per-IP request limiting at the proxy (optional, scaling-safe) — not on
the boxes.** Caps a single abusive IP, not total throughput. Stock Caddy has no
rate limiter (it needs a third-party module), so on the boxes this would be an
nftables meter on 443 — which would also give libp2p back the per-IP inbound
limit the proxy took away (*TLS termination*). For an nginx front, keep the
rates generous:
```nginx
# http{} block:
limit_req_zone  $binary_remote_addr zone=relay:10m rate=20r/s;
limit_conn_zone $binary_remote_addr zone=relayconn:10m;
# inside the 443 server{}:
limit_req  zone=relay  burst=40 nodelay;
limit_conn relayconn 50;
```
Tune up if legitimate clients ever hit it. Do **not** add a global (non-per-IP)
cap — that *would* limit network growth. The archive GET routes have no
relay-side rate limit of their own (each answer is bounded, callers are not),
so this is the only per-IP cap on them.

**5. Health + disk monitoring.** A simple external check on `/relay-info`
(up, and `ready: true`) plus a disk-space alert catches the two most common
silent failures. TLS needs no renewal job (Caddy renews); watch the
certificate's `notAfter` (`openssl s_client … | openssl x509 -noout -dates`) —
a date within 20 days means renewal is failing (`journalctl -u caddy`).

**Knobs to raise as you grow (not now):** `maxReservations` (1024 browser
circuits/relay) and the per-circuit limits (1 GB / 1 h), in `relay/p2p.ts` —
raise these, or better, add more relays, when a single box approaches
saturation.

---

## Resets & operators

A network reset is honored **only** when **signed by an operator** — the first
`OPERATOR_COUNT` (3) accounts this relay ever attests, recorded in
`.relay-operators.json` and served (with the current `generation`) in
`/relay-info`. Reset is testnet-only, and so are its operators: another network on
the same relay keeps all it has (S62). An operator reset wipes **everything of the testnet,
everywhere**: the relay's stores (`relay/generation.ts` →
`performTestnetWipe`: engine blocks — which includes every `storage-*` block —
the referee's outcomes and cuts, the UBI pot, key-blobs, recovery shares,
usernames, account records, the file-record archive, holder lists, presence
beacons, calibration results, judge tickets, provisional face slots, the
backfill limiter's memory and the testnet faces)
**and** every connected client's local data (clients verify the operator
signature before wiping; late/offline clients converge via the `generation` in
`/relay-info` on next start/refresh).

**Client-side, "everything" means all four layers** — every reset path runs the
same four:

| Layer | Cleared | Holds |
|---|---|---|
| IndexedDB | `applyReset` | engine blocks (incl. `storage-register`/`-deregister`), accounts, tracked CIDs, the own-file index, key-blobs |
| Engine ledger | `EngineLedger.reset()` | the provider registry (own and discovered), and the **durable** first-registration time that seeds the joining grace — it survives a `storage-deregister` by design (so re-registering cannot refresh the grace), but not a network reset |
| Content store | `SmokeStore.clearAllContent()` | the actual cached bytes: smoke FS `/blocks`, `/cached`, `/cached-meta`, `/chunk-index`, `/cache-groups`, `/pieces`, `/day-shelf`, plus OPFS chunks |
| localStorage | `wipeLocalDeviceState()` | wallet keys, the content library, enrolled face maps |

Nothing else will ever clear the content-store bytes: `reclaimLapsedLeases`
walks the local **provider record**, which the reset has just destroyed, and it
keeps lapsed bytes as spare redundancy anyway — so without that row they would
sit there consuming declared capacity forever.

**Faces are erased too** (DECISIONS 2026-12-24; `eraseFaces`, the `.bak`
copy included): every account is gone, so a kept face is the biometric of
someone with no account. People enrol again and get a new `nid`.
**Only a reset does this — a software update or restart never deletes a face**,
and a relay that cannot read a data file stops instead of starting empty (S61).

**A wipe that is cut off is finished at the next start.** The relay first writes down that it has begun
(`.relay-generation.json`), then empties memory and erases the faces, writes every store, and writes the new generation
last. A start that finds it begun does it again from this disk, before it answers anybody and without asking
another relay. If the disk fails meanwhile it is tried again every 5 s
(`[Archive] ⚠ the testnet wipe is NOT finished`), and a start that cannot finish it ends with `FATAL`. Until the last
write, a restart would wipe again, so the relay refuses what would be lost: it attests nobody on the testnet, answers
503 to every `POST` and to `/outcome`, of both networks, and does not work on the testnet's day. Blocks still come in by
gossip then; those lost in such a restart are asked for again. The generation it tells is the new one from the moment memory is empty.
Any **non-operator** "Reset Testnet" is **ignored** by the relay
(`[Archive] Ignored reset — not an authorized operator`) and by all other
clients — it only clears that one user's own device (which then re-syncs).

### Convergence — a reset must reach every relay and every browser

- **Clients aggregate across relays, not just the same-origin one.**
  `fetchNetworkStatus()` (`src/network/p2p/relay-info.ts`) takes the **max
  `generation`** and the **union of `operators`** over the same-origin relay
  *and* the baked relays. Reading only the same-origin relay (a) leaves a
  browser on the old epoch, resolving from records of accounts a reset
  destroyed, and (b) lets a stale operator list silently downgrade a network
  reset to a device-only wipe. The union is only a **UX gate** — every relay
  still verifies the reset signature against **its own** operator list.
- **Relays follow their peers** (`relay/generation.ts` →
  `followPeerGenerations`). Each relay polls `PEER_RELAYS`' `/relay-info` every
  60 s; a peer reporting a **higher** generation is proof of a reset this relay
  missed (it was restarting, had no operators yet, or joined later), so it
  performs the same full wipe. Content is client-verified, so following a
  peer's epoch *number* trusts it with cache lifetime only, never with content.

Net effect: a reset landing on any one relay propagates to all of them within
~60 s, and browsers converge on their next start or 2-minute poll.

- **Establishing operators:** the first 3 testnet accounts attested while the operators
  file is empty become the operators (`[Attester] operator #n: …`).
- **Authorized reset:** an operator clicks Reset Testnet from a browser whose
  *first* local account is that operator account; the client signs the reset and
  the relay wipes (`[Archive] testnet WIPED by operator …`). The operators list is
  **cleared too**, so the next 3 accounts attested after the wipe become the new
  operators — a wipe destroys every account chain and key-blob, so the old
  operator accounts are unrecoverable and could never authorize the next reset.
- **A non-operator reset clears only that browser** — the relays and other
  clients ignore it, and the device keeps the network's current generation so it
  simply re-syncs (`clearAll`).
- **Bootstrap / manual wipe** (no operators yet, or you want to force one). It
  must do what `performTestnetWipe` does: bump the generation, or clients will
  not converge, and erase the testnet faces, or the face limit bars people whose
  accounts no longer exist. The in-memory stores go with the restart.
  ⚠ It deletes whole files, whatever network is in them: never on a box that holds mainnet:
  ```bash
  pm2 stop neuron-relay
  cd ~/neuron-web/.relay-data
  # Everything but this relay's identity, its epoch and the face list goes, each .bak too; operators re-elect. Named by what stays: a store added since is not forgotten.
  find . -maxdepth 1 -type f -name '.relay-*' ! -name '.relay-peer-id.json*' ! -name '.relay-signing-key.json*' ! -name '.relay-attester-key.json*' \
    ! -name '.relay-turn-secret' ! -name '.relay-generation.json' ! -name '.relay-face-db.json' -delete
  # ^ shares go with the accounts they unlock: a wipe destroys the chains, so
  #   keeping orphaned third factors around would only be attack surface.
  node -e 'const f=require("fs");
    f.writeFileSync(".relay-generation.json", String(<NEW_GEN>));
    if (f.existsSync(".relay-face-db.json")) {
      const db=JSON.parse(f.readFileSync(".relay-face-db.json","utf8"));
      f.writeFileSync(".relay-face-db.json", JSON.stringify(db.filter(e => e.network !== "testnet")));
    }'   # as eraseFaces: testnet faces go, a mainnet one would stay
  cd .. && pm2 start neuron-relay
  ```
  With a new version whose chain differs, stop **all** relays first, wipe and update each, then start them: an old one would hand its blocks on. Otherwise do it on **one** relay and the generation follower carries it to the others
  within 60 s; do it on the local dev relay too if you run one, since browsers
  take the max epoch across all of them.

---

## Scaling (how this stays fast + safe at 10B accounts)

The principle: **shard so nothing is whole, index by accountId so nothing is scanned,
verify so nothing is trusted.**

- **Shard the archive across many super-nodes.** No node is *required* to hold all
  4096 shards (opt-in full mirrors stay welcome as a durability bonus). At 10B
  accounts one shard ≈ 2.44M accounts, so whole-shard assignment puts an
  O(N/4096) floor under every holder; the measured target shape
  (`src/engine/sim/archival.ts`) assigns **per-account** via rendezvous (HRW) instead —
  K holders per account out of an open fleet, each node bounded by its declared
  capacity, largest node's share of the archive → 0 as the fleet grows.
- **Storage engine:** the archive here is a testnet stopgap: a save appends only what is new, but
  all of it is held in RAM and verified again at every start; queries read in-memory indexes
  (`relay/engine-row-store.ts`, O(the answer)). At scale, swap the archive files for a **per-shard LSM store (RocksDB/LevelDB)
  keyed by accountId** — point lookups stay single-digit-ms at TB scale. Queries are
  always per-account key lookups, **never global scans** (global/analytics views belong
  in a separate indexer off the hot path).
- **Hot/cold tiering:** keep heads + recent hot; move cold history to content-addressed
  storage (CID), still provable via the Merkle accumulator (engine `ArchivingStore`).
- **Edge absorbs most reads:** browsers hold own+followed and act as caches; super-nodes
  are hit only for bootstrap, followed-misses, and durability.
- **Safety = verification, not trust:** every block is account-signed and accumulator-
  committed, so light clients verify what a super-node serves (`light-verify`). A bad
  holder can only *withhold* (covered by K-redundancy), never forge.

### Deferred to the sharded-storage phase (Bucket B)
Every relay so far has been a **full replica**, so these two only pay off once
storage is actually **partitioned across many holders**:
- **DHT discovery (Slice 4b):** `kadDHT` server-mode + `contentRouting.provide/findProviders`
  to map `shard → holders` in O(log N). With full-replica relays, `findProviders` just
  returns the relays already in the baked bootstrap list — no new information yet.
- **Per-shard snapshot bootstrap (Slice 4c):** `createShardSnapshot`/`applyShardSnapshot`
  (`src/engine/node/snapshot.ts` — engine-only; nothing in the app or the relay
  calls them) over the content CDN. Needs an `EngineLedger → AccountStore`
  head-proof bridge (accumulator inclusion proofs) — itself B-shaped. A browser
  only holds own+followed (tiny), so account-scoped **delta pull** already
  bootstraps it instantly, and relay backfill does not wait on this — see
  *Archive backfill* below.

---

## Running several super-nodes: federation, backfill, validation

The dev network is **two** cloud relays (`neuron-relay-1`, `neuron-relay-2`,
CLOUD.md), each an archive super-node + attester. Both are baked into the client
(`vite.config.ts` `__BOOTSTRAP_ADDRS__`) and into the local dev relay's
federation default (`relay/vite-plugin.ts` `PEER_RELAYS`), so a browser dials
and asks both to attest (plus the local dev relay under `npm run dev`).
CLOUD.md → *Baked addresses* lists every file to update on a rebuild. Several
relays give **redundant reachability** and **redundant durability**; to make
them a true federation:

**1. Reciprocal `PEER_RELAYS`.** Each relay lists **every other** relay, so
their GossipSub meshes merge (otherwise browsers on relay A can't see relay B's
traffic) and the 60 s generation follower and backfill have someone to ask. On
the bare-IP boxes, over plain TCP on `PORT+1`:

```bash
# ~/.relay-env on neuron-relay-1 (one line; relay-2 names relay-1 likewise; each further box adds a comma-separated entry everywhere)
export PEER_RELAYS=/ip4/<IP2>/tcp/9091/p2p/<peerId2>
```

then `set -a && . ~/.relay-env && set +a && pm2 restart neuron-relay --update-env && pm2 save`
(see the ⚠ under *Environment variables* for why the file and the explicit
source both matter). Over TLS the multiaddr would be the `wss` path instead —
`/dns4/<host>/tcp/443/wss/http-path/relay-ws/p2p/<id>` — which the relay can
dial because `relay/p2p.ts` patches the WebSockets `dialFilter` to accept
`http-path`, and whose HTTP API `peerRelayHttpBase` maps to `https://<host>`
(not yet switched on the boxes; *TLS termination* → closing 9092).

**2. Archive backfill — automatic, demand-driven on a MISS.**
A relay that was down (or new) when something was gossiped never hears it
again. It heals on use: when a query misses, it asks its peers for exactly
that thing (`relay/backfill.ts`), through `BackfillLimiter`
(`src/engine/net/archive-backfill.ts`, pure and vitest-pinned — per-key cooldown
with backoff, an in-flight cap, a per-minute ceiling, abandonment after repeated
empty answers, and a TTL so the limiter's own map cannot grow without bound).
What it heals:

| Miss on | Asks peers for |
|---|---|
| `/head-proof` (chain absent, gappy or behind) | the account's chain, via `engine-delta-req` over gossip |
| `/resolve` | the account record (by the registry's accountId when the name is attested here) |
| `/files?cid=` (not an unfiltered browse) | that file record; with `holders=1`, its holder lists too |
| `/pending-sends` returning nothing, for an account this archive knows | who holds inbound for `pub`, then each named sender's chain |

It is **never a sync-on-rejoin**: that would be `O(archive)` on the answering
side, the fan-in violation (ARCHITECTURE.md → Fan-IN). A miss is the cheapest
evidence that this archive is behind, and it was going to happen anyway; the
limiter stops a stranger's typo from becoming federation-wide gossip. A record
counts as healed only once this archive has verified and stored it. Healed
items log `[Backfill] healed …` unconditionally; refusals are `DEBUG_ARCHIVE`
lines. The live probe is `npx tsx scripts/backfill-smoke.mts`.

**After an outage over midnight**, or a start later than the beginning of yesterday, the relay counts and signs yesterday only an hour
and a half after it knows again who was drawn, or at 22:30 UTC at the latest
(`relay/day-over.ts`), so that checkers can tell it again what it missed. It knows
that within minutes of its start if every other referee answers; while one is away
it goes on waiting. What is told after the count is lost to it. A relay that is no
referee, or signed no list that day, waits an hour and a half from its start.
A line that was cut while the program ran counts like a stop, and needs no restart:
when no app and no storage node has sent a request for more than five minutes, the relay
takes itself for cut off, does not close the day, and waits an hour and a half
from the first request that comes again. Requests of other relays do not count. So a
relay that nobody uses at that hour closes the day later too; nothing is lost by it.
A relay that stayed up but could not reach the other relays did not learn who was drawn, and sent every checker
away: it too waits an hour and a half from when it learns it. While any referee is away for a whole day, the others
therefore sign that day only at 22:30 UTC.
Not covered: a cut of less than five minutes, one that only some apps see, and one that
lasts past 21:00 UTC of the day after, for checkers may need the hour and a half. Another stop or cut in that time begins
the wait anew. Once a day, when all relays' statements are in, the log says how far its chains are
behind: `[Pay] <network> <day>: of n storer(s) the other relays name, n are not known
here and n have another fee`; `[Humans] …` says how many drawn openings are not
in this archive. The line shows a difference and not whose fault it is: numbers that
stay above 0 for days mean that this relay missed blocks, or that another one states
a storer or a fee that no other does. Compare the line of every relay: with three or
more, where one is behind on a fee, only that one says "another fee".

**Not backfilled, by design or not yet:** blocks of an author who stays away and whose
chain nobody asks for, and withdrawals of files (ARCHITECTURE.md §6.3); key-blobs (re-stored on the owner's
next blob update), recovery shares (the client re-splits across every reachable
attester once per session — *Share sets self-heal*, above), and the username
registry (a relay that missed a claim can attest a duplicate name until it
learns of it). A generation bump is carried by the follower, not by backfill,
and clears the limiter.

**3. Browser validation.** Confirms cross-relay sync end-to-end — TESTPLAN T2/T3
are the full rows (unrun against rebuilt relays):
- **Browser A**: create account *alice*, note balance.
- **Browser B**, different profile/incognito: create *bob*.
- A sends UNIT → bob. **Expect:** bob's balance updates in Browser B (cross-relay
  delivery), and on reload both persist. Recover bob on a third wiped browser →
  balance restored with any one relay stopped (redundant durability — on
  `npm run dev`, where the local relay is the third custodian).
- *Committee finality* shows `final` only with a real per-shard validator population; a
  1–2 account testnet stays optimistic `confirmed` (the fraud-proof challenge window is
  the backstop) — that's expected, not a bug.

### Multi-attester personhood — built

The engine enforces a **k-of-N distinct-attester** quorum on account open
(`checkQuorum`; `src/ledger/multi-attester.test.ts`). The client draws a judge
ticket from every attester candidate it can reach — the baked relays plus the
same-origin relay, never a gossip-learned one; the picked judge and the picked
checker each attest (D14: one `personhood-judged`, k − 1 `personhood-spotcheck`)
— and the open block must carry at least `REQUIRED_ATTESTERS`: **2 in any build; 1 only on a `LOCAL_ONLY`
dev server** (`vite.config.ts` → `requiredAttesters`; `REQUIRED_ATTESTERS=<n>`
overrides it, floored at 2 for a build). Federation of attesters (an open,
growing set rather than a baked list) is the long-term fix (ARCHITECTURE.md →
§10 *Identity and key custody*).

⚠ **OPEN: every relay so far shared one failure domain.** The two cloud boxes
(like the three before them) sit in one cloudify availability zone (`nova`).
Nothing in the code gates on domains, so nothing under test was affected — but
the attester quorum and the Shamir 2-of-n recovery split are only as
independent as their operators and datacentres, and two co-located custodians
are one seizure. ARCHITECTURE.md →
§10.5 *OPEN security finding: the 2-of-n custody split is one domain deep*;
`custodyIsSplit` / `domainsToCompromise` in `src/core/shamir.ts`.
