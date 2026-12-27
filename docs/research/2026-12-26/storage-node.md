# Storage node on a Linux server (D33): design

Date 2026-12-26. Design only; nothing in the repository was changed. Line numbers are from the working tree on that
day, while other work was editing it, so look for the named function if a line has moved.
Labels: MEASURED (run here), DERIVED (read from code or computed), ASSUMED (not checked).

## 0. Answer in short

1. **Run the existing client code in Node and answer over the same WebRTC protocol as today.** Every existing browser
   can then read from the server, which needs no domain and no certificate. The library is `node-datachannel`, already
   installed through `@libp2p/webrtc`. MEASURED: the current block protocol works between two Node processes with an
   adapter of about 10 lines. Not yet tried against a real browser; that is step 1.
2. **Add direct HTTPS later, as an optional fast path.** Our current WebRTC layer moved only 2-3 MB/s (MEASURED).
3. **Identity: a sub-account.** The key is made on the server and signs its own chain; the owner's main key signs one
   delegation in the browser. Earnings go to the sub-account and are forwarded to the main account.
4. **Fake copies: honest operators can be merged automatically; a dishonest one cannot be detected.** What bounds the
   dishonest one is "one human is one copy per file". That rule is **not in force today** for most holders (§5.1).
5. **Fix four existing faults first** (§5.1, §5.2). They matter for browsers too.

## 1. Transport

### What a reader sends today

All of it is HTTP over a WebRTC data channel, virtual port 5891 (`smoke/block-server.ts`, `createBlockHandler`):

| Request | Sent by | Used for |
|---|---|---|
| `GET /block/<cid>` with `Range: bytes=0-16383` | `SmokeStore.blockSource` → `probe` (`smoke-store.ts:512`) | does this holder have it; the total comes from `Content-Range` |
| `GET /block/<cid>` | `blockSource` → `whole` | the bytes, hash-checked by the reader |
| `GET /block/<cid>`, whole block | `fetchBlockFromProvider` (`smoke-store.ts:1036`) | the owner's spot checks (`spot-checks.ts`), `proveCustody` (`handoff.ts:17`), probes of a nominee |
| the same with a Range, timed | `fetchRangeTimed` | capacity calibration |
| `POST /block/<cid>`, at most 1 MB | `pushBlock` (`smoke-store.ts:1016`) | an uploader behind strict NAT |
| `GET /provider/<nonce>` | `askProviderProof` (`smoke-store.ts:232`) | which account serves here; without it, no pay |
| `POST /receipt` | `sendReadReceipt` | the signed receipt the node is paid from |

Two more things travel on the **signalling** channel, not on WebRTC: the connection setup itself, and the
cache/delete/replace requests and custody receipts (`smoke/storage-channel.ts`). That channel is the gossip topic
`neuronchain/<net>/ws/<peerId>` through the relays (`smoke/hubs.ts`). The node publishes its address by posting a
signed beacon to `POST /presence`. So a server must (a) join gossip through the relays, (b) post beacons, (c) answer the
seven requests above.

### Options

| Option | Existing browsers reach it? | Needs domain or certificate | Native code | Verdict |
|---|---|---|---|---|
| **`node-datachannel` 0.32.3** (MPL 2.0) | yes, by protocol; browser run outstanding | no | yes, prebuilt | **first** |
| `werift` 0.29.4 (MIT, pure TypeScript) | same | no | none | fallback where there is no prebuilt file; a new dependency, so an owner decision |
| libp2p over WebSocket | only `wss://` from an https page | certificate | none | no gain over HTTPS, and needs a new block protocol |
| libp2p over TCP | never | - | none | server to server only, later |
| libp2p `webrtc-direct` | today perhaps | no | yes | **no**: it edits `ice-ufrag` in the browser, and Chrome has announced such edits will be rejected (no date set) |
| libp2p through a relay circuit | yes | no | none | no: all bytes would cross the relays (a required party), and they cap a circuit at 1 GB (`relay/p2p.ts:88`) |
| WebTransport with a certificate hash | Chrome; Firefox and Safari not settled | no | needs an HTTP/3 server, absent from Node | not now |
| **HTTPS range requests** | after a client change | certificate | none | **second**, optional |

**Prebuilt files for v0.32.3.** MEASURED by requesting each: Linux x64, arm64 and armv7 for glibc, arm64 and armv7 for
musl exist; riscv64 returns 404. ASSUMED: ARMv6 (first Raspberry Pi, Pi Zero) cannot run the armv7 file. So 64-bit and
armv7 boards need no compiler. The latest npm release is 0.33.7 (2026-11-29).

**What I ran.** Two Node 24 processes on this Windows machine, the installed `@sinclair/smoke`, a block handler of the
same shape as ours, real UDP between local addresses, bytes hash-checked on every read:

| Server / client | First response | 16 KiB median | 1 MiB | 8 MiB |
|---|---|---|---|---|
| node-datachannel / node-datachannel | 1.2 s | 123 ms | 1.7 MB/s | 2.3 MB/s |
| node-datachannel / werift | 1.2 s | 77 ms | 2.4 MB/s | 2.8 MB/s |
| werift / werift | 0.8 s | 151 ms | 2.4 MB/s | 3.3 MB/s |

All MEASURED, small samples (20, 10 and 5 reads), hashes 100 % right. A raw `node-datachannel` channel without smoke
reached 25.7 MB/s in one process; raw werift did not finish 64 MB in 45 s. So smoke, not WebRTC, is the limit. Likely
cause (DERIVED, `smoke/net/socket.mjs`): it keeps at most 64 KB queued and polls with a timer, and Windows timers
are about 15 ms. Linux may be much faster. **Do not carry these figures to a server; step 1 measures them there.**

Facts the adapter must handle, all MEASURED:
- `node-datachannel` starts negotiating by itself and never fires `negotiationneeded` in this use, so smoke never sends
  its offer: unadapted, every dial timed out. A subclass that fires the event once and ignores the redundant
  `setLocalDescription()` fixes it.
- `werift` contacts Google's STUN server even when given an empty server list (its built-in default). It would need our
  STUN passed explicitly, because our rule is never a third party (`smoke/ice.ts`).

### What a browser on an https page can reach on a server with no domain and no certificate

- WebRTC data channels: **yes**. Signalling goes through the relays; the channel has its own encryption.
- `http://<ip>` and `ws://<ip>`: **no**, blocked as mixed content.
- `https://<ip>` with a self-signed certificate: **no**, and a page cannot ask the user to accept it.
- `https://<ip>` with a real certificate: **yes**. Let's Encrypt has issued free certificates for bare IP addresses since
  15 January 2026. They last 160 hours, so renewal must be automatic, and validation needs port 80 or 443 open. This
  removes the need for a domain or for `nip.io`. It is still an outside company, so it may only ever be the fast path.

### The HTTPS fast path (later)

Same routes, served by `node:https`, plus CORS headers. The beacon gains an optional `httpsBase`. Rules:
- The reader treats it as a hint and uses WebRTC when it fails.
- A beacon must not turn readers into a weapon against someone else's website. Accept only `https://<public IP>[:port]`
  or a host name, no path, no private address, no credentials, no redirects. Ask for the provider proof first, with the
  base **inside** the signed bytes (as S35 did for the smoke address), before any block request. One wasted request per
  reader remains.

## 2. What runs unchanged in Node

MEASURED: `node.ts`, `libp2p-network.ts`, `smoke-store.ts`, `storage-manager.ts` and `engine-ledger.ts` all import in Node,
and `new NeuronNode('testnet')` constructs. It has not been started there.

**Unchanged:** `src/engine/**`, `src/ledger/**`, `src/network/storage/**`, `storage-manager.ts`, `storage-signing.ts`,
`account-resolver.ts`, `node/` except `device.ts`, `core/crypto.ts` (WebCrypto), gossip, noise, yamux.
**Not needed:** camera, face, PIN, `src/ui`, `stream-sw.ts`, `judge-client.ts`, `recovery-share.ts`.

| Seam | Where | Cut |
|---|---|---|
| WebRTC | smoke reads the global `RTCPeerConnection` | set the global from the adapter before `store.start()` |
| Small blocks and records | `FileSystem.open` (`smoke-store.ts:157`), IndexedDB | a `BlockFs` interface with the seven calls used (`exists read write delete readdir stat mkdir`). Browser: smoke. Node: `/blocks/*` to `BlockBackend`, the rest to a small record store |
| Large blocks | `smoke/opfs.ts` returns a browser `File` | same `BlockBackend`; give it `size` + `range(start, end)` instead of a `File` |
| Chain, tracked files, relays | `NeuronStore` (`p2p/store.ts`), IndexedDB | an interface; the Node side is an append log plus snapshot in the data directory |
| `localStorage` | device id, generation, relay list, withdrawal time | one injected key-value store, file-backed |
| Device id | `node/device.ts:13` | from that store. MEASURED: today it is `""` in Node, and the node then refuses all custody (`ownership.ts`), which is the safe direction |
| Relay discovery | `fetchRelayInfo` returns null without `window` (`relay-info.ts:58`) | build gossip `directPeers` from the baked relays (`libp2p-network.ts:270`); without them messages may not flow |
| Build constants | `__BOOTSTRAP_ADDRS__` and others, read through `typeof` | set as globals from the config before the first import. The attester set is not a setting: it stays baked |
| libp2p transports | `webRTC()` and `circuitRelayTransport()` | leave out on a server: WebSocket or TCP to the relays is enough. A missing native file must not stop the program |

**Backend gaps that would break the first real write** (closed on the server side 2026-12-27 by `src/storage-node/`, not yet wired to
the app's block handler; `storageUsedBytes` in the browser still walks):
- **Block names do not match.** The app's names are CIDv1 (`bafkrei...`, `smoke/cid.ts`); `FileSystemBackend` and `S3Backend`
  accept only hex. MEASURED: both throw `invalid cid` on a real one. `TieredBackend` compares with a hex hash
  (`hashOf`), so it would call every real block damaged. Fix once, at the seam: translate CIDv1 (raw, sha2-256) to its hex digest
  and back. It loses nothing, keeps the two-character folders useful (every CIDv1 starts with `ba`), and needs no change in the backends.
- **A 16 KB probe reads the whole block** (`block-server.ts:138`). On S3 that would download up to 8 MB per probe.
  The block server needs size and range from the backend.
- **`storageUsedBytes` walks every block** (`smoke-store.ts:1222`) for every receipt and beacon. Use the backend's count.
- **Nothing enforces the space offered.** `planEviction` has no caller outside the simulations, and `handleCacheRequest`
  (`cache-intake.ts:368`) never compares sizes with capacity. On a server this fills the disk. The size must be checked
  while the bytes arrive, since a request does not state it.
- **An outage must not look like loss.** `TierUnavailableError` should become `503`, not `404`.

## 3. Identity

**A sub-account gives almost all of it** (ARCHITECTURE §10.7, `engine/core/sub-accounts.ts`):

| Need | Answer |
|---|---|
| No face on the server | yes: a `sub-open` carries no attestation and takes no face slot |
| No main key on the server | the format allows it: main signs `delegationPayload`, the sub signs its own genesis. The code does not: `createSubAccount` (`engine-ledger.ts:292`) wants both private keys in one place |
| Relays accept it | yes, if the main's attested open is archived; at most 16 per main (`relay/engine-blocks.ts:84`). It then passes the presence and listing gates |
| Can it be a provider | yes: `storage-register` is not limited to main accounts |
| **Who gets paid** | **the sub-account.** Receipts name the key that served, the settle block is on its chain, the balance is its own. No UBI share and no opening grant |
| Server stolen | the main revokes and collects the balance. What was spent before is gone (stated ceiling) |

**Joining, without moving a secret:**
1. `neuron-storage init` makes the key on the server and prints a request: network, public key, label, one-time code. No secret.
2. The owner pastes it under Account → Devices. The page shows the label and a short fingerprint to compare, asks for the
   PIN, signs `delegationPayload`, and shows an answer to paste back.
3. The server builds and signs its own `sub-open`, publishes it, waits until the relays hold it, then registers.

New code: `createSubOpenFromDelegation(child, parentPub, label, signature)`; the existing validity rule does not change. An attacker who gets
a request signed gains a device under the victim's name, so the page must say what is being signed. The delegation must accept
only this exact text, never a general "sign this".

**Payouts.** (Built 2026-12-27, `program-forward.ts`: no float, since nothing is ever charged to a server's chain; at most daily,
and not below 0.1 UNIT.) Everything goes to the main account. The payee is the `parent` in the genesis,
never a setting, so an edited config cannot redirect it. Light claims of a sub's sends are refused (§10.7), so the
owner's browser must pull the sub's chain; the client already falls back to that (tested in Node, `sub-forward-collect.test.ts`; not yet over a real network).

**Dangers specific to a server:**
- **Copied disks freeze the account.** Two machines writing one chain fork it, permanently. A restored snapshot does the
  same. So: a lock on the data directory; before the first write after a start, ask the relays for the chain's head and
  refuse to write if ours is behind or cannot be confirmed; document "never clone the data directory".
  Built 2026-12-27 (`data-dir.ts`, `engine/core/head-check.ts`, called by `headless-node.ts` before the key joins the node): the
  check catches a restored snapshot and a copy started later. **It cannot see two copies that ask at the same time**; that needs a relay to order
  the first write after a start. Its caller must pass one answer per known relay, the unreached included, keep the mark that
  the key has published outside `dataDir` (a directory with its own marker file, so an unmounted one is refused), write a block only once the one before is on the publish quorum, and start
  from a restored backup only with every relay reached.
- **A revoked server stayed selectable** (confirmed, fixed 2026-12-27): it is no longer listed, selected, counted or paid.
- Sixteen devices per human also limits one operator to 16 nodes.

## 4. Operator settings

`/etc/neuron-storage/config.json`, all required unless marked:

| Setting | Meaning |
|---|---|
| `dataDir` | key, chain, records, block packs. Mode 0700, locked by one process |
| `offerGB` | what `storage-register` declares, enforced by the node |
| `localGB` | with an account: disk used in front of it |
| `s3.endpoint`, `bucket`, `region`, `prefix` | optional; absent means local disk. No default endpoint (§8.6) |
| `budget` | download bytes, read and write requests, per day or month (`transfer-budget.ts`). No default: "unlimited" must be written out |
| `serveMbps` | optional limit on upload |
| `storageGroup` | optional; see §5 |
| `udpPorts` | range to open in the firewall |

**Secrets.** S3 keys come from systemd `LoadCredential` or a 0600 file, never from command-line arguments. The process
refuses to start if the file is readable by others. They stay in one object that is never logged or serialised, and
errors carry a status code, never a signed URL or header. The bucket policy in the guide: one bucket, get/put/delete/list
only. The node key is a file on the server: anyone with root has it, so no float is kept there.

**Seeing the state.** `neuron-storage status [--json]` over a Unix socket in `dataDir`: registered or not, last beacon taken
by each relay, blocks and bytes held, disk free, budget used and when it resets, bytes served, receipts waiting, last settlement,
last forward, relays connected, reachable from outside yes/no/**not known**. Something not measured is shown as not known, never
as 0. No web page and no open port. The owner's browser shows what the chain and beacon already say.

**Budget used up.** The node keeps its bytes but cannot serve cold ones. It should answer `503`, keep serving what is on
disk, take in nothing new, and say so in its beacon (`paused`), which can only cost it work. Caution: spot checks fetch
only the manifest, which will be on the local disk, so such a holder keeps counting as a live copy while its large
blocks cannot be read. Decision D-5.

**An attacker can burn the budget** by reading. Readers' keys are free, so a limit per reader only slows it. DERIVED:
100 Mbit/s for a day is 1.08 TB, about $97 at an ASSUMED $0.09 per GB. The hard cap turns a bill into an outage of that
node. It cannot do better than that.

## 5. Fake copies

### 5.1 The base is broken today: holders whose chain we do not hold

`StorageManager` passes `knownProviders: ledger.storageProviders.keys()` (`storage-manager.ts:222`): only providers whose
**chain** this node holds. With 4,096 shards almost every provider is known from the relay page (`discovered`) instead.
I ran the real modules with stub inputs:

| MEASURED | Chain held | Known from the relay page only |
|---|---|---|
| 3 holders that failed together 6 times count as | 1 copy | **3 copies** |
| spot-check downloads from a confirmed holder | 1 | **0** (`spot-checks.ts:47` drops it) |

And `rootOf` (`engine-ledger.ts:252`) needs the genesis: 16 devices of one human count as **16 copies** when it is not held (MEASURED
in `inferDomains`). So in a large network the co-failure rule, the one-human rule and the spot checks do not reach most
holders. Small test networks can hide it. Not verified in a running network.

*Fix:* use `allProviders()` in the first and the merged lookup in the second; have `/providers` return each provider's
genesis beside its register block, verified by the client (`subOpenError` for a sub). A relay that leaves it out can only
cause an unknown root; treat unknown as "not counted until shown", not as independent.

### 5.2 "A declaration may only merge" is not harmless

`deviceId` is public on the chain and anyone may write any value. Merging is transitive. Attack: one human registers 16
devices, each copying a different honest provider's `deviceId`. The shared-human hint then joins them all.

MEASURED with the real `inferDomains` and `planRepair`: 16 honest independent providers collapse from 16 domains to **1**. Ten
honest live copies count as **1**, and repair finds **no** provider it may add. The owner never releases its copy and
never reaches its target. Cost: one human and 16 free keys. Precondition: the victim's client holds the attacker's device
chains, or the genesis is served to it. **So the fix in §5.1 makes this attack easier unless both ship together.**

*Rule to adopt:* a hint merges only holders that **prove** membership of the same group. An unproven `deviceId` may still stop
this node from picking two providers with the same value, but it must not join groups transitively. For several devices of one
human the proof exists: the main key's delegation. For two accounts on one device, replace the free-text id with a key kept in
that device's storage which signs each provider key, exactly like the bucket key below. Left over: copying a victim's id can
still keep the pair out of the same file until the id is retired, a nuisance and not a loss.

### 5.3 Proposal: a group key kept in the bucket

1. On first start the node creates one object, `.neuron-group`, holding a random private key, with "only if it does not
   exist" (`If-None-Match: *`). It reads the object back and uses whatever is there. AWS, MinIO and R2 document this
   condition; support in Garage, SeaweedFS and B2 was not established. Reading back at each start and daily makes a race
   heal itself.
2. The node adds `group` (the public key) and `groupSig` = sign(`backing-v1 | network | provider key`) with the group key
   to its beacon (`presence-v2`), relays store it, clients verify it.
3. `declared()` in `domains.ts` adds `store:<group>` only when the signature is good.

Two nodes on one bucket then merge with no action by the operator. A stranger cannot join the group, because it takes
read access to the bucket. The bucket's name is not published: a hash of an account name could be guessed, a random
key cannot. Two **buckets** of one account do not merge by themselves, so the operator copies the same `storageGroup` key to them.
The S3 owner id is not usable as a hint: some self-hosted servers return the same constant (ASSUMED for MinIO), which would
merge strangers.

The node also warns its operator when it finds blocks in its bucket that it did not write.

### 5.4 What can be inferred

| Signal | Value |
|---|---|
| Failing together (exists) | real, but needs three 4-hour buckets down together. An account closure is one event: it is seen when the copies are already gone |
| Same human | the only strong one; needs §5.1 |
| Give a block to one node, ask another for it | catches careless setups only. A dishonest node answers "not here" from its own list, for free. Do not build |
| Response times that look like S3 | hidden by the local disk; would punish honest slow boards |
| Same network address or hosting company | not collected; one address is not one machine (shared NAT). Privacy cost |

### 5.5 The operator who does not declare

*Gain today.* Payment is for reads served, and a read is paid once, so ten keys on one bucket earn no more per read. They
do get more assignments (about ten chances instead of one), pay for one copy instead of ten, and make owners believe in
copies that do not exist. The last is the real damage. **If D22 (pay for holding) is adopted, the same trick pays ten
times**, so D22 must pay per human, never per key.

*Cost.* With §5.1 fixed, one human counts as one copy of a file whatever the number of keys. Ten fake copies need ten
judged humans, plus ten registrations and beacons, which are free. Before §5.1: one human.

*To destroy a file* the attacker must be all of its counted holders. With a share `a` of selection and 10 copies the
chance is about `a^10` per file: 10 % gives 1e-10, 50 % gives 0.1 % (DERIVED, independent picks). Losing half the copies is far more
likely, and repair covers it while the other holders live.

### 5.6 Attacking this proposal

| Attack | Result |
|---|---|
| Do not declare | works; bounded only by one human, one copy |
| Declare a false group | makes a group of one; same as not declaring |
| Join a stranger's group | needs the key in their bucket |
| Two attackers share a group | they merge only themselves |
| Declare, get counted, then drop the declaration | works, a lease later (S68: a group remembered for ever could never be left); such a pair can as well never declare |
| A relay strips `groupSig` | the beacon's signature covers it, so the beacon fails. It can withhold the whole beacon, as today |
| Relay withholds the genesis | the provider is not counted until shown; other relays are asked |
| Leaked bucket read access | the thief can merge itself with the operator, taking its place in files. Replacing the group key ends it within a lease (ARCHITECTURE §13 S68) |
| Ten humans collude, or one buys ten accounts | works. This is the identity problem (CUSTODY-PROOFS Attack 2) |
| Store nothing, fetch on demand from a real holder | works (Attack 1). Checks prove a block can be produced, not where it is |

### 5.7 What cannot be prevented

- Nobody can prove **where** bytes are. Two nodes with one bucket and two nodes with one disk each look the same from outside.
- Giving each holder differently encrypted bytes does not help. For public files the holder can re-create them quickly
  unless the encoding is made slow, which was rejected because it excludes small devices. Even truly different bytes can sit
  in one account and vanish together.
- Ten honest strangers with ten accounts at the same company are ten copies by our count and may fail together.
- An undeclared shared account is discovered when it fails.

So the interface and docs should say "10 independent operators as far as we can tell", never "10 proven disks".

## 6. Build order

Each step is usable and testable alone. "Rules" are the CLAUDE.md rules it touches.

| # | Step | Tests | Rules |
|---|---|---|---|
| 1 | **Browser proof.** Adapter + a throwaway Node server holding three blocks; Chromium and Firefox read by probe, whole block and push, on Linux x64 and one ARM board. Measure MB/s there | hashes right; dial under 4 s; result table. **Falsifier:** no reliable connection means HTTPS must come first | estimates are measured; Playwright for what a browser must answer |
| 2 | **Holder counting (§5.1)** | unit: discovered holders merge on co-failure; are spot-checked; 16 subs of one human are 1; unknown root not counted; a relay hiding the genesis | copy = failure domain; `O(own + followed)`; enumerate `/providers` readers |
| 3 | **Proven merges only (§5.2)**, in the same release as 2 | the 16-device attack leaves 16 domains; two local accounts on one device still count once | `deviceId` may only merge; a signature proves who, not a right |
| 4 ✓ | **Block store seam** (built; the contract test covers file, pack and tiered, not smoke's browser store): `BlockFs`, name translation, size and range, `503`, byte count | one shared contract test over smoke, file, pack and tiered stores with real CIDs; a 16 KB probe reads 16 KB | no object store required; nothing in core needs S3 |
| 5 ✓ | **Space limit and eviction** (built) | request larger than free space is refused mid-stream; eviction order released, spare, leased; never on a clock | space is reclaimed under pressure only; custody is all-or-nothing |
| 6 ✓ | **Record store and headless start**: `NeuronStore` interface, key-value store (both built 2026-12-27); relay peers, no browser globals, blocks from the server's disk (built 2026-12-27); automatic writes waiting for the relays (built 2026-12-27) | kill during a write, restart, same chain; start with an unreadable file **stops** | never start empty and overwrite (S61); store only accepted blocks |
| 7 ✓ | **Sub-account joining** (built 2026-12-27) | main key never leaves the browser; wrong network, label or key refused; a 17th refused; lock; restored old snapshot refuses to write; revoked node not selected | one-human rule; one writer per chain; no `sub` of a `sub` |
| 8 ✓ | **The program**: `storage-node/` entry, config, status, systemd unit, local disk only (built 2026-12-27, and run end to end with real browsers and a settlement on a local stack) | end to end on a local stack: browser publishes, node holds, publisher closes, second browser reads, node settles | public text rules; dev switches never on a server |
| 9 ✓ | **S3**: tiered store, budget, secrets, `paused` (built 2026-12-27; no real account yet) | fake S3 server: outage gives 503 and no deletion; budget cannot be passed by parallel reads; grep logs and status for the secret, and check the grep can match | operator-configured, never a default; secrets |
| 10 ✓ | **Group key (§5.3)** (built 2026-12-27; read again every quarter of a lease, not daily, or a replaced key would split the nodes) | two nodes, one bucket, one copy; stranger refused; race on first start converges; dropped declaration still merged | declarations only merge |
| 11 | **HTTPS fast path**, if step 1 shows WebRTC is too slow | beacon naming a stranger's site gets at most one request; falls back to WebRTC with HTTPS off | no required party; S35 |

Every network-facing step also gets a black-hat pass. Steps 2, 3 and 10 change what relays store or serve, so they need a relay
deploy. None changes block validity, so none should need a wipe (DERIVED).

A typecheck config for the program is needed too, since the client code expects browser types and the program Node types.

## 7. Decisions for the owner

| # | Question | Recommendation |
|---|---|---|
| D-1 | WebRTC first, HTTPS as an optional extra? | **Yes.** Works with today's browsers and needs no outside company |
| D-2 | List `node-datachannel` as a direct dependency (it is already installed through another package)? Add `werift` for boards without a prebuilt file? | **Yes** to the first, for the program only. **Not yet** to `werift`: wait for someone with such a board |
| D-3 | Must a storage node be a sub-account, or may it also use a main key? | **Sub-account only.** A main key on a rented server puts the whole account at risk |
| D-4 | A provider whose human cannot be shown: count it or not? | **Do not count it** until shown. It can still hold and serve. This tightens today's "unknown may be independent" |
| D-5 | Does a node with its download budget used up count as a copy? | **Not for new files, and not once it has been paused longer than a lease.** Also let spot checks sometimes fetch a large block, not only the manifest |
| D-6 | One human running servers in several places is one copy per file. Keep? | **Keep.** It is the only bound on fake copies |
| D-7 | If D22 is adopted: pay per human, not per key? | **Yes**, as a condition of D22 |
| D-8 | Selection weight stops at 100 GB (`selection.ts`), so a 10 TB server is offered no more than a 100 GB laptop. Raise it? | **Leave it** until the storage and reward decisions are taken; a higher limit also helps an attacker who overstates |

## 8. Not checked

- No browser connected to a Node server; no Linux or ARM run; nothing run behind a cloud provider's address translation.
- Whether `NeuronNode.start()` completes in Node after the seams are cut.
- §5.1 and §5.2 use the real functions with stub inputs, not a running network. How an attacker makes an owner hold its
  device chains was not demonstrated.
- `getDeviceId` conflicts, memory use and power use on a small board.

## Sources

- [node-datachannel](https://npmjs.com/package/node-datachannel) · [werift](https://www.github.com/shinyoshiaki/werift-webrtc)
- [Let's Encrypt: IP certificates generally available](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability)
- [Chrome: modification of ice-ufrag and ice-passwd is going away](https://groups.google.com/g/discuss-webrtc/c/PIJZN5MTZF4) · [libp2p WebRTC](https://libp2p.github.io/js-libp2p/modules/_libp2p_webrtc.html)
- [WebTransport certificate hashes, support table](https://caniuse.com/mdn-api_webtransport_webtransport_options_servercertificatehashes_parameter)
- Conditional writes: [AWS](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) · [MinIO](https://www.min.io/blog/leading-the-way-minios-conditional-write-feature-for-modern-data-workloads) · [R2](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)

Experiments: `node-design/` beside this file (`peer.mjs`, `run.mjs`, `raw.mjs`, `dom.mts`, `disc.mts`, `cid.mts`, `imp.mts`).
