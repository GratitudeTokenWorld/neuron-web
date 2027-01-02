# Scaling NeuronWeb to 10B Users — Reference Architecture

> **Target raised 1B → 10B (decided 2026-08-09).** The design was written
> against 1B; the measured baseline projects it at 10B and it holds, because
> nothing in the architecture depends on N — every role's cost is bounded by its
> declared capacity, and demand growth is met by fleet growth. The keyword is
> **decentralized**: no role — archival super-nodes included — is *required* to
> hold everything (full mirrors stay allowed as an opt-in durability bonus).

**How to read this document.** It describes the system **as it is now**, and
why: the design, its invariants, the threat model and the open risks. Three
other documents carry what this one deliberately does not:

- [PRINCIPLES.md](PRINCIPLES.md) — what the project is *for*. **Where this
  document and PRINCIPLES.md conflict, PRINCIPLES.md wins.**
- [DECISIONS.md](DECISIONS.md) — the authority on what Lucian decided, in order,
  with supersessions marked.
- [HISTORY.md](HISTORY.md) — the dated trail: superseded designs, bug
  post-mortems, test-run tables, status logs, the original neuronchain survey,
  the G1/G2/G3 narratives and the screening write-ups that ended in a verdict.
  Where a section here lost its backstory in the move, it carries a one-line
  *History:* pointer.

> **Implementation status (this repo IS the reference implementation).** This
> document is the design; `neuron-web/src` is its realization. Phases 0–3 plus the
> end-to-end capstone are built and tested, and Phase 4 is in progress (see
> *Build status* below). The current test baseline lives in CLAUDE.md, not here —
> a count quoted in this file goes stale. **All 7 verification invariants (§12.1)
> are demonstrated by tests** (including #7, archival, and #4/#6 by dedicated
> adversarial tests — #6 only for the engine registry under an assumed
> human-derived nullifier, not the shipping attester path; §12.1, S6). What remains is mostly transport/integration that a
> simulation cannot prove — live libp2p+Kademlia (the browser DHT is still
> client-mode and unused for content), a randomness beacon + per-validator VRF
> proofs, the biometric attestation provider, and a live load test
> (`sim/sustained-load.ts` exists, but it is a simulation, not a load test) — plus
> the *OPEN security findings* in §13, which are not integration work. See
> [`../README.md`](../README.md) for the per-module map and measured results.

### Build status

| Area | State | Where |
|---|---|---|
| Phase 0 — Foundations | **done** | `src/engine/core` — accumulator, light-verify, identity/nullifier, attestations, partition |
| Phase 1 — Partial replication + discovery | **done** | `src/engine/node` — delta sync, archival tiering, snapshots |
| Phase 2 — Sharded consensus + identity | **done** | `src/engine/consensus`; 2-of-2 attester quorum exercised in TESTPLAN T1 |
| Phase 3 — Storage CDN + tiered nodes | **build list done 2026-08-15**; T9/T10 pass, T8's heartbeat-era rows are superseded | `src/engine/content`, `src/storage`, `src/network/storage-manager.ts` (façade) + `src/network/storage/` |
| Phase 4 — Scale hardening | **in progress** | archive backfill built (§6.3); still missing: what a relay missed of chains and withdrawals while it was off (§6.3), adaptive limits/compression, security bounds, a live sustained load test |
| G1 / G2 / G3 (`O(N)` violations) | **closed** 2026-08-10 / 2026-08-15 | verified archive queries (§7) |
| Key custody | **v3 split since 2026-08-15** | §10.3 |
| Infrastructure | **two cloudify relays, rebuilt from zero 2026-12-26** (generation 9); one zone, so §13 S7 stands, and a production client needs both up to open an account or recover on a fresh device | CLOUD.md → *Relay boxes* |

History: HISTORY.md → *Where this stood* and *The migration plan*.

---

## 1. Purpose and the scale invariant

**Goal:** a *reference architecture* showing how the app's features — an
optimistic conflict-only block-lattice ledger with payments, libp2p networking,
a content-addressed distributed media store, and a face+PIN+post-quantum
identity/recovery layer — are expressed so the core scales to 10B users.
Success = a credible, benchmarkable architecture where **per-node cost is
bounded by the data a node actually cares about, not by total network size.**
(History: HISTORY.md → *The neuronchain survey*, for the full-replication design
this replaced.)

The single acceptance criterion everything below serves:

> **Scale invariant:** for any node, memory, storage, bandwidth, and CPU must be
> `O(own data + followed/subscribed data)` — never `O(total network)`. If any
> subsystem is `O(N)` in users, posts, files, or votes, it fails at 10B.

### 1.1 The invariant has two dimensions

A technical refinement of the scale invariant (2026-09-21), not a new principle
— the goal is unchanged, the maths was incomplete.

`O(own data + followed data)` is a statement about **an instant**: how much a
node holds and answers at a point in time. Two leaks found on the same day
satisfied it perfectly at every instant and still exhausted the box, because
they grew **over time** and never shrank (HISTORY.md → *The sustained dimension,
found*). So the invariant is properly stated in two parts, and a design must
satisfy both:

> **Instantaneous:** for any node, memory/storage/bandwidth/CPU is
> `O(own data + followed data)` — never `O(total network)`.
>
> **Sustained:** no per-node structure grows monotonically with TIME or with
> the number of requests served. Every keyed structure that outlives a request
> names what removes an entry.

The second has a security corollary that the first does not: **state whose size
is chosen by an outsider is an attack surface, not a capacity question.** Rate
limiters are the sharpest case, because their bookkeeping is keyed by exactly
the thing an attacker varies — the control becomes the vector. Both leaks that
exposed this were in limiters.

Sweeping is usually free, and that is the test of a correct fix: the relay's IP
entries are already treated as absent once their window elapses, so deleting
them cannot change a decision (`window-limiter.test.ts` pins that as a
property). A sweep that would change behaviour is not a sweep, it is a policy
change wearing one.

The screening checklist this produces is [SCREENING.md](SCREENING.md); the
harness that measures the sustained dimension directly is `sim/sustained-load.ts`.

### 1.2 Engineering principles (apply everywhere)

> These are the *engineering* principles — how the system is built. They serve
> the project's core principles (what it is **for**), which are canonical and
> live in [PRINCIPLES.md](PRINCIPLES.md): for humanity without discrimination;
> free and open source forever; absolute decentralisation reached progressively,
> across as many kinds of device as possible, at tens of billions of human and
> machine users; every change filtered through those and tested proportionately;
> the scientific method for every estimate; abundance and regeneration rather
> than scarcity; and the principles themselves revised with Lucian as the work
> teaches us more. **Where this document and PRINCIPLES.md conflict,
> PRINCIPLES.md wins** — and the conflict is a bug worth reporting. Two of its
> commitments are not yet built and must not be assumed away: the cross-node
> **code-sync/upgrade path** and the **node-operator vote** that ratifies it
> (§14.1).

1. **Partition, don't replicate.** Shard global state by a partition key; a node
   holds only the shards it subscribes to.
2. **Interest-based propagation.** You receive a write only if you follow the
   author or subscribe to its shard — never a global firehose.
3. **Verify without holding.** Light clients verify others' state via Merkle
   commitments / proofs instead of replicating it.
4. **DHT for discovery, gossip for your neighborhood.** Find content/peers via
   the Kademlia DHT; gossip only inside a shard. *(As built, discovery is by
   verified archive query instead — §7 — and the DHT is unbuilt, §14.2.)*
5. **Bounded, archival history.** Never silently destroy data (the legacy prune
   did); move cold history to content-addressed archival held by super-nodes,
   committed by Merkle root.

### 1.3 What the core principles rule OUT, concretely

PRINCIPLES.md states intent; these are the constraints that intent imposes on
this design, and they are the form the principles actually take in review.

- **From Principle 1 (access).** No platform-exclusive build. No licence term
  restricting who may run or fork it. No dependency that exists on only one OS.
  No resource floor that quietly excludes small devices — an IoT node has little
  storage, little CPU, intermittent power and a poor link, and the scale
  invariant is what lets it participate at all: a node obliged to hold
  `O(total network)` can never be a sensor.
  Its accessibility corollary: the biometric gate establishes **personhood, not
  worthiness**. A face that captures poorly on a cheap camera in bad light is an
  accessibility bug, not an invalid user — see §10.6, and
  the measured finding that cross-session distance, not luminance, is what
  decides recoverability.
- **From Principle 2 (free and open).** The storage layer may never *require* an
  object store and no default config may point at a commercial one (the
  filesystem backend is the zero-dependency bottom layer and the CI target; an
  S3-style server is opt-in, and only the operator's own: rented storage is refused). Engine modules stay dependency-light
  (`@noble/*` only) for the same reason: every dependency is a party that could
  later charge rent or vanish.
- **From Principle 3 (progressive decentralisation).** A shortcut is only
  legitimate with an entry on CLAUDE.md's *Remove before production* list, a
  structural guarantee it cannot ship, and a named replacement beside it — the
  synthetic face (`TEST_FACE`, standing in for the camera) is the worked example. And because the operator vote does not
  exist yet, any change to consensus-visible behaviour is a change to something
  that will eventually need ratifying: keep it small, reversible and documented.

---

## 2. Security keystone and trust model

> **Decision (2026-06):** Decentralization = **open membership + redundancy + no
> required party in any single role** — *not* the absence of servers. A
> dedicated VPS, a Raspberry Pi, and a browser tab are all first-class as long as
> (a) anyone may run that role, (b) several do, and (c) none is load-bearing
> alone.

A durable, reachable network *always* needs some always-on component — a
browser cannot accept inbound connections (NAT), stay online past tab-close, or
escape its storage quota — so the goal is **decentralization achieved through
diversity of hardware/software**, not browser-purity. (History: HISTORY.md →
*The browser-only goal, dropped*.)

**The keystone — trust the math, not the machine.** The invariant that makes
arbitrary hardware safe to mix: **clients verify everything cryptographically**
(signatures, Merkle proofs, fraud-proof safety + VRF committee finality). A fast
server may *serve* data and a Pi may *store* it, but neither is an *authority*: a
node can be slow or withhold, it can **never forge or override**. "Fast/reliable
server tier" therefore buys *performance and durability only* — never trust.
Every new node type must preserve this.

Its concrete form on the wire: every archive answer carries the **subject's own
signature** rather than the responder's opinion (§7), so a relay can choose what
to show but cannot invent, inflate or forge; clients take the union across
relays; and identical signed answers are safe to cache and re-serve, which is
what lets them absorb fan-in (§11).

---

## 3. Topology and capability roles

### 3.1 Tiered hybrid

Pure browser-P2P at 10B is an unsolved problem; the realistic, benchmarkable path
is three cooperating tiers (browser clients + relay servers, formalized).

| Tier | Who | Holds | Role |
|------|-----|-------|------|
| **Light clients** | Browsers / mobile | Own account chain + followed accounts (not their shards, §6.1) | Create blocks, verify via proofs, serve own media |
| **Super / indexer nodes** | Volunteer/incentivized servers | One or more full shards, DHT server-mode, snapshots, archival history | Sharded consensus, state-sync source, content index, history durability |
| **Federated relay / attestation tier** | Community operators | No global state; NAT-traversal circuits + identity attestation | Connectivity + pluggable Sybil attestations |

Decentralization is preserved by making every tier **open-membership and
redundant** (anyone can run a super-node for a shard; many relays per region),
not by forcing every participant to hold everything.

### 3.2 Capability-based roles (one machine may wear several hats)

| Role | Typical host | Holds / does | Bound by |
|------|--------------|--------------|----------|
| **Light client** | browser / mobile | own + followed data; signs/verifies; serves + caches its own content | nothing (every user) |
| **Relay** | VPS / home w/ public addr | NAT traversal + connectivity brokering; **no global state** | reachability |
| **Validator / shard node** | mini-PC / VPS / Pi | ledger shard(s); bonded; runs committee finality | RAM working-set, reliability |
| **Storage node** | Pi+SSD / server | CID blob replicas + serving, held under a liveness **lease** (not owned — see §8.2); paid per byte **kept** and day checked, from the storers' fees (§9) | **declared** disk capacity, I/O |
| **Archival / super-node** | VPS / server + on-disk DB | many shards' history + snapshots + state-sync | DB, bandwidth |
| **Gateway** | VPS / serverless | HTTP rendering of content for plain-URL/open-web access | bandwidth, cache |

Capacity is **heterogeneous and self-advertised**: a node declares how many
shards/replicas it can serve *hot* (RAM-bound) vs. *archive cold* (disk-bound).
The 2 TB-SD Pi reality means **storage capacity is cheap and abundant; the binding
constraints are RAM working-set and SD random-I/O** — which forces an **on-disk
LSM store (LevelDB/RocksDB), never in-RAM JSON**, a small hot index, and
append-structured writes (USB-SSD for write-heavy roles). For storage, declared
capacity is only a starting point: it is **measured** by calibration (§8.3).

### 3.3 Shareability — the gateway tier uses open web standards

Social content reachable *only* inside the P2P dApp can't be shared as a normal
link, previewed, or indexed. The **open, redundant gateway tier** renders content
(profiles, posts, page-NFTs) as standard HTML so any plain URL works on the open
web, via established standards — **not** a bespoke format:

- **Open Graph (OG)** meta tags → rich link previews on every platform.
- **oEmbed** → inline embeds in other sites/apps.
- **Schema.org / JSON-LD** → SEO + structured data.
- standard **HTTP caching** + content-addressing → CDN-friendly, immutable URLs.
- (optional, later) **ActivityPub / RSS** for fediverse + feed interop.

Gateways are accelerators, not authorities (same keystone: they serve verifiable,
content-addressed data anyone else can re-serve). Plural + open-membership so no
gateway is a chokepoint.

### 3.4 Lifecycle — the "right mix" from early adoption to maturity

Every chain bootstraps centralized and decentralizes; state it honestly:

1. **Genesis:** the team runs a few super-nodes + relays to guarantee
   reachability + durability while load is tiny. (Today: two cloudify relays,
   rebuilt 2026-12-26 — one operator, one zone; CLOUD.md → *Relay boxes*.)
   Centralized *by necessity*, openly so.
2. **Growth:** per-role incentives pull in volunteer storage/relay/validator nodes;
   the team's share shrinks; redundancy targets rise.
3. **Maturity:** thousands of heterogeneous nodes; the team's are non-special and
   can vanish without impact.

To keep this honest rather than aspirational: publish **decentralization metrics**
(replicas per CID, distinct reachable relays, committee size + operator diversity
per shard) and run a **per-role incentive ramp** — an under-incentivized role is
where redundancy silently fails first.

---

## 4. Ledger — engine blocks, shards, accumulators, archival

The ledger is the engine's block-lattice (`src/engine`), bridged into the app by
`EngineLedger` (`src/ledger/engine-ledger.ts`, its pure rules in
`src/ledger/engine/`). The legacy `DAGLedger` class was
deleted on 2026-09-23; `src/core/dag-ledger.ts` now only exports `NetworkType`
and the `StorageProvider` alias. (History: HISTORY.md → *Ledger: the legacy
survey*.)

### 4.1 Per-account chains and shards

- **Per-account chains are the unit of sharding.** Each account is an
  independent append-only chain of engine blocks (`engine/core/block.ts`):
  `open`, `send`, `receive`, `update`, the native NFT types (`nft-mint`,
  `nft-send`, `nft-receive`, `nft-burn`) and the storage types
  (`storage-register`, `storage-deregister`, `storage-commit`), plus `checkpoint` and `recall` (§4.6) and `sub-open` /
  `sub-revoke` (§10.7). A chain has ONE writer; two writers appending at the same
  index is equivocation (§5) — which is why only the device that changed the
  publish record writes its `storage-commit` (§9). Every linked block also
  carries the account's `storedBytes`; a `storage-commit` also the `storageCharge` its added bytes cost (§9).
- **Partition key.** Accounts map to a large fixed shard space
  (`DEFAULT_NUM_SHARDS` = 4096, `engine/core/partition.ts`). A node holds only
  its own accounts' shards + shards of accounts it follows + (super-nodes)
  assigned shards. The legacy 4-synapse block topics are gone — neither
  subscribed nor routed (§6.1, S24).
- **Light-client verification:** a per-account **Merkle accumulator**
  (`engine/core/accumulator.ts`, RFC-6962 audit paths; `engine/core/light-verify.ts`)
  lets a client verify a followed account's head with an `O(log n)` proof from
  a super-node instead of replaying the chain. The tree restarts at every
  permanent checkpoint (§4.6). The same accumulator backs the
  counterparty and mint proofs (§7).
- **History without data loss:** archival tiering (`engine/node/archive.ts`,
  `archiving-store.ts`) moves cold blocks to content-addressed storage held by
  super-nodes; the account header retains the Merkle root so history stays
  provable. Hot RAM stays bounded.
- **Bootstrap via sharded snapshots** (`engine/node/snapshot.ts`), so a node
  fetches only the shards it needs.
- **Incremental, account-scoped sync:** engine-side delta sync
  (`engine/node/delta-sync.ts`) over the per-shard `engine-delta-req` topic.
  *(Not built: the app-layer `loadAccountChainSince(pub, ver)` helper once
  specified here.)*

#### 4.1.1 Block encoding — hashed as canonical JSON, carried as binary

**What is hashed and signed did not change:** `hash = sha256(canonicalJson(content))`
and the signature covers `block ${hash} ${accumulatorRoot}` (`block.ts →
canonicalContent`). Everything that **stores or carries** a block uses the binary
codec (`engine/core/block-codec.ts`, version 1, since 2026-12-20; DECISIONS.md →
*chain retention*, step 1): the client's IndexedDB rows, `BlockArchive`, the
relay archive files (`.relay-engine-blocks-<network>.bin`), `engine-blocks` /
`engine-conflict` gossip and delta serves, and the archive query answers
(`/head-proof`, `/token`, `/block`, `/providers`, the claim's `ownerOpen`, as
standard padded base64 inside their JSON). A send is 258 B (679 B canonical,
1,382 B as the old hex-in-JSON gossip; research/2026-12-19/chain-retention.md §1).

| part | encoding |
|---|---|
| header | `u8 version (1)`, `u8 type tag` (open 0, send 1, receive 2, update 3, nft-mint 4, nft-send 5, nft-receive 6, nft-burn 7, storage-register 8, storage-deregister 9, storage-commit 10, checkpoint 11, recall 12, sub-open 13, sub-revoke 14), `uv presence mask` over the type's optional fields |
| common | `accountId` 33 B, `index` uv, `previousHash` 32 B, `shard` uv, `timestamp` uv, `balance` ubig |
| type fields, in schema order, those whose mask bit is set | open: `identityCommitment` 32, `attestations` (≤ 8; each attester 33, type str, typeVersion num, claimHash 32, issuedAt uv, expiresAt uv, sig 64). send: `recipient` 33, `amount` ubig, `recipientName` str. receive: `sourceHash` 32, `amount`, `senderPub` 33, `senderName` str. update: `updates` map. nft-mint: `tokenId` 32, `contentRef` str, `nftMeta` map. nft-send: `tokenId`, `recipient`, `recipientName`. nft-receive: `tokenId`, `sourceHash`, `senderPub`, `senderName`. nft-burn: `tokenId`. storage-*: `storage` (own mask: capacityGB, deviceId, publishRoot 32, fileCount, deviceClass, declaredConcurrency). checkpoint: the record's bytes (§4.6). recall: `sourceHash`, `amount`, `outcome` bytes. sub-open: `parent` 33, `label` str, `delegation` 64. sub-revoke: `recipient`, `sourceHash`, `cutIndex` uv, `amount`, `outcome` bytes (§10.7). Every linked type (all but the two genesis types) also: `storedBytes` uv, `storageCharge` ubig |
| trailer | `accumulatorRoot` 32, `hash` 32, `signature` 64 (kept so decoding needs no SHA-256) |

`uv` = minimal LEB128 ≤ 2⁵³−1; `ubig` = minimal LEB128 bigint < 2¹²⁸; `num` =
`uv(2n)` for a safe non-negative integer, else `uv(1)` + float64 BE (only for a
value that is not one); `str` = uv length + UTF-8; `map` = uv count (≤ 64) +
key/value strings, keys strictly ascending. A block is ≤ 256 KiB.

**The decoder is a trust boundary** and accepts exactly one encoding per block:
it rejects unknown versions and tags, unknown mask bits, trailing bytes,
truncation, non-minimal varints, a float that should be an integer, `-0`/NaN,
invalid UTF-8, unsorted or duplicate map keys, a `__proto__` key, and
over-cap fields. **The encoder is strict too, and `createBlock` runs it before
appending to the accumulator**, so honest code never signs a block the network
cannot carry. The domain it enforces is narrower than the old JSON: only the
fields `canonicalContent` hashes (an unhashed extra field was malleable),
lowercase fixed-width hex for keys and hashes, non-negative amounts, numbers
for numeric fields. Peer-supplied pieces copied into an own block (relay
attestations) are normalised to their signed fields first (`authorOpenIdentity`).

No compatibility path: a format change is a wipe (SUPERNODE.md → *Resets*);
the client skips an undecodable IndexedDB row with a warning. The cosigned
records a block carries as bytes (checkpoint, recall outcome, sub cut) reuse the
same primitives in their own formats (≤ 8 KiB each).

### 4.2 Native NFTs (no general VM)

An NFT is a **small native object** on the block-lattice: `{ tokenId, owner,
contentRef (CID), metadata }`. Mint / transfer / burn are signed block types,
verified exactly like a payment; the actual content (a post, a page, media) is
**loaded/rendered from the storage network on demand**, not stored on-chain.
"Content-as-NFT" and "page-as-NFT" need only these native operations + an
ownership index — **not** a Turing-complete contract VM (every node executing
untrusted code is the scaling enemy and a security minefield). A constrained,
sandboxed rules layer (royalties/allowlists/editions) MAY be added later if a
concrete need forces it; a general VM is explicitly out of scope until then.

**Custody (D24, built 2026-12-24; `ledger/engine/nft-state.ts`,
`engine/core/nft.ts`).** An `nft-receive` gives custody only once its `nft-send`
is shown: proven by a G2 packet, held in a chain whose own custody of the token
is shown, or covered by the recipient's checkpoint (§4.6). Until then it stays
in its chain, pending, and is never refused. A send or burn resting on pending
custody joins the chain without effect: the token is not offered to anyone and
does not burn. Released custody is a least fixpoint of the evidence held, so
every replay order ends the same.
- A transfer is received once per CHAIN: a stranger's receive takes nothing from
  the named recipient, and a chain that passed the token on cannot receive the
  old transfer again.
- A mint is valid only at the id it derives (`minter, index, contentRef`), so
  nobody can take an id before its minter.
- When two held chains both look like holders (one is stale), a minter yields to
  a receiver; any other tie names **nobody**. The UI and `listPendingNfts` show a
  received but unshown token as *waiting for proof*: not owned, not movable.
- A G2 packet for an `nft-send` proves custody: minted in the packet's own
  history, or in the anchor checkpoint's `tokensRoot`. Consequence: a RECEIVED
  token needs one checkpoint of its holder before it can be sent on. An honest
  client writes it first, and refuses the transfer while the cosigners do not
  vouch — an NFT has no recall, so sending it unproven could strand it.

### 4.3 Cross-account state and replay order

Persisted blocks are replayed sorted accountId-then-index, so a recipient's
chain may load before the sender's. Two rules follow (the incidents behind them
are in HISTORY.md → *G2*):

- **Never derive cross-account state last-write-wins.** NFT ownership is derived
  from per-token **custody** (per account: the index of the latest block in its
  OWN chain touching the token, and whether that left it holding), which is
  order-independent because per-account chains are totally ordered.
- **Anything a proof claim registers must be persisted.** Proof-registered
  foreign blocks (a proven send, an NFT's mint record) are saved and re-seated
  on start by `restoreVerifiedBlock`, which re-checks hash + signature. Start-up
  replay (`EngineLedger.replayPersisted`) interleaves chains and re-seated
  blocks **to a fixpoint**: a single pass truncated an honest chain whose next
  block depended on a proof-claimed block of another account (an NFT round
  trip).
- **A receive credits only once its source is shown** (D16, built 2026-12-20;
  `ledger/engine/pending-credits.ts`). The receive always joins its chain — a
  recipient may replay first — but its amount is *pending* until the source
  send is either proven by a G2 packet (or restored from one) or held in a
  chain this node holds **and backed**: its sender's balance after it still
  covers every pending credit of that chain up to it. A send that spends
  pending credit is kept, not offered; its receive stays pending. Pending
  credit is outside `getAccountBalance`, `createSend` and `bondStake`. Every
  rule is monotone, so the released set is the least fixpoint of the evidence
  held: any replay order converges, a cycle seeded by forged credit never
  releases, and a reload recomputes it from the persisted chains and proven
  sends. Refused at validation only when known-invalid: a held source that
  does not match, or a receive naming no source.
- **A light claim checks the transfer's own step** (D15). The G2 packet
  carries the sender's chain from its latest checkpoint (or its open) through
  the send's parent, each authenticated by its successor's `previousHash`;
  `verifyPacket` runs `engine/core/chain-step.ts` — the rule `checkLinkedBlock`
  runs — on every step, and asks the send be covered by what the anchor's
  cosigners vouched for (D19, §4.6). Blocks before the anchor are what k
  cosigners replayed.

### 4.4 Node views are partial by design

A recipient keeps only its own chain plus the few foreign blocks a claim
actually needed (the proven send, and an NFT's mint record) — everything else
was verification input and is dropped with the proof. So each node holds a
different, much smaller slice, and the explorer is labelled "Transactions on
this node" for exactly that reason; a searched block outside the slice is
fetched from an archive (`GET /block`) and shown as such. A sender holds nothing
of its recipient's chain either, so its list of payments still waiting kept the ones
long taken. Since 2027-01-01 it asks the relays (`GET /claims`, at most 50 sends a
question, once a minute while the list is on screen) for the recipient's own signed
receive; a relay can keep one back, not make one up. For display only: no rule reads it.

---

### 4.5 Timestamps — the one rule (D9)

A block or record timestamp is whatever its signer wrote. Built rules:

| rule | what | where |
|---|---|---|
| T1 (consensus) | a block's timestamp is a safe non-negative integer, never below its parent's; authors write `max(now, head)` | `engine/core/chain-step.ts` (from `checkLinkedBlock` and `verifyPacket`), `engine/core/timestamps.ts` |
| T2 (admission, first sight only) | a block > 5 min ahead of the receiver's clock is deferred, never refused; never in `addBlock`, on replay or archive reload | `engine/net/future-deferrals.ts`, `node.ts`, `relay/engine-blocks.ts` |
| T3 (usage) | a timestamp orders only its own signer's records; it never ranks or grants anything across signers | audit below |
| T4 | a stranger's joining grace starts at `min(claimed, first seen)`; a discovery page is a salted slice of a keyed ring, reading no timestamp | `CustodyLiveness.noteRegistered`, `ProviderLedger.setDiscovered`; `selectDiscoveryBlocks`, `relay/engine-row-store.ts` `ProviderIndex` |
| T5 | an open's timestamp lies inside each counted attestation's ≤ 15-min window | `engine/core/open-identity.ts` |
| T6 | a checkpoint block's timestamp lies inside each counted cosignature's ≤ 15-min window (§4.6) | `engine/core/checkpoint.ts` (`cosignaturesError`) |

**T3 audit (2026-12-20).** Every comparison or sort of a signer-written time
outside tests, by grep (`git grep` for `timestamp`/`ts`/`publishedAt`/
`issuedAt`/`createdAt`/`updatedAt` against `<`, `>`, `Math.max/min` and
`sort`). Within one signer — compliant: presence beacons (relay and
`content/presence.ts`), a provider's address records (`freshSelfAddress`,
`freshestAddrOf`), file records per (CID, uploader) (`relay/files.ts`,
`file-index.ts` `newestPerUploader`), D18 claims per claimant
(`storage/claims.ts`; displacement by insertion order), `cache-intake.ts`
(same owner), `withdrawal-clock.ts` and `storage-manager` publish times (per
owner), account records (per-publisher `_version`), key blobs and recovery
shares (per owner), `recovery-share.ts` (one account's shares),
`own-files.ts`, holder lists per (CID, owner) (`content/holder-list.ts`,
`relay/holder-lists.ts`), provider folds (by chain index). Across signers:

| site | verdict |
|---|---|
| discovery page ranked newest-registration-first (`selectDiscoveryBlocks`, `ProviderIndex`) | **fixed** — T4 ring |
| stranger's grace from the claimed `registeredAt` (`noteRegistered`) | **fixed** — T4 `min(claimed, first seen)` |
| discovery tombstones: the newest `limit` deregisters inside a time window | **justified** — a deregister removes only its own signer; future dates are capped at T2; displacing a tombstone delays a client dropping a departed provider, whose own probes evict it (selection only) |
| relay file store (`MAX_FILE_RECORDS`, keys without an archived open first) and key-blob store (`MAX_KEY_BLOBS`, attested last) evict the oldest claimed time at the cap (`trimOldest`) | **justified** — flood eviction evicts honest rows in any order; a claimed time buys at most T2's 5 min (later ones are refused); arrival order would be the T3-clean key, worth switching to if the stores are touched |
| `/files` pages (browse, `withdrawn=1`) sorted newest-first across uploaders | **justified** — hint pages; the per-CID and per-owner queries answer authoritatively, and a holder's per-held-CID full check (each `MAX_OFFLINE_MS`) backstops a tombstone pushed off the recent page |
| relay holder-list store at its cap (`trimFairest`, 2026-12-26) | **compliant** — takes from the humans holding the most lists, oldest arrival first; no signed time is read |
| `EngineLedger.getAllBlocks` / `getRecentBlocks` sort held blocks by time | **justified** — explorer display of held chains; grants nothing; skew-capped |
| `FutureDeferrals` evicts the furthest-future block first and judges due blocks oldest-first | **justified** — a later claim only hurts its claimant; cross-chain order does not change any verdict |
| `p2p/store.ts` `newestKeyBlobByUsername` | **justified** — this device's own blobs |
| the stale-source rule (`core/stale-source.ts`, 2026-12-21): a send's timestamp against the RECIPIENT chain's permanent checkpoints | **justified** — the checkpoints are cosigner-dated (T6), not the recipient's to choose; the sender's date can only cost the sender's own payee: back-dated, the send is stale sooner (never credited, recallable); dated ahead, it is not admitted before its date (T2) and a receive written earlier is acausal. Neither grants anything |
| `prunePlan` ages a block between two cosigner-dated checkpoints (2026-12-21) | **fixed** — it read the payment's own timestamp, so a payment back-dated ten years was droppable the day it was written |

### 4.6 Checkpoints — chain retention step 2 (D19, built 2026-12-20)

DECISIONS.md → *chain retention* and *residuals* (2026-12-19/20). What is built:
the checkpoint, the D19 closure, the S37 bound, D21 (wait / recall after
360 days / 10-year UBI pot — *D21* below) and D27 (credits final at the
recipient's checkpoint, 2026-12-24 — *D27* below). The statement is v5 since 2026-12-29 (the storer's lock and collected pay, §9). **Pruning: the rule, its measurement and most of what it needs are built; no store deletes yet** (below).

**The record** (`engine/core/checkpoint.ts`). A `checkpoint` block (codec tag
12) on the account's OWN chain, written by the account, carrying a record
about its parent:

| part | binary (hashed and signed in this form) |
|---|---|
| statement | `u8 version (5)`, `str network`, `accountId 33`, `genesis 32`, `uv seq` (1, 2, …), `prev 32` (previous checkpoint block, or the open for seq 1), `uv throughIndex`, `throughHash 32`, `throughRoot 32`, `ubig balance` (the parent's WRITTEN balance), `ubig pending` (D16 credit through `throughIndex`), `uv n` + n × `uv index` strictly ascending (≤ 1,024: the receives still pending — D27), `uv tokens` + `tokensRoot 32` when > 0 (NFTs held with custody shown — D24), `uv keptSeq`, `keptPrev 32` (the last permanent checkpoint before this one), `uv ubiThrough`, `ubig ubi` (D21's UBI share credited here), `uv reserved`, `ubig left`, `ubig locked`, `uv paidThrough`, `ubig paid` (the storage lock and collected pay, §9; one byte each for an account that stores and earns nothing), `uv n` + n × (`sendHash 32`, `ubig amount`), hashes strictly ascending (≤ 64: this account's own sends pooled here), `stateHash 32` (what else of the prefix a later holder needs: *Starting at a checkpoint*) |
| cosignatures | `uv n` (1..8), then per signer, strictly ascending: `signer 33`, `uv issuedAt`, `uv expiresAt`, `sig 64` over `str "neuron-checkpoint-v1" ‖ uv len ‖ statement ‖ uv issuedAt ‖ uv expiresAt ‖ signer` |

The block carries the record's exact bytes (`checkpoint`, hex in the block
object, length-prefixed bytes in the codec); the block itself is hashed and
signed like every block. The decoder accepts one encoding per record: unknown
version, non-minimal varint, unsorted or repeated signer, a count outside 1..8,
truncation and trailing bytes are refused. MEASURED (`sim/chain-retention.ts`,
`measureBuiltCheckpoint`): record 467 B, block **689 B** binary, 696 B as a
relay record, 872 B as an IndexedDB row (v3 added 37 B, v4 64 B) — under the decided ~1 KB per account
per year.

**The block rule** (`checkpointBlockError`, from `checkLinkedBlock`):
deterministic in the block, its parent, the chain's previous anchor and a
static policy — never a node's own D16 view, which differs by node and replay
order. The statement must describe exactly the parent (index, hash, root, the
written balance — a spendable balance with pending omitted is refused), follow
the previous checkpoint (`seq`, `prev`), and carry k valid cosignatures from
the designated set, each with a window ≤ 15 min holding the block's timestamp
(T6). The block's balance is exactly `balance + ubi + paid + left − locked`, all
from the statement, so a light verifier finds the same (`balanceAfter`). D21's checks (below) are part of
the same rule.

**Who cosigns, and why the signature means "validated".** The designated set
is the **baked attester set at the identity k** (`checkpointPolicyFrom` over
the identity policy; 2 cloud relays today) — no validator population exists
(§5), and these keys already vouch for every open, so a checkpoint adds no
party and no power they do not already hold. A relay cosigns only what its
OWN replay of its archive computes (`relay/checkpoints.ts`: `EngineLedger.
replayPersisted` — the full holder rules, D16 included — never a client value),
only over the head it archived (a checkpoint over an older block would fork its
author), and the client combines only identical statements. A signature
proves who signed, not that the content is right: what makes it a claim of
validation is that `pending` is D16's least fixpoint — the same on every
holder with the same evidence, in any replay order — so any other holder of
the prefix can recompute it. What it cannot be is *proven* false: an
understated `pending` asserts a source exists, and non-existence has no proof.
- **One cosigner** (of k = 2) can refuse (liveness: light claims of credit
  received since the last checkpoint wait; held-path claims still work) and
  can sign lies the other will not co-sign. It cannot produce a checkpoint.
- **k − 1 = 1**: the same.
- **All k** can certify forged credit as backed (S34 reopened for accounts they
  collude with) — exactly the power they already have to attest Sybil opens.
  Both relays are one failure domain (§10.5), so today that is one operator.

**The light claim (D19, `verifyPacket`).** The packet's `history` runs from the
anchor (latest checkpoint before the send, else the open) to the send's parent,
plus the checkpoint's parent. Every step is step-checked; the checkpoint is
checked by the block rule without the seq/prev link (the claimer does not hold
the prefix: the cosignatures cover it). Then `lightBackingError`: every step
that *raises* the balance since the anchor — a receive, collected pay, anything — is
unshown, so the send is covered iff `send.balance ≥ anchor.pending + Σ rises`.
That is D16's `isBacked` with less evidence, never more permissive. A packet's
history is capped at `MAX_PACKET_HISTORY` = 1,024 blocks (the relay answers
409 past it). MEASURED: the S34 forgery (1,000 × MINT) is refused with or
without a checkpoint after it; an honest pass-through payment is refused until
a checkpoint after its receive, then claims with a 1-block history.
**The cost: G2 is no longer flat in the chain.** A packet is O(log n) +
O(blocks since the anchor) — what the decision ("the prefix since the
checkpoint") buys soundness with. MEASURED (`sim/counterparty.ts`, canonical
JSON bytes): a sender that never checkpoints ships 24 / 84 / 324 KB at 64 /
256 / 1,024 blocks; with a checkpoint every 16 blocks the packet barely moves
(< 1.5× over the sweep); an honest client's 256-block segment bounds it at
≈ 66 KB binary. A checkpoint right before the send adds 878 B (it and its parent).

**When a checkpoint is written** (`network/node/checkpoints.ts`): only as the
prelude to this device's own send, or to lock a storage fee (§9; there the relays
answer one device of an account at a time, `relay/unseen-locks.ts`, since a second
writer would fork the chain), and only when due — (a) the
head is in a later period than the anchor, by the account's OWN timestamps
from its open (`periodOf`; a year, one hour under `STORAGE_TIMING=fast`), (b)
256 blocks since the anchor, or (c) the send would not be light-covered. Best
effort: no cosigners, no checkpoint, the send goes anyway. **Offline across a
year boundary** changes nothing until the account's next send: nothing is due,
refused or lost; the first send back writes the checkpoint.

**S37 closed (2026-12-29).** The fee of the days between two checkpoints is what the first
one reserved, counted by the cosigners' clock; a delete dated back changes nothing about them.

**What a fresh node downloads per account** (DERIVED, `freshNodeBytes`): the
open, one checkpoint per year, and ≤ 1 year of blocks since the latest. At age
10: idle 9.7 KB, typical 312 KB, heavy 10 MB, a 1 tx/min machine 143 MB.
Over the ASSUMED human mix (40/55/5) ≈ 690 KB per account, **≈ 6.2 PB for
10¹⁰ accounts** — a tenth of the 62 PB of ten retained years (research
2026-12-19 §4). The year since the checkpoint dominates; 10 checkpoints are
under 6 KB.

**Pruning — the rule is built, no store deletes yet (rule 2026-12-20, re-cut
2026-12-21).** `engine/core/pruning.ts` → `prunePlan(chain, view)`. Of the
checkpoints, the first of each period is PERMANENT (kept forever, D20). A
block is *old enough* once the chain's latest permanent checkpoint is a whole
retention (10 periods) after the FIRST permanent checkpoint that follows the
block — two cosigner-dated instants around it; its own timestamp is its
signer's to choose (T3) and is not read. Then:
- a `receive` goes once its credit is RELEASED, and never while the chain
  holds another receive of the same send below the checkpoint that makes it
  old enough; an unreleased one is kept (it still counts in `pending`);
- a `send` goes once RESOLVED (claimed by its recipient, recalled, pooled) —
  reported apart (`dropSends`): deleting it needs the claim covered by the
  recipient's checkpoint (6 below);
- a superseded (non-permanent) checkpoint goes under the same age rule;
- the genesis, the head, the latest checkpoint and its parent are never dropped; every other type is kept.

**The stale-source rule** (`engine/core/stale-source.ts`, D16 stratum 1) is what
keeps "a send credits once" (S33) true after a receive is gone. For a receive
r of a send s, with `before` / `after` the permanent checkpoints nearest r on
r's OWN chain: r is never credited if `before ≥ s.timestamp + retention −
slack` (**stale**) or `after < s.timestamp − slack` (**acausal** — s is dated
after r was written), slack = T2's 5 min + one 15-min cosigner window. A
credited r therefore has `s.timestamp ≤ after + slack`; r is dropped only
once a permanent checkpoint is a retention after `after`; so any later
receive of s sits behind a checkpoint ≥ `s.timestamp + retention − slack` and
is stale on every holder — pruned or not, since both read the same permanent
checkpoints (property-tested over random chains, `core/pruning.test.ts`). S33
itself is a credit rule, not a refusal: only a chain's first receive of a send
can release; a repeat joins the chain and stays pending (a holder that pruned
the first could not refuse the second, and would fork from one that had not).
An honest client refuses to author a stale receive (`createReceive`): the
referees would count it as the claim and the sender could never recall.
Consequence to know: **a send unclaimed for a retention past the recipient's
previous yearly checkpoint can no longer be claimed** — its sender recalls it
(D21, from 360 days) or pools it (10 years). *Why not the rule first proposed*
(keyed on the SENDER's checkpoints): SCREENING §29.

MEASURED (`sim/chain-retention.ts measurePruning`, a real 25-period account,
24 payments a period, every block `AccountStore`-valid): 336 of 625 blocks go
(the cosigner-dated rule holds one period more than the first cut's 360),
binary 175.2 → 85.1 KB, relay records 182.5 → 88.5 KB, IndexedDB rows 290.4 →
138.4 KB (no leaves of dropped blocks: the accumulator restarts at each
permanent checkpoint). DERIVED
per account at age 50, relay records: idle 197 → 69 KB, typical 15.0 → 3.6 MB,
heavy 498 → 120 MB, machine 7.0 → 1.7 GB; a pruned account then grows by one
checkpoint (~595 B) a period. Over the ASSUMED human mix: **33 MB → 8.0 MB per
account, 309 PB → 74 PB for 10¹⁰ accounts per copy** (101 PB if leaves stay).
These count sends as dropped — the decided scope; a send whose claim no
checkpoint of the recipient covers must stay (6 below).

**Why nothing deletes yet — what deletion needs, in order.** Every store still
replays genesis-forward by default (`replayPersisted`, the relay's archive load
and the cosigner view, `AccountStore`), so a gap truncates the chain behind it:
wiring `prunePlan` into a delete today would destroy accounts. Built: **1, 2, 3,
4, 5, 6, 7 and 9** (1, 2, 3, 7 and 9 on 2026-12-24, with statement v4). Unbuilt:
only the deletion itself with what it must wire (end
of this list); **8** (settles, D26) fell away with the settle block.
1. ~~A checkpoint-rooted accumulator~~ — **built**. The tree restarts at each
   PERMANENT checkpoint, which is leaf 0 of its segment (`accumulator.ts`). A
   proof of a block in a closed segment is its path to that segment's root plus
   the checkpoint that closed it, whose k cosigners signed the root
   (`throughRoot`) and the chain's `genesis`. It needed v4 after all: once the
   tree restarts, a head no longer commits the open, so nothing in v3 tied a
   checkpoint to the genesis it descends from.
2. ~~Apply from a checkpoint~~ — **built in the ledger**
   (`EngineLedger.startFromCheckpoint`; *Starting at a checkpoint* below). Clients
   use it for accounts they follow; not the relay's load or `AccountStore`.
3. ~~The relay's indexes and the referee table bounded~~ — **built**; what
   removes each entry:
   | index | remover |
   |---|---|
   | height, inbound, claims, mints, providers (`engine-row-store.ts`) | the row's own removal: all are filed and unfiled with it |
   | sub-accounts per main (`subsByParent`) | a wipe; one per genesis, never pruned, ≤ `MAX_SUBS_PER_PARENT` a main |
   | send outcomes (`send-outcomes.ts`) | `forgetFinalSends`, down to one number per account; a wipe |
   | sub cuts (`sub-cuts.ts`) | a wipe; one per archived device |
   | the UBI pot (`ubi-pot.ts`) | `PotTable.fold`: claims and pooled sends of periods nobody can claim any more; one entry per account stays |

   *Why forgetting an outcome cannot produce a second one.* An entry goes only
   once final on both chains: claimed, with the recipient's own checkpoint
   covering it, or recalled or pooled by a cosigned record on the sender's
   chain. The walk stops at the first send that is not, and runs over this
   relay's contiguous replay, so a send it never saw cannot fall under the
   number. At or below the number a send with no entry is refused a recall, a
   pool, a new entry and a cut beneath it, and its credit is never released
   anew. The number and the entries are one file, written at once
   (`relay/settled-sends.test.ts`). The earlier `forgetSends` dropped entries
   bare (§13 S51). Nothing calls `forgetFinalSends` or `fold` yet: both belong
   to the step that prunes, which must await their save first.
4. ~~A stale-source rule before any receive is dropped~~ — **built
   2026-12-21**, not as first proposed: *The stale-source rule* above.
5. ~~Kept-forever checkpoints link to each other~~ — **built**:
   `keptSeq`/`keptPrev` name the latest permanent checkpoint strictly before,
   independent of the on-demand `seq`/`prev`; the block rule checks both
   against the chain. No `kept` flag: whether a checkpoint is the first of its
   period follows from its own timestamp and `keptPrev`'s.
6. ~~Credits baked at the recipient's checkpoints~~ — **built** (D27, below).
   What a store must still check before it drops a send: that the claim is
   COVERED by a checkpoint of the recipient (`isClaimFinal`), not merely
   written. Its cost to an honest user: a receive never covered by one of its
   own checkpoints can lose its source after a retention — an account dormant
   ten years without one checkpoint.
7. ~~What a holder that starts from a checkpoint must still fetch~~ — **built**
   (`core/anchor-state.ts`, `ledger/engine/checkpoint-start.ts`; below).
8. ~~Settles~~ — gone with the settle block (2026-12-29).
9. ~~A persisted UBI pot table~~ — **built** (*UBI pot*, below).

What the deleting step must still do: persist a start beside its chain and load
it before the suffix on relays (clients do); prune on every holder kind; save the pot and the referee
table before it drops what they came from; serve starts from pruned chains.

**Starting at a checkpoint (built 2026-12-24, prerequisites 2 and 7).** A holder
fetches `GET /checkpoint-start?pub=`, verifies it against static keys alone
(`verifyCheckpointStart`), then takes the suffix through `addBlock` as usual. A
start is the genesis, one PERMANENT checkpoint, the checkpoint's parent, the
encoded *anchor state*, and the older blocks that state names.
- *Why v3 could not carry it.* v3 said how much a chain held and which receives
  were pending. It did not say which sends the chain had already claimed, so a
  server could leave one out and the holder would credit the same send again;
  nor which older blocks still matter, so one could be withheld. v4 adds
  `genesis` and `stateHash`, the hash of the anchor state, and the block rule
  makes every full holder recompute it, so a false one never joins a chain that
  is replayed.
- *The anchor state*: older blocks still needed (pending receives, NFT, recall
  and revoke blocks, the latest storage and username blocks); the sends claimed within one retention; the
  permanent checkpoints so far; the account's own pooled sends. It folds: a
  holder that itself started late computes the next one identically.
- *A claim leaves the state* only when a repeat of it would be stale anyway AND
  no listed pending repeat is still undated (SCREENING §33).
- *Same state as a full replay, in every arrival order*
  (`ledger/checkpoint-start.test.ts`; MEASURED: 10 random ten-year worlds with
  forged, stolen and repeated receives, recalls, pools, device revokes and
  forged NFT passes; 4 random draws of starts and order each, 168 started chains).
- *An earlier send of the account* named later (a recall, a pooled list, a
  payee's receive) is shown one at a time with its proof through the checkpoint
  that closed its segment (`GET /checkpoint-earlier?hash=`,
  `showEarlierBlock`); `addBlock` answers which it `needs`.
- *What a started holder gives up.* It trusts k cosigners for the prefix, where
  a full replay catches even all of them lying; a fork below its start is found
  only from an evidence pair; its recall list omits its own sends from before
  the start; an unclaimed earlier send is not offered until shown.
- *Cost.* MEASURED block 620 → 684 B (+64: `genesis` and `stateHash`). DERIVED
  claimed list ≈ 34 B a receive: 1.2 MB at 10 receipts a day over ten years,
  fetched only by a holder that starts there.
- *Who starts this way* (D31 (a), wired 2026-12-24, `network/node/chain-starts.ts`):
  a client, for an account whose key is not on it, when it must pull that chain
  and holds none of it. No permanent checkpoint on the relays: the whole chain,
  as before. An account whose key is here is always replayed in full, and a
  start stored before its key arrived is dropped at the next load. The start is
  its own IndexedDB row (`chainstarts`), put back before the replay; blocks shown
  later are kept in it with their proofs. The prefix is never gossiped onward:
  a peer could not link it. A payment proven before the start is shown on the
  started chain at once, because a bare stored row is no proof after a reload.
  Relays always replay in full. **Not tested between two processes:** no dev
  relay reaches a yearly checkpoint.

**D27 — a credit covered by the recipient's own checkpoint is final (built
2026-12-24; `engine/core/checkpoint.ts`, `ledger/engine/pending-credits.ts` →
`isBaked`).** The statement lists, by chain index, the receives through
`throughIndex` still pending (`throughHash` commits the chain, so an index names
one block). On every holder, a receive the chain's latest checkpoint covers and
does not list is released before any other test: its source may be pruned, its
sender frozen, its sub-account cut. The same holds for an NFT's custody.
- *Order.* The rule reads only the held chain, so it is a stratum-1 fact: every
  replay order agrees (60 shuffles over payments, forgeries, NFTs, a cut and
  checkpoints on three chains, `ledger/checkpoint-baked.test.ts`).
- *What the block rule checks without trusting anyone* (`pendingListError`): each
  listed index is a receive of this chain; the amounts listed sum to `pending`; a
  later checkpoint never lists what an earlier one made final; `tokens` and
  `tokensRoot` are what the chain and the list imply.
- *What only the cosigners vouch for:* that an unlisted receive's source was
  shown. All k can sign away a forged credit, the power they already had over
  `pending` (above); one of two cannot.
- *Limit.* More than 1,024 pending receives and the cosigners refuse. Only the
  account itself writes its receives, so nobody can push another past it.
- *A cosigner states only its own replay* — and since the same day only
  VALIDATED blocks count in it: S45 and S46 (§13) were ways to feed it others.

**D21 — wait, recall, pool, UBI (built 2026-12-20, `engine/core/send-outcome.ts`,
`ubi.ts`, `relay/send-outcomes.ts`; needs a wipe: checkpoint v2, codec tag 13).**
- *Wait.* A send stays claimable until it is claimed, recalled or pooled.
- *Recall* — a `recall` block on the SENDER's chain (`sourceHash`, `amount`,
  `outcome`): its own earlier send, the same amount, balance = parent's + amount,
  dated ≥ send + `recallAfterMs` (360 days — both timestamps the sender's, T3),
  not already resolved on the chain, carrying an outcome record
  (`u8 1 | str network | sendHash 32 | u8 kind=recall` + cosignatures as above,
  domain `neuron-outcome-v1`; 261 B MEASURED with k = 2) cosigned by k
  checkpoint cosigners in windows holding the block's timestamp.
- *Pool* — a checkpoint's `pooled` list: the account's own sends, dated
  ≥ `poolAfterMs` (10 × 365 days) before the checkpoint, not resolved on the chain.
  The sender's balance does not change; the amount enters the pot of the
  checkpoint's period.
- *Referee exclusivity.* Each cosigner commits to at most one outcome per send
  — claim (a receive archived there first), recall (the sender's signed
  request, once `now ≥ max(send.ts, its own first sight) + recallAfterMs`, so a
  back-dated send buys nothing), or pool (listed in a statement it signs) — and
  persists it before signing. An outcome needs k of n, so two can both be
  signed only if 2k ≤ n: `refereeQuorumError` refuses recalls and pools under
  such a policy (today k = n = 2). A tentative recall/pool that can no longer
  reach k (more than n − k other referees answer `claim`, signed — `GET
  /outcome`) converts to claim on a 5-min sweep, so a race never strands both.
  Exclusivity is a cosigner property, like the checkpoint itself: all k can
  sign a recall over a claim (the same power as attesting a Sybil).
- *Two strata, one fixpoint.* Stratum 1: the sends recalled or pooled by a
  HELD chain's blocks (static facts of cosigned records). Stratum 2: D16 with
  those sources never shown — a receive of a recalled/pooled send stays in its
  chain, pending forever (never refused: honest-jitter rule). Both are functions
  of the held set, so every replay order converges (MEASURED: accountId order,
  reverse, 40 shuffles, `ledger/d21.test.ts`). The one non-monotone step in
  TIME: a recall arriving after a holder released the receive re-derives D16
  from scratch (`recomputeCredits`) — the credit goes back to pending.
- *Bounded exposure.* A light claim counts every rise since the anchor as
  unshown, and a recipient's checkpoint requires the cosigners, who then hold
  the receive (claim committed first). The referees refuse `/head-proof` for a
  send they voided (410) and drop it from `/pending-sends`; a client asks
  `/outcome` before claiming a send past the recall horizon. What remains is a
  FULL holder that releases a receive of a ≥ 360-day-old send before the
  recall block reaches it (§13 S42).
- *UBI pot* (`ubi.ts`). Periods are global, `floor(ts / 365 days)` of
  cosigner-dated records only (checkpoints, opens). For period p in milli-UNIT:
  `humans_p` = root accounts opened in a period ≤ p; `pot_p` = pooled_p +
  carry, where carry = pot_q − share_q × claimers_q for q = p − 11 (q's claims
  closed); `share_p = ⌊pot_p / humans_p⌋`. A checkpoint in period c credits
  the closed periods after its `ubiThrough`, from max(previous + 1, its open
  period, c − 10) to c − 1 — missed periods caught up within 10, the remainder
  and every unclaimed share roll over, nothing created or lost. The block rule
  checks only what is deterministic (closed period, monotone `ubiThrough`, a
  share only for a new period, none for a sub-account, balance + exactly
  `ubi`); the amount is what k cosigners' OWN pot table computes — so two
  relays whose archives differ state different shares and do not combine until
  they converge. The table is persisted (`PotTable`, `relay/ubi-pot.ts`,
  2026-12-24) and fed per archived block, in any order: attested opens, and
  checkpoints k cosigners signed about their own parent. Each fact counts once,
  by account and period or by send, never by what this relay's replay happens to
  hold. A pooled send's amount is in the statement, so the pot outlives the
  sends. One entry per account (O(archive), §13 S34). MEASURED bytes per checkpoint: +3 B with no
  share and nothing pooled, +4/+5 B with a 1/1,000-UNIT share, 33–40 B per pooled
  send.
- *UX.* The Transfer tab lists the account's sends nobody has claimed here
  ("Waiting to be claimed"), each with the date it becomes recallable and a
  Recall button enabled from then; a refusal says why (claimed, or a
  referee's later date). Before sending, an account this device never saw
  active (head index 0) gets an inline warning naming the 360 days.

## 5. Consensus — fraud-proof safety, VRF committees, weight, slashing

> **Status (2026-09-23): built.** Implemented in `src/engine/consensus` —
> ECVRF (RFC 9381), seed, sortition, committees, finality, weight, validators,
> slashing, fraud proofs, rate limit and per-shard votes, each with tests. The
> legacy conflict-vote path and its global `votes` topic are deleted (§6.1, S24).
> (History: HISTORY.md → *Consensus: the legacy vote path and the roadmap*.)

### 5.1 Design

**Model:** optimistic confirmation + **conflict-only** voting — a block confirms
on local validation, and voting fires only when two blocks share the same
`(accountId, previousHash)` (`engine/consensus/vote.ts`). Forks are strictly
per-account, so:

- **Shard-local conflict resolution.** Votes travel on **per-shard** topics
  (`engine-vote/{shard}`); only that shard's committee votes and tallies.
- **Fraud proofs for cross-shard trust.** Two blocks signed by one account at
  one height are self-incriminating (`engine/consensus/fraud.ts`); any node —
  crucially a recipient in another shard — can present the pair to reject the
  transfer and trigger slashing. Equivocation evidence is gossiped only when it
  happens (`engine-conflict/{shard}`), so the common path pays nothing.
- **Finality stays local and fast:** committee finality
  (`engine/consensus/finality.ts`) needs an absolute quorum of the expected
  committee's seats, not a fraction of whoever showed up.

### 5.2 Threat model

This is Nano-style block-lattice Open Representative Voting, but **without**
Nano's PoW anti-spam, delegated online representatives, or scarce/acquired
voting weight. The weaknesses below were found in the legacy vote path (deleted
2026-10-17) and are kept as the threat model; each is what §5.3 answers.

- **Free-mint stake amplification.** Voting weight was balance on the legacy
  path; every account is minted 1,000,000 UNIT free on
  open (`MINT_AMOUNT` in `engine/core/block.ts`, the one definition since D5;
  `VERIFICATION_MINT_AMOUNT` and `EngineLedger`'s `MINT` derive from it). N Sybil
  accounts = N×1M free
  voting power, so the per-relay-face-DB Sybil weakness converts directly into
  unbounded consensus weight. **Consensus security ≤ Sybil resistance, and they
  multiply.**
- **Participating-stake threshold + apathy.** 2/3 was over stake *cast in the
  tally*, not online/total. Honest nodes have no reward and nothing at stake;
  attacker is motivated ⇒ low turnout is cheaply captured.
- **Timeout single-voter win.** On a 10 s timeout the highest approve-stake won
  below 2/3; suppressing honest votes for 10 s (eclipse/partition) finalized a
  fork with one vote.
- **Nothing-at-stake.** Stake was liquid, never bonded, no slashing; the same
  balance voted on many conflicts and was then spent.
- **Single-shard takeover** — sharding lets you attack one shard, not the network.
- **Grindable shard placement** — `hash(accountPub) % N` is attacker-chosen;
  placement must come from an unbiasable beacon/VRF.
- **Cross-shard accountability gap** — sender-shard resolution lets a captured
  shard defraud recipients in other shards who get no vote.

### 5.3 Hardening — age-weighted personhood

**Model: one verified human ↔ one age-weighted vote.** Capital cannot buy
dominance; consensus weight comes from *being a unique, long-committed, active
human*, not from holding more units. This is uniquely possible here because the
identity layer (one human, one account) makes per-human weighting Sybil-safe.

Voting weight per account:

> **weight = saturating_activity_age × bonded(≤ CAP)**, with **CAP = 1M = the free
> mint** by design: `STAKE_CAP = MINT_AMOUNT` (`weight.ts`) and the bond cap
> `ValidatorRegistry(MINT)` are both 10⁹ milli (1M UNIT) since D5 (2026-12-19).
> Because the cap equals the mint, the stake term is ≈ flat for committed
> validators (everyone bonds up to 1M), so **age is the real differentiator** and
> the √-concave term is largely redundant (keep it only if CAP is ever raised
> above the mint). Net effect: a capped, roughly-equal stake per human, scaled by
> seniority.

1. **Bondable free mint, capped, locked.** The 1M open mint **is** bondable for
   voting, but bonding is **capped at 1M/account** and **locked** while bonded — a
   human secures the network *or* spends their mint in the app economy, not both
   (skin in the game). Bonding is opt-in: non-bonders are zero-overhead light
   clients; bonders become the shard validator/rep set.
2. **Saturating, activity-based age.** The age multiplier accrues from *sustained
   participation* (validated blocks, uptime, contribution) — not wall-clock — and
   **saturates** after a bounded period. This rewards commitment, defeats sleeper /
   aged-account farming, and prevents permanent early-cohort oligarchy. Newly
   created accounts carry little weight, so onboarding bursts (honest or hostile)
   can't suddenly swing consensus.
3. **Slashing for equivocation.** Signing two conflicting votes, or voting a fork
   later proven invalid, burns the bond. Replaces the legacy "weight = liquid
   balance" (`consensus/slashing.ts`, `weight.ts`).
4. **Stake-bonded rate limit (cost to fork).** Per-account write/fork budget ∝
   bonded stake + activity; generalizes the per-peer token bucket
   (`PeerRateLimiter`, `src/network/p2p/bounded.ts`). No PoW, no per-post fees.
5. **Unbiasable committees + per-shard seniority floor.** Account→shard and
   shard→committee come from epoch randomness / VRF — not the grindable
   `hash(accountPub) % N` (the legacy 4-synapse rule, deleted with those topics). Minimum committee size **and** a
   minimum aggregate-seniority floor per shard so a shard can't be filled with
   only young (low-weight) validators.
6. **Recipient-witnessed cross-shard finality.** Value-transfer finality anchors on
   the recipient's receive block + recipient-shard witnessing, with an optimistic
   challenge window + fraud proofs so a victim in any shard can contest. Fits the
   open/send/receive model and closes the cross-shard accountability gap.

**Attack bar:** control a majority of age-weighted, verified-human validators
*within a shard* — i.e. many real, aged, continuously-active humans (Sybil-blocked,
farming-resistant). Capital cannot substitute (1M cap). **Corollary / critical
dependency:** consensus security now reduces *entirely* to the integrity of the
proof-of-personhood + global-dedup layer — break that and you break consensus. The
identity layer is therefore consensus-critical, not just account-gating (§10).
This dependency is mitigated, not just accepted — see §5.5.

### 5.4 Built vs roadmap

| Item | Module | State |
|---|---|---|
| 1. Capped, locked bonding | `consensus/validators.ts` | built |
| 2. Activity age × capped stake | `consensus/weight.ts` | built |
| 3. Slashing | `consensus/slashing.ts` | built |
| 4. Stake-bonded rate limit | `consensus/rate-limit.ts` | built |
| 5. Unbiasable committees | `consensus/vrf.ts`, `seed.ts` (accumulated-VRF seed, no beacon node), `sortition.ts`, `committee.ts` | built as modules; a randomness beacon + per-validator VRF proofs in live operation are still integration work |
| 6. Recipient-witnessed finality | `consensus/fraud.ts`, `finality.ts`; archive-side fork detection in `relay/engine-blocks.ts` | built |
| Weak-subjectivity checkpoints (§5.5) | — | **not built** (no code) |
| Honest-minority fork (§5.5) | — | a social-layer backstop, not code |

**Seed bias — known residual** (`consensus/seed.ts`). The epoch seed is
`H(seed[e] ‖ sorted, de-duplicated committee VRF betas revealed in e)`, so no
member can *choose* its beta — but a last revealer can still choose whether to
reveal it: withhold-or-publish is **1 bit of bias per member**. The standard
mitigations (VRF with commit-reveal, a longer accumulation window, requiring
reveals before seats count) are deferred; fraud-proof safety (§5.1) is the
backstop whatever the seed. Whether betas accumulate per shard or globally is
an open wiring decision — the module is the pure derivation either way. This
is the "randomness bias" half of R5 (§13).

### 5.5 Defense-in-depth: surviving the honest-human-majority dependency

Every consensus rests on an honest-majority-of-the-Sybil-resource assumption (PoW:
hashpower; PoS: stake; here: humans). The assumption cannot be *removed* — only made
hard to violate and **non-catastrophic if violated**. Three layers do that:

**Layer 1 — Strengthen the resource (humans × time).** Activity-based saturating age
means the real assumption is "honest majority of **long-term, continuously-active**
verified humans **per shard**," not merely "humans." Time + sustained activity is a
second Sybil dimension that, unlike capital, can't be bought in bulk and doesn't
reintroduce plutocracy. VRF-random committees mean capturing one shard requires ≈ a
**global** majority of that aged-active set (random-sampling argument), not a cheap
local one.

**Layer 2 — A second independent moat.**
- **Capital as an eligibility gate (not weight).** Being sampled into a committee
  requires **earned** stake (accrued from activity/rewards), not just the free mint —
  so fielding a validator needs a verified human **and** accumulated earned stake, two
  independent dimensions, while weight stays age-capped (no plutocracy). This refines
  the "free mint is bondable" choice: the free mint grants a *basic* vote, but
  committee/principal validators must also hold earned stake. *(Alternative if you want
  capital to add concave **weight** rather than gate eligibility: raise the bond cap
  above the mint and weight the surplus by √ — reintroduces a small, sub-linear wealth
  advantage.)*
- **Multi-provider attestations.** Personhood requires k-of-N **independent**
  attestation types (§10); defeating global dedup then means defeating several
  independent systems, not one.

**Layer 3 — Containment + recoverability (a breach is bounded, not terminal).**
- **Blast-radius containment:** sharding + recipient-witnessed finality + cross-shard
  fraud proofs ⇒ a captured shard **cannot** drain other shards (recipient's shard must
  co-sign).
- **Reversibility:** long challenge windows + fraud proofs let any honest node /
  watchtower revert a fraudulent finalization after the fact.
- **Cost & evidence:** slashing burns the attacker's bonds and leaves public
  cryptographic proof — attacks are neither free nor silent.
- **Weak-subjectivity checkpoints:** honest clients accept periodic out-of-band
  checkpoints, so deep history can't be rewritten even under a temporary majority
  (neutralizes long-range attacks; a small, bounded dose of social trust).
- **Honest-minority fork (ultimate backstop):** a *provably* byzantine majority (signed
  conflicting blocks) ⇒ the honest minority forks away and the social layer follows the
  valid fork. No Sybil-resource majority can force acceptance of provably-invalid history.

**Framing:** humans × time is plausibly the **strongest** Sybil resource (hardest to
fake at scale), so the assumption is strong, not weak. Its only real liability is being
*singular* — neutralized by Layer 2's second dimension and Layer 3's graceful failure.

---

## 6. Networking — topics, relays, federation, backfill

### 6.1 Topics by scope

Every GossipSub topic a client touches: `startupTopics` (subscribed in
`Libp2pNetwork.start`), `engineShardTopics` (per own/followed shard) and
`classifyTopic` (routing), all in `src/network/p2p/topics.ts` (names are
`neuronchain/{PROTOCOL_VERSION}/{network}/…`). Interest-scoped topics are the
target. Since D8 (2026-12-19) a client subscribes at start to two global topics
only, `generation` and `relays`; everything else it needs it **asks** a relay
for over HTTP (SUPERNODE.md → *HTTP API*) or is **told** point to point.

| Topic | Scope | Carries | State |
|---|---|---|---|
| `engine-blocks/{shard}` | per-shard | engine blocks; a client receives its shard and keeps only its own and followed chains (below) | ✓ held `O(own + followed)`; received `O(N/4096)` (§13) |
| `engine-delta-req/{shard}` | per-shard | chain-tail requests; holders re-broadcast on `engine-blocks` | ✓ |
| `engine-conflict/{shard}` | per-shard | equivocation evidence, only when it happens | ✓ zero common-path cost |
| `engine-vote/{shard}` | per-shard | committee finality votes with VRF proofs | ✓ `O(committee)` |
| `inbox/{pubShort}` | per-recipient | payment / `nft-send` wake-ups | ✓ |
| `accounts` | global | owners PUBLISH their own records; **clients do not subscribe** — relays archive them (G1) | ✓ `O(own)` for clients |
| `files` | global | owners PUBLISH file announcements (how archives learn them); **clients do not subscribe** (D8) — a node's own records, a second device's included, come from `GET /files?owner=` (`NeuronNode.syncOwnFiles`) | ✓ `O(own)` for clients |
| `generation` | global | an operator-signed testnet reset, published once by the operator's client **when it happens** (clients no longer republish their epoch every 20 s, D8); a client that missed it learns the epoch from the `/relay-info` aggregate it polls every 2 min, a relay from its peers' (SUPERNODE.md → *Resets*) | operational |
| `relays` | global | relay announcements — how a new user finds relays beyond the baked ones | operational, `O(relays)` (kept by D8) |
| `keyblobs`, `blob-requests`, `snapshots`, `blocks/{0..3}`, `votes` | — | **removed** (G3; S23; S24) — neither subscribed nor routed by clients or relays; blobs are targeted HTTP (§7) | ✓ |
| `lockouts`, `peer-addrs`, `storage/receipts`, `storage/cache-requests`, `delete-requests`, `replace-requests` | — | **removed** (D8): lockout notices had no reader; nothing needs every peer's address; presence is asked of relays (`GET /presence`, §8.4); cache and delete requests and custody receipts go to the parties they name on the smoke signalling channel (`smoke/storage-channel.ts`: the addressee's own `ws/{peerId}` topic through the relays — not a WebRTC dial, which a request must not depend on) | ✓ |

**What a client takes of a shard's blocks** (`node/interest.ts`, 2027-01-02),
asked before the signature is checked and before the dedup set: blocks of its own
accounts, of chains it holds and of those it asked for in the last 5 min, and the
first block of its own new device. A transfer to it from anybody else only wakes
the normal claim (four at once). The rest leaves no trace. A foreign device's
chain is held only once its main's attested open is shown, held here or asked of
the relays, both by gossip and when started at a checkpoint: its first block names
as main whatever key signed it. That is a rule of the node, never of `addBlock`,
where it would fork holders by arrival order. At most 16 devices of one person are
held, counted in the step that holds them (`deviceFits`). The shards of our own
accounts and devices are heard for good, a stranger's for 15 min after its last
payment to us or pull (`Libp2pNetwork.watchEngineShard`, ASSUMED), renewed
wherever a challenge window starts (`Claims.listen`). A held chain whose
shard is no longer heard falls behind. It is pulled when a payment of its account
is taken by proof past the end we hold, or a second block in that payment's place
would never be compared with it; the claim does not wait for the pull. Where we do
hold blocks of the payer, the proof is compared with them, its payment, its history
and its head (`registerVerifiedSend`): another block in a held place refuses the
payment, and freezes the payer if the two are signed for the same place. It is also
pulled when a relay lists a newer offer of space of
its account, or that it was withdrawn (`refreshStorageProviders`). The 20 s pass sends only what this
node made; a new peer is offered everything held. However a
send came, by proof, by gossip on a held chain or with a pulled one, the claim sweep
leaves it alone until the challenge window that began here for it is over (`Claims.windowOver`).
What a stop or a closed page left unclaimed gets a whole window again at the next
start, with the payer's shard heard and its chain pulled as above.

**What a relay subscribes to** (`relay/p2p.ts`), for both networks: statically
`accounts`, `generation`, `files`, `relays` — plus a **mirror** of every
`neuronchain/{PROTOCOL_VERSION}/…` topic a connected peer subscribes to and of
the smoke WebRTC signal topics `neuronchain/{network}/ws/{peerId}`, which is
how the per-shard, `inbox` and signalling topics cross it
(`relay/topic-mirror.ts`; a mirrored topic no peer holds is dropped every
60 s, ≤ 50,000). Since D8 deleted the peer-addrs dials the relay is the
signalling path: before, signals crossed only on direct client-to-client
links (`0115feb`). Signals through the relay arrive in bursts, so
`GossipSubHub` hands one sender's on in order, each after the last settled
(else every ICE candidate beat its description and the dial timed out,
`ff78a74`). It *acts* on five:
`engine-blocks`, `accounts` and `files` are archived (each record verified),
`engine-delta-req` is served from the archive, and `generation` applies an
operator-signed reset. Everything else it merely forwards — so a relay carries
`O(network)` gossip by design, the tier that is allowed to be big (§11,
principle 4). Presence beacons it holds and answers for (`relay/presence.ts`).

### 6.2 Relays and federation

Current limits: relay `maxReservations=1024` (`relay/p2p.ts`); per-peer rate
cap 10 msg/s after a 50-message burst (`BUCKET_REFILL_PER_SEC` /
`BUCKET_CAPACITY`, `src/network/p2p/bounded.ts`); kadDHT present but
**client-mode only and unused for content** in the browser (`kadDHT({
clientMode: true })`; relays run it in server mode, still unused for content).

Design:
- **Interest-based subscription.** Subscribe only to: your shards, for a while those you deal with, the inbox
  topics of accounts you follow (`inbox/{pubShort}` is pub-sharded), and your
  assigned shards (super-nodes). No node
  ingests the global write stream. *(Partly built — see the table above.)*
- **Relay tier that scales past 1024.** Deterministic relay assignment by
  rendezvous hashing (`engine/net/relay-directory.ts`: each relay serves ≈
  peers · replication / relays, and adding one reassigns only ≈ 1/relays of
  peers), so the reservation cap becomes per-relay horizontal scaling, not a
  global ceiling. *(The module is built and tested but has no runtime caller;
  relays still mesh through the `PEER_RELAYS` env list.)*
- **Adaptive rate limits & compression.** Raise/adapt the token bucket
  (`PeerRateLimiter`) by peer reputation; add gossip payload compression. *(Not
  built — Phase 4.)*
- **Bandwidth becomes follow-bounded:** a user receives `O(following)` writes,
  not `O(network)` — the core fix that makes social-scale feeds viable.

Any epoch/authority state (reset generation, operator list) must be read as an
aggregate **across relays**, never from the same-origin relay (SUPERNODE.md →
*Resets*).

### 6.3 Archive backfill between relays

A relay that was down when a block was gossiped would otherwise never learn it.
Every archive answer is client-verified and clients take the UNION across
relays, so this is a durability gap rather than a safety one — but it is closed
(`engine/net/archive-backfill.ts`, wired in `relay/backfill.ts`; runbook in
SUPERNODE.md).

**Demand-driven, never a sync-on-rejoin.** A relay that syncs its whole archive
on restart is `O(archive)` — the invariant violated on the answering side. A
relay asked for something it does not hold asks its PEERS at that moment:
`O(actual queries)`. Same "verify and repair on use, not by watching" shape as
the storage repair loop (§11, principle 3).

- **Per store, not universal.** Chains ride `engine-delta-req` (on a
  `/head-proof` miss), because relays already served it; the record stores (the
  account directory, the file index) use plain HTTP GET against a peer, because
  they already expose verified endpoints and every record is self-signed. Every
  block is hash+signature checked on ingest, so a lying peer cannot inject
  anything.
- **Inbound discovery is keyed on the recipient.** On an empty `/pending-sends`
  a relay asks a peer "what is addressed to X?", and the answer NAMES the
  senders — a hint about which chains to backfill, never data that is stored.
  Guarded on the recipient being an account this relay already knows.
- **Bounded.** Capped at 60 asks/min per relay — `O(1)` traffic per relay
  regardless of network size — with per-key backoff and abandonment, and the
  limiter forgets abandoned keys (the sustained invariant, §1.1). One
  `BackfillLimiter` serves every store (`relay/backfill-limiter.ts`), and a key
  settles only on a record the archive actually accepted.
- **Relays have their own HTTP-base helper** (`peerRelayHttpBase`); the client's
  `relayHttpBase` deliberately ignores tcp multiaddrs because each base is
  another request per lookup (§11).

Provider records need no backfill: a holder that is online sends its chain's
missing blocks to the relays again within minutes (`network/node/claims.ts`), its
presence every half hour, and apps read all relays together. What an outage does
leave behind (read from the code, 2027-01-02; how much is not measured): blocks
of an author who went offline, until somebody asks for that chain or the author
returns; and withdrawals of files, which nobody announces again, so the relay
goes on showing the file when browsing. Each relay logs once a day how many storers
the others' statements name that it does not know, or with another fee
(`relay/day-pay.ts`), and how many drawn openings it lacks (`relay/open-log.ts`).
Not backfilled either: key-blobs, recovery shares and the username registry
(SUPERNODE.md). History: HISTORY.md → *Archive
backfill: principle self-review*.

### 6.4 libp2p interop workarounds

Two deliberate deviations from libp2p defaults, each of which fails
**silently** if removed:

- **A relay is a hub, not one of many equals** (`src/network/gossip-hub.ts`, §13 S90): every subscriber is in its mesh, up to 1,024 a
  topic, and no client names its relay a gossip direct peer. Each message costs the relay one send per subscriber of that topic.
- **gossipsub-compat shims — required on every node type**
  (`src/network/gossipsub-compat.ts`, applied once before `createLibp2p`).
  gossipsub 14.1.2 predates libp2p 3.x's stream API and multiaddr internals, and
  swallows the resulting errors, so without the shims publishes report 0
  recipients and no mesh forms. *Fix A:* libp2p's `AbstractMessageStream` lacks
  the `.sink`/`.source` duplex `it-pipe` expects, so no outbound stream forms.
  *Fix B:* `GossipSub.addPeer` calls `multiaddr.tuples()` (IP scoring), which
  libp2p's own multiaddr instances lack, so it throws before queueing the peer.
  *Fix C:* libp2p 3.x calls protocol handlers as `(stream, connection)` while
  gossipsub expects `({ stream, connection })`, so no inbound stream forms and
  the node cannot RECEIVE. The relay carried these from federation; the browser
  ran unpatched and could send through a relay but never receive (measured
  2026-08-09: `recipients: 0` / `mesh: []` against patched and bare relays, on
  libp2p 3.3.3 and 3.1.7). **Removal test:** only when gossipsub ships real
  libp2p-3.x support, verified by a two-node publish/subscribe smoke test — not
  by reading changelogs.
- **The browser connection gater is replaced** (`denyDial`,
  `src/network/p2p/relay-info.ts`, used by `libp2p-network.ts`). libp2p ≥3.3's
  default browser gater denies every insecure-websocket (`/ws`) and
  private-address multiaddr, which is the whole dev topology (plain `/ws` to
  localhost): every dial fails with `DialDeniedError` and the node sits at 0
  connections. The replacement allows every dial from an `http:` page; from an
  `https:` page it refuses loopback, private and `localhost` addresses, so a
  public page never dials the visitor's own device (2026-12-26). The browser
  already blocks genuinely forbidden mixed content.

---

## 7. Archive query API — bounds and verification

Global state that no client may hold (the directory, other accounts' chains,
providers, other people's files) is answered **on demand, by verified archive
query** — the shape G1, G2, G3 and the file index all settled on (HISTORY.md →
*Scale-invariant gaps*). Every answer is the subject's own signed data, verified
client-side (`src/network/account-resolver.ts` and the modules below), so the
relay is untrusted; clients ask several relays and take the union. Served on the
relay's HTTP port (PORT+2, SUPERNODE.md); routing is `relay/http.ts`, the
handlers `relay/routes-archive.ts` and `relay/routes-identity.ts`, and the
block-store scans `relay/block-queries.ts`.

| Endpoint | Answers | Client verifies | Bound (client) | Relay-side cost (as built) |
|---|---|---|---|---|
| `GET /resolve?username=\|pub=` | one account record | record self-signature `account:{pub}:{username}:{createdAt}:{faceMapHash}` (`account-resolver.ts`) | `O(contacts resolved)` | keyed by pub; by username via the attested registry, else a linear scan that answers only when exactly one account claims the name (`relay/accounts.ts`, S15); miss → backfill |
| `GET /pending-sends?pub=` | which senders have sends/`nft-send`s for `pub`, plus `headIndex` of `pub`'s own chain | nothing — a **hint**; each send is then proven via `/head-proof` | `O(own inbound)` | indexed per recipient (`relay/engine-row-store.ts`), but uncapped: every send ever addressed to `pub` (S5); per-sender-share cap unbuilt (§11.1) |
| `GET /head-proof?pub=&send=` | `{open, head, send, history, anchorParent?}` + two RFC-6962 audit paths; 409 when the history since the last checkpoint exceeds 1,024 blocks | verified-human genesis, signed head, send inclusion, every step since the anchor (D15) and the send covered by the anchor's cosigned credit (D19, §4.6; `engine/core/counterparty-proof.ts` → `EngineLedger.registerVerifiedSend`) | `O(log n)` + O(blocks since the sender's last checkpoint): ≤ ≈ 66 KB binary for an honest client (256-block segment); 324 KB canonical for a 1,024-block sender that never checkpointed (MEASURED, `sim/counterparty.ts`). Was 4,554 B flat before D19 | the account's indexed chain; miss → chain backfill |
| `GET /checkpoint-start?pub=` / `/checkpoint-earlier?hash=` | what a holder needs to start `pub`'s chain at its latest permanent checkpoint; one block from before a start, with its proof (§4.6) | k cosignatures over the state hash; inclusion in a cosigned segment root (`ledger/engine/checkpoint-start.ts`) | the state left by the prefix, not its length | the account's archived chain; `/checkpoint`'s IP limit |
| `GET /token?id=` | NFT mint proof against the **minter's** chain | `verifyMintProof` (shares `verifyChainInclusion` with the send proof) | flat | indexed by token id, then the minter's chain |
| `GET /block?hash=` | one block, display-only | content hash + signature; never applied to the ledger | one block | keyed |
| `GET /providers?limit=&salt=` | providers' own signed register/deregister blocks, `limit` from the asker's salt on the relay's keyed ring (T4) of **listed** providers — open archived here, a beacon heard within `DISCOVERY_LISTED_MS` (§8.4) | signatures (`engine/content/provider-discovery.ts`); held separately from chain state (`isAuthoritative`) — feeds selection, never settlement validation | `limit` default 20, cap 50 | indexed (`relay/engine-row-store.ts`): O(limit); the ring's remover is the presence sweep |
| `GET /providers?pub=…&pub=…` | `genesis`: each named account's genesis block, and its main's for a sub-account (§8.2, D33.2) | the open rule and `subOpenError` (`content/holder-proof.ts`) — a relay can only leave one out | 50 names | indexed: O(names) |
| `GET /files?cid=\|owner=\|withdrawn=1` | uploaders' signed file records; `total` is **this archive's** count, never a network total | uploader signature over a payload **rebuilt from the record's fields** (`engine/content/file-index.ts`) | `limit` default 50, cap 200 | scans the file store; `cid` miss → backfill |
| `GET /files?cid=&holders=1` | adds `lists`: each live uploader's signed list of the holders it has proven, plus those uploaders' records (D32 (a), §8.5) | owner signature over a payload rebuilt from the fields, and that owner's own live record no newer than the list (`engine/content/holder-list.ts`) | ≤ 5 lists of ≤ 30 holders, ≤ 2,560 B each | as above |
| `POST`/`GET /keyblob` | an account's v3 encrypted-key blob — owner-signed; it opens nothing without PIN and relay-held share (§10.3) | owner signature over the blob (`engine/core/key-blob-sig.ts`), and the pub against the one `/resolve` names (S25) | per-IP limited — friction, not the boundary | keyed by `network:pub`; by username through a name index; store capped at 100,000 |
| `/recovery-share/*`, `/face-verify/*` | identity endpoints | see §10 and SUPERNODE.md | per-IP + server-side backoff | — |

Two rules for anything added here: **an unbounded answer is the firehose over
HTTP** (every list endpoint takes a capped `limit`), and **a response must be
identical for every asker** wherever possible, so fan-in can be absorbed by
caching (§11). At scale the relay `/resolve` call is replaced by DHT lookups —
`account-resolver.ts` is the seam and the record format does not change (§14.2).

---

## 8. Content storage

Current limits: large blocks (≥ 4 MB, `OPFS_WRITE_THRESHOLD`) go to OPFS, and
where OPFS is unavailable they fall back to IndexedDB with no quota pre-check,
so a large upload can still fail there; DHT unused for content. (History: HISTORY.md → *Content storage: the
original survey and target list*.)

### 8.1 CIDs, chunking and manifests

- **The content-addressed CDN.** CIDs, 8MB chunking, OPFS/IDB tiering,
  manifests, Range requests, and HTTP-over-WebRTC
  ([smoke-store.ts](../src/network/smoke-store.ts) + `src/network/smoke/`; a
  peer-fetched block must hash to its CID before it is kept) are a solid decentralized
  CDN; add cache headers + latency-ranked provider selection (provider
  `avgLatencyMs` already tracked).
- **Quota-aware, crash-proof large files** (target). Pre-check
  `navigator.storage.estimate()` before writes; force chunked OPFS path for
  large media; never write a monolithic >quota block to IDB (today's failure
  path when OPFS is unavailable).
- **Two-stage fetch.** `SmokeStore.retrieve` tries the cache mesh first under a
  short deadline and registered providers only on a miss, so popularity is
  served by caches and custody is not billed for work the mesh already did
  (§9).
- **Manifests** are binary (2026-12-20, DECISIONS → *evening*):
  `network/smoke/manifest-codec.ts` is the one stored and wire form of a file
  manifest — `"NMF" | version | flags | size | timestamp | mimeType | [name]`
  then the content CID's 32-byte digest, or `chunkSize` and one digest per
  chunk; every CID is CIDv1/raw/sha2-256, rebuilt on decode, and chunk sizes
  are derived (plus the 28-byte AES-GCM overhead when encrypted). A manifest
  is addressed by its bytes, so the decoder accepts exactly what the encoder
  writes (minimal varints, canonical `chunkSize`, no trailing bytes); a
  private manifest is these bytes encrypted. A manifest is a fixed ~0.001% of
  its file; it only matters for a node holding manifests without chunks.
  Compression was screened and rejected — the CID would come to depend on the
  compressor (HISTORY.md → *Compressing manifests, screened*). The engine's
  `encodeManifest` (`content/chunking.ts`, the measured prototype) describes
  the engine-side `ContentStore` only.
- **Lifecycle/GC** (target). TTL + reference-count GC so per-node storage stays
  bounded; today space is reclaimed by `planEviction` (§8.2).

### 8.2 Custody — leases, failure domains, repair, rejoin, eviction

**Durability is a FLOW property, not a stock** (decided 2026-08-10). The thing
that keeps content alive is **not** a high number of copies sitting somewhere.
It is the network's ability to re-distribute the minimum replica count, in real
time, as holders disappear:

> Content survives iff the network can restore `REDUNDANCY_TARGET` live
> replicas of any CID **faster than holders are lost**. Repair throughput ≥
> churn rate × object size. A replica count that includes offline or unproven
> holders is not a durability measurement — it is a guess.

The on-chain half is three engine block types on the provider's own chain
(`storage-register`, `-deregister`, `-commit`; payload in `block.storage`), with
the registry and lease clock in the pure
`src/engine/content/provider-ledger.ts`. The repair half is
`src/engine/content/custody.ts` — pure policy, called by
`src/network/storage-manager.ts`, now a façade over `src/network/storage/`
(selection, ownership, handoff, cache intake, spot checks, … — one
owner per piece of state, each with its own tests).

0. **Every file at every holder that is serving is asked for each hour, one question a holder** (`storage/shelf-checks.ts`,
   `smoke/shelf.ts`, 2026-12-28). The owner sends a fresh number and up to 500 block names; the holder answers 8 bytes a block:
   a digest of 4 KB at a place the number decides, "not here", or "cannot say now". 5,000 files are about 40 KB of answers.
   All holders of a file read the same place, so the owner compares their answers and needs no copy of its own; where they
   differ it fetches that block whole, at most four a sweep. The place and the digest are made with who asks as well as the number (2027-01-01): with the number alone, a holder that had nothing could put the question to another one as
   somebody who watches the file, and pass the answer on. Nobody loses a place on another's word, a majority's included, only
   against bytes that hash to the block. A large file's root is asked for each time, each part about daily on average. A holder gets two minutes a sweep; what a very
   full one cannot answer in it is drawn again the next time. The first sweep comes 90 s after the
   app starts, then hourly whatever the size of the network. **"Not here" ends the place at once** (DECISIONS 2026-12-28), in the other checks
   too, and the copy is made again within seconds, at devices that did not drop this file in the last day if there are any
   (`dropped-copies.ts`), 16 files at a time. A server or browser whose disk fails to answer says so (503), never "not found".
   One that is there but says nothing of a file in two sweeps running is asked for the file itself by the two checks below
   (`doubt`, once a day a file), so keeping quiet hides no loss. What is in a block hears only the owner it is held for, by its signature over
   the question and the address asked (`shelf-gate.ts`), one question at a time; anyone hears "not here" of what is not, as from a request for
   the block, so a device that lost everything says so. Owners shown to be people
   go first and the others (a device's own account among them) have eight of the 32 places in the line. A holder that gets its answer from another one passes: nothing is timed.
   **While the owner is away its holders do this** (`storage/watch.ts`, `storage/stand-in.ts`, 2026-12-29). The owner's signed list (§8.5)
   names, beside the holders, **stand-ins** in an order, 30 names in all; the holders keep it with their claim, for private files too.
   A holder whose owner has asked it nothing for a day asks the others the shelf question every hour, for the files both are named for. "Not here" or a wrong
   answer counts at once; silence, or "cannot say" about that file each time, after three misses and 3 days with eight or more right answers, 1 day with six or seven, 12 h with fewer;
   when more than a fifth of ten or more devices fell silent within a day, silence is an outage. With fewer than ten copies it calls
   the next stand-in, one a file and hour, but only if every relay it knows answers and none has a withdrawal. It puts nobody out and picks
   nobody. The stand-in looks for itself (the list, the relays, the owner's person, the answers of the others, the blocks said to be missing) and takes
   the file as a spare; one still fetching says "cannot say", and is waited for half a day while five or more copies are left. The owner, back, prefers its
   stand-ins in repair, so one that has the file only confirms it. Two holders whose lists differ exchange them (`storage/list-exchange.ts`). A liar can have copies made
   that are not needed, never past the 30 names, and can take no place from anybody. Not covered: an owner that lost its device does not know the holders of its
   private files; a holder of 500,000 small files needs about eleven days a round. A stand-in that took a file goes on asking about it when the owner is back, until the owner counts it or signs a new list. It earns nothing. The whole path on complete devices: `storage/owner-away.test.ts`.
   **The timed check, only a measurement** (`smoke/timed.ts`, `storage/timed-checks.ts`, 2026-12-29): about once a day an owner has each serving
   holder read 100 times 1 KB, one after another, each place following from the bytes before, over up to 500 blocks it holds for that owner, by their
   size. The hourly question waits meanwhile, at most 2.5 s. The holder states the sizes, or is busy (one check at a time), before it is told the number that starts the walk; it answers the last
   hash, which is timed, then the pieces, from which the owner walks the same way again. The log and `results` (the last 200, in memory) say how long it took and how long the line alone.
   Nothing follows from it: no lease, place or payment. Not proven by it: that the pieces are the file's, since most owners have given their own copy up
   (the shelf question compares holders for that), nor that a fast answer was not borrowed: there is no wait on ordinary reads yet, and a small shelf can be fetched between the first step and the number.
   MEASURED between two Chromium pages on one PC (`research/2026-12-29/timed-live.mjs`): 0.13 to 0.19 s over 40 blocks of 47 MB.
   **Who will check whom, only logged and served** (`content/checker-draw.ts`, `relay/attendance.ts`, 2026-12-29; `research/2026-12-29/check-to-payment.md` §3): the relays count in
   which of a day's 48 half hours each storing device was heard, with a beacon signed within the last half hour. After midnight each signs a list of the devices there in 32 or more that had signed the day before
   "I will check on this day". A relay takes another's list only when its own archive says each device belongs to the person named, and one false offer costs that relay its list for the day. Holding every list, each gives its one VRF value for them;
   the values make the day's number, and the number gives three people for each holder. A relay signs one list and one value a day, and shows neither before it is on disk. One absent relay means no number that day.
   **The drawn people check, only logged** (`content/day-check.ts`, `storage/day-shelf.ts`, `storage/day-checks.ts`, `relay/day-checks.ts`, 2026-12-29; the same design, §4): once a day a holder signs one root over
   all it keeps for people (`content/shelf-root.ts`), saved before anybody sees it, so a restart opens the same one. Owners and blocks are on it under names that change daily: a relay tells anybody whose file a block's own name is. A relay tells each device, asked with its
   signature, which holders its person is drawn for, each seat signed by the relay, so a holder needs no list of the day to know whom to answer. Some time that day the checker takes the holder's shelf root, answers with its
   one VRF value for it, written down before it is given, and the holder walks 100 pieces from there and signs the last hash; the pieces come with proofs up to the root. No second number that day, whatever happens, and the holder answers for each person once. The result goes to every
   relay: the first of each drawn person stands, and after the day the log says how many holders two people passed over the same shelf. Beside each block the holder keeps the hashes over its parts of 64 KB (0.05 % of its
   size), or an answer would read a hundred whole blocks. No pay, lease or place follows from any of it. Read by nothing yet: the arithmetic of the escrow (`content/escrow.ts`, `sim/escrow.ts`).
   **Fetches** (`storage/spot-checks.ts`): each sweep (hourly up to 100 known providers, at most 6 h apart) four roots a holder are
   fetched whole and hashed, two drawn blind, the rest longest unasked first. They renew the lease, and find holders that all answer the
   same wrong thing. One "not found" opens a pass over all it has of this owner, at most every 24 sweeps and two minutes a sweep. A
   holder that gives no answer twice, and nothing else, is left until the next sweep; the lease is renewed if it served something and
   was not silent as often as it answered.
   **Parts** (`storage/data-checks.ts`): a few files a sweep, 16 KB at a random place in a random part, compared with the owner's own copy
   (hashed first when an answer differs, and replaced if it is the damaged one) or with one part fetched whole, at most one a sweep.
   Wrong bytes or "not found" end the place at once, two silences in a row do too; the lease is untouched. A paused holder is not
   asked, nor one the same sweep did not find there (its lease decides).
1. **A node holds foreign content under a LEASE, not a deed.** The lease is
   renewed by **observed service** — successful reads and spot checks recorded by
   `CustodyLiveness` (`content/custody-sampling.ts`); `ProviderLedger.leaseClock(pub)`
   is the one lease clock. **Only the owner's own observations count**
   (DECISIONS.md D7): its spot checks, reads, custody proofs and its own probe
   of a nominee. Anyone's receipt — the holder's self-receipt included — is a
   *nomination* (`storage/nominations.ts`: ≤ 60 per CID, ≤ 8 probes in flight,
   a 5-min cooldown, swept with the CID) that makes the owner fetch and
   hash-check the bytes itself; only a holder the owner assigned
   (`TrackedCid.assigned`) is admitted. Go unobserved for longer than `MAX_OFFLINE_MS` (12 h =
   `3 × STORAGE_TICK_MS`) and those replicas stop counting and are repaired onto
   live nodes. `MAX_OFFLINE` is chosen relative to repair time — long enough that
   a brief restart is not punished, short enough that the repair completes before
   durability is actually at risk. A newly registered provider is live for one
   window so joining works (Principle 1). First registration is held durably per
   account: *an anti-abuse clock an account can reset by destroying its own
   record is not a clock* (HISTORY.md → *The heartbeat and storage-reward era*).
2. **A lapsed lease stops a copy COUNTING, not existing.** `planRejoin`: past
   `MAX_OFFLINE_MS` a returning node keeps its foreign bytes as uncounted spare
   redundancy and goes on serving them; only CIDs their owner released are
   dropped. Inside the lease it keeps everything, so a reboot costs no
   re-transfer. Over-replication is cheap; under-replication is the risk.
   (Reversed 2026-09-21 from discard-on-lapse — HISTORY.md → *Rejoin discard,
   and its reversal*.)
3. **Only verified-live replicas count toward the target.** `liveHolders` +
   `planRepair` are the only count that may satisfy a target anywhere in the
   storage path. Lapsed holders are *dropped*, not merely uncounted, or the holder
   set grows without bound as the fleet churns. Otherwise a stale or parked copy
   silently substitutes for a real one, and the first honest failure takes the
   object below the threshold.
4. **Eviction is under real pressure, never on a clock** (`planEviction` in
   `content/custody.ts`): only when the disk is over its declared capacity,
   owner-released CIDs first, then uncounted spares, then leased copies.

**Authorship is not custody, and buys no exemption.** Content a node publishes
is *handed to the network* to distribute; the publisher does not retain it
locally by default and is not automatically one of its replicas. The lease rule
applies uniformly to every byte of network content on a node, including bytes it
authored. What a node keeps unconditionally is its own *ledger* state (account
chain, keys, the ownership record naming the CID) — ownership lives on-chain,
custody is a network assignment, and the two are deliberately decoupled. A user
may still *pin* something for offline use, but a pin counts as a replica only
while the node is assigned and proving possession like any other holder.

**Publish handoff.** A publish is not complete until the network confirms the
minimum replicas: `MIN_REPLICAS` (2) live leases, via `awaitHandoff` /
`isHandedOff` — the point at which the author may close the tab. Until then the
CID is *staging* and is **persisted**, so closing the tab right after upload
does not destroy it. The author's own copy is kept longer: until `RELEASE_AT`
(5) proven assigned failure domains hold it (DECISIONS.md D6; measured loss per
publish 4–100% at 2 (on unmeasured latencies), 0.14% at 5 with a 10% attacker selection share —
`sim/liveness-evidence.ts`). After the release the author's device may vanish
permanently with no loss, which is the entire point of the arrangement. A
fleet of fewer than 5 distinct failure domains never releases it.

Placement and handoff mechanics (`src/network/storage-manager.ts` and
`src/network/storage/`):

- **Releasing the publisher's copy** (`releasePublisherCopy`) is
  **local-only — never the withdrawal path.** A delete request is a signed
  instruction to every holder to drop the content; using it here would erase
  the file network-wide at the moment the network took custody. Liveness is
  re-checked at deletion rather than trusted from the caller (a lease can lapse
  between the triggering receipt and the delete), and custody is **proven, not
  claimed**: `proveCustody` (`storage/handoff.ts`) fetches the root CID from the live claimed holders
  and hash-checks it; the proven holders must span `RELEASE_AT` (5) distinct
  failure domains (`FailureDomains.domainOf`), or our copy is kept. The
  root suffices because a holder's receipt is all-or-nothing (next bullet).
  Residual: a holder that fetched the bytes once passes (S1 in §13); a
  laundered receipt no longer counts (S11, fixed by D7).
- **A cache request fetches each CID independently, and custody is
  all-or-nothing** (`CacheIntake.handleCacheRequest`, `storage/cache-intake.ts`). One failed chunk used to throw out of
  the loop, so every retry restarted at the manifest: a 101 MB video sat at
  1.2 KB across unlimited retries (Lucian, 2026-08-16). Now held chunks are
  skipped and a flaky link costs one chunk per round — and no receipt is sent
  until every chunk is held, because 12 of 14 chunks is not the file and a
  receipt would make the uploader count us and stop retrying.
- **A held copy is held for a capped set of claimants** (`storage/claims.ts`,
  DECISIONS.md D18): every owner whose verified request names the CID, up to
  `MAX_CLAIMANTS_PER_CID` (16). A claimant's verified delete, replace or
  archive tombstone removes only its own claim (its cascade gated per member
  and per claimant); the bytes go with the last claim. Keys are free, so a
  squatter could fill the set first: a request carrying its owner's open block
  (checked locally under the consensus identity rule, D0) is *attested*, and
  displaces the oldest unattested claim of a full set. Attested claims are never
  displaced, so a lockout takes 16 attested humans per CID; a set that ever
  displaced a claim is pinned — no withdrawal deletes its bytes, disk pressure
  may.
- **The push path exists for phones behind strict NAT**
  (`pushBlocksToProviders`, `storage/handoff.ts`). Outbound WebRTC from the phone to a
  STUN-reachable provider succeeds where the provider's inbound pull fails.
  `MAX_PUSH_BYTES` = 1 MB because smoke's HTTP POST times out at ~4 s; larger
  blocks (8 MB chunks) are left for the provider to pull.
- **Copies go far apart first, then to free space, then to whoever got least lately** (`pickSpread`, 2026-12-29; DECISIONS 2026-12-27/28). For each copy 16 devices are
  drawn by free space (as far as it is believed, next item; 1 TB a person at most, all their devices together) × score. Of the four farthest from the copies there are, those of a repaired file included, and at least half as far as the farthest, the one whose
  person got least to keep lately for the space they have free gets it; differences under a twentieth of that space do not count, and then the farthest does. The place is the time zone the device states (`engine/content/places.ts`), unproven; one that states none counts as 2,000 km away. DERIVED in
  `sim/placement.ts`: 3,700–3,800 km between copies, against 3,062 with one a time zone. What a person got is a count
  that halves every week (`engine/content/intake.ts`). The relays keep it from the shelves the holders sign each day: what is on
  one that was not on the last (`relay/day-pay.ts` → `noteGot`), never from an owner's lines alone, with which anybody could send others to the back for files they never got. A holder that leaves something off is not paid for it. They answer it with `GET /presence`, each referee under its signature; the owner takes the least of their counts and adds what it just gave (`storage/intakes.ts`). It is not the device's word:
  under a plain line, hiding it brought 5 % of the devices 70 % of the copies; under this one 37 %, against 28 % with no line at all (`ringCapture`). What
  is left: files on free lines are not on the signed shelf and are not counted; and a referee can leave out whom it likes, which moves that one forward, for the least count is taken.
- **An offer is believed in steps** (D36, 4; 2027-01-01). It is only a word; since the evening of that day the first 12.5 GB of it are shown (§9, *Empty space*), and nothing beyond. So for placing files a person has room for 12.5 GB at first, all their devices together, and
  then for four times what they were SHOWN to keep besides (`believedBytes`, `engine/content/intake.ts`), less what was shown or what they got lately. Shown is a shelf that passed its check, a paid one in the last two weeks, a free one
  in the last 30 days (they are drawn one day in seven, each day anew), as far as the owners' lines still stand; files of their own count for nothing, and one owner for 1 GB at most, or a few friends could make a boast true (`relay/day-pay.ts` →
  `shownIn`). What a device says it keeps is not taken from the believed part: most of it may be its own, and then an honest server would look full for good. Each referee says it under the same signature as the turns, and the middle one of them counts
  (`Intakes.shown`; of two, the lower; one silent for three days says nothing): with three relays one alone neither makes a friend believed nor an honest device doubted. Paid shelves rest on each relay's own checks (`notePassed`); the free day needs the
  day's number, and so all relays: one that is away for a month leaves those who keep only free files at the first step. It is a weight and never a refusal: where nobody else has room, a file goes to whoever offers. DERIVED in
  `sim/space-steps.ts`: with one liar in ten that states 10 TB and has 1 GB, 17 % of the files were lost when offers were believed as stated, and none in steps. The price: an honest server of 1 TB is half full after some 97 days in place of 58;
  longer where few owners store, for which the model has no number. What is free is listed once per person, so several accounts show no more at friends than one.
- **New files stop before the space for repair is gone** (`storage/upload-room.ts`, 2026-12-30). Asked by the storer's app before anything is stored, signed or paid. What counts is how full the person in
  the middle is, of those whose devices this node knows, one voice a person: under 80 % anybody stores; from there others may keep what is free for a person, or as much as the person keeps for them; from 90 % nobody stores more. Lost copies are always made
  again. Ten people must have room for the whole file, or fifty for a slice of it (of fewer than twice as many, half). DERIVED in `sim/upload-refusal.ts`: with nothing refused 1 % of the files were lost and three in four short of copies; with this none, also after a tenth of all
  devices left at once. A reserve on each device alone fails: newcomers' space goes to new files. An app can leave the question out: then the relays list no more for its owner than it paid for before the shortage, and what is on no line is an unpaid
  spare (§13 S86). They say how much that is (`MyPay.may`), so an honest app neither stores past it nor sends a message they refuse whole. A holder takes in no file larger than what it has left (`Room.hasRoom`).
- **What a browser does with the files** (`app/device-space.ts`, D36, 2027-01-01). An offer asks the browser to keep what is stored (`persist()`); without that it may delete everything when the disk gets tight, and the
  Storage tab says so. How much a browser says it allows is no measure (Chromium plans one fixed answer), so it only helps to suggest a number and refuses no offer. When a write fails for want of room, the device counts as no larger than
  what it held then, for a day, whatever it offered (`Room.diskFull`), and its person is told. A new person is asked for space once, under the account just made.
- **An offer may grow by itself** (`storage/offer-growth.ts`, D36, 2027-01-01) up to a limit its person set, kept on the device alone. It doubles when four fifths of it are in use, so a whole life of growing is a handful of blocks. What counts is what the
  device itself holds, never what others say of the network. A write that finds the disk full ends it, for the limit was wrong then. A server has no such setting: its operator gives what the disk has.
- **Selection skips the lease filter for one `STORAGE_TICK_MS` after start**
  (`selectProviders`): providers loaded from IDB look lapsed until a tick of
  service has been observed, and excluding live providers on stale state is
  the worse error. Discovery (`GET /providers`) usually refreshes sooner.

**Who is still taking a file in keeps its place** (`network/storage/coming.ts`). A device that was asked tells the owner after 15 seconds, and then
at most once a minute when there is more, how many of the file's parts it has, signed and point to point. While that number rises (another part within
15 minutes) the owner's next round asks the same device again and nobody in its place: asked again, for it may have broken off, or know an old address of the
owner. Before, ten new people were asked after 25 seconds, and again, and all of them shared one line: MEASURED in `still-coming.test.ts` with a slow
line, 36 people were asked where ten suffice. The word makes nobody a holder and is believed only from who was asked and has not lost the file lately.
Who lies holds one place of a file for a day, once. With fewer than five live copies (20 slices), and not all of the file on the owner's own disk,
nobody keeps a place by it. A slice that a busy storer cannot make just now (503) is asked for again, for half a minute and once in a file.

**Repair triggers.** Repair fires on USE (a failed read calls
`repairOnReadFailure` — a read is the cheapest liveness check there is, because
it was going to happen anyway) and on consecutive spot-check failures —
`FAILURES_BEFORE_EVICTION` = 2 for silence ("not found" is enough once), because one failed WebRTC dial through a flaky
relay is not evidence of loss and evicting on it made every relay hiccup start a
repair round against holders that were fine. Because repair rides the read
failure, the read must fail in bounded time: `SmokeStore.checkAvailability`
defaults to a **20 s** timeout, not `retrieve`'s 10-minute chunk deadline,
which once left the UI on "Checking…" for ten minutes and stopped the network
re-placing content that had gone missing.

Spot checks reach confirmed holders known only from `/providers` too, so an
away holder is evicted after two failures; when it returns, repair asks it
again and it counts once more (T9 step 6). Blocks up to `MAX_PUSH_BYTES` are
pushed again though it still holds them.

**Measured, not asserted** (`src/engine/sim/repair.ts`, which drives the shipping
`planRepair`/`planRejoin` rather than a model of them). Holding churn, fleet and
lease fixed and varying only the repair budget, at ~7.9 replica-assignments lost
per hour. ⚠ The table dates from 2026-08-16: it predates the 2026-09-21
`planRejoin` reversal (rejoiners keep spares), and no test asserts these values
— re-run `sim/repair.ts` before relying on them.

| repair budget | churn/h | repaired/h | min live | final mean | objects lost | durable |
|---|---|---|---|---|---|---|
| 1/h | 1.48 | 0.98 | 0 | 1.10 | 39/40 | no |
| 4/h | 4.26 | 3.93 | 0 | 4.15 | 12/40 | no |
| 8/h | 7.37 | 7.28 | 2 | 8.50 | 0 | no |
| 16/h | 7.83 | 7.83 | 6 | 10.00 | 0 | **yes** |
| 200/h | 7.92 | 7.92 | 10 | 10.00 | 0 | **yes** |

Read the first row carefully, because it is the whole reason durability is
stated as a flow: `churn=1.48` against `repair=0.98` looks like a near-miss, and
39 of 40 objects were destroyed. **A collapsed network loses very little per
tick** — there is nothing left to lose — so the rate ratio reads healthy at the
bottom of the death spiral. Only the stock says which steady state you are in,
which is why `durable` is defined on final replica count and not on the ratio.

#### A copy means a distinct failure domain

**A copy means a new NODE** (Lucian, 2026-09-22): "two accounts on one machine
must not count as separate replicas". Distinctness is by **failure domain**, not
by public key. `planRepair` takes a `domainOf` mapper, counts live holders by
distinct domain, and refuses to place a second copy in a domain already
represented; `selectProviders` offers at most one key per domain and per
`deviceId`, and none in a domain the file's live holders already fill
(`pickSpread`, `storage/selection.ts`); and
`liveHolderCount` (`storage/domains.ts`) counts domains too, so the placement rule and the health
number cannot disagree.

**How a domain is decided, and why `deviceId` alone was not good enough.** The
first cut grouped by `deviceId`, and that is **not a security control**:
`getDeviceId()` (`src/network/node/device.ts`) is `crypto.randomUUID()` in localStorage, so it is self-asserted
and an attacker changes it by typing. It catches an honest user running two
accounts in one browser, and nothing else.

What replaces it is the rule the reciprocity work reached from the other
direction — **observation replaces testimony**
(`engine/content/failure-domain.ts`). Do not ask a node what machine it is on;
watch when it fails. Two holders that go down together are one domain whatever
they claim, and the only way to look independent is to *be* independent, which
costs real separate infrastructure rather than a new identifier.

**Only a PROVEN hint merges** (2026-12-26, `content/holder-proof.ts`). Merging is
transitive and a `deviceId` is public text, so one human's 16 devices copying 16
strangers' ids once merged all 16 into one copy. Two proofs exist. *One human*:
a chain's genesis is an attested open, or a device's, which its main key signed.
*One backing*: a key kept in the device's own storage signs each provider served
from it, and the provider signs that it accepts the key — both, or a stranger's
key could collect honest providers. Both travel beside the presence beacon
(`backings`, up to 4). Nodes sharing one S3-style server name its key the same way
(D33, `storage-node/program-group.ts`): a random key in one object at the bucket's
root, which only those who can read the bucket can sign with. A node keeps naming
the key through every failure to read it, since silence would turn one account into
several copies; it stops only for another key there or another account in its
settings. It reads the object every quarter of a lease, so after a replacement all
have changed over before the old group lapses. Merging joins people, not only the
servers: everyone on a shared account is one domain on all their devices, which can
only undercount. A key without access to that object leaves its node counted apart,
and its status says so. A bare `deviceId`
decides nothing about others (S66). An envelope older than a lease proves nothing, so a relay cannot
join two providers again with one it kept. A group counts only while its holder
goes on naming it: it lapses once the holder has signed a beacon more than a lease
(`MAX_OFFLINE_MS`) newer than its last one that named the group — the holder's own
two times, so silence splits nobody — and a device renews its backing key every
storage epoch (`network/node/device.ts`), so a leaked key stops joining its
victims within a lease of the next renewal (§13 S68).

**A holder whose human is not shown counts for nothing** (D33.2,
`storage/holder-proofs.ts`): not toward the target, the handoff or the release
of the own copy, and it is chosen for no new copy; it may go on holding and
serving. Almost every holder is known from a relay page only, so the owner asks
every relay by name (`GET /providers?pub=…`) for the genesis of each provider and
holder not shown yet, and checks it with the ledger's rules. A relay that hides
or falsifies one can only delay the count: one block per relay and account is
tried, so false ones never displace another relay's genuine one. Whatever is
newly proven, also by a chain that reached this ledger, drops the cached domains
and is saved with the holder's files at once. A proof is remembered as long as the provider or
holder is, so neither a restart nor a dropped
declaration undoes it. *Repair:* unshown holders are neither dropped nor
replaced by other unshown ones; shown providers fill the shortfall, and past
`MAX_REPLICA_TARGET` holders that count for nothing are released first
(`planRepair`).

Four properties that make it safe rather than merely clever:

- **Co-failure, not co-availability.** Two honest holders up all month are
  perfectly correlated and entirely unrelated. Only joint DOWN events carry
  information; correlating availability would have marked the whole healthy
  fleet as one domain — the first test in the file.
- **It refuses to answer on a thin sample.** Below `MIN_JOINT_FAILURES` (3) no
  coefficient is returned at all, because two shared outages make any pair look
  perfect. An aggregate carries its sample size or it is not returned.
- **Unknown means possibly independent.** A brand-new holder has no history;
  excluding it would make joining impossible, which Principle 1 forbids.
- **The threshold leans toward "not proven"** (`DOMAIN_PHI_THRESHOLD` = 0.8). A
  false positive (two independent holders merged) wastes capacity — the network
  places more copies than it needs; a false negative leaves correlated copies
  counted, which loses data. Only the first is recoverable. Domains are the
  union-find closure of the pairwise relation, the conservative reading.
- **It costs nothing extra.** The observations are the spot checks and reads
  that already happen, and history is bounded by a retention window. The
  pairwise sweep runs only over holders with enough failures to be groupable:
  measured, 120 healthy holders cost 10.7 ms the naive way, paid per CID per
  repair cycle — an `O(N)` path inside the code meant to police them
  (SCREENING.md → 9). `MAX_PAIRWISE_HOLDERS` = 256 caps it whatever the fleet
  does (240 holders all with failure history measured 41 ms a call).

Residual risks are in §13 (R8).

### 8.3 Replication targets — floor, demand window, saturation, calibration

**The rule** (Lucian, DECISIONS #21): every file keeps a minimum of
`REDUNDANCY_TARGET` = 10 copies; files read by many get more; and when reads
fall the surplus is given back. Optimising for performance, since people abandon
an image at three seconds. Growth is capped at `MAX_REPLICA_TARGET` = 30 because
the target rides in an attacker-written `CacheRequest`.

**Demand is a sliding-window read rate, never a lifetime counter.**
`CustodySignals` measures reads over six buckets (one hour at production timing,
scaling with `STORAGE_TIMING` like every other storage duration). The sum is a
real rate, so the target falls on its own when reading stops, and `planRepair`
returns a `release` list for the surplus. Released holders **keep the bytes as
uncounted spares** — the lease obligation ends, the data does not — so if demand
returns the copy is usually still there and costs no transfer to re-lease.
Release never goes below `REDUNDANCY_TARGET`, and a one-holder hysteresis band
stops the target oscillating around a bucket boundary. (History: HISTORY.md →
*Demand-scaled replication: the lifetime counter*.) It is a bucket ring rather
than an exponential decay because the number is rendered: a decayed count under
constant load settles at `rate / ln 2`, which is not a quantity anyone can
state, while the ring sums to a real measured rate. Buckets advance lazily when
the CID is touched — `O(1)`, no timer to leak.

**The curve: linear, capped at 30** — `replicaTarget` in `content/custody.ts`,
one more holder per `POPULARITY_FLOOR` (10) reads in the window. The target
travels in the `CacheRequest` because demand is observed by the OWNER and every
other node sees a different slice of it; receivers clamp it. Measured over a
Zipf workload (`sim/demand-replication.ts`):

| Policy | Fleet storage | Copies for the hottest object | Cache hit rate it needs |
|---|---|---|---|
| Fixed 10 | 1.00× | 10 | 94.6% |
| Log (shipped until 2026-09-22) | 1.17× | 27 | **85.3%** |
| **Linear, capped at 30 (ships)** | 1.30× | 30 | **83.7%** |
| Linear, uncapped | 1.95× | **82,721** | 0% |

1. **"Linear would consume the fleet" is wrong about aggregate cost.** The Zipf
   tail is enormous and sits at the floor, so uncapped linear costs ~2× total,
   not 100×. The real objection is **concentration**: one viral object demanding
   82,721 copies, more than most networks have providers. That is also the
   attack, since demand is observed and reported by the owner.
2. **The cap does the work, not the curve.** Once both are capped at 30, log and
   linear need almost the same help from caches — 85.3% versus 83.7% — and
   differ by ~11% in fleet storage.
3. **The difference that is real: linear reaches the cap far sooner** (200
   reads/window versus ~5M for log), so it gives hot content its copies faster,
   which is the entire point of demand-scaling. The cap is what keeps that safe.

**What we do NOT know, and it is the number that decides this:** the
opportunistic cache hit rate. Every policy above depends on caches absorbing
84–95% of reads on hot content, and it has never been measured (§13, R9).
Readers have no way to find those caches either. They do find the holders,
through the list the owner signs (S63, §8.5); passing popular files on (D32 (b))
is decided and unbuilt. Measured in `sim/popular-file.ts`. What a browser keeps of files it
opened is bounded (`network/smoke/read-cache.ts`, §13 S76).

**Saturation drives replication above the floor** (DECISIONS #23,
`engine/content/device-capacity.ts` → `planBySaturation`, wired). Each node
declares a device class with a concurrent-read limit, so ten phones and ten
servers holding the same CID under the same demand produce opposite decisions,
correctly. The rules that make it safe:

- **The saturation signal is observed by READERS, never self-reported by
  holders.** A holder that could say "I am full" and thereby cause a new copy
  would turn one cheap message into real storage on someone else's disk —
  capacity conscription (SCREENING.md → 11). A holder's declaration is used only
  to *interpret* reader-observed concurrency.
- **Concurrency is DERIVED, not counted** (`CustodySignals.concurrentReads`):
  Little's Law, `L = λ × W` — the windowed read rate times measured service
  latency. An in-flight gauge would need begin/end bookkeeping on every read
  path, and one leaked decrement (a throw between them) reports phantom load
  forever and quietly conscripts replicas; both inputs here decay on their own.
  A 0 means "no evidence", not "no demand".
- **Under-declaring is the attack, not over-declaring.** Claiming to be a phone
  wins a smaller share of the work while still counting toward the floor; the
  answer is that credit follows *observed service*. Over-declaring is
  self-punishing, since failing to serve is exactly what readers measure.
- **The cap stays.** Demand is ultimately a number an attacker can generate, so
  an uncapped loop converts fake reads into real storage on strangers' disks.
- **Lag and oscillation.** `HIGH_WATER` is 0.75, not 1.0 — react before
  saturation; a saturated CID closes the **whole** capacity gap at once; the
  band is wide (`LOW_WATER` 0.35 – 0.75) and nothing is released if releasing
  it would push the ratio back above `HIGH_WATER`, because releasing raises the
  ratio. `device-capacity.test.ts` drives the loop to a fixed point in both
  directions.
- **What it does NOT do.** "Never over capacity" holds **per CID, for honest
  demand**. The loop allocates capacity, it cannot create it (a saturated fleet
  needs admission control and throttling); cold content has no traffic and is
  governed by the durability floor alone; and the per-class concurrency defaults
  are **ASSUMED** (PRINCIPLES.md → 5), labelled so in the source.
- A device class is a fingerprinting signal; the ladder is coarse (six values)
  partly for that reason. It touches capacity and replication, **never
  earnings** (DECISIONS #33).

History: HISTORY.md → *Saturation-driven replication, screened*.

**Calibration is mandatory** (DECISIONS #24, `content/calibration.ts`): probers
walk a concurrency ladder against content a provider already holds, and the
knee is its capacity. Enforced at SELECTION, not in `validate()` — an
uncalibrated provider is credited the smallest rung whatever it declared, so it
can still register, hold replicas and count toward the floor (Principle 1) while
the network refuses to plan bandwidth against an unverified number. Putting it in
consensus would reject existing register blocks mid-chain. Results carry
`confident`, `lowerBoundOnly` (the ladder ran out — a lower bound, never a
maximum) and `proberBound` (the knee was the prober's own ceiling).

The probe's cost *is* the thing measured, so the prober side
(`CalibrationBook`, `storage/calibration-book.ts`, driven by
`StorageManager.runDueCalibration`) is shaped so it cannot become a denial of
service:

- **Only holders of content we track are probed**, using a CID they already
  hold — no new message type, and it cannot be aimed at a third party
  ("everybody fetch from that address" would be a reflected DoS with the network
  as amplifier).
- **It stops at the first degraded rung** (>10% of a rung's fetches failing,
  `MAX_FAILURE_RATE`, or p95 latency a multiple of the lowest rung's median);
  climbing on would measure how hard we can push a node that already said no.
- **One provider per sweep**, the stalest first, riding the spot-check timer
  (which already scales with population and jitters) rather than its own fixed
  interval. The timings are ours; the provider is never asked about its own
  speed.

**Probe results are shared, signed and counted per human** (D11 option a,
`content/probe-result.ts`). A node's own probes alone can never reach
`MIN_DISTINCT_PROBERS` (3), so after each ladder walk the prober signs one
result — network, prober, provider, file size (`small`), knee, its own
ceiling, rungs judged, samples, its own timestamp and, when it timed one,
its throughput (below) — with its
engine key and `POST`s it to the relays with its open block (`relay/calibration.ts`,
in memory, ≤ 8 probers per provider — the lowest `probeSlotRank` under the
relay's secret salt, never the freshest (S39 (b)), each prober's newest by its
own clock — ≤ 512 results per prober, dropped one window after signing; the
client keeps its union of relays the same way under its own salt). A node weighing holders of its own content asks
`GET /calibration?provider=…` (≤ 64 per request, at most once per quarter
tick) and re-verifies everything: each signature, each prober's open under
the consensus rule (`attestedOpenText`, the D18 shape), the window
(`calibrationWindowMs` = 6 ticks), skew, network, and that no provider measured
itself. The capacity credited is the **3rd-highest knee among distinct
attested probers**, one result each (their newest). Its own result counts like
anyone's, signed as ONE local account per device. Bounds:

- **Inflation costs 3 humans.** Fewer than 3 colluding attested accounts
  cannot raise a provider above the highest honest measurement; a ring of 3
  sets any value. What that buys is planning, never money: capacity feeds
  `planBySaturation` (fewer copies above the floor of 10), never earnings (#33).
- **Crowding costs a share of the probers.** Slots go by a keyed hash the
  attacker cannot see, so its expected share of a provider's 8 slots at a
  holder is its share of the attested probers of that provider reaching it.
- **Withholding degrades, never trusts.** A relay can drop results, not forge
  them; with fewer than 3 attested probers the provider gets the smallest rung
  whatever it declared.
- A knee at the prober's own ceiling (`PROBER_CEILING` = 16) is signed as such
  and aggregates as `proberBound`/`lowerBoundOnly` — still credited, because
  planning against a lower bound only over-replicates; never rendered as a
  maximum.

**The throughput (large-file) half** (DECISIONS 2026-12-20, `CalibrationBook`
→ `timeThroughput`, `SmokeStore.fetchRangeTimed`). Nothing hosts a
calibration file: after the ladder, the prober times ranged reads of **one of
its own blocks that the provider was confirmed holding** (members before
manifests; a stranger's content is never a candidate, and with no own block of
`THROUGHPUT_SAMPLE_BYTES` there is no sample) — `O(own)`.

- **What is timed:** 3 reads (`MIN_SAMPLES_PER_LEVEL`) of the first 1 MiB,
  each from the response's headers (the first thing back, after the dial, the
  request and the provider's lookup) to the last byte; the median bytes/s is
  signed on the same result as `throughput { bytesPerSec, bytes, samples }`
  (`probe-result-v2`). The ladder ran first, so the connection is warm.
- **Sizes, MEASURED** (`scripts/throughput-curve.mts`, `…-rtc.mts`, TESTPLAN
  2026-12-20): at ≤ 64 KiB a warm WAN connection "measured" 200–500 MB/s on a
  ~30 MB/s link (the range arrived inside the open window) and a WebRTC
  transfer is one message — so a reader refuses a rate timed on < 128 KiB
  (`MIN_THROUGHPUT_BYTES`). At 1 MiB: within 5 % of the loopback WebRTC
  ceiling, 0.6–0.7× the 2–3 MiB rate over WAN on that fast link — an
  under-estimate, which only plans more copies. One stream, so a lower bound
  on a provider's aggregate bandwidth (ASSUMED close for home uplinks).
- **Counted like the knee:** once per attested account (its newest result —
  an older rate does not stand in), the 3rd-highest rate among those that
  carry one, unmeasured below 3.
- **Read by** `planBySaturation`, per file: a holder's capacity is
  `min(knee, throughput × W / S)` (`bandwidthBoundCapacity`), W and S the
  file's measured read time and size (`CustodySignals.readShape`). By Little's
  Law W cancels once holders are bandwidth-bound — utilisation is
  `λ × S / Σ throughput`. It only LOWERS a capacity: an inflated rate buys
  nothing above the knee; an unmeasured one leaves the knee alone.
- **Cost, bounded:** ≤ 3 MiB a leg, plus ≤ 3 too-small blocks tried (their
  sizes remembered, so not fetched again); ≤ 8 legs per prober per window
  (`THROUGHPUT_LEGS_PER_WINDOW`, ASSUMED: ≤ 48 MiB a day); and no leg once 8
  probers (`MAX_PROBERS_PER_PROVIDER`) already carry a rate for that provider,
  so what a provider answers per window does not grow with the owners it
  serves; and none after a first rung that did not serve.
- **Not a read:** the fetch never reaches the read observer — no receipt, no
  read credit (#69), no demand, no repair (D10). It is a walk's leg, so a
  spot check neither triggers one nor moves the walk's due time.

**A paused server** (D33.3, `content/presence-pause.ts`) signs beside its beacon since
when its download or read limit has been used up. Owners place nothing new on it and
let no publisher drop its copy on its word; once it has been paused longer than a lease,
between two times it signed itself, they stop counting it and repair replaces it. It
stays a holder, so it counts again when it resumes, without being sent the bytes. A
server that is only full (its disk, or its write limit) signs "since now" each time:
nothing new, and what it serves counts however long that lasts; it lays its shelf and is
checked and paid as before (S88). A server that is **leaving** (`setLeaving`, the operator's
setting; a person's *Prepare to Stop*, `leaveAs`, remembered on the device) signs "since ever" while it still serves: owners replace it at once, and it keeps its
lines, its checks and its pay until ten others have each file (`owner-lines.ts` → `goneSoon`).
No line left at any relay means it can be switched off. The entry travels in
the signed list of backings, which older relays and apps keep or ignore, and only the
holder can write it. A pause excuses no check: a holder that cannot answer for a file's
manifest is dropped after two, so a server's budget keeps a share for manifests (§8.6).
Limits: a relay serving an old beacon can keep a resumed server uncounted for up to a
lease, unless another relay answers; apps published before 2026-12-27 ignore the pause.

### 8.4 Presence and provider discovery

- **Presence** (`content/presence.ts`): a signed, **off-chain** beacon carrying
  the smoke address and display-only stats. Routing only — never custody
  evidence, never a payout input. An address is ephemeral, so it does not
  belong on a chain. **Asked, not gossiped** (D8): a provider (and an owner
  with un-released content) POSTs its beacon to the relays (`POST /presence`,
  re-posted on the stats interval); a node asks `GET /presence?pub=…&pub=…` only for
  the accounts it deals with — known providers, its files' holders, a file's
  uploader before a read (`StorageManager.refreshPresence`,
  `NeuronNode.learnSourcesFor`), and an owner with content to place or repair
  asks again at most once a minute (`PRESENCE_ASK_MIN_MS`), since no beacon
  streams in any more. The relay checks the signature and keeps the
  newest per signer for `MAX_OFFLINE_MS`; the client re-verifies each beacon,
  so a relay can withhold one, never forge one. A provider with no known
  address is not selected: no topic would reach it.
- **Discovery is by asking, not by broadcast** (`GET /providers`,
  `engine/content/provider-discovery.ts`). Storage blocks gossip on their
  account's shard topic, so on a 4096-shard network a node only sees its own
  providers; re-broadcasting globally is the `O(N)` firehose. Relays serve the
  provider's own signed register/deregister blocks — the durable half — and the
  caller merges presence over it for the address. Discovered records are held
  separately from chains we hold (`isAuthoritative`): they feed selection, never
  the pay. Asked by name (`pub=`), the same route returns the
  genesis blocks that show which human each provider is (§8.2).
- **A page lists the plausibly alive** (2026-12-20). A relay offers a registered
  provider only while it is **listed**: its attested open is archived there AND
  it heard a newer presence beacon from it within `DISCOVERY_LISTED_MS` (three
  re-post periods, 90 min at production timing; `relay/presence.ts`). The page
  is the T4 salted slice of the keyed ring of *listed* providers, so no
  timestamp ranks it; the window runs from the earlier of the beacon's own time
  and its arrival, so neither a replay nor the signer's clock extends it.
  **Remover:** the presence sweep (every `IP_LOG_SWEEP_MS`, 10 min) takes a
  silent provider off the ring, as do the lease-old beacon's removal, the
  `MAX_PRESENCE` eviction and the wipe; the next beacon puts it back. The
  register block stays archived — only the discovery ring forgets. Presence is
  self-posted, so it decides only *which candidates an asker then probes itself*;
  liveness, selection and every count stay on the asker's own observations
  (D7, D11), and a client keeps a provider whose lease is live after a page
  omits it (`ProviderLedger.setDiscovered`). **Bound:** a register costs a
  keypair (the archive admits one at index ≥ 1 without its open), so the
  archived open is what makes an attacker's share of a page its share of
  attested humans; since 2026-12-20 a relay also HOLDS a beacon only for an
  account whose attested open — or, for a device, its sub-open (≤ 16 per main,
  §10.7) — it has archived (S40), so the presence store —
  routing for everyone, not just the listing — cannot be cycled by keypairs.
  **The window is ASSUMED** (2026-12-20 measurement, `scripts/presence-gaps.mts`,
  `sim/presence-repost-gaps.ts`): on the local stack (loopback, three foreground
  providers, fast clock) 492 re-post gaps had p99 = period + 24 ms and max
  + 47 ms, none lost — so the client's own timer does not need the slack, but
  that run cannot see field loss (nothing is lost on loopback) or background
  throttling (Playwright reports every page visible and runs its timers
  unthrottled, headless or headed, minimised or behind a tab). Field gaps are
  now logged per relay sweep (`[Presence] … re-post gaps`, counts only); the
  rule sets k periods once n ≥ 3 / target (3,000 gaps for a 0.1 % target —
  ≈ 2 weeks at 5 providers × 48 posts/day, DERIVED). A gap seen by a relay
  bounds loss from above: a closed tab looks the same.
  After a relay restart the page is empty until providers re-post (≤ one
  period) — the same blindness its presence store already has, and a provider
  without a beacon has no address to be reached at anyway.
- **Liveness vs quality.** Liveness (safety-critical) is the lease (§8.2).
  Quality is scored only from a node's **own** spot-checks and receipts:
  `ProviderLedger.updateScore` = latency × spot-check; providers it has not used
  get the neutral prior `UNKNOWN_SCORE`, never a number fetched from someone
  else (§11). The prior is 0.5, **not 1.0** as it once was: selection weight is
  capacity × score, so a perfect prior ranked every stranger above the
  providers a node had evidence about (itself included) and routed content to
  the least-verified nodes on the network. The Storage tab shows a score average over providers this node
  has measured, **with the sample size**, and `—` for what it cannot know.
  History: HISTORY.md → *One uptime number*.

### 8.5 File index — own files only, `GET /files` for the rest

**Nobody holds the global file index** (shipped 2026-08-15). A node keeps records
for the files it OWNS, which is bounded by its own behaviour; anything else is
asked for on demand (`GET /files`, `src/engine/content/file-index.ts`,
`node.lookupFiles`) and verified against the UPLOADER's own signature, with the
payload rebuilt from the record's fields so an inflated size cannot ride a valid
one. Announcements still gossip — that is how archives learn them — but no
client keeps another account's. `pruneForeignFileIndex()` is the one-time IDB
migration. A withdrawal lands as a tombstone, served by `withdrawn=1` for a
retention window.

- **Records are signed with the account's ENGINE key** and verified against its
  engine id (the `026…` compressed-hex identity the ledger uses). They were
  briefly signed with the app's WebCrypto JWK key while `uploaderPub` on the
  wire was already engine hex, so no verifier could reconcile them: every
  announcement was dropped and the index stayed empty (2026-08-16; the general
  rule is SCREENING.md → 3).
- **An announcement is confirmed, not fired and forgotten**
  (`OwnFiles.confirm`, `storage/own-files.ts`). A gossip message into a mesh with no
  subscriber is silently dropped, and the 5-minute re-announce made "the archive
  never got it" indistinguishable from "not yet". So the node publishes, asks an
  archive, and republishes — up to 4 attempts over ~3 min (5 s, 15 s, 45 s,
  120 s) — then leaves the 5-minute loop as the backstop. Withdrawals take the
  same path and matter more: a holder that misses a tombstone keeps serving.
  One that no archive has shown is marked `untold` on this device and told again
  in that loop, twenty a round and in turn, until an archive shows it or a later one.
  A deletion must be newer than all its device signed about the file, and a clock that
  ran ahead for a while has signed times still to come, which no relay takes. So the
  withdrawal then bears two signed times: `timestamp`, the present, by which relays take it in, and
  `upTo`, the day up to which it takes back what its signer dated. Of one signer's records the
  latter ranks (`ranksAt`), at relays, holders and own devices; its age goes by `upTo`
  only once that is past (`datedAt`), so naming a day far ahead keeps no row for ever.
  Record and delete request name the root alone: its blocks come back with the same content, a root never does.
  `O(own files)`, and only while unconfirmed. Since D8 clients no longer
  subscribe to `files`: a second device learns the account's records from
  `GET /files?owner=` (live and `withdrawn=1`, ≤ 200 each) at start, when a key
  is added and on the discovery poll (`NeuronNode.syncOwnFiles`). Once a page of withdrawals
  is full, older ones may be missing from it: then twenty of its own files a sync, in turn and going on
  after a restart where it stopped, are asked about by CID.

**Who holds a file: a list its owner signs** (D32 (a), built 2026-12-26; stand-ins and private files 2026-12-29;
`engine/content/holder-list.ts`, `storage/holder-list-publisher.ts`,
`relay/holder-lists.ts`, `storage/listed-holders.ts`).

- **It names keys, never addresses**, and only holders that passed the owner's
  own probe. A reader resolves a key through that holder's signed beacon, so an
  owner cannot aim readers at an address it picks.
- **It also names stand-ins**, whom the holders call when copies are lost while the
  owner is away (§8.2, item 0), and the hash of the file's other blocks, so whoever
  passes the file on can add none and leave none out.
- **Relays get those of public files only.** Private files have a file record too, so the record is
  no evidence: `announceFile` takes an explicit flag that defaults to "private". A private
  file's list says so in its signed part, goes to its holders alone, and relays and readers refuse it.
- **Sent on change, and once a day regardless** (a relay may have lost it): at
  most every 10 min per file. A smaller set waits until it stayed smaller for one
  lease, counted across restarts (an owner back from an absence must not replace
  ten names with one) — unless half of it is new, for then the old names are the
  bad ones.
- **A list counts for a year** (`maxListAgeMs`, half a tombstone's life; 15 days until 2026-12-29), at
  relays, readers and stand-ins, so a file outlives its owner's absence that long: an old record and
  list replayed after the tombstone retired bring no holder back.
- **Relays** store it by `POST /holders` only beside a live record of the same
  owner no newer than the list, and only for an account whose attested open is
  archived. Removers: the withdrawal (at once in answers, erased by the 60 s
  sweep), its age, the 20,000-list cap, the wipe. Answers and the cap count
  humans, not keys: a main and its sub-accounts get one place. At the file
  store's cap, records of keys without an archived open go first.
- **A reader** probes up to 6 listed holders with its mesh peers first, then
  everyone it would have asked anyway: at most 14 probes for a block. Listed
  holders cannot hold the others back (`fetchInStages`): those are asked at
  1.5 s unless a listed download is moving, at its first stall or after 8 s at
  the latest, and are preferred from then on; under 14 KB/s counts as a stall. The peer that served one block
  is asked first for the next, so trickling holders delay a file once (at most
  about 8 s with one honest source outside the list), not once per chunk. A
  holder that fails or trickles is not asked again for that file; listed
  addresses serve no other file.
- **Each relay's answer is used as it arrives**, so a hung one withholds only its
  own. The UI and the public API share the step (`NeuronNode.prepareRead`).

**Why an archive query, not the DHT.** `kadDHT` in this build is client-mode
only and unused for content, so "use the DHT" is a transport project before it
is an index one; the verified-archive-query path is built and is what G1 and G3
both settled on for the same shape of problem. The DHT remains the better
long-term answer for *provider* records (who holds these bytes) —
`contentRouting.provide` / `findProviders`, with `engine/content/dht.ts` already
modelling it (§14.2). The file index is about *file* records (what these bytes
are), which is the half a bounded query answers well. History: HISTORY.md →
*The global file index*.

### 8.6 Storage backends are pluggable and OPERATOR-CONFIGURED

A storage node's disk is an implementation detail behind one small CID-native
interface (`BlockBackend` in `engine/content/backend.ts`: `has` / `get` /
`put` (returns the bytes added) / `delete` / `bytesUsed` / `list`; there is no
possession-proof method — `list()` is what sweeps and proofs enumerate — and
`available()` lives on `ContentStore`, not the backend). Content is immutable and
keyed by its own hash, so the interface is deliberately *narrower* than an
object-store API — none of S3's mutable-key, versioning, ACL or multipart
semantics apply, and adopting them would mean building a more complex API to do
a simpler job.

| Adapter | Who uses it | Status |
|---|---|---|
| **Filesystem** | default for any server node; the CI target | zero dependencies — the honest bottom layer (`src/storage/fs-backend.ts`) |
| **OPFS / IndexedDB** | browsers | exists (`smoke-store.ts`, `smoke/opfs.ts`) |
| **Packed files** (D33) | a Linux server holding many blocks | built and attacked 2026-12-26, **used by nothing yet** (`src/storage/pack-backend.ts`). Measured on a Linux server's disk (2026-12-31): over the required 1.5× up to 64 KB, not above, and the app's large blocks are 8 MB. So one file per block stays; packing would help only a node with very many small files (research/2026-12-26/pack-bench.md) |
| **S3-compatible client** | an operator who already runs their own S3-style server (floci, Garage, SeaweedFS, Ceph RGW, …) | **opt-in** (`src/storage/s3-backend.ts`, zero-dependency SigV4 pinned to AWS's published vectors); run against floci 2.7.0. Rented storage is refused (DECISIONS 2026-12-27) |
| **Local disk in front of that server** (D33) | the same operator: popular blocks from disk, the rest from the server | in the storage node program since 2026-12-27 (`src/storage/tiered-backend.ts`) |
| **Read-only S3 gateway** | existing tooling reading network content by CID | later, interop only (fits the gateway tier) |

`S3Backend.has()` returns `false` on a network failure as well as on a real
miss. That is harmless for `put` (it skips dedup and re-uploads), but it is not
proof of absence: a caller deciding repair or loss from it would start a repair
against a holder that is fine, so such callers must retry. `TieredBackend` never
answers that way: an unreachable account or a used-up budget throws.

**What a server node puts in front of a backend** (`src/storage-node/`, built and
attacked 2026-12-27; `block-store-served.ts` puts it behind `SmokeStore`):
- `block-store.ts` translates the app's block names to the backends' hex, reads
  only the range asked for, and answers "not found" only when the backend said
  so: any failure to ask is `503`, or an outage would start repairs. A short
  range of a block that is only in the account is asked of the account alone,
  through the same download limit as whole blocks; once ranges would cost more
  than the block, it is fetched whole and kept.
- `space.ts` enforces the operator's limit, which has no default. A push is
  counted while it arrives, and frees nothing until its bytes are shown to be the
  named block. Under pressure only, blocks go released first, then spares, oldest
  first; a leased block goes only when the limit was lowered, and its file then
  stops counting, is reported and answers no check; its other blocks stay as spares
  for a repair to reuse (`SmokeStore.dropLost`). The index is a snapshot plus a journal,
  flushed before each answer. The node refuses to start over an index it cannot
  read, over blocks with no index, or when most indexed blocks are missing (a
  disk not mounted): starting would end every lease.
- A file is leased, and a receipt sent, only when every block is on the disk at
  its indexed size. The node's own uploads are pinned as they are written.
- The filesystem root is pinned at open (device and inode). While it is gone or
  replaced, held blocks answer `503` and nothing is written, evicted, leased or
  forgotten. A block missing from a disk that is there is a loss: `404`, and every
  file listed as held that reaches it is reported, then or at the next start.
- Known limits: a held block is checked by size, not by hash, so damage of equal
  length is found only by a reader; when one of several provider accounts on a
  server lapses, every lease held there does; blocks under 4 KB can take more
  disk than they are charged; adopting blocks without an index reads each one
  whole. The defaults for time, memory and parallel pushes are ASSUMED.

**The operator's own S3-style server behind a node** (`src/storage-node/program-account.ts`, 2026-12-27;
tested against a fake S3 server on Windows and Linux, and against floci,
`research/2026-12-27/own-s3-server.mts`). "Account" in the code means this server:
- **Rented storage is refused** (`ownNetwork`, `program-config.ts`): the address must be on this machine or a private
  network. This keeps honest setups to the rule; it proves nothing, since a proxy at home can hide a cloud. Such a
  copy therefore passes the same timed check as a disk (D22). MEASURED on floci, one PC: 100 chained questions
  1.05 s, slowest of nine 1.57 s, with every block on the server.
- Every setting is the operator's; only the limits have a default, which is none. The key comes
  from a private file or from systemd, never from the settings or the environment, and
  reaches no log or status. Plain `http` needs an explicit yes unless it is this machine.
- One node per bucket and prefix: `init` writes an object naming the node, and `run`
  refuses another's before it lists anything.
- A limit, when set, is hard, and survives restarts, kill -9 and a clock that jumps. Used up, the
  node keeps everything, serves what is on its disk, answers `503` for the rest and says
  it is paused (§8.2). A share is kept back for listings and for the manifests of the
  files it holds, by which owners check it.
- **A listing never deletes or ends a lease.** A block it leaves out, or gives another
  size, is held as the index says until two reads of the block itself deny it.
- An account that does not answer stops the start before anything is touched, and it is
  retried; so is a wrong clock, which a board without a battery has at boot. A refusal
  only the operator can lift exits 78. A start that listed the account but failed later
  spaces the next listing, or a relay outage would spend the write limit on listings.
- Servers sharing one account count as one copy (§8.2). The object that says so is read past
  the account's health figure: a key limited to its prefix is refused there and serves all the same.
- Known limits: anyone reading cold blocks can use up the account's limit (§13 S69); each
  start lists the whole prefix; a bucket with Object Lock will not work.

**What a server node remembers** (`src/storage-node/`, 2026-12-27, tested on a
Linux disk): the network layer reaches its records
through `network/node-records.ts` and its small values through `network/kv.ts`;
the browser's IndexedDB and localStorage stay the defaults.
- `journal.ts` / `file-records.ts` keep both in a snapshot plus a journal. A save
  resolves once it is on the disk (about 5 ms, MEASURED on ext4 in WSL), and every record read
  back is checked, a block against its hash. An unfinished last write is dropped and kept beside the
  file; anything else unreadable, missing or older than its pair stops the
  start. A failed write stops the program.
- `data-dir.ts` creates a directory only when told to initialise one, refuses one that
  is missing, unmarked or has lost its records, and lets one process hold it (Linux and Windows).
- A server gossips a block only once it is saved: one that peers hold and a
  restart loses forks its chain. A browser gossips first, as before.
- `headless-node.ts` runs the app's node on these, one per process. Its key joins
  the node only once the relays confirm the chain on disk (`engine/core/head-check.ts`);
  a mark kept outside the data directory says that the key has published.
- The reset epoch is the one a majority of its relays state. Records with no epoch
  take it; any other number stops the start, and nothing is wiped: one relay's word
  must not cost a server its chain. After a real reset the operator starts afresh.
- Known limits: every record is held in memory; a peer asking for a chain is
  answered from the ledger, so it can see a block a few milliseconds before it is on disk.

**When a server may write its own chain** (`network/node/own-writes.ts`, 2026-12-27; the browser sets no gate and
writes as before). A block is created only once the one before it is on a majority of the server's relays, one write
at a time, from creating it until it is saved. This covers what the node writes by itself (registrations,
commits, checkpoints) and its commands.
- A block short of the majority is sent again and asked about after 2 s, doubling to 5 min, also when nothing more is
  to be written. Each refusal is logged, and the status tells a waiting node from an idle one.
- With three relays (since 2027-01-01) the majority is two, so one may be down. With two it was both: the server wrote nothing while either was down.
- A claim needs the chain's head stated by enough relays. That number carries no proof, so one configured relay that
  overstates it stops the claims, and only the claims.
- A failed save is logged and never thrown, and an unsaved block is not sent.
- **Two copies of one disk running at once** (a cloned machine, a backup beside the original) pass the start check for as long as neither
  writes, and a server writes only when its offer changes. Their presence beacons show it (`headless-twin.ts`, 2026-12-31): the key signs
  them, and the address in them is new at every start. A server asks its relays for its own beacon every five minutes; one under another
  address, signed again after this start, is another copy that runs. The greater address stops with exit 78, the other serves on; a relay can
  hide a copy, never invent one. Two copies started together found each other after 15.0 minutes (MEASURED, one run on a local relay; within 25 in every simulated order).
- Not covered: a write in those first minutes, before either has seen the other; the app's own create-then-submit calls
  (`neuronchain-api.ts`, `src/ui/`), which a server does not make.

**The program** (`headless-program-main.ts`, `npm run storage-node -- init|join|run|status`; operators:
[STORAGE-NODE.md](STORAGE-NODE.md)). Blocks on its disk, or on the operator's own S3-style server behind it.
- Its directories carry markers that only `init` writes, so a disk not mounted never reads as a first start. The
  block and index markers name one node, and both directories are locked: two nodes never share a block directory.
- The offer must fit the disk less 256 MB (ASSUMED), and is refused below what is leased for files. The disk is
  measured every 10 s, and below 256 MB free the node takes in nothing new.
- It exits 78 on what only the operator can fix (settings, a network reset, a lost chain, key or index), and the
  service does not restart it. Everything else exits 1 and is retried without a limit, spaced up to 5 min:
  a start limit would turn a relay outage of minutes into a stop for good. A relay's claim that the chain is
  behind or different is in the second group, so that one lying relay cannot stop a node for good.
- **What a server earns is its owner's from the start**: a person's pay is one sum for all their devices, collected by the main account (§9), so the server's
  chain holds its registrations and nothing else. `status` shows what the relays say so far.
- Known limits: a file that lost a block is reported
  again at each start; it cannot tell whether it can be reached from outside; there is no way to hand copies over and
  leave; its peer ID changes at every start.

**What an account may cost its operator** (`src/storage/transfer-budget.ts`). A
request is counted before it is sent, so many readers at once cannot pass the
limit together, and a crash over-counts, never under-counts. No limit has a
default: `S3_LIMIT_DOWNLOAD` (e.g. `500GB`), `S3_LIMIT_READS` and `S3_LIMIT_WRITES`
are each a number or the word `unlimited`, and a missing one is an error; `S3_LIMIT_PERIOD` is `month` or
`day`. A tenth of the download and write limits is kept for listing and
deleting. `S3_MAX_OBJECTS` (10 million) bounds a listing. Known limits: the count
is one node's, so nodes sharing an account each need their own share; HTTP headers
are not counted; a request the platform repeats by itself (status 421) is counted
after the fact.

Account secrets stay on the node: never in a log, a record or a browser page —
no error, logged or serialised backend carries the keys or a signature
(`s3-backend.test.ts`, "account secrets stay inside").

**Known limits of the packed store:** a pack whose first 24 bytes are damaged
stops the store from opening, and there is no repair tool; another program can
still fill the disk; `bytesUsed` counts data, not headers, so very small blocks
cost more disk than it says.

A browser page can read and push blocks to such a server over WebRTC
(`src/storage-node/rtc-adapter.ts`;
research/2026-12-26/storage-node-browser-proof.md) — a proof, used by nothing in
the app.

> **Constraint (Lucian, 2026-08-10): any S3 adapter or gateway is MANUALLY
> CONFIGURED by the node operator — never a default, never auto-discovered,
> never assumed to exist.** The protocol must run with every node on plain
> local disk. This is the same "no required party" rule the participation model
> states, applied to storage backends: borrowing a provider's elastic disk is
> one operator's private choice, so no provider can become load-bearing for the
> network, and an operator who attaches one is still bound by the lease rules
> above (declared capacity, proven custody, repaired around when offline).
>
> **Narrowed 2026-12-27:** only a server of the operator's own. Rented storage
> (Amazon and the like) is refused: people earn with their own disks.
>
> Corollary for reviewers: nothing in the core may *require* an object store to
> be present, and no default config may point at one. We do **not** implement
> an S3 server — that is commodity work with mature free implementations, and
> it competes with the lease/repair logic that is the actual novelty here.

### 8.7 Custody follows coverage (D2)

What an account stores is its own chain state (§9 → *The storer's fee in
escrow*), and so is until when it is paid for: `coveredUntil`
(`core/storage-lock.ts`), the last whole day the lock of the latest checkpoint
pays for, or three days of grace for what was added since. Before that instant
every committed file is covered; after it the account is *lapsed* and only its
**free prefix** is: the files, oldest publish first, of which others keep no more
than is free for it in all (10 GB, or 1 GB for who gives no space, §9; `coveredFiles`, the same positional prefix one Merkle-sum
proof shows).

What lapsing does, and does not do:

- the owner's repair loop skips uncovered files (`StorageCommits.isCovered`,
  called first in `retryUnconfirmedDistributions`) — no new placements, no
  releases; the holders keep their copies as uncounted spares until disk
  pressure reclaims them (§8.2), so a top-up usually finds them still there;
- nothing is deleted, nothing is owed for the lapsed time, and nothing stops
  the account transacting;
- a modified client can ignore this. What binds it is the lines (§9): the relays
  take none past what the lock pays for and what is free, and a holder keeps
  a file on no line only while there is room (§13 S36).

---

## 9. Storage economy — the storer pays the people who keep the files

[DECISIONS.md](DECISIONS.md) has the decisions with their supersessions; the full design with what was attacked and changed is
[check-to-payment.md](research/2026-12-29/check-to-payment.md). Until 2026-12-29 a read minted UNIT on receipts the reader signed
(HISTORY.md §5.2). Now a read pays nothing and storage mints nothing: UNIT moves from the storer to the holders, and a part is burned.

**The price** (`content/storage-price.ts`): 1 UNIT for a GiB somebody keeps for 30 days. What counts is what others keep for the storer, all of them together: ten times the file in copies, a little over five times in
slices (`network/storage/kept.ts`). `storedBytes` on the chain is that sum, not the size of the files. It follows from each file's size and from one signed word in its record, `slices`, so two devices of an account find the same. Ten GiB kept are
free, which is 1 GiB of files in copies and nearly 2 in slices. While a file changes over the larger of the two counts, for so much is kept (`storage-manager.ts` → `restate`). When the sum changes by itself, as
when people leave and files go back to copies, only the device that wrote the account's last commit writes the next; another one waits two weeks and some days of its own, for two
blocks at one place freeze the account (`storage/storage-commits.ts` → `settle`). Less than stated is said at once where it ends the fee, else just before the lock is refilled. On the chain that is per account; what the relays list is free once per person, and a tenth of it for who gives no space (*Empty space*, below). It was chosen by fleet
footprint (1 GB of files is about 1.1 % of the world's storage at 10¹⁰ humans, against 11.4 % for 10 GB of files), and a floor can be raised later but not lowered
without billing people for what they were told was free. Amounts are integers of milli-UNIT: the fee rounds up, pay rounds down.

**The fee stays the same however full the network is** (decided 2027-01-01): only more space ends a shortage. How full it is, the referees do count: the person in the middle, by what each was shown to keep, 30 GB a person at most
(`fullOf`); each states it with its day, the least counts, and below 20 people nobody can say. From that number alone they take no more lines while it is too full (§8.2, §13 S86).

**From a check to pay.**

1. *Lines.* Every owner, what is free included, signs, for each holder and for each of its own devices that publishes, `(number, root over the files, bytes)`,
   and leaves it with every referee (`relay/day-pay.ts`; `network/storage/owner-lines.ts`, `line-book.ts`). Block names in it are made from
   a secret of the pair, so a referee learns who stores with whom and how much, never which files.
   The lines of an owner whose lock pays nothing that day are free: not on the shelf that is paid (*The free files*, below). They end after 400 days, so the app signs a line again after 180.
2. *Shelf.* Each morning a holder signs one root over all its paid lines and gives it to the referees, who make it again from their own lines.
3. *Checks.* Three people are drawn a day for each holder, by a number nobody can choose (`content/checker-draw.ts`, `day-check.ts`); two
   passes make a paid day. Below 20 people, counted by the accounts opened before that day (`humansOn`), the referees check instead (`relay/own-checks.ts`).
4. *Statements.* An hour after midnight each referee signs once whom it would pay and what each storer's fee was. One that has restarted, or that no app or storage node
   reached for more than five minutes (its line was cut; it signs nothing while that lasts), waits an hour and a half first, from its start or from the first request that comes again,
   for checkers tell it again each hour what it missed, and a statement without those results would cost their holders the day at all of them. It also waits an hour and a half from when it knows who was drawn, which a restart makes it forget and a cut between the relays keeps from it: it takes no result before, and needs every other referee for it. An hour and a half before the next midnight it signs in any case, with what it has: results of a day whose draw, or whose line, came back later than 21:00 UTC may be missing, and those told in vain in a shorter cut. The count of the checks, the passes it writes down and, an hour later, who gives enough follow the same rule (`relay/day-over.ts`). It does not bring back a shelf that never reached it that day. Paid is what all of them
   name; a fee is the least of theirs (`content/day-pay.ts`). A day without a number, or that a referee missed, pays nobody and the fees go back.
5. *Close.* After 30 days each person has a row: earned, paid to others, back. What a person's devices earned first covers what its own storing
   paid others (space for space, a byte kept for a byte kept, 100 GB at most); a tenth of the rest is burned (`closeRow`).
6. *Collecting* is two fields of a checkpoint, `paid` and `paidThrough`, like the UBI share. Only a person's main chain collects, and pay not
   collected within 36 periods (three years) expires: nothing is written for it. The Storage tab and a server's `status` say what waits for the main account and until when.

**What failing costs** (DECISIONS 2026-12-27 and 29). A wrong answer or two shelf roots for one day make a failed day. Seven in a period (`FAILED_DAYS`) burn that device's pay of the period, not the person's
other devices'. Hanging up proves nothing, so it takes no money: a device that was there most of the day and did not pass, on seven of the last 30 days, puts its person at the end of every
list of holders for new files, when EVERY referee says so (`MISSED_DAYS`, `intakes.ts` → `isOut`). A day counts only if at least half of the devices that were there passed, so a fault of the relays blames nobody.

**The free files** were looked at by their owner alone. Since 2027-01-01 a holder lays a second shelf, over its free lines, one day a week, and the same people or relays walk it in the same way. The day is drawn from
the day's number (`isFreeDay`), so it is known that morning and not before: whoever keeps them for that day only must fetch all of them again each week. `kind` is under every signature (`day-check.ts`), so no shelf
passes for another. **Nothing is paid or lost by it:** each relay keeps the last one of each holder for 30 days, with the one of the day before, which may not be counted yet, and logs how much was shown (`countFree`). What passed is part of how far an offer of space is believed when files are placed (§8.2); with empty space (next) it is what the free gigabyte asks for, too.

**Empty space** (D36, 4; decided and built 2027-01-01; [space-check.md](research/2027-01-01/space-check.md)) is shown every day, however full the network is. A device fills what it offers and nobody uses, with its files for others up to nine tenths of 12.5 GB, with *filler*: blocks of 8 MB
worked out from its own key by a chain that many cores do not make faster (`engine/content/filler.ts`). It signs a third shelf over them each morning, `kind` `filler`, which the same people and relays walk in the same way (`network/storage/filler-keeper.ts`, `signed-shelf.ts`).
- *Files come first.* Filler is no block: not counted as used, not listed, given to nobody, in a folder of its own. What files took goes when the next shelf is signed; at once when files and filler would pass the offer, or when a write finds the disk full, and the write is tried again; on a server it is looked at every ten seconds. It goes with the device's last account.
- *It costs little.* Nothing is made in the app's first ten minutes; then half a processor in a worker, about an hour once. Nothing on the chain, nothing in gossip: one shelf a day to each relay.
- *A lie proves itself.* Every block is under the signed root before the number is known. The checker makes one of the blocks it was led over again; one that is none is sent with the result, and each relay makes it itself before it believes that (`relay/day-checks.ts` → `lookAtLie`). Nobody can accuse anybody by word.
- *The holder does not choose the moment*, or one disk would show the space of several people in turn: a shelf that comes, or is first asked about, with under three hours of its day left is not checked; who does not come for the number within 72 minutes of the moment drawn, or hangs up on a drawn person, has missed the day; and each day counts for itself. Left: some three accounts a disk, on alternate days.
- *What follows* (D36, 4; `relay/gives.ts`, numbers in `engine/content/gives.ts`): who shows under 10 GB, files and filler of all their devices together, on 20 of 30 days is told, and 60 days later has 100 MB of files free in place of a gigabyte; a proven lie is told at once. The notice is taken back after seven good days in a row with fewer than 20 short of the last 30, and who had only the small part has the large one by the same seven days, not by an offer; the next one is two weeks. Who offers under 12.5 GB and
  never offered more has 100 MB from the start. Each relay counts for itself and names those people in its statement of the day (`small`, `day-pay-v4`); only whom ALL of them name has less (`agreedSmall`), so one relay can take nothing from anybody, and one that lost its disk can only be generous.
- *Where it bites.* Not on the chain, which takes no fee for the first 10 GB kept of any account and must not depend on what relays counted. The relays list less (`relay/day-pay.ts` → `mayHave`, `freeOf`): what the account's lock pays for, and what is free for its **person**, once for all their accounts. Who has less free
  and wants more reserves the difference on top (`storage-lock.ts` → `whenFree`): 2 GB of files, 20 GB kept, with 1 GB kept free takes a lock of 29 GB and pays for 19. The app learns it with its daily question (`MyPay.free`, `less`), two weeks ahead for the lock, and says so on the storage page.
- *What ends first.* Nothing for a week after all relays said so. Then the lines over what may be listed end, no more than must, newest first, and those of an owner's later files before the others: each device gives a holder two lines, one for its files within the first 100 MB and one for the rest (`restOf`).
  The account of a person that uses least of what is free keeps its part first. A line that ended is not taken back while there is too much. Nothing is deleted: the files become spares. Who takes all lines away is still named for half a year, or they would begin with 10 GB again. The app gives only lines that every relay
  takes (`owner-lines.ts` → `Takes`): two accounts of a person may each have come first at another relay. Attacked twice as built (2027-01-02). What remains: whoever shows space on some eleven days of thirty has the large part, which is the rule itself (20 short days of 30); an offer shown to one relay at a time brings no more than one shown to all, for a relay that has named somebody gives the large part only for a week of space shown (`namedHere`); and past 20,000 people without space (`MAX_STATED`) those with the highest keys are not named.
- *Open.* A node with an account behind its disk (§8.6) offers space that its disk cannot show, so it shows none. Somebody passes about the share of days that their device is on: on for under some two fifths of the time, they have less free (the app says: leave it on). A day of its own for each holder would only move that, and help who is on just in the last three hours of the day (UTC). When the device that wrote an account's last commit is lost between the day less is free and the lock that pays for it, no other writes that lock (two would fork the chain): a file added or deleted makes another device the writer. Free files of one owner count for 1 GB at most, paid ones in full. Beyond 12.5 GB nothing is shown but files.

**How long devices are on** (`relay/presence-history.ts`, D36, 2027-01-01) is measured by each relay for itself, before anybody decides whether files can be kept in pieces in place of whole copies.
For five weeks it keeps the half hours in which each device that offers space was heard, leaves out those in which the relay itself was down, and once a day logs sums: the share of time on by kind of
device (`kind`, its own word, unsigned), the longest absence, and how often ten copies or fifty pieces on devices drawn at random would have had too few on. The rows say when a person's device is on, so no endpoint shows them.
What it does say, signed and with the answer about who was given files lately (`got-lately-v4`), is how many people have a device that was on for 60 % of the last week (`steadyOn`) and which of the devices asked about are such; the app takes
the middle relay's word (`storage/intakes.ts` → `steadyPeople`, `isSteady`). Nothing rests on it yet.

**Files in slices** (docs/research/2027-01-01/pieces.md §10). Each 8 MB part becomes up to 70 slices of a tenth of its size, each at another person, and any ten make the part again (`engine/content/slices.ts`): about five
times a file's room instead of ten, once some 80 people are steady. A slice list (`smoke/slice-list.ts`) names all slices. It is a block of its own, open, so that a stand-in can make lost ones of a file it cannot read; the manifest does not name it, or an old file could change over only under a new address.
The storer keeps no slices: it makes them when a holder fetches one (`smoke/slice-source.ts`), at most eight groups of four at a time, and only for a number just given to somebody. The owner's request names the holder's number, and its list of holders everybody's, none twice.
A reader puts a part together from any ten (`smoke/slice-reads.ts`) and holds it against the name in the manifest. The hourly question asks every holder for the same range of its own slice, and the answers must fit each other (`storage/slice-checks.ts`). With the owner away the holders ask each other the same, and with forty or fewer left a stand-in makes its own slice from ten others. The owner lets its copy go once 41 people have shown theirs, and puts a part together again only for somebody it has just given a number. An old file changes over when enough people are steady, and back when too few are (`storage/change-over.ts`); the old signed list stands until the new holders are complete.

**Made-up files** stored within a group cost it no disk. The swap would pay for them, so it goes before the burn for the first 100 GB kept only (`SWAP_MILLI`); past that a tenth of what the group pays itself is burned.
Its other use, thinning out the walk over the strangers' files, is bounded by the owners' own weekly look at each file (DERIVED, `sim/self-made.ts`).

**A file on no line** is a spare (`network/storage/room.ts`, §13 S36): not counted, first to go, a tenth of the offer at most. The copies of a popular file past its ten live there too, those read last stay longest. A line that only some relays show makes a file age ten times slower, and not at all when many people's are missing.

**The fewest blocks** (Lucian, 2026-12-29: "keeps the blockchain smallest and fastest"). Pay comes in with any checkpoint that is written anyway.
One is written for it alone only before a payment the balance does not cover without it, or when the oldest period is about to expire and
the sum is at least 0.1 UNIT (`network/node/checkpoints.ts`). It may fund the storage lock of the same checkpoint.

**A read still counts, but not for money.** Every read path of the app goes through `SmokeStore.readBlock`, which reports to the `ReadObserver`
StorageManager installs: a served block says its holder is alive, if that holder proved the address (S35) and is not this device
(`noteServed`); a read of a file is demand for it (`CustodySignals.recordRead`); one that failed re-places the file at once. The mesh is
asked first and registered holders only on a miss, so popularity adds capacity.

| Rule | Where | Enforced |
|---|---|---|
| Every linked block carries the account's `storedBytes` unchanged except on a `storage-commit`, whose `storageCharge` is exactly three days of what it adds | `chainStepError` → `raiseFee` (`engine/core/chain-step.ts`, `content/escrow.ts`), on held chains and light (G2) claims | **consensus** |
| The storage lock drains by the day at what the checkpoint before reserved; it takes in only shown balance, gives back only what is above a month's fee, and reserves more than is stored only over a month's fee | `checkpointBlockError` → `storageFieldsError` (`engine/core/checkpoint.ts`) | **consensus** |
| `paid` is new balance, and `paidThrough` only rises | `checkpointBlockError` | **consensus**, on k referees' signatures |
| The amount of `paid` | each referee, from the rows all of them signed (`relay/checkpoints.ts`) | **k referees** |
| A block of a type with no rule is refused, whatever balance it names | `checkLinkedBlock`, `isBlockType` | **consensus** |
| A `storage-commit` has a 64-hex Merkle-sum root, a file count, no bytes without files | `storageCommitError` (`ledger/engine/block-rules.ts`) | **consensus** (shape) |
| Lines of an owner, those given up in the last two days included, say together no more than what its lock still pays for (from 90 % full until below 85 %: no more than it paid for when the relays learned of that) and what is free for its person, once for all their accounts: 10 GB, or 1 GB for who does not give 12.5 GB of space by the word of all relays; a person changes 6,000 a day at most and has 4,000 | `relay/day-pay.ts` | **k referees** |
| The committed `storedBytes` equals what the account has others keep | `storage-commit` (declared) | **declared**, limited by the lines (S36) |
| Custody follows coverage: a lapsed account's files beyond the free prefix are not repaired | `StorageCommits.isCovered` | owner-side; a holder keeps what is on no line only while there is room (S36) |

**The storer's fee in escrow** (DECISIONS 2026-12-28 and 29; replaces D2's charge
on every block). The storer is the *owner* who asks the network to keep bytes.
A `storage-commit` block carries the publish record's Merkle-sum root
(`content/publish-commitment.ts`; leaves in the owner's priority order, oldest
first), its file count, and the total in the block's `storedBytes`, which every
later block carries forward. The fee, 1 UNIT per GiB kept beyond the free ten per 30
days, is a field of the account's checkpoints (`content/escrow.ts`,
`core/storage-lock.ts`), so neither locking, draining, taking back nor collecting
costs a block of its own. Each property is tested (`ledger/storage-lock.test.ts`,
`relay/unseen-locks.test.ts`, `sim/escrow.ts`):

- **Added bytes burn three days at once**, at the commit (`raiseFee`): copies are
  made before the next checkpoint, and nobody stores for those days, deletes and
  begins again.
- **A day costs what the checkpoint before it reserved**; nothing later changes
  it. The days are the cosigners', never the storer's, so a delete dated back
  skips nothing (S37 closed).
- **`reserved` may be more than is stored.** The part no holder earns goes back at
  the close, so small uploads need no checkpoint each. The app reserves a quarter
  more, locks 90 days and refills at 30. MEASURED (the test): a store growing from 3
  to 13 GB of files over 300 days wrote 12 checkpoints or fewer.
- **It takes in only shown balance** (`balance − pending`): D16 credit could else come
  back out as good UNIT. It gives back what is above a month's fee for what is reserved.
- **A checkpoint kept back pays nobody twice.** Each relay writes down what it signed
  about a lock before it signs (`relay/unseen-locks.ts`), and a close pays a day
  from the least of the chain's lock and those (`closedOn`). So only the account itself
  may ask for a cosignature (`checkpointAskPayload`). The first design had the account
  sign first; that left half-signed blocks that could fork it.
- **Not debt.** What runs out is coverage (§8.7).

The owner's client commits from the device that changed the record, debounced into one block per upload session
(`StorageCommits`, `network/storage/storage-commits.ts`); a record adopted from another device is that device's to commit
(a second writer forks the chain).

**Supply.** UNIT is created by the **1M UNIT free mint per verified human** (`VERIFICATION_MINT_AMOUNT`) and by nothing else; the UBI share
and storage pay move what exists. Storage destroys a tenth of what is earned beyond one's own storing, three days' fee of whatever is added,
and pay nobody collects. How much that is depends on a population nobody has measured. Bonding is **capped and locked**
while bonded, so securing the network has a real opportunity cost (locked
mint) — and today **nothing offsets it**: no reward reaches a bonded
validator, and incentive payouts are listed as unbuilt in §14.5.

---

## 10. Identity and key custody

Current limits: per-relay plaintext face DB with **no global dedup**
(`relay/face.ts`, `FACE_DB_FILE` / `findMatchingFace`) — more relays = weaker
Sybil resistance; O(n) linear face matching; biometric uniqueness is
statistically + legally untenable at 10B. (The legacy ledger's hash-only Sybil
check went with `DAGLedger`, deleted 2026-09-23.) This layer warrants the most
adversarial testing of any component in the system.

### 10.1 Nullifiers

A nullifier is a per-human tag — the same human always maps to the same
nullifier — so the engine can enforce one-human-one-account *without* storing
the biometric. The attester assigns a random `nid` to a face the first time it
sees it; the per-account nullifier is `nid#index` (`FACE_MAX`=1 on mainnet →
only `nid#0`, =3 on testnet for dev). Since D14 the relay that judged the camera session mints it after its own
1:N match, and the spot-checking relay signs over that judge-signed nullifier
(it arrives inside the judge's receipt), never over one the client chose. The
engine derives `commitment = hash("identity {nullifier} {accountPub}")`. A **used-nullifier
registry** that rejects reuse exists
([`src/engine/core/identity.ts`](../src/engine/core/identity.ts)), but only in
memory on the device that creates the account, used by
[`src/ledger/engine-ledger.ts`](../src/ledger/engine-ledger.ts) `openAccount`
alone. The `open` block carries the commitment and attestations, never the
nullifier (a public nullifier/registry is D0b, unbuilt). What consensus does
check since D0 (2026-12-19) is that k trusted attesters vouched for **this**
account key on **this** network at the open's time (§10.2) — so an open can no
longer be self-attested, copied from another account, or replayed across
networks; "1 face → 1 account" beyond that is still the attesters' face DBs
(S6).

`.relay-face-db.json` is a **per-relay, local** artifact (face → count), with
**no cross-relay dedup**: run N independent relays and the same human gets N
distinct `nid`s ⇒ N nullifiers ⇒ N accounts that all pass engine dedup. The
engine only dedups a *given* nullifier. (Open finding S6, §13.)

### 10.2 Attester quorum

**Attestation v2** (`engine/core/attestation.ts`, D0): an attester signs,
length-prefixed, `("neuron-attest-v2", network, type, typeVersion, accountId,
claimHash, issuedAt, expiresAt, attesterPub)`. Network and account are signed
but never carried — the verifier supplies its own network and the block's
`accountId` — so a copy onto another key or network fails the signature. The
relay issues it from its own clock with a 15-min window
(`MAX_ATTESTATION_TTL_MS` = the challenge TTL). v1 is not accepted anywhere.

**One open rule** (`engine/core/open-identity.ts` → `checkOpenBlock`): genesis
shape, exactly `MINT_AMOUNT`, ≤ 8 attestations, no repeated attester, and k
distinct **trusted** attesters with per-type minimums — one
`personhood-judged` v1 and k − 1 `personhood-spotcheck` v1 (D14, §10.6), so two
judgements, a judgement plus a retired `personhood`, or one relay signing both
roles never pass — each window (≤ 15 min) holding `open.timestamp` (T5). It runs in `EngineLedger.addBlock`
(`checkGenesis`), in light verification (`verifyAccountHead`, so every G2
packet and mint proof) and at relay admission (`archiveEngineBlock`, on ingest
and on reload). It is pure in the block and a static policy, so replay order
cannot change its answer, and it never reads the local clock. The author
(`openAccount` → `authorOpenIdentity`) drops untrusted attestations and dates
the open `clamp(now, max issuedAt, min expiresAt)`, so a slow PIN step or a
skewed device clock still yields a valid open; it also means an attestation can
be used late by backdating — T5 bounds the window, not the publication time.

**Trusted set**: baked per network, flat, k = 2 as a network constant
(`engine/core/trusted-attesters.ts`: the two cloudify relays' attester keys —
CLOUD.md → *Baked attester keys*). Never operator-listed or read at runtime: a
node with a different set or k would disagree on which opens exist. A dev
server may lower k (`REQUIRED_ATTESTERS`) and, under `serve` + `LOCAL_ONLY`
only, trust the local relay's key (`__DEV_ATTESTERS__`); a build floors k at 2
and refuses a dev key. Changing the set = new build + wipe. Admission on the
relays is defence in depth; each client's `addBlock` is the gate.

**Slot binding (F1)**: a relay binds each face slot to the first account key it
attested (`FaceEntry.bound`) and never re-issues it for another key while it is
bound; only that key may retry (same slot, same nullifier).

**Face slots — when one is given back** (`relay/face-slots.ts`, 2026-12-20).
An attestation is a capability: T5 bounds its window, not when an open using
it is published, so "no open arrived in time" proves nothing — a slot freed on
a clock let one face stockpile complete pairs and publish them later,
backdated. What does prove a key can never open: an open needs a
`personhood-judged` and a `personhood-spotcheck` from two different trusted
attesters, and a checker signs only on a judge receipt younger than
`MAX_ATTESTATION_TTL_MS`. So each binding records its role and date
(`FaceEntry.meta`): a CHECKER binding (this relay signed the second half) is
held for good; a JUDGE-only binding is given back once its window + 60 s has
passed, no open is archived here, and every other attester of the pick set
signs, after that window by its own clock, that it holds no spotcheck for the
key and has no session for it in flight (`GET /judge/held`). Its index (and
nullifier `nid#i`) is reused. Fail closed: an unreachable, stale, forged or
in-flight answer keeps the slot. A binding written before this rule has no
role: it is dated at load and given back only if the peer holds no binding for
the key at all. An archived open marks its binding complete; an open that
arrives for a key whose slot was given back re-takes the slot and suspends
every further release (a peer statement was false). Bound per relay and face:
**honest peers — keys that can open ≤ `FACE_MAX`, exactly as before** (every
openable key holds a binding on both attesters; ⌊N·F/k⌋ across relays, S6);
**a lying peer — ≤ `FACE_MAX` + one per day** (releases are spaced
`FACE_RELEASE_SPACING_MS` = 24 h per face, and each still costs a live judged
session here). **With k > 2**
(S58, 2027-01-01; not in use, k is 2) a set is one judge and k − 1 checkers, so an
attempt can stop after two of three signatures: then a checker's binding is given
back like a judge's, once the others' signed answers add up to fewer than k − 1
spotchecks. A checker counts spotchecks alone, for it held its judge's signed
receipt: a judge that later denies its own frees nothing. Not covered: a pair that DID complete (the client failed at the
PIN, share store or publish step) keeps both slots, because a usable pair
exists — so the client retries with the same key (F1's retry path,
`src/app/signup-attempt.ts`, 2026-12-20): the attempt's key is sealed at rest
like the wallet's (per network) before any relay sees it and survives a
reload; within the attestation window minus 2 min, a same-page retry under the
same username also reuses the attestations (no new camera session — the face
map is a biometric and stays in memory). The account enters the wallet the
moment its open is signed, before anything is published, and the attempt then
ends; a key this device holds an open for is never reused (a second open is a
fork). Tests: `relay/attest.test.ts` (a reused key never adds a slot, nor
carries one to another face), `e2e/signup-retry.spec.ts`.

The attesters are still few, run by one operator, and do not share a face DB,
so two failure modes are reduced rather than removed:

1. *Availability* — attesters down ⇒ no new accounts can be created (existing
   accounts and payments are unaffected; only onboarding stalls).
2. *Trust* — the attester decides who is a unique human. A compromised/malicious
   attester can sign attestations for fake humans ⇒ mint unlimited nullifiers ⇒
   break one-human-one-account. Because consensus is age-weighted **personhood**,
   breaking identity breaks consensus (§5.3).

Acceptable for testnet; **must** become quorum across genuinely independent
operators + federation + global dedup before production. History: HISTORY.md →
*The single-attester SPOF*.

**How many people there are (D29, built 2027-01-01; nothing rests on it yet).** Each relay keeps an append-only log of the opens it *judged*
(`engine/core/open-log.ts`, `relay/open-log.ts`) and signs its length and root once a day, some 140 bytes. The open rule asks for one judge, so every
attested account stands in one log and the lengths add up to their number, without any node holding them all; an open with two judges goes to the lower key.
`GET /open-log` shows a day's head for 60 days, and one entry with its path of hashes, so a person can prove that they are counted. Once a day each relay
writes one `[Humans]` line: the sum, its own archive's number beside it, and what 20 drawn entries of every other log turned out to be. A missing relay gives
*no number*, never a smaller one. What it does not show: two accounts of one person are two (§13 S6), and an account that signed two opens, each judged by
another relay, stands in two logs; both make the sum too high, never too low. A relay can still pad its log with people it invents and attests with a second
relay: that is the attester quorum's own limit, not this log's.

### 10.3 Key custody — the v3 split and the recovery gate

**Keys are sealed under `XOR(faceBytes, pinBytes, shareBytes)`** (`pinVersion=3`,
2026-08-15; the only kind the code reads), with the 32-byte recovery share held ONLY by the attester relays,
nid-bound, under server-side exponential backoff. The share is Shamir 2-of-n
across the attesters (`src/core/shamir.ts`); since 2026-12-20 **each custodian
releases its share only on its own judgement of a live session** (D14 recovery
step, *Recovery release* below) — no endpoint takes a client descriptor. Devices
cache the share after proving themselves, so relays are needed for fresh-device
recovery only. Key blobs move over targeted `POST`/`GET /keyblob` only (§7) and
are signed by the account's engine key, so only the owner can replace one (S25).
The relay side is `relay/recovery.ts` (store, gate, `releaseOnJudgement`),
`relay/judge/` (the sessions), `relay/keyblobs.ts` and `relay/routes-identity.ts`;
CLAUDE.md → *Identity* keeps the one-line rules.

**Accepted risk: the device's share cache is plain IndexedDB**
(`pin-crypto.ts`, `recoveryShares` store). The cache exists so PIN and face
changes on the owner's own device need no relay round trip — otherwise the
relay would be a required party for daily use, not only recovery. A stolen
unlocked device therefore holds blob + share, leaving the PIN as the last
factor: the pre-v3 bar, but now only for an attacker with physical access
rather than anyone on the network. Sealing the cache under the PIN would buy
nothing (the same attacker brute-forces it offline) and would break PIN change,
which needs the share to re-seal the blob under the new PIN.

Design rule that must survive any future rework: **no combination of factors
stored inside one public object can exceed the strength of its weakest factor**
— at least one factor must live with a party that can refuse to release it.
(History: HISTORY.md → *The v2 combined key*, which was PIN-strength only.)

### 10.4 Target design

- **Typed attestations** — *built*: a `TypedAttestation`
  (`engine/core/attestation.ts`) carries its attester, type, type version, claim
  hash, window and signature, so an open block can require a **quorum of
  heterogeneous attestations** (e.g. ≥1 personhood + ≥1 stake), counted by
  `checkQuorum` inside the open rule (`checkOpenBlock`, §10.2).
- **Global dedup via an on-chain identity-commitment registry.** Replace per-relay
  face DBs with a single **commitment/nullifier set** (one identity → one
  nullifier), optionally zero-knowledge so the raw biometric never leaves the
  device. Uniqueness becomes global and privacy-preserving, killing both the
  cross-relay Sybil bypass and the plaintext-biometric legal exposure; ideally a
  ZK-derived nullifier so no attester is trusted to assign `nid`. *(Not built.)*
- **Biometric becomes one optional provider** behind the attestation interface,
  alongside proof-of-personhood services, stake, and social vouching. Liveness
  challenges (blink/smile/head-move) and IP limits (`src/core/face/`; the per-IP
  limiters in `relay/rate-limit.ts`) remain as reusable anti-bot signals for the
  biometric provider.
- **Relay tier → attestation-provider tier:** federated, discoverable, redundant
  (no single attester required for liveness), no global state, sharded by
  commitment range if a shared ANN index is used.
- **Containment if breached anyway** (§5.5 Layer 3): sharding +
  recipient-witnessed finality + slashing + fraud proofs + weak-subjectivity
  checkpoints bound the blast radius.

### 10.5 OPEN security finding: the 2-of-n custody split is one domain deep

**Counting relays is the wrong question** (found 2026-09-22). `src/core/shamir.ts`
splits the v3 recovery share — the third key factor — across the attesters at
k=2, and its header says no single relay holds the factor. True of a *relay*,
false of a *custodian*: `shamirCombine` needs any two shares, so whoever reaches
two shares has the secret.

*(Every relay set built so far was one cloudify zone — the two boxes rebuilt
2026-12-26 included — and CLOUD.md's rebuild checklist builds the same, so the
finding stands unchanged. With only those two, a production client also has
no spare custodian: both must release. And
`custodyIsSplit` is test-only: no runtime path calls it, so nothing prevents
the configuration it rejects.)*

**Measured** (2026-09-22, when only two boxes existed): the two cloudify boxes answer each other in ~1.1 ms — one
datacentre, one operator account, one jurisdiction. Both attesters and both
Shamir shares therefore sit in **one failure domain**, so the split is
arithmetically correct and buys nothing against the exact adversary it exists
for (a rogue, compromised or subpoenaed custodian). The same is true of
`REQUIRED_ATTESTERS = 2`: 2-of-2 inside one domain is 1-of-1 wearing a hat.

**The rule, now pinned by a test** (`custodyIsSplit` / `domainsToCompromise`):
*no single failure domain may hold k or more shares.* A domain is what a single
loss or seizure takes with it — the operator, the datacentre, the jurisdiction —
not the hostname. Two VPS from one provider are one domain on different IPs,
the same reasoning `engine/content/failure-domain.ts` applies to replicas.

**What does NOT fix it:** adding a third attester somewhere new while both
cloudify boxes keep a share. The original domain still reaches k, so
`domainsToCompromise` stays at 1. Several browser windows on one laptop are
likewise several nodes and one custodian.

**What does:** one share per domain. The minimum useful set is two custodians on
genuinely separate infrastructure; three lets one be offline and still recover
(k=2 of three distinct domains) while still demanding two independent
compromises. A custodian must also be **reachable inbound** on 9090–9092 —
an attester nobody can dial attests only for clients on its own machine (the
laptop returned `000` from relay-1 on both ports).

---

### 10.6 Face capture and matching — rules learned from shipped defects

Moved from CLAUDE.md on 2026-10-17, which keeps the one-line rules.

**Liveness thresholds** are derived from measured `neuron_debug` traces, not
geometry; the numbers sit beside each threshold. Every decision is a pure
module under `src/core/face/` — `calibration.ts` (framing gate, depth sweep,
neutral baseline), `challenges.ts` (per-action pass/progress), `presence.ts`
(continuity, one-face rule), `matching.ts`, `landmarks.ts` — taking plain
numbers and a timestamp, so each is tested at any frame rate;
`src/core/face-verify.ts` is only the I/O layer (models, camera, detector,
clock). To retune: `localStorage.neuron_debug = '2'` (`'1'` logs one line per
outcome, `'2'` adds the per-frame stream), run an enrollment, read the `[face]`
lines, compute rest-vs-action separation, set the threshold from the data.
Three traps, each hit more than once:

- *Bar and test measuring different things.* A progress bar that divides by a
  different reference than the pass condition — or is scaled by only some of
  its terms — reads "nearly there" while the check can never fire. Fixed three
  times (close-eyes twice, head turn).
- *A rolling reference fed by frames that are part of the action* chases the
  action, so the threshold runs away and the check becomes unpassable. Feed a
  reference only from frames clearly NOT the action.
- *Time-based windows assume ~16 fps* (60 ms poll). On slow hardware a 400 ms
  window holds one frame and √n averaging stops working; "4 frames inside
  500 ms" is "at least 8 fps" written so it cannot be seen, and a 3–5 fps phone
  could not pass close-eyes while the bar showed 100% (2026-08-15). Duration is
  judged on the whole buffer, and the averaged window reaches further back when
  frames are scarce — `src/core/eye-hold.ts`, tested at a frame rate.

Detection uses `detectAllFaces` and aborts on more than one face:
`detectSingleFace` returns the highest-scoring face, which let a photo held
beside a real head supply the enrolled descriptor.

**Framing is measured against one centred square** (`src/core/capture-guide.ts`).
Eye-span used to be measured over the frame's WIDTH — the long side of a
laptop's 4:3 feed but the short side of a phone's portrait one — so one pair of
thresholds meant two framings, and the phone user was pushed needlessly far
from the camera. Now the visible feed, the guide and every framing metric use
the centred square crop whose side is the shorter stream dimension (640×480 and
480×640 both present 480×480), so one set of thresholds means one thing
everywhere. Display and metrics are cropped *together*, so a view cannot read
well-framed while the gate says "move closer"; detection still runs on the full
frame, so a second face just outside the square still aborts. The guide's
`viewBox` is a constant (`25 0 150 150`), with nothing to refit on rotate.

**Matching is a separate subsystem from liveness.** "Same human?" is decided
on RAW descriptors at `MATCH_THRESHOLD` 0.90 (`src/core/face/matching.ts`) in
these gates: `compareFaces` (recovery); `findMatchingFace` in `relay/face.ts`
(Sybil, run by both the judge and the checker; its `FACE_MATCH_THRESHOLD` is the
client's `MATCH_THRESHOLD`, imported — one constant, not two kept equal); and,
since D14, `compareFaces` on the relays between the sampled canonical and the
depth-sweep frames (judge and checker, `relay/judge/session.ts`, `spot.ts`) and
the drawn rest frames (checker). The sweep-frame gate is unmeasured on real
cameras: close-range frames of one person may sit further from the canonical
than a cross-session scan does — T1 must log those distances before 0.90 is
trusted there. `quantizeDescriptor` (QUANT_BIN 0.1) exists only so key
derivation reproduces the stored canonical's bins; on a descriptor of length 1
those bins are large beside a single component, so quantizing first adds
distance. Recovery
did this and enforced about half the gate of the time, and an account enrolled in dim
light became unrecoverable in daylight by its own owner while the relay refused
them a second account for being the same face. Pinned by
`src/core/face-match.test.ts`, the only test of the realistic
"same person, different session" band. The live scan does
not feed key derivation (the canonical comes from the blob), so it is purely a
gate, and nothing else may key off a live scan: `pinAttemptState` did, and its
counter never decrypted once (fixed 2026-08-15).

**The model (D0b.1, 2026-12-25)** is run by `src/core/face/sface.ts` on the
tfjs each side already has — WebGL in the browser, WebAssembly in the relay's worker — so no second inference
engine ships. Every vector is scaled to length 1; so is every average, because an unscaled one is shorter the more its samples disagree and sits nearer to
everyone. `relay/judge/face-net.test.ts` pins the output to the file that was tested, and the weight file to its hash;
a script in `scripts/face-model/` rebuilds it. Why this model, and what was measured, is in the private research repo (D0b.9).

**The gate, 0.90, is provisional** until it is set on our own webcam captures.

**A stored face names its model** (`FACE_MODEL`, in the face DB and inside the sealed canonical). Two models' vectors
have no distance, so a relay refuses to start on faces of another model, and recovery refuses to compare
them; keys still derive from a stored canonical of any model. Changing the model after launch means running both.

**Lighting.** Spread measures capture *stability*, not fidelity (a dim room and
natural light gave the same spread), and auto-gain rules
out a luminance floor. `ENROLL_SPREAD_LIMIT` (= `MATCH_THRESHOLD`) is a backstop
against captures that cannot work at all, not a lighting gate; tightening it
toward `ENROLL_SPREAD_WARN` would reject the good enrollment first. `DARK_LUMA`
is wording-only. Reason from `matchOrLog`'s
`[face] recovery match distance=… margin=… PASS/FAIL`, logged on passes too.

**Recovery release (D14 recovery step, 2026-12-20).** A fresh device asks every
attester relay for a RECOVERY ticket (`POST /judge/ticket`, `purpose:
'recovery'`): unsigned — the person holds no key yet — and carrying a fresh
one-time key (`ephPub`, `src/core/sealed-box.ts`) that each relay signs into its ticket. A relay
issues one only for an account it holds a share for and has not locked;
recovery tickets are keyed by (account, requestCommit), so an unsigned request
can displace neither the account's open ticket nor another person's recovery.
The pick, the judged session and the spot-check are creation's, unchanged
(below), with `purpose` signed into every ticket and receipt so a session can
never be spent on the other purpose. Nothing is attested. Instead:

- the **judge**, on a passed session, matches ITS OWN descriptor (the sample
  average) 1:N against its face DB (`findMatchingFace`, RAW at `MATCH_THRESHOLD`) and
  releases its share only if the match is the `nid` the share was bound to;
- the **checker**, after its own draw, detector and re-judgement, matches ITS
  OWN canonical the same way and releases its own share.

Each share is sealed to the `ephPub` in that relay's own stored ticket,
so a party replaying the session's receipt and frames receives a share it cannot
open. A mismatch, or a checker's refused spot-check, is one step of the
per-account backoff (3 free, 30 s·4ⁿ⁻⁴, 24 h cap), checked at ticket, hello and
release; 30 release decisions per IP per day. The client unwraps both shares and
combines them only within one split (same `ts`, distinct x). The device's own
comparison (`recoverKeysWithFace`, on a descriptor from the judge's sample
frames, `faceMapFromFrames`) then only logs: once both relays matched this
session and released, it guards nothing and could lock an owner out on another
device (2026-12-26). It still gates a share cached on the device. Code:
`relay/recovery.ts` (`releaseGate`, `releaseOnJudgement`), `relay/judge/service.ts`,
`src/network/judge-client.ts` (`requestRecoveryTickets`),
`src/network/recovery-share.ts` (`combineReleasedShares`), `src/ui/capture.ts`
(`judgedRecoveryCapture`). Attacks performed as tests:
`relay/judge/recovery.test.ts`; residuals: §13 S41.

No path binds a nid from a client descriptor any more: a relay that did not
attest an account's open cannot become its custodian. Descriptors are compared
at rest, never at an action peak (mid-action descriptors of one person were
measured past the match gate) — the judge's samples and rest frames are taken
in holds for that reason.

**Change-face is a judged rebind** (2026-12-24; `update-face.ts`,
`relay/face-rebind.ts`; DECISIONS 2026-12-20, S41 (e)). Until then it re-sealed
this device's key blob only, so relay recovery kept matching the old face as a
person aged. Now: the PIN is checked on the device; the account key signs a
ticket request for purpose `rebind` (the purpose is in the signed bytes); the
picked judge runs the full session and the picked checker its own draw; each
adds the face IT computed to the human it already holds for the account; only
when both have does the device re-seal its keys. A relay cannot check the PIN —
it proves key possession and a live matching face.

- *Must match the bound face*, and be nearest to it among every stored human
  (`findMatchingFace`): a thief with key and PIN cannot install their own face.
- *Added, never replaced.* An entry is matched on two faces, the original and
  the latest. Replacing it would let a person move their one stored face to an
  extreme of their own range and enrol their everyday face as a new human.
  Honest cost: a rebound human covers more of the descriptor space, so a
  look-alike stranger is a little more likely to be taken for them (unmeasured).
- *One per human per 180 days* (ASSUMED: ageing takes years). Each step may move
  the latest face by up to the threshold, so without it a chain of look-alikes
  walks it to someone else. A redo within 24 h, for when the second relay failed,
  is measured against the faces before the rebind and does not extend the window.
- Attacks performed as tests: `relay/judge/rebind.test.ts`. In a browser
  (`e2e/recovery.spec.ts`, synthetic face, one local relay): the owner rebinds and
  still recovers on a wiped device; another face with the PIN is refused. Not yet
  run across two relays or with a real camera; the distances real ageing causes are unmeasured.

**Liveness is judged on the relays (D14, built 2026-12-20: account creation,
and since the same day recovery's share release — above).** Until then `/face-verify/verify` took a client-supplied descriptor and
never saw a camera; that endpoint is gone. Code: `relay/judge/` (service,
session, spot-check, tickets, detector pool), `src/core/judge-protocol.ts` (every
rule both sides compute), `src/network/judge-client.ts` (the browser half).

*Pick.* The client draws a 16-byte `requestId` and sends only its hash, with
the account key and a timestamp, all signed by the account key
(`signTicketRequest`; ±2 min, ASSUMED), to `POST /judge/ticket` on every
attester relay; each answers a signed ticket carrying a fresh random nonce (TTL
30 min, ASSUMED; one live ticket per account key per relay, replaceable only by
a request the same key signed; a repeat of the live request returns the same
ticket). With every ticket in hand the client reveals
`requestId`; `seed = sha256(lengthPrefixed('neuron-judge-pick-v1', network,
accountId, requestId, sorted (pub, nonce)…))` picks the judge and a different
checker, and the client and both relays compute the same answer. No finalised
block exists to mix in (the committee is not live), so the relays' nonces are
the unbiasable input: the client fixes `requestId` before seeing any nonce, and
a relay cannot predict a hash. A relay admits a session only with tickets from
its WHOLE pick set (the baked set; a lone `LOCAL_ONLY` dev relay picks itself),
less any relay it has itself found unable to take part (next paragraph), only
for the ticket it stored, only once per role.

*A relay that is down* (D0b.4, `relay/judge/absence.ts`). When a ticket is
missing, the client asks both picked relays before the camera starts
(`POST /judge/absent`). Each asks every peer `GET /judge/able` with a fresh
challenge and accepts the gap only if the missing relay does not connect
(twice), or signs that it cannot judge this account: it runs no judge, or it
holds no share (recovery) or face (rebind) for it. A lockout is not "cannot",
because an attacker can cause one. An HTTP error, a rate limit or an unsigned
answer refuses. Never fewer relays than k. The finding is kept on the ticket, so
a relay that returns mid-session costs nobody their check. With two relays and
k = 2 nothing changes: both are still needed. Recovery and rebind still need two
relays that hold the share or face, so with three relays an account whose
holder is down waits for it.

*Judge* (`WS /judge/session`, behind Caddy's wss): queue (`queue`, place) →
`start` → the client streams JPEG frames (≤ 640 wide, ≤ 3 in flight, each acked
once with `got {seq, used}`) and draws the `cue`/`steps` it is sent. The relay
runs the client's own pure modules on its clock — framing, depth sweep, neutral
baseline, every expression plus one head turn in an order it draws with a CSPRNG
and reveals one at a time, three samples — computes the descriptor itself, runs
`findMatchingFace`, `FACE_MAX`, F1 and the username gate, and requires the
depth-sweep frames to be the sampled human (a splice — a live head for the
sweep, a picture for the samples — fails as `identity`). It returns a
`personhood-judged` attestation and a receipt it signs over the hash, relay-clock
offset and detector input size of every frame it analysed, plus which frames
each stage was judged on, bound to network, account, `requestId`, the ticket set
and the nullifier. Frames are held in memory only until analysed.

*Presence on the judge* (2026-12-20, after the first real-camera T1 failed 6/6
on it): one guard spans setup, actions and samples, but the relay analyses a
frame every 365–572 ms (MEASURED), so the client's clock-only 1000 ms limit
(~10 misses at the browser's ~90 ms) was 2–3 misses. The judge's guard breaks
only after **1000 ms AND 10 consecutive analysed frames without a face**
(stalls count), with a 6 s ceiling (`FACE_ABSENCE_LIMIT_FRAMES`,
`FACE_ABSENCE_CEILING_MS`, `src/core/face/presence.ts`); the browser's guard is
unchanged. The limit is anti-swap defence in depth, not what binds identity:
the depth-sweep frames must be the sampled human (`MATCH_THRESHOLD`) on the judge and again
on the checker, which also draws rest frames, so a face swapped in across a
tolerated gap — after setup or between sweep legs — fails as `identity` (tests
perform both at the relay frame rate, `relay/judge/judge.test.ts`). A frame with
no face at the requested input size is looked at once more at the other size
(320 ↔ 224) and recorded at the size that found it, which the checker replays;
a turned face too dark to find at either size is a miss,
on purpose (DECISIONS 2026-12-26). A face that disappears while it turns gets the
cue "Turn back a little" (`core/face/cues.ts`); how far it must turn and how long it
may be missing are unchanged.
**During setup the same break starts setup over** instead of ending the check (2027-01-01): nothing
is proven yet, so it costs the person the steps. A new calibrator is made and the sweep descriptors,
open-eye patches and 3D points are dropped, because whoever comes back may be someone else; the
absence is read before the returning face is marked as seen. The 6 s ceiling, the first-face limit, the
60 s deadline and the still-picture stop remain hard ends, and from the first action on a lost face ends the check.
*The head turn* (2027-01-01): the eyes sit in front of the neck's axis, so a turn moves the face sideways by
itself, more the larger the face and the turn. `turn()` allows that movement (`TURN_DRIFT_GAIN`), in the turn's own
direction only, from where the face was while facing forward; `rotationDominates` still measures from setup's place.
The checker replays the same rule, so **relays must be updated together**: one on the old rule refuses an honest turn
judged by one on the new.
*The head in 3D, logged only* (`src/core/face/pose3d.ts`): a head fitted to the landmarks gives the turn in degrees
and the depth no flat thing could show. Every `[Judge]` line of a session carries it as `pose=[…]`; nothing is accepted
or refused on it, a fault in it cannot change a result, and the points live only as long as the session.
Setup framing (`calibration.ts`): start at frac ≤ 0.30 with ≥ 0.15 eye spans
between the face outline and the frame edge, the "back" leg ends ≤ 0.30, and
"closer" is never cued past 0.42 (`DETECT_MAX_FRAC`) or with the outline cut off
— the detector's measured range (`scripts/judge-detect-rate.mts`, TESTPLAN T1
log). Every `[Judge] check failed` line names the stage and the no-face run in
ms and frames (`failureLine`, `session.ts`).

*Checker* (`WS /judge/spot`): verifies the receipt (the picked judge's
signature, the same request and ticket set, shape and bounds) and only then
draws, with its own CSPRNG: one whole action segment, the depth-sweep frames,
the baseline, the samples and three rest frames — 30–60 frames typically. The
client uploads them; each must hash to its record before anything decodes it.
The checker re-runs its own detection (same input size), needs one face on each,
re-runs `sweepLeg` on each leg, `framingIssue`/`yawStable`/`neutralFrom` on the
baseline, replays `ChallengeDetector` over the drawn segment at the judge's
recorded times, computes its OWN descriptor from the samples, requires the
sweep and rest frames to be that human, runs its OWN 1:N gate and signs
`personhood-spotcheck` over the judge's nullifier.

*What this proves, honestly.* Against a modified client and an honest judge:
the frames showed one face that changed shape like a 3-D head across the depth
sweep, performed every action the relay asked for in an order it could not know
ahead, and was the human sampled — so a descriptor is no longer typed-in
numbers, and a photo, a looped still or a spliced identity fails. The checker
adds independent evidence that the frames the judge named show what the judge
says, judged by a second detector and a second 1:N gate. It does **not**
prove: that the frames came from a physical camera (a virtual camera fed a
real-time face puppet or deepfake is the ceiling — WOTLK.FUN's too); that they
arrived when the receipt says (timing, and every undrawn frame, are the judge's
word); or, against a colluding judge, more than that the drawn frames are
consistent — a rogue judge plus a recorded video of a real stranger walking
toward a camera and acting passes the checker, whose 1:N gate still allows that
stranger only `FACE_MAX` accounts. Two relays of one operator in one zone are
one failure domain (§10.5), so today the checker defends against a broken or
buggy judge more than a hostile one. It raises the price of a Sybil; it proves
neither a camera nor a human (§13 S38).

*Cost* (MEASURED 2026-12-20, `scripts/judge-bench.mts` on both `b2i.2c-2g`
relays, one worker, six 640×480 JPEGs of real faces): detect + 68 landmarks at
input 320, median 230–237 ms (p95 305 ms, 4.2–4.3 fps, 253–256 ms of worker CPU a
frame); at 224, 133–135 ms (7.1–7.2 fps). Worker RSS 172 MB loaded, 326–345 MB
peak; ready in 0.6–0.7 s; about 1.16 GB stays available beside the relay, so a
box runs one worker (`JUDGE_WORKERS`=1) and judges one session at a time (all
measured before the face model changed on 2026-12-25). Landmarks were identical
to 1e-4 on both boxes and on an x86-64 Windows laptop, so a checker does not
reject an honest judge's frames for detector drift — ARM is unmeasured.
DERIVED: a judged session holds one core for its whole length (≤ 70 s setup +
≤ 135 s actions; an honest person's length is UNKNOWN until T1); a spot-check
is ≈ 9–19 s of one core. Uplink: 9.5 KB a frame at ~10 fps from Chrome's
synthetic camera (MEASURED locally, not a face); real webcam bytes are UNKNOWN.
The server-side thresholds are the client's, unchanged, now fed by wasm on JPEG:
**not final until Lucian's real-camera T1 run** (TESTPLAN.md).

*Bounds* (SUPERNODE.md → *Judge service*): slots = workers; a queue of
`slots × 10` with each client's place and a 10-min TTL; one live check per
address (/64); hello 10 s, idle 5 s, setup 70 s, actions 135 s, spot upload
60 s; JPEG header ≤ 640×1280 and ≤ 256 KB before decode (and the decoder refuses
> 1 MP again); ten byte-identical frames abort; 40 tickets per address per day;
10,000 live tickets per relay; the worker runs under Node's permission model
(read: its own file, `node_modules`, the models; no writes, processes, threads
or addons) with an empty environment, so a decoder exploit cannot read the
relay's keys, shares or face DB.

*Not judged:* recovery on a device that already holds its share — a local
operation no relay takes part in (above). Change-face is a judged rebind since
2026-12-24 (above).

*Dev:* the synthetic face (`src/core/test-face.ts`) cannot stream a camera, so
a `LOCAL_ONLY` + `TEST_FACE=1` relay exposes `POST /judge/dev-synthetic`, which
attests a synthetic descriptor through the same `attestFace` gates (or, with
recovery tickets, releases a share through the same `releaseOnJudgement`
match); it exists
only when the relay's key is outside every baked set and answers only a raw
loopback socket without `X-Forwarded-For` (Caddy's proxy also arrives from
loopback). Nothing of it is in `dist/` (CLAUDE.md → *Remove before production*).

**Phones need TLS relays.** Face capture needs a secure context, so a phone
reaches the dev app over an HTTPS tunnel, and an HTTPS page may not fetch a
relay's plain `http://` API (mixed content). The relays are behind TLS (Caddy,
`https://<a-b-c-d>.nip.io`; SUPERNODE.md → *TLS termination*) and baked as
`/dns4/…/wss`. The dev proxy that worked around this, collapsing 2-of-N
attestation to one origin, was deleted 2026-12-24.

### 10.7 Sub-accounts — many keys, one human (wired 2026-12-20; needs a wipe)

Devices, sensor fleets and domain identities each need their own key — and
**every Sybil defence here is priced in humans** (CUSTODY-PROOFS.md → B6), so a
sub-account must collapse to its human everywhere it counts. Since 2026-12-20
sub-accounts double as **per-device accounts**: each device has its own key and
its own chain (so two devices never write one chain and fork it), and a lost
device is revoked alone while its person stays one human.

**On chain** (`engine/core/sub-accounts.ts`, codec tags 14–15):
- `sub-open` — a sub's genesis: `parent` (the main key), `label`, and
  `delegation` = the main key's signature over `network ‖ parent ‖ child ‖
  label`. Balance 0 (no mint: the human was minted once). Self-contained like an
  open, so it validates in any replay order (`subOpenError`, from `checkGenesis`).
  The two keys need not meet (`core/join-request.ts`, Accounts → Devices → *Add a server*, or the QR
  code below): the device prints a request, the owner compares a code and the app answers with the delegation, the
  device signs its genesis. The owner's side refuses another network, a name or
  key the main already used (revoked ones too) and a seventeenth device.
- `sub-revoke` — on the MAIN's chain, signed by the main key: `recipient` = the
  sub, `cutIndex` + `sourceHash` = the last sub block the main honours, `amount`
  = the sub's balance there, credited to the main, and `outcome` = the referees'
  cosigned cut (D25, below). The block rule is
  deterministic in the main's own chain: the main's genesis is an attested
  `open` (a sub cannot revoke), it revokes a given sub once, balance rises by
  exactly `amount` (`subRevokeError`). **Authority is the main key on its own
  chain; nothing is ranked by time across signers (T3).**
  A revoked device also stops storing for others: relays no longer list it as a
  provider (from the next relay update), and a client shown the revoke, with its
  referees' cut, does not select it, count its copies or pay it for new reads.
- Stratum 1 again (like D21): the cut is a static fact of a held main chain,
  honoured only when the revoker is the sub's own parent. The sub's blocks past
  the cut back nothing (`isBacked` false), so a thief's sends after the cut leave
  their receives pending forever; a cut arriving after such a send was released
  re-derives D16. The sweep credit is shown once the sub's chain through the cut
  is held, IS the main's delegated sub, and holds `amount` with nothing pending
  (keyed apart from a receive of the same block — the cut may be a send).
  MEASURED: every replay order agrees (30 shuffles, `ledger/sub-accounts.test.ts`).
- Attacks performed (`ledger/sub-accounts.test.ts`, `relay/sub-admission.test.ts`):
  a delegation by another key, for another network or label, a minting genesis,
  a sub revoking (itself or a sibling), a stranger revoking someone's device (its
  sweep never shows, the device is not cut), revoking twice, a thief writing
  after the cut, a sub's sub (collapses to the one human; the author path and
  the relay refuse to make one). **Ceiling:** what a stolen key spends BEFORE
  the main revokes is spent; a device should hold little.

**Where a cut may fall (D25, built 2026-12-24; `engine/core/sub-cut.ts`,
`relay/sub-cuts.ts`).** Decided: never below the sub's last block covered by a
cosigned checkpoint of the sub. Checked by each holder against the checkpoints
it has seen, that rule depends on arrival order: a node that got the revoke
first accepts it, one that got the checkpoint first refuses it, and the main's
chain forks. A credit rule instead of a refusal is no better once credits are
final (D27): a main could keep a cosigned checkpoint to itself, revoke below it,
and have both the sweep and the payee's covered credit count. So the checkpoint
cosigners referee the cut, as they do a recall:
- The revoke carries k cosignatures over `network, main, sub, cutIndex, cutHash`
  (domain `neuron-sub-cut-v1`, 328 B at k = 2, DERIVED), in windows holding the
  block's timestamp. Its validity reads that record alone — the same on every
  holder, in any order.
- A referee signs only at or above every checkpoint of the sub it cosigned **and
  every payment of the sub it saw claimed** (the second is stricter than the
  decision: a payee paid before the cut is safe without a checkpoint). It
  persists the commitment before signing. After it, it counts nothing past the
  cut and cosigns no checkpoint of the sub past it.
- With 2k > n a cut and a checkpoint it contradicts share a referee, so both
  cannot exist unless that referee breaks its word. If all k do, a credit already
  covered by the payee's checkpoint still stands.
- **Costs:** revoking a lost device needs k referees reachable (today both
  relays). The thief can raise the floor by paying someone who claims: what was
  claimed before the revoke stays spent, the ceiling above. A cut a referee
  signed but nobody published still holds at that referee: past it, the sub's
  payments are pending in its statements until a higher cut is published.
- **NFTs follow the cut (2026-12-24, Lucian's decision; `nft-state.ts`,
  `ledger/revoked-nfts.test.ts`).** What the device sends or burns past the cut
  has no effect. Each token it held there with its custody shown is collected by
  the main with an `nft-receive` whose source is the `sub-revoke`: always
  accepted on the main's chain, custody only once the device's chain is held
  through the cut, each token once, by that device's own main alone. No format
  change; the app collects them by itself (`node/claims.ts`), one block each.
  A cut that arrives after a theft was believed re-derives custody from all held
  chains. The referees also refuse a cut under an NFT they saw received by its
  recipient, or under a burn (someone may have relied on it), so one token is
  never both collected and final at a payee. A token sent TO a device after its
  cut stays stuck there, as a payment does.

**Who counts what.**
- `EngineLedger.rootOf` (one hop, bounded walk): the human behind a key.
- UBI (D21): only attested `open`s count as humans, and a sub's checkpoint may
  not credit a share (`isSubAccount` in the block rule).
- Face/Sybil: a sub-open carries no attestation and takes no face slot.
- Relay admission (`relay/engine-blocks.ts`): a sub-open is archived only when
  the main's ATTESTED open is archived there (depth one), at most
  `MAX_SUBS_PER_PARENT` = 16 per main — the bound on what one human's keys cost
  the archive, presence and discovery (a sub's genesis counts as an open for
  `hasOpen`, so one human can list ≤ 17 storage devices).
- Storage failure domains (`network/storage/domains.ts`): one human's devices
  and the main are one copy, held chain or not — here the main must be seen to be
  attested, or the device counts for nothing (§8.2, `holder-counting.test.ts`).
- **Pay** is per human: a referee adds up a person's devices by the main its archive names (§9). Governance: unbuilt.
- **Light (G2) claims of a sub's send are refused**: `verifyPacket` requires an
  attested genesis. Holders of the sub's chain claim it. Fix (unbuilt): the
  packet carries the main's open, checked as the delegation's root.

**Names** are subdomain-ordered, `home.luci` (label, then the main's username;
Lucian 2026-12-20, superseding `lucian.subaccount1`). A root name may never
contain a dot, or `support.lucian` could be registered as a root and pass for
Lucian's device. Delegations bind to the main's key, never its username.
Lowercase ASCII, digits and hyphen only (≤ 32 per part); `parseName` refuses
anything malformed rather than salvaging it. Enforced since 2026-12-29: at sign-up, at
attestation, and by a relay's directory, which takes a name with a dot only from the
device of that person with that label (`relay/accounts.ts` → `mayBear`). A revoked
device still bears its name there, so a new one needs another label.

**UI** (`ui/devices.ts`): Account tab → Devices — add THIS device as a sub of a
local main (a new key; it answers to the main's PIN), list, revoke (cut at the
held head, cosigned by the referees, sweep).

**Another phone or computer** (`app/device-link.ts`, `ui/device-link.ts`, built 2027-01-01). The owner's screen
shows a QR code: this app's address with the account's public key and a 16-byte secret behind the `#`, which no
server is sent. The new device makes its own key and sends the join request above, sealed under that secret,
through a note box on the relays (`relay/link.ts`: in memory, ten minutes, the first note under a name stands).
Both screens then show the same 80-bit code; the owner compares, approves with the PIN, and the delegation goes
back the same way. **No private key travels**, and a relay can neither read nor swap a note. What a person who saw
the QR can do is ask, too: their code differs, which is what the comparison is for. A relay that falsely says the
code is used stops nobody: only a note that opens under the secret counts.

**An owner learns of devices it does not hold** (`network/node/own-devices.ts`, 2027-01-01). A server, a phone, or a
device added before the account was recovered elsewhere writes its first block on its own machine, so the owner's
list was empty there and a lost phone could not be cut off. `/pending-sends`, asked each minute anyway, now names
the account's devices; each is fetched (`/providers?pub=`) and taken only if the owner's own key signed it. A relay
can leave one out (all are asked); it cannot add one. The app asks "Is it yours?" about each device that was not
approved in that browser (`ui/known-devices.ts`), so one added with a copied main key is seen. Revoking it does not take the
key back from whoever has it: nothing can yet (PROPOSALS D38 (b)).

**A device's private files are its own.** They are encrypted under the key of the account that stored them
(`core/crypto.ts` → `deriveContentKey`), and a device's key has no recovery blob. So the person's other devices cannot open them, and
they are lost with the device; revoking it brings back its balance and NFTs only. The app says so where a device is added and where a
file is stored. Decided so (DECISIONS 2027-01-01, evening): no file key shared between devices.

### 10.8 Apps and the signer (built 2026-12-29)

Somebody else's app uses an account in one of two ways, and holds the person's key in neither. What each call does: [API.md](API.md); why it is so, and what is left out:
[UI-ACTIONS-AND-API.md](UI-ACTIONS-AND-API.md) C6 to C11.

1. **It asks.** The app opens `connect.html` as a window (`src/connect/client.ts`, over `postMessage`). It sends an *intent* ("pay 5 to ana"); the signer shows it,
   builds the block and signs. There is no call that signs bytes.
2. **It has its own account**: a sub-account (§10.7) whose key it made itself. The person approves it once and pays it like anybody; it can lose only what it was paid.

**Trust boundary.** Everything the app says is untrusted, its name included: it is shown as a quote, and the app is known by the browser's `event.origin`. `protocol.ts` accepts each intent in
one exact form; whatever else is in the message refuses it. Permissions and limits are kept with the keys (`grants.ts`), nothing is allowed beforehand, and
grant, limits and cost are read again at the moment of signing, not only when the question was shown.

**One page has the keys.** Two pages of one browser would write two blocks at one place, which freezes an account. A Web Lock (`core/tab-lock.ts`) lets one page of an origin run the node;
the other windows ask there over a `BroadcastChannel` (`channel.ts`).

**Twice is never paid twice.** What is about to be done is written down before it is done. A repeated `id` gets the first answer; one whose end nobody knows gets `UNCERTAIN`, and the app must look before it pays again.

**Not framed, not under a finger.** The page refuses to run in a frame (its own check, and `frame-ancestors 'none'` from the web server), and *Allow* stays off for a moment after the window
appears, moves, changes size or scrolls.

**Known limits.**
- Whoever serves the signer's page can change it, and an app can open a look-alike instead. A person has to know their signer's address; a copy on their own computer removes the first.
- An app can lead its own window elsewhere while the person is on the way to the PIN or the face check. Our page names the app and shows its own address; it cannot prevent that.
- One account open at two signer addresses is two writers. The relays are asked first (S79), which does not stop two that write in the same second.
- A daily limit counts what leaves now. A file's fee returns every month, and that is said in the question, not counted.
- `neuron-node` (loopback, for programs in other languages) trusts every program that can read its key file.

## 11. Fan-IN: the invariant read from the other direction

*(Decided 2026-08-15.)* The scale invariant is usually stated as a bound on what
one node must *hold*. Lucian's point is that it is equally a bound on what one
node must *answer*: a popular provider — or a CID with ten million subscribers —
must not do work proportional to its audience.

**The worked example: a shard is not a unit of interest.** The natural way to
learn a provider's uptime was to subscribe to its shard and watch its signed
renewals arrive. It looks interest-scoped: you follow only the `k` providers
holding your content, and gossip fans out over a mesh, so the provider still
publishes once. But a **shard is a partition of accounts, not a unit of
interest.** Subscribing to one to watch a single account means ingesting every
message for every account in it — `O(N / numShards)`, which is ~2.4M accounts at
the 10B target. Following `k` providers is bounded; following `k` *shards* is
not. Interest must be addressed per-object, never per-partition.

**What replaces it.** Split the question in two, because the halves have very
different costs:

- **Liveness** (safety-critical: is this holder still there?) is answered by the
  lease. `GET /providers` serves each provider's own signed register/deregister
  blocks — the durable half — for providers the relay heard from lately, and
  the caller merges the off-chain presence beacon over it for the address
  (§8.4). Which providers a page offers is a hint; the lease is the answer.
- **Uptime history** (a quality signal: how reliable has it been?) is the
  expensive half, and it is the one to give up on network-wide. A node scores
  the providers it actually uses from its **own** spot-checks and receipts —
  measurements that are naturally bounded by its own usage, and the only ones a
  relay cannot bias. Providers it has not used are scored on a neutral prior
  (`UNKNOWN_SCORE`), not on a number fetched from someone else.

**Principles, in the order they bite:**

1. **Identical answers absorb fan-in; per-asker work does not.** A signed,
   self-verifying response to a popular query can be cached and re-served by any
   archive, any relay, or any peer that already has it — the origin serves it
   once. This is why every archive query returns the *subject's own signature*
   rather than the responder's opinion: it makes the answer safe to copy, which
   is what makes it safe to be popular.
2. **Popularity must add serving capacity, not just load.** Anyone who fetched a
   CID can serve it. Assigned holders guarantee *durability* (they are leased and
   spot-checked); opportunistic caches provide *bandwidth* and are never counted
   toward `REDUNDANCY_TARGET`. That separation (§8.2) matters for exactly this
   reason. The replica target for hot content rises with demand
   (`replicaTarget`, §8.3), and the target travels in the `CacheRequest` because
   demand is observed by the owner; receivers clamp it, since it is a number an
   attacker writes. Opportunistic caches still absorb most of a spike for free
   and are still never counted.
3. **Verify lazily, on use, rather than continuously.** Continuous monitoring
   costs `O(watchers × watched)`. Discovering a dead holder when a fetch fails,
   and repairing then (`repairOnReadFailure`), costs `O(actual use)` — and
   content nobody reads is exactly the content whose holder liveness matters
   least to a reader (its durability is still the repair loop's job, driven by
   the lease, not by watchers). No watcher polls for liveness; demand comes from
   reads; spot checks are sampled and jittered (principle 5).
4. **Aggregate at the tier that is allowed to be big, and require none of it.**
   Archives absorb fan-in by design. Because their answers are verifiable, no
   particular archive is load-bearing: any of them, or a peer holding a cached
   copy, is an equally good source. "No role is required to hold everything"
   applies to answering as much as to storing.
5. **Poll intervals must scale with population, and jitter.** A million clients
   on a fixed 10-minute timer synchronise into a thundering herd.
   `pollIntervalMs(base, population)`: `T = base × √(P/ref)`, clamped, ±20 %
   jitter. Aggregate load on the answering tier grows as `√P` instead of `P`,
   and freshness degrades as `√P` instead of the interval growing linearly. It
   returns `base` below `refPopulation`, so a small dev network pays nothing for
   a scale it does not have. Applied to the provider poll and the spot-check
   sweep.

### 11.1 Fan-IN at a billion followers

*(Measured 2026-09-21.)* Lucian's question: what happens to an account with 1B
followers? The doctrine above covers popular *answers*; it does not cover a
popular *recipient*. Measured in `sim/fan-in.ts`, run in the unit suite.

**Following is free, and that is structural rather than lucky.** A follow is
local state — `Subscription.follow` writes to an in-memory Set and publishes
nothing. No follow block, no follower list, no counter. A famous account stores
zero bytes per follower and its chain does not grow when someone follows it. The
scale invariant holds exactly where the pressure is greatest.

Three things are NOT free, and they are separate problems:

**1. Inbound messages — the real fan-in.** Replies, mentions and transfers each
differ, so "identical answers absorb fan-in" does not apply: no cache serves a
million distinct messages as one. The bound is that **inbound is a queue the
receiver samples, never a list it must drain**:

- An unclaimed send stays on the SENDER's chain, where it was already written
  and already paid for. It costs the receiver nothing until the receiver
  chooses to claim it. (This is already how `GET /pending-sends` works.)
- The receiver applies its own **admission rate**, and that rate is a ceiling,
  not a charge: a quiet account pays for what it actually received.

| Senders over 30 days | Receiver blocks if it claims everything | Under a 200/day admission rate |
|---|---|---|
| 1,000 | 1,000 | 1,000 |
| 1,000,000,000 | 1,000,000,000 | **6,000** |

The measured property is the asymmetry: doubling the admission rate doubles the
cost, multiplying the audience by 10⁶ changes it by zero.

**2. The archive's pending-send index is the O(senders) structure.** The client
is fine; the relay is not, and this is where the cost actually lands. It needs
a per-recipient cap — but **a
bare cap is itself the attack**: with 1,000 slots, 1,000 dust sends from one
account evict every real pending payment. The cap must therefore carry a
**per-sender share**, which prices eviction in *identities* rather than in
messages: an identity costs a nullifier — i.e. a human. That is the one Sybil price this
system charges, and here it is doing real work.

**Built 2027-01-01** (`findPendingSends`, `EngineRowStore.unclaimed`). Until then the answer was every send ever
addressed to the account, asked each minute by every open app, so it only grew. Now a relay lists what the account's own
archived chain has not claimed, at most 200 (`MAX_PENDING_SENDS`): when there are more, each *person* (a main and its
devices) gets one turn before anybody gets a second, so a flood from one leaves everybody else's payments listed, and a
lone sender may fill the answer. With more than 200 people waiting, each look shows others. What was claimed is asked for
by name (`of=`, 50 a time): a recovered device holds receives whose sends it has not seen, and needs the sender to have
the credit shown (D16). Tests: `relay/pending-sends.test.ts`.

Eviction is also **recoverable rather than destructive**: the sender still holds
the block and can re-present it through `GET /head-proof`. The index is a
convenience for discovery, never a delivery guarantee, and nothing may be built
that assumes otherwise.

**3. Aggregate stats: a follower count is undefined, not merely expensive.**
Because follows are local and never published, **no party anywhere holds the
input** to the sum. The only observable trace is shard subscription, and a shard
covers ~2.4M accounts at the 10B target — that is not a follower count, and its
coarseness is a privacy property as much as a measurement limit.

Publishing follows would make the number computable, and it is exactly the
`O(N)` design this project has already removed three times (G1, G3, the file
index). So: **display `—`**, per *never render the unmeasured as fact*. What can
honestly replace it is a **windowed interaction count** — "N accounts interacted
with this one in the last 30 days" — computed from what archives already hold
and bounded by the admission rate times the window, with the audience absent
from the formula entirely.

---

## 12. Measured results

### 12.1 Verification — how to confirm "scales to 10B without issues"

A **discrete-event / multi-process simulation** (virtual nodes against the real
protocol code) asserts these **scale invariants** as simulated user count sweeps
several orders of magnitude:

1. **Per-node memory** bounded by `own + followed`, flat as N grows (not `O(N)`).
2. **Per-node bandwidth** = `O(following + own write rate)`, independent of N.
3. **Discovery latency** (peer/content) `O(log N)` via DHT, not `O(N)` gossip.
4. **Conflict resolution** traffic confined to the affected shard; global topics
   carry no per-user write firehose.
5. **Storage index** per node independent of total network file count.
6. **Identity dedup** correct and global: one human → one account across all
   attesters; per-verify cost sublinear (ANN/commitment, not O(n) scan).
7. **No destructive history loss**: pruned/archived blocks remain provable via
   Merkle root.

Pass criteria: invariants 1–5 hold flat across the sweep; 6 verified by
adversarial multi-attester test; 7 verified by archival-retrieval test. Any
`O(N)` curve = not ready. All seven are demonstrated by tests — #6 for the
engine registry under an *assumed* human-derived nullifier (`sybil.test.ts`),
not for the shipping attester path, which issues a per-relay random nid, scans
`findMatchingFace` linearly (`relay/face.ts`) and has no cross-relay dedup
(S6). Without such a
harness "scales to 10B" can't be confirmed — it exists as simulations in
`src/engine/sim` (including `sustained-load.ts`); a live load test against real
nodes is not built.

**The decentralization law** all the measurements encode: **a node's cost is set
by its declared capacity, never by network size; demand growth is met by fleet
growth, so every node's share of any global dataset → 0.** The one honest
O(N/shards) residual is committee validation traffic — at 10B and 4,096 shards
still only ~57 blocks/s per shard (one modest machine), but the projection
asserts the ceiling so growth past it forces the shard-count parameter up rather
than silently overloading validators.

### 12.2 Sim index

Every module lives in `src/engine/sim` and is asserted in the unit suite
(except where marked). Inputs
are labelled MEASURED / ASSUMED / DERIVED in each file (PRINCIPLES.md → 5). The
tables and the story behind each are in HISTORY.md (baseline: *Measured
baseline*).

| Module | Finding | Date |
|---|---|---|
| `scenario.ts` (+ `network.ts`) | interest-routed blocks: per-node cost is *exactly* the follow bound, flat across a 256× sweep (invariants 1, 2, 4) | 2026-08-09 |
| `directory.ts` | G1 fix: a 328 B signed record; a client pays only for names it resolves (flat 16 KB for 50 names at any N); the live gossiped record was 4,889 B, re-published every 20 s | 2026-08-09 |
| `counterparty.ts` | G2 fix: proof packet verifies a payment + verified-human genesis in O(log n); 165.5× smaller than the full chain at 1,024 blocks; with the send's parent (D15) 4,554 B, 129× smaller | 2026-08-09, re-measured 2026-12-20 |
| `archival.ts` | K rendezvous-assigned holders per account; per-node load flat; the largest node's share shrinks 52% → 14% → 3.6%; full replicas stay opt-in | 2026-08-09 |
| `projection.ts` | 1B/10B from measured constants: a light client is N-independent (0.8 MB stored, 0.23 MB/day); the residual is committee traffic | 2026-08-09 |
| `repair.ts` | durability is a flow; judge the stock, never the churn/repair ratio (§8.2) | 2026-08-16 |
| `storage-accounting.ts` | on-ledger storage accounting (heartbeat + reward blocks) cost 2,555 blocks per provider per year, accruing with the clock — the baseline the deletion was measured against | 2026-09-21 |
| `reciprocity.ts` | storage with no payment at all, on pairwise reciprocal budgets with an unconditional new-peer floor (CUSTODY-PROOFS.md) | 2026-09-21 |
| `fan-in.ts` | inbound cost follows the receiver's admission rate, not the audience; a follower count is not computable (§11.1) | 2026-09-21 |
| `demand-replication.ts` | the cap and the cache hit rate decide performance, not the curve (§8.3) | 2026-09-22 |
| `escrow.ts` | the storage fee as an escrow, over years: balances, locks, rows not collected, burned and expired add up to the start; with an account that hides a cosigned checkpoint, or referees that do not exchange what they hold, it finds the UNIT from nothing and the split (§8.2) |
| `self-made.ts` | made-up files within a group: what they hide of the strangers' files, what the owners' own weekly look leaves of it, and what is burned of the swap past 10 GB (§9) | 2026-12-29 |
| `popular-file.ts` | copies a popular file needs: finding a holder fails first (S63), then the 8× download waste (S64, fixed), then capacity. 1 MB image, a million readers in a burst, slowest served in 3 s: 9,525 copies as built, 1,191 with one download per read, 219 if readers also pass it on (ASSUMED 10 Mbit/s up, a quarter of it given, 60 s online). With the owner's list (D32 (a)) finding a holder no longer depends on network size: 99 % or more with half the list stale, 60 % with 90 % of 10 names stale (DERIVED; the real stale share is unmeasured) | 2026-12-26 |
| `manifest-encoding.ts` | binary encoding beats gzip on size and cost; compression rejected (§8.1) | 2026-09-22 |
| `incentive-coverage.ts` | paid purely for serving, rational providers hold `replicas ∝ read rate`, which hands the Zipf tail a fraction of one replica | 2026-09-22 |
| `sustained-load.ts` | drives the shipping structures over simulated hours to find monotonic growth (§1.1); found three real leaks when built | 2026-09-22 |
| `liveness-evidence.ts` | receipts from any key launder liveness — 0 honest repair placements, 13–40 of 40 objects lost in 90 days; self-reported clocks are unbounded (S10, S11; PROPOSALS D7, D9, research C) | 2026-09-26 |
| `presence-scope.ts` | presence on the global topic is `O(providers)` per node, and every other gossip topic inventoried by scope and need (S5; research D) | 2026-09-26 |
| `presence-repost-gaps.ts` | a live provider's presence re-post gaps vs `DISCOVERY_LISTED_MS`: summary + the rule that sets the window once n ≥ 3 / target; local run (`scripts/presence-gaps.mts`): 492 gaps, max period + 47 ms — too few and loss-free, window kept (§8.4) | 2026-12-20 |
| `chain-retention.ts` | retention windows from real signed blocks: a send is 679 B canonical, 258 B binary (it was a 1,559 B hex IndexedDB row before the codec, now 445 B); encode/decode µs per block; a typical account (3 tx/day) costs its device 731 KB/yr (ten years fit a phone), a 1 tx/min machine 343 MB/yr; at 10¹⁰ humans each retained year is ~6.6 PB of archive (×K). Pruning bodies breaks G2 head proofs and delta sync unless a checkpoint replaces the prefix; the reference accumulator costs O(chain) per block. Also found: clients persisted whole subscribed shards (O(N/4096); ended 2027-01-02, §6.1) and a held send can be received twice (docs/research/2026-12-19/chain-retention.md). Step 3 (`measurePruning`, `prunedSteadyState`): the pruning rule on a real 25-period chain drops 336 of 625 blocks (binary 175 → 85 KB; 360 before the cosigner-dated re-cut of 2026-12-21); DERIVED at age 50 over the human mix 33 → 8.0 MB per account, 309 → 74 PB per copy at 10¹⁰ (§4.6). `settlePruningYield`: the share of old settles the sound rule lets go — 100 % with only returning readers, 5.6 % with 1 % one-time readers, 0 % with 10 % | 2026-12-19, step 3 2026-12-20, re-cut 2026-12-21 |
| `holder-audit.ts` | D22: co-holder audits (salted hash, 58 B / 32 B). A holder with no bytes and no source is caught in 5.3 h; one borrowing from a reliable source never, and no deadline separates it from an honest single-board computer; `GET /block` takes no requester identity, so borrowing needs no accomplice. "Every pair daily" is 60,500 dials/day for a phone holding 10 GiB of photos; a 48/day budget is constant. The shipping `FailureCorrelation` merges a hollow holder with a phone/laptop/desktop accomplice, never a 99.9 % server. On `planRepair`: at 30 % hollow holders the owner counts 9.9 copies and 6.5 are real | 2026-12-21 |
| `holding-chain-weight.ts` | D22: payroll and claim bytes from real signed blocks (claim shapes MOCKED on `recall` / `checkpoint`): payroll +41 B (root) or +38 B per listed holder; a claim 222–450 B with a proof, 35 B against an inline list. Weight follows owner–holder pairs and the claim threshold, not bytes: at 10¹⁰ (ASSUMED shares) +15 % on the payments chain at 10 GiB of one owner per holder, +1,475 % at 3 MiB; placement is per file today | 2026-12-21 |
| `human-count.ts` | D29: counting humans without a scan. Per-attester open logs (the real ones are `core/open-log.ts`): head 139–141 B, by-judge sums partition opens exactly, padding audits match 1 − (1 − f)^s; 25.6 KB of heads at 10¹⁰ (ASSUMED 179 attesters). Sampled active share ± 0.92 pt at 16,590 (coverage 99.0 %); an id-prefix slice estimates N to 1.11 % RMS. An account's own clock can date "activity" into a closed window; a cosigned record cannot. Sampling a Pareto(1.5) money sum misses by 2.9 % median, 80 % worst (docs/research/2026-12-21/D29-counting-humans.md) | 2026-12-21 |
| `identity-dedup.ts` | S6: with per-attester face DBs one face opens ⌊N·F/k⌋ accounts (N attesters, F = `FACE_MAX`, quorum k), checked by exhaustive search | 2026-12-19 |
| `face-registry.ts` | D0b: one human, one account beyond two relays. One account per face iff 2k > n + d (n attesters, k signatures, d dishonest or forgetful; exhaustive); two enrolments at once; what an absent relay costs. The face model's own error rates are in the private research repo (D0b.9) | 2026-12-24 |
| `upload-refusal.ts` | More is asked for than fits: what refusing new files saves, by rule and mark, with liars, a sudden loss and a shrinking network. Nothing refused: 1.2 % lost, 76 % short of copies; stopped at a middle of 80 %: none and none (sizes, churn, demand ASSUMED) | 2026-12-30 |
| `network-fill.ts` | D22: how full the network is, when offers are only stated. The sum of the offers is hidden by 5 % of the people; the fill of the middle device, a person counting for at most 30 GB, stands against 30 %, and reads 7 to 17 points high (offers and churn ASSUMED) | 2026-12-30 |
| `governance-vote.ts` | D30: "yes ≥ 50 % + 1 of active" has no no-show paradox but needs 62.5 % turnout at 80 % support — no measured human electorate reaches it; delegation does. Ballot ≈ 512 B (from a MEASURED 261 B cosigned record), 0.29 per shard per second at 10¹⁰. A sampled tally with 2¹⁰ grindable seeds needs a 2.33-pt margin at 16,590 (binomial exact vs Monte-Carlo). One byte dodges the 12-fail bar; a sponsor lockout prices persistence in humans. Chain-by-chain activation reaches 90 % of writers by day 292 (ASSUMED mix) (docs/research/2026-12-21/D30-governance.md) | 2026-12-24 |

---

## 13. Hard problems / honest open risks

Every open security finding and open risk, in **one table**. The S-rows were
audited against the code on 2026-09-23 (S1 and S3 were fixed that day, S12–S14
on 2026-09-26, S15–S24 were found and fixed or mitigated on 2026-10-17, and S25
on 2026-12-15; all
stay listed so the fix is not re-derived as a discovery); several need a decision
from Lucian rather than code. Principles-level open questions (PRINCIPLES.md →
*Using this document*) are tracked here too.

### OPEN security findings and risks (audited 2026-09-23, extended 2026-09-26, 2026-10-17, 2026-12-15, 2026-12-19, 2026-12-20, 2026-12-21, 2026-12-24, 2026-12-25 and 2026-12-26)

Researched options for S2, S4, S5, S8, S9, S10 (D9), S11 (D7) and R10 — measured, screened and made
mutually consistent — are in [PROPOSALS.md](PROPOSALS.md), awaiting Lucian.

| # | Finding / risk | Status | Where |
|---|---|---|---|
| S2 | **The settlement burn was taken as given.** A settle block's `storedBytes` — the figure the storage burn was computed from — was accepted as the provider stated it. | **GONE 2026-12-29** with the settle block and pay per read (HISTORY.md §5.2) | `ledger/engine/block-rules.test.ts` (a block of that type is refused) |
| S4 | **The credit bounds hold for honest readers only.** The credit window / one-paid-read-per-file rule is applied reader-side (`READ_CREDIT_IS_APPLIED_READER_SIDE`), so a colluding reader simply does not apply it. The second bound, sampled custody, is unwired: `selectChallenges` has no runtime caller and settlement never consults custody. And the distinct-reader floor (`MIN_DISTINCT_READERS` = 3) counts reader KEYS, because `distinctHumans` (`engine/core/sub-accounts.ts`) has no caller — three fresh keys pass it. | **GONE 2026-12-29** with the settle block and pay per read (HISTORY.md §5.2) | `ledger/engine/block-rules.test.ts` (a block of that type is refused) |
| S5 | **Global topics survive, including one regression.** Presence beacons rode the GLOBAL storage/receipts topic, and clients subscribed to storage requests, `files`, `lockouts` and `peer-addrs`. **The topic half is FIXED 2026-12-19 (D8,** `3f867ab` … `d4aa3c1`, follow-ups to `1ac267b`**)**: a client subscribes at start to `generation` and `relays` only; presence is asked of relays (`GET /presence`), storage requests and receipts go point to point (§6.1). **The relay half is FIXED 2027-01-01**: `/pending-sends` lists unclaimed sends only, at most 200, each person one turn before anybody's second (§11.1). | **FIXED 2027-01-01** | `src/network/p2p/topics.ts`, `src/network/storage-manager.ts`, `relay/block-queries.ts` |
| S1 | **Gossip receipts were unverified.** Any peer could forge "provider X holds CID Y", complete a publish handoff and make the uploader release its own copy. | **FIXED 2026-09-23** — `verifyReceipt` / `receiptSigningPayload` (`src/network/storage-signing.ts`); `handleDeliveredReceipt` drops unverified receipts, and only a self-receipt may update a provider's stored bytes. *Whose* testimony counts was the open half: closed 2026-12-19 by D7 (S11) — a receipt is only a nomination. | `src/network/storage-manager.ts` |
| S3 | **`STORAGE_TIMING` was unguarded**: `STORAGE_TIMING=fast npm run build` shipped a 6-minute lease. | **FIXED 2026-09-23** — honoured only under `vite serve`, like `TEST_FACE` | `vite.config.ts` |
| S16 | **`REQUIRED_ATTESTERS` / `LOCAL_ONLY` were honoured in a build** — either lowered a built bundle's attester quorum to 1. Same class as S3. | **FIXED 2026-10-17** — `requiredAttesters()`: a build never requires fewer than 2; only the dev server may go lower | `vite.config.ts` |
| S6 | **Cross-relay face dedup does not exist.** Each relay keeps its own face DB, so a human who reaches disjoint sets of attesters can hold more than `FACE_MAX` accounts, all of which pass engine nullifier dedup. Until D14 every attester accepted a client-chosen anchor nullifier, so the anchor limited nothing; since 2026-12-20 the judge mints the nullifier after its own match and the checker signs only the judge-signed one (`relay/judge/`). With per-attester face DBs the bound is ⌊N·F/k⌋ accounts per face (N attesters, F = `FACE_MAX`, quorum k; exhaustive search, research/2026-12-19/d0-d14.md §4.6) — with three relays since 2027-01-01 (N = 3, k = 2) that is 1 on mainnet (F = 1) and 4 on the testnet (F = 3). | **open** — the fix is the global commitment registry (§10.4, D0b); the bound is reproduced in `src/engine/sim/identity-dedup.ts`. Narrowed 2026-12-19 (D0): an attestation now binds one account key and network, and each relay binds a face slot to the first key it attested (F1, `e7aebd1`), so a released slot no longer re-issues for a fresh key; since 2026-12-20 a judge-only slot is given back only when every other attester signs that its pair never completed (§10.2 *Face slots*: the bound is unchanged with honest peers, + 1 a day per face with a lying one). The client-chosen anchor closed with D14. Still open: centroid drift on unconfirmed attempts; the judge and checker keep separate face DBs, so the bound above stands. **Researched 2026-12-24** (D0b): with d dishonest or forgetful attesters the bound is ⌊(N − d)·F/(k − d)⌋, so three relays at k = 2 are safe with honest relays only (a relay rebuilt without a wipe counts as dishonest), four at k = 3 with one bad one; the face model's error rate (S53) limits it before the quorum does | `relay/face.ts` (`findMatchingFace`), `relay/config.ts` (`FACE_MAX`), `relay/attest.ts` |
| S8 | **Identity was not enforced at consensus.** `addBlock` never counted an open's attestations, no trusted set was configured, and an attestation did not bind the account key, network or time: self-attested, copied, 1970-dated and cross-network opens each took the 1M UNIT grant (measured, research/2026-12-19/d0-d14.md §2.2). | **FIXED 2026-12-19** (D0, `dbdd4bb`): attestation v2 + one open rule (`checkOpenBlock`) in `addBlock`, light verification and relay admission, baked trusted set at k = 2 (§10.2); the former `it.fails` in `src/ledger/identity-consensus.test.ts` pass. **Still open:** ~~a trusted attestation costs an IP and a client-supplied descriptor~~ (closed by D14 2026-12-20: a judged session plus an independent spot-check, S38); both attesters are one operator and one failure domain (§10.5); a set change needs a build + wipe; no public nullifier/registry (D0b), so cross-attester dedup is S6 | `engine/core/open-identity.ts`, `engine/core/attestation.ts`, `engine/core/trusted-attesters.ts` |
| S9 | **The settle validator bounded nothing.** Readers need not be accounts, receipt counters were unbounded, `periodIndex` was not tied to time and registration was not required: 20 forged settles at one timestamp minted 12.6M UNIT, and one `bytesTotal = 1e300` receipt 5.6×10²⁹¹ milli-UNIT (`sim/mint-integrity.ts`). | **GONE 2026-12-29** with the settle block and pay per read (HISTORY.md §5.2) | `ledger/engine/block-rules.test.ts` (a block of that type is refused) |
| S10 | **Timestamps were unbounded.** Nothing enforced monotone per-chain time or a future bound; a future-dated registration is live to strangers for as long as its date says, and 20 future-dated registrations take every slot of a relay's discovery page. | **FIXED 2026-12-20** (D9: T1–T5, §4.5) — **T1** (`fbe29e0`): `checkLinkedBlock` refuses a block dated before its parent or not a safe non-negative integer; authors write `max(now, head)`; since D15 the same step rule (`engine/core/chain-step.ts`) runs on a G2 claim. **T2** (`fe61404`): a block dated > 5 min past the receiver's clock is deferred at the client's gossip ingest and the relay's `archiveEngineBlock`, never in `addBlock`, on replay or on archive reload. **T4** (2026-12-20): a stranger's grace starts at `min(claimed, first seen)`; a discovery page is a salted slice of a keyed ring and reads no timestamp (H8a/H8b closed, `sim/liveness-evidence.test.ts`). **T5** with D0 (`dbdd4bb`). **T3** is a stated rule with an audit (§4.5): the cross-signer orderings left are justified there. Still: proof-claimed (G2) blocks carry no T2 check | `engine/core/chain-step.ts`, `engine/core/timestamps.ts`, `engine/net/future-deferrals.ts`, `engine/content/provider-discovery.ts`, `engine/content/custody-sampling.ts`, `relay/engine-row-store.ts` |
| S11 | **Receipts from any key count as liveness evidence.** Measured: a laundering attack suppressed ALL repair (0 honest placements) and lost 13–40 of 40 objects in 90 days while the owner's screen read 10 live holders. | **FIXED 2026-12-19** (D7, `9af3492`) — a receipt is a nomination; only the owner's own probe, spot check, read or custody proof records liveness or admits a holder, and only one it assigned. Since D8 (`d4aa3c1`) a receipt goes only to the owner its request named, and spot-check receipts stay with the owner | `StorageManager.handleReceipt` |
| S12 | **Replace/delete requests did not prove ownership** — any keypair could erase any file network-wide. | **FIXED 2026-09-26** — `provableOwnersOf` (one owner per copy until D18), fail closed; delete's bookkeeping (tracking, file index, signals, beacon re-broadcast) gated on the same proof 2026-10-17 (`711112e`) | `src/network/storage/ownership.ts`, `src/network/storage/delete-replace.ts` |
| S13 | **Gossip could set a relay's signing key and face-verify URL**, redirecting enrolment and the raw face descriptor. | **FIXED 2026-09-26 / 2026-10-17** — keys and URLs only from the relay's own `/relay-info`; and since 2026-10-17 the raw descriptor, release proofs and Shamir shares go only to the baked attesters (`core/attester-candidates.ts`) — a self-announced relay had been a candidate, and share re-splitting, challenge fetch and the v3 share store all used every gossiped relay (an attacker announcing two relays collected the whole third factor) | `src/network/libp2p-network.ts`, `src/core/attester-candidates.ts`, `attesterCandidates` / `attesterHttpBases` (`src/app/attesters.ts`) |
| S14 | **File withdrawals compared timestamps across signers** — anyone's future-dated tombstone deleted another person's file on every holder, permanently; the relay archive keyed on the CID alone. | **FIXED 2026-09-26** — per (CID, uploader) in the engine fold, holder sweep and relay archive; relay admission defers records >5 min ahead. Serving (`selectFileRecords` / `countLiveFiles`, so `/files`) still folded per CID until 2026-10-17 (`711112e`) | `engine/content/file-index.ts`, `NeuronNode.sweepWithdrawnContent`, `relay/files.ts` |
| S17 | **Weight-0 keys held a committee seat.** Sortition floored every weight to one ticket, so any unbonded or slashed key — free to mint — could draw seats and count toward the finality quorum. | **FIXED 2026-10-17** (`934cdca`) — zero weight holds zero tickets; `applyVote` rejects a 0-weight voter | `consensus/sortition.ts`, `consensus/finality.ts` |
| S18 | **A failed spot check renewed the lease.** `CustodyLiveness` timed the lease from the latest observation, success or failure. | **FIXED 2026-10-17** (`934cdca`) — the lease clock is the last success, else first sight | `content/custody-sampling.ts` |
| S19 | **Replace requests: "was I a holder" failed open** — a provider with no `deviceId` counted as this device, so it could publish a custody self-receipt. | **FIXED 2026-10-17** (`f0d2729`) — used `servesFromThisDevice`; the message itself went on 2027-01-02 (S92) | `src/network/storage/ownership.ts` |
| S20 | **Withdrawn content can resurface.** Tombstones were kept for 2 × `MAX_OFFLINE_MS` (24 h), a window justified by "rejoin discards foreign bytes" — reversed 2026-09-21. A holder offline longer than that returns, keeps the bytes as spares, never sees the withdrawal and goes on serving the file. Same window for deregister tombstones in provider discovery (less harmful). | **MITIGATED 2026-10-17, 2026-12-29** — tombstones kept 730 storage epochs (two years, `tombstoneRetainMs`; 30 days until 2026-12-29), not 24 h; after a gap longer than a lease a holder re-checks every held CID instead of trusting the 200-newest page. Residual, accepted: a holder away for more than two years can still serve a withdrawn file — "no record" is not proof of withdrawal (private content is never announced), and permanent tombstones grow without bound | `content/file-index.ts`, `relay/files.ts`, `content/provider-discovery.ts`, `src/network/node/withdrawal-sweep.ts` |
| S21 | **Relay per-IP limits exempted more than localhost.** The exemption also covered `'unknown'` and every RFC 1918 address, so a relay on a home or office LAN (Principle 1's single-board computer) never limited its LAN clients, attestation cap included. | **FIXED 2026-10-17** — `isLoopbackIp`: only 127/8 and ::1 are exempt; `'unknown'` is one shared, limited bucket (verified live: a LAN address hits 429); `X-Forwarded-For` is honoured only from loopback or `TRUSTED_PROXIES` | `relay/rate-limit.ts` (`isLoopbackIp`) |
| S22 | **Two third-party services every client touched.** A country lookup sent each client's IP to `ipapi.co` at startup; the STUN-only fallback was `stun.l.google.com`. A required-in-practice outside party, an IP leak, and a dependency that can charge or vanish (Principles 1–2). | **FIXED 2026-10-17** (Lucian: fix) — the region hint is the device's IANA time zone (no network); STUN is `stun:<relay>:3478` from the baked relays (coturn on every box, scripted), and libp2p's built-in Google/Twilio/Cloudflare/Mozilla STUN defaults are overridden. `git grep stun:` finds only that helper | `network/node/device.ts` (`regionHintFrom`), `network/smoke/ice.ts` (`stunServersFromBootstrap`) |
| S23 | **A fresh node applied any peer's snapshot unverified.** On an empty ledger it fetched any announced snapshot CID (60 s, unbounded size) and registered every account record in it with no `_sig` check, first record seen winning, so an attacker could pre-claim username→pub mappings on a new device (recovery by that name then fails; a send to it goes to the attacker). Not attacked live. Snapshot *creation* could never succeed (bigint `JSON.stringify`), so no honest node produced one. | **FIXED 2026-10-17** — the app-layer snapshot feature and the client's `snapshots` topic are deleted (Lucian: option A; the engine's sharded `engine/node/snapshot.ts` is a different thing and stays). The relay's leftover `snapshots` subscription went in the 2026-12-15 cleanup | — (deleted) |
| S24 | **The legacy block synapses persisted unvalidated input.** Every message on `blocks/0..3` was written to the IndexedDB `blocks` store before validation and replayed on every start; each `open` registered a placeholder account in memory. The engine rejects every legacy block and nothing honest publishes there, so any peer could grow a client's store without bound (§1.1). | **FIXED 2026-10-17, completed 2026-12-15** (`a641b40`) — first the handler dropped `blocks/0..3` and `votes` unread and the legacy ingest, publish and vote paths were deleted (Lucian: option A); the 2026-12-15 cleanup removed what was left: clients and relays no longer subscribe to or route these topics, and `getSynapseIndex` / `NUM_SYNAPSES`, `src/core/vote.ts`, `castVote` / `processConflicts`, the legacy IndexedDB block and contract readers and the `AccountBlock` type are gone. The empty `blocks` / `votes` / `contracts` IndexedDB stores remain in the schema | `startupTopics` / `classifyTopic` (`src/network/p2p/topics.ts`, with a test that the legacy topics are neither subscribed nor routed), `relay/p2p.ts` |
| S25 | **Key blobs were unsigned: anyone could overwrite any account's blob.** `POST /keyblob` kept the newest `ts` from any sender, so a stranger could replace a victim's encrypted-key blob (fresh-device recovery denied — the blob opens with nothing the victim holds) or store their own blob under the victim's username. No key was exposed: a v3 blob still needs face + PIN + share. | **FIXED 2026-12-15** (`a641b40`) — blobs are owner-signed: the account's engine key signs `keyblob:${network}:${pub}:${username}:${ts}:${sha256(covered fields)}`, one builder for signer and verifier. The relay refuses an unsigned or badly-signed blob (403), another pub under an attested username (409) and a future `ts` (400); the store is capped at `MAX_KEY_BLOBS` = 100,000 with unattested rows evicted first; clients verify every fetched blob and prefer the pub that `/resolve` names. **Residuals:** on a relay holding no attested claim for a name the first verified holder keeps it (name squatting, until the attested owner displaces it); the username registry is not network-keyed; and a relay can still withhold a blob or serve an older validly-signed one (rollback) — clients ask several relays | `src/engine/core/key-blob-sig.ts`, `relay/keyblobs.ts`, `relay/routes-identity.ts` |
| S26 | **Withdrawals and publishes could be replayed.** A delete/replace was owner-signed over a timestamp nothing checked: replayed after the owner re-published the CID it destroyed the new copy, and a replayed old cache request brought deleted content back. | **FIXED 2026-12-19** — `WithdrawalClock` keeps, per (CID, owner), the newest publish and withdrawal acted on (in memory, LRU 10,000); a withdrawal acts only if signed after both, a cache request only if signed after the withdrawal — one owner's records only (T3). The publish time persists with the holder's record (`/cached-meta/` and `TrackedCidRecord` `publishedAt`). **Residual, accepted 2027-01-02:** withdrawal times are not persisted, nor is a deletion noted that arrives after a failed pull. So a restarted holder takes in a cache request replayed within its 15 days (S71), if it names that holder and somebody still serves the bytes. The copy counts for nobody and goes at the next full check of the withdrawals, after about 12 h of running (DERIVED: `MAX_OFFLINE_MS`, `node/withdrawal-sweep.ts`). | `src/network/storage/withdrawal-clock.ts`, `cache-intake.ts`, `delete-replace.ts`, `ownership.ts` |
| S27 | **Storage ownership could be taken.** A block push carried an unsigned `?uploaderPub=` that the holder recorded as owner; a replace naming another uploader's CID re-assigned it; a cache group's cascade deleted members held for other owners; an uploader's own blocks carried no owner claim, so another key could claim and delete them (the only staging copy included); a pushed copy earned a custody receipt with no owner, a chunked manifest before its chunks. | **FIXED 2026-12-19** — a push names no owner and earns no receipt until a verified request claims it; the owner's node resolves its own tracked CIDs to itself first; cascades re-check each member's owner and staleness; a holder receipts only when every CID of the request is held for that owner, and the receipt signs `ownerPub`; unclaimed pushed bytes expire, and a push never adopts a local block nobody claimed (a read cache); a replace keeps the bytes its new version still lists; a request names at most `MAX_REQUEST_CIDS` (2,049) and the withdrawal clock notes a publish only once a CID is held for its owner, so junk CIDs cannot flush it. One owner per held copy (the first signed claim won) is **fixed by D18** (`84efac6`): a capped claimant set per CID, each withdrawal removing only its own claim, an attested owner displacing an unattested squatter. **Residual:** a displaced unattested claimant loses its delete right at that holder (its copy is pinned, kept until disk pressure); 16 attested accounts can still fill one CID's set at one holder. | `src/network/storage/cache-intake.ts`, `ownership.ts`, `src/network/smoke-store.ts`, `storage-manager.ts` |
| S28 | **Gossiped engine blocks were persisted before validation** (same class as S24): a send behind an open `addBlock` refused was re-seated at restart and its receive credited (applied 0, restored 1, failed 1); a stale non-fork block was kept in `allBlocks` and written by the publish loop. | **FIXED 2026-12-19** — gossip is written only after `addBlock` accepts it (orphans wait in memory; start-up gossip is buffered until after the replay); `replayPersisted` never re-seats a stuck chain's failed block; `restoreVerifiedBlock` refuses a block a held chain contradicts; only proven fork siblings are kept, and written on arrival. Found while fixing it: a burn replayed before its mint truncated the minter's whole chain at restart — fixed (`block-rules.ts`, a burned-never-minted token is accepted only at the position its id derives from). | `src/network/node.ts`, `src/ledger/engine-ledger.ts`, `src/ledger/engine/block-rules.ts`; `src/network/node/restart-replay.test.ts`, `nft-replay-truncation.test.ts` |
| S29 | **G2 proof claims check no sender arithmetic.** `verifyPacket` checks quorum, signed head and inclusion only: an attested sender holding MINT sends 1,000 × MINT and the recipient's claim credits it (MEASURED ×1001). A holder of the sender's chain refuses the same block. | **FIXED 2026-12-20** (D15) — the packet carries the send's parent; `verifyPacket` checks the step a holder checks (`chain-step.ts`): the ×1001 over-send is refused. Residual: blocks before the parent are unseen (S34) | `engine/core/counterparty-proof.ts`, `engine/core/chain-step.ts`, `src/ledger/identity-consensus.test.ts`, `src/ledger/pending-credits.test.ts` |
| S30 | **A receive naming a send nobody holds credits on its own word.** `checkLinkedBlock` checks the source only when held: `receive{sourceHash: random, amount: 1e6 × MINT}` is accepted (MEASURED). | **FIXED 2026-12-20** (D16) — the receive stays in its chain, its credit pending until the source is held and backed or proven by G2; a send spending pending credit is not offered (§4.3). Converges on every replay order (40 shuffles tested) and across a reload | `ledger/engine/pending-credits.ts`, `src/ledger/engine-ledger.ts`, `src/ledger/pending-credits.test.ts` |
| S31 | **Relays speak plain HTTP.** The face-map input (one of v3 custody's three factors) and the Shamir share *store* cross the network in plaintext; only release is ECDH-wrapped. An on-path observer at account creation collects the face factor and both shares, leaving the PIN. | **FIXED 2026-12-19** — Caddy terminates TLS on both relays and every baked address is `https`/`wss` (SUPERNODE.md → *TLS termination*); since D14 no descriptor is uploaded at all — camera frames travel over `wss` to the judge and checker. Since 2027-01-02 a share is sealed both ways with ML-KEM-768 and P-256 together (`src/core/sealed-box.ts`; the relay's key lives a day, in memory: `relay/seal-key.ts`), because TLS recorded at a sign-up and broken years later would give both shares and with them the account's keys for good. Who offers that key is still shown by a P-256 signature: somebody who can forge it DURING the sign-up is not stopped. Residual: a raw-IP `BOOTSTRAP_ADDRS` override is still plain HTTP | `src/ui/account-create.ts`, `src/network/recovery-share.ts`, `relay/recovery.ts` |
| S32 | **Payload-claimed identities keyed gossip state.** The relay's peer-addrs cache trusted the payload `peerId`, clients took anyone's peer-addrs, the smoke GossipSub hub trusted a signal's claimed `from`, and smoke-hub addresses were first-come. | **FIXED 2026-12-19** — the smoke hub keys signals by the authenticated (StrictSign) sender; a smoke-hub register is signed by the address key over a per-socket nonce; own-file announcements are owner-signed and must be fresher than any held record or tombstone. The peer-addrs half went with the topic, the relay cache and the client's peer dials (D8, `145b2aa`). | `src/network/p2p/gossip.ts`, `relay/smoke-hub.ts`, `src/network/smoke/hubs.ts`, `storage/own-files.ts` |
| S33 | **A send could be received twice.** `checkLinkedBlock` checked that a receive matched its held source, never that the source was unclaimed, so a hand-signed second receive of the same send credited again (and an `nft-receive` re-took a token already sent on). Only the honest author path (`createReceive`) consulted the claimed set. Found by the chain-retention research. | **FIXED 2026-12-19**, re-cut 2026-12-21 — for payments it is a CREDIT rule: only a chain's first receive of a send can release, a repeat joins the chain and stays pending (a refusal would fork a holder that pruned the first receive from one that had not); the guard is per claimant chain (one global flag let a stranger's receive deny the recipient and block the recall — SCREENING §28); and it survives pruning through the stale-source rule (§4.6). An `nft-receive` is still refused when its source is already claimed, by one global flag (S43) | `src/ledger/engine/pending-credits.ts` (`firstClaim`), `src/ledger/engine-ledger.ts` (`claims`), `src/engine/core/stale-source.ts`; `src/ledger/claim-by-recipient.test.ts`, `stale-source.test.ts`, `identity-consensus.test.ts` |
| S34 | ~~**A light (G2) claim trusts the sender's balance before the send.**~~ The packet shows the send and its parent; a forged credit earlier in the sender's chain (an S30 receive) is invisible to it. Holders of the sender's chain hold that credit pending and do not offer the send (D16), but a recipient claiming by proof credits it, and its own later sends then pass a light check too. MEASURED: an attested sender forges a receive of 1,000 × MINT, sends it; the accomplice's proof claim credits 1,000 × MINT. No bounded packet can see the prefix; closing it needs someone who validated the prefix to vouch (the decided yearly per-account checkpoint, chain retention; or committee finality once validators are live) | **CLOSED 2026-12-20** (D19, §4.6): the packet carries the history since the sender's latest k-cosigned checkpoint (or open); every rise since it is unshown, so the forged 1,000 × MINT is refused, with or without a checkpoint after it. Residuals: k colluding cosigners (= the attester set, one failure domain) can certify forged credit; the cosigner replays its whole archive (O(N), testnet only — at scale the k archive holders of the account, unbuilt) | `engine/core/checkpoint.ts`, `engine/core/counterparty-proof.ts`, `relay/checkpoints.ts`, `src/ledger/checkpoint.test.ts`, `src/ledger/pending-credits.test.ts` |
| S35 | **A smoke address was not bound to the provider key that claims it.** A presence beacon is signed, but the address in it is whatever the provider writes: an impostor naming an honest provider's address could take its read credit (the receipt named the impostor, the honest peer refused it) and — found while fixing it — its liveness evidence, looking alive on another's service. Nobody minted | **FIXED 2026-12-24**: before a read is credited the serving peer signs the reader's fresh nonce together with its own address (`provider-at-v1`), so an answer cannot be relayed from another address; asked after the read, once per address per day. No proof: no credit and no liveness evidence. Residuals: the claimed address still orders the mesh-first fetch (a hint: it can cost a detour, not credit); a provider on an older client earns nothing from newer readers | `network/storage/provider-proof.ts` + test, `network/storage/app-reads.test.ts` |
| S36 | **An owner that says it stores nothing, or hides who keeps its files.** The committed `storedBytes` is the owner's declaration, so a modified client could commit 0, or give no lines and get its fee back, and have its files kept. **Closed 2026-12-29 by lines for everybody** (§9): every owner gives lines, the free gigabyte too, and the relays bound them by what its lock pays for or that gigabyte. A file on no line for three days is a spare: not counted in the space a holder says it has left, first to go, and after a month at most a tenth of the offer, at least 1 GiB (`network/storage/room.ts`). Judged only once EVERY referee has kept lines for 30 days: one that lost its disk would else empty every device. A line that only some referees show pays nobody, but for keeping the file it is doubtful, for the owner may hide it or a relay may leave it out: ten times slower to a spare (30 days), ten months to the tenth; and when that is so for three persons and more than a fifth of all, it is the relay's doing and counts as listed (`day-shelf.ts` → `relaysDiffer`). A day on a line takes back only a fifth of a day without one, or a line given now and then would do. What is left: an owner that gives lines on most days only pays for those days; a referee that hides one person's lines for a month makes spares of that person's files; a cheat has files kept in space nobody needs, a tenth at most; a person's main and each of up to 16 devices has a free gigabyte of its own; the relays hold everybody's lines until the per-account referee groups; a stand-in's copy has no line and earns nothing, and keeps its place for a month (`tookOver`); a free account that has not been online for 400 days has its files kept only while there is room | **FIXED** (2026-12-29), limits named | `network/storage/room.ts`, `owner-lines.ts`, `relay/day-pay.ts` |
| S37 | ~~**A back-dated delete skips accrual.**~~ A `storage-commit` that lowered `storedBytes` could claim its parent's millisecond and skip the charge since then | **CLOSED 2026-12-29**: the fee of a day is fixed by the checkpoint before it, and counted in the cosigners' days (§9) | `ledger/storage-lock.test.ts` (*dated back it skips nothing*) |
| S38 | **D14's ceilings (relay-judged liveness, 2026-12-20).** Attacked before and after building (black-hat-review). Closed: a client-supplied descriptor (no endpoint takes one); a looped still (static abort); a picture for the identity behind a live head (sweep-frame identity gate on both relays — a test performs the splice); judge receipts and tickets replayed across accounts, requests, ticket sets or roles (all bound and spent once); frame substitution at the checker (hashes fixed by the judge before the draw); a client steering the pick by `requestId` (commit before nonces). Open, priced: **(a)** judge shopping — a client can discard tickets and ask again, bounded by 40 tickets per address per day, and with two identical relays it only matters if one is hostile; **(b)** a colluding relay can choose its nonce after seeing the other ticket, so it can make itself judge; **(c)** a rogue judge plus recorded video of a real stranger (walking toward a camera, acting) passes the checker, which proves only that the drawn frames are consistent, not that they were live or when — its 1:N gate still caps that stranger at `FACE_MAX`; **(d)** a virtual camera fed a real-time face puppet or deepfake passes both relays (no sensor attestation exists); **(e)** onboarding DoS: one worker per box, a no-face stream holds it until the 60-s setup deadline, so ~36–72 addresses (or /64s) cycling tickets hold one relay's judge all day (40 sessions × 60 s per address per day; half the picks name the other judge); **(f) FIXED 2026-12-20** (`bab0f69`): the ticket request is signed by the account's engine key over (network, account, requestCommit, ts ±2 min) and verified before a ticket is issued, so only the key's holder can replace a live ticket; a replay inside the window returns the same ticket (was: a stranger who learned an account key before its open could replace its live ticket, failing that creation once — d0-d14 §7 step 1.6); **(g)** both relays see the face video (judge: every analysed frame; checker: 30–60), linked to IP, account and username — kept in memory only, logged as counts only | **OPEN** — (a)/(b) need the committee's finalised block in the seed; (c) needs a checker in another failure domain (§10.5) and sensor attestation; (d) has no fix in sight; (e) narrowed 2026-12-24: setup ends 20 s in if no single face was seen (`FIRST_FACE_TIMEOUT_MS`; first faces MEASURED at 0.6–5.0 s, n = 4), so a no-face or two-face stream holds a worker a third as long; a stream that shows one face and then never finishes setup still holds it for 60 s; (f) fixed | `relay/judge/`, `src/core/judge-protocol.ts`, `src/network/judge-client.ts` |
| S39 | **Shared calibration's price (D11, 2026-12-20).** Signed probe results counted once per attested account, the 3rd-highest knee credited (§8.3). Closed: one local prober counting as three; forged, unattested, self-measured, other-network and replayed-past-the-window results (tests); one attested account filling a relay's store with made-up provider keys (≤ 512 per prober); and, found building it, the ladder never running against a spot-checked holder (every spot-check sample reset the walk's due time, so no holder was ever calibrated — `calibratedAt` now records walks only), and a walk too thin to judge (one batch per rung gave rungs 1 and 2 fewer than `MIN_SAMPLES_PER_LEVEL` = 3 samples; each rung now runs batches of its concurrency until it has 3). Open, priced: **(a)** a ring of 3 attested accounts sets any capacity for a provider — it lowers that provider's copies above the floor, never below 10, never earnings; **(b) FIXED 2026-12-20** (`187afc7`): which ≤ 8 results a relay (and a client book, over its union of relays) keeps per provider is the lowest `H(salt ‖ provider ‖ prober)`, one per prober (its newest replaces its own), under the holder's own secret random salt — posting order, freshness and a key ground before its open buy nothing, so an attacker's expected share of a provider's slots ≈ its share of the attested probers of that provider reaching that holder; the expiry window, the 512-per-prober and 50,000-in-all caps still remove (was: 8 attested accounts posting fresh results crowded honest probers out); **(c)** a prober is not bound to having fetched anything: an attested human may sign a result for a provider it never probed (the 3-human bound is the only bound); **(d) BUILT 2026-12-20**: the throughput half — a prober times 3 × 1 MiB ranged reads of one of its own blocks the provider holds, from the first byte back, signed on the same result and counted by the same rules (§8.3); it only lowers a capacity (`min(knee, throughput × W / S)`), so a 3-account ring inflating it buys nothing, and deflating it costs what (a) costs; **(e) new, priced**: a prober skips its throughput leg once 8 probers already carry a rate for that provider (the fan-in bound), so 8 attested accounts keeping 8 low rates in front of a selector suppress honest legs and set that provider's large-file capacity low — more copies of read-demanded large files it holds, never above 30, never earnings | **open** — (a), (c) accepted (DECISIONS 2026-12-20), (b) fixed, (d) built; (e) for Lucian | `engine/content/probe-result.ts`, `network/storage/calibration-book.ts`, `relay/calibration.ts` |
| S40 | **The account directory and the presence gate cost a keypair, not a human.** `archiveAccountRecord` admits any self-signed record, and `acceptPresence` gated beacons on that directory; its comments claimed an attested open. The archive likewise admits a `storage-register` at index ≥ 1 whose open it never saw. So keypair Sybils could (a) fill the presence store — `MAX_PRESENCE` 100,000, oldest-update-first eviction, at `PRESENCE_POST_IP_MAX` 30/min per IP: ~3,300 IP-minutes, DERIVED — evicting honest beacons (addresses) between their 30-min re-posts; (b) until 2026-12-20, take discovery slots. Read from code, not attacked | **(a), (b), (c) FIXED 2026-12-20.** (b): `/providers` lists only accounts whose attested open is archived (§8.4). (a): `POST /presence` holds a beacon only when the poster's open (an index-0 row, admitted only through `checkOpenBlock`, or a device's sub-open, at most `MAX_SUBS_PER_PARENT` = 16 per attested main) is archived on that relay — `EngineRowStore.hasOpen`, the listing's own test (`f4fae1c`). **Bound (DERIVED):** each held beacon is one attested human (or one of its ≤ 16 devices), so evicting an honest beacon by flooding needs > 100,000 − (honest held) attested opens on that relay, where it needed keypairs and ~3,300 IP-minutes. The race (a beacon before its open) is a distinct 404 `no-attested-open`; the client re-posts the same envelope to that relay at 15 s / 60 s / 5 min, and a relay holding the directory record but not the open asks peers for the chain (one limiter). Tests: `relay/presence.test.ts` → *S40* (directory-only keypairs refused — fails on the old gate; a register without its open refused; the race; a keypair flood evicts nothing). **(c) FIXED 2026-12-20 (decided the same evening):** `archiveAccountRecord` stores a record only when the account's attested open is archived on that relay (`EngineRowStore.hasOpen`, the presence gate's own test), and refuses one over 16 KB. A record that wins the race against its open (the client publishes both at once, on different topics) waits in a pending set — 10,000 in total, 32 per originating gossip peer, 5-min TTL; removers: the open (admitted then), the TTL, a wipe; full = refuse new, never evict — and is admitted when the open lands. Readers, enumerated first: `/resolve` (a pending record is never served); the `/resolve`-miss backfill (a peer's record that lands pending also fetches the account's chain, so the open — and with it the record — arrives); the inbound backfill trigger (`accountStore.has`, now an attested account); the presence trigger (asks peers for a chain when a beacon's record is stored **or pending** — it would otherwise never fire); boot (`loadAccounts`, after the engine archive, through the same gate). **Bound (DERIVED):** each directory entry is an attested open on that relay — a keypair can no longer blank an unregistered name (S15) or grow the file; the pending set is ≤ 10,000 × 16 KB (160 MB at the cap; 48 MB at the largest live record, 4.8 KB, MEASURED 2026-12-20) in memory and never persisted. The per-source cap keys on a libp2p peer id, which is free to mint, so the total cap is the real bound; a flood that fills it delays no honest record past its open (an opened account's record bypasses the set). Tests: `relay/accounts.test.ts` → *S40 (c)*, `relay/presence.test.ts` (the race through the pending set); probe: `g1-resolve-smoke` checks a bare keypair's record is never served and a record published before its open is served only after it | `relay/presence.ts`, `relay/accounts.ts`, `relay/engine-blocks.ts` |
| S41 | **The D14 recovery step's ceilings (2026-12-20).** Attacked before and after building (black-hat-review; `relay/judge/recovery.test.ts` performs each closed attack). Closed: a client-supplied descriptor (no release takes one; the trajectory endpoints are gone); a session judged for account A releasing B's share (A's live face misses B's `nid`, one backoff step for B); tickets or receipts replayed across requests, roles or purposes (`purpose` signed into tickets and receipts, single spend per role); a stranger replaying the victim's receipt and frames to the checker (the share is wrapped to the `ephPub` in the checker's own ticket — the stranger cannot open it); one relay acting as both judge and checker; a photo (depth sweep), a looped still (static abort), a live head lending its sweep to the victim's picture (sweep identity gate). Open, priced: **(a)** a **rogue custodian** that judged or checked the victim's creation can have kept those frames; picked as judge (½ per ticket set, retried within ticket caps and the backoff), it signs a receipt over them and the honest checker — which re-judges frames, not their liveness or timing (S38 (c)) — releases its share; with its own share and the victim's PIN (600k-iteration PBKDF2 per guess, offline against the public blob's verifier) the account opens. Needs a relay key, the victim's PIN, and recorded frames. Two full sessions (each custodian judging live) would raise this to S38 (d)-class injection — a decision, not built; **(b)** **lockout DoS:** anyone may run a session naming a victim account and fail the match; each failure is a backoff step for the owner (24 h cap). It now costs a full camera session per step (was: one HTTP POST), bounded by 30 release decisions per IP per day; **(c)** recovery tickets are unsigned: they fill the shared 10,000-ticket ceiling at 40 per address /64 per day, as open tickets from throwaway keys already can (S38 (e) class); **(d)** **heal path removed:** a relay that did not attest an account's open cannot become its custodian (the client-descriptor binding was the only way); with every account attested by both baked relays this changes nothing today, and a third attester added later starts with no custodies until a wipe; **(e) FIXED 2026-12-24**: change-face is a judged, account-signed rebind on both relays (§10.6, `relay/face-rebind.ts`), which adds the new face beside the original at most once per human per 180 days. Left open by it: a relay with no face for the account has nothing to match against and refuses, so (d) stands. Noted while building it: `attestFace` still averages every attestation's face into the original, retries of one key included, so repeated attempts can pull it towards one extreme of a person's own range — small, bounded by the per-IP cap, not fixed | **OPEN** — (a) needs Lucian's call (two judged sessions vs. accept), and in the end sensor attestation; (b) accepted at the current cost; (c) as S38 (e); (d) moot while both baked relays attest every open: decide when a third is added; (e) fixed | `relay/recovery.ts`, `relay/judge/service.ts`, `relay/judge/tickets.ts`, `src/network/judge-client.ts` |
| S42 | **D21's residual exposure: a full holder releases a receive of an old send before the recall reaches it (2026-12-20).** Attacked before and after building (black-hat-review; `ledger/d21.test.ts`, `relay/send-outcomes.test.ts` perform each closed attack). Closed: a recall without k cosignatures, with another send's outcome, a larger amount, before the horizon, twice, or of another chain's send; a back-dated send (the referee's horizon runs from its own first sight); recall and claim both crediting (stratum 1 voids the receive's credit in every replay order; a late recall re-derives D16); a recall under 2k ≤ n (refused); one referee committing claim while the other commits recall (the tentative one converts on signed answers; forged and self answers ignored). **Was open:** a sender and recipient colluding — the recipient writes the receive but never shows it to the referees, waits 360 days, the sender recalls, and the recipient spends the credit at a FULL holder (one that holds the sender's chain) that has not yet seen the recall block. **Fixed 2026-12-21** (`31efa52`): a receive that FIRST reaches a holder when its source is within one cosigner window (15 min) of the recall horizon, or past it, releases only once k designated referees' signed `claim` answers were noted as evidence (`EngineLedger.noteClaimEvidence`, like a G2 proof — never fetched inside the rule); first sight is the holder's own clock, persisted with the row (`seenAt`, `claimShown`), so the gate is the same in every replay order; one bounded `GET /outcome` per such send (`node/claim-evidence.ts`: 8 a sweep, backoff 20 s → 1 h, ≤ 1,024 tracked), never a chain pull; a referee's own view skips the gate (its table is the evidence). **Residual, priced:** (a) a holder that saw the receive YOUNG (before the horizon) and never saw the recall still credits it until the recall block arrives — the referees then held the receive and would have refused the recall unless the recipient showed it to this holder only; one payment's worth, re-derived on arrival. (b) A row with no recorded first sight (written before this fix) is judged as seen now: after a wipe-less upgrade an honest old credit waits for one `/outcome` round trip. (c) The gate needs k referees reachable: with none, an old credit first seen late stays pending (fail closed). Also: the referee table is one entry per archived send, O(archive) (§13 S34); exclusivity is a cosigner property — all k can sign a recall over a claim | **FIXED 2026-12-21** — residuals (a)–(c) | `engine/core/send-outcome.ts`, `relay/send-outcomes.ts`, `ledger/engine-ledger.ts`, `network/node/claim-evidence.ts`; `ledger/s42-claim-evidence.test.ts`, `network/node/claim-evidence.test.ts` |
| S43 | **An `nft-receive` of an unheld source is applied as custody, and its claim flag is global (2026-12-21).** Found attacking the pruning prerequisites (black-hat-review). `checkLinkedBlock` applies an `nft-receive` whose source it does not hold "optimistically": the receiver's custody is recorded as holding the token and `NftState.claimed` gets the source hash. (a) **Theft on a node's view:** one signature — an `nft-receive` naming any hash — applied before the owner's chain (replay is accountId-sorted; grind a low key) leaves the forger the token's owner there (`deriveNftOwner` keeps the incumbent among two holders); that view then accepts the forger's `nft-send` or `nft-burn`. MEASURED in four arrival orders: forger first → owner = forger in three, owner first → owner kept. (b) **Denial:** a stranger's `nft-receive` naming a real `nft-send`, applied first, makes the true recipient's own fail `source nft-send already received` and truncates their chain. The payment side of (b) was fixed the same day (SCREENING §28); NFTs need D16's shape — custody pending until the source is held or proven, a per-claimant flag — which changes what "owner" means mid-replay | **FIXED 2026-12-24** (D24, §4.2): custody pending until shown, claims per chain; every arrival order agrees. The two pinned cases now pass | `src/ledger/engine/block-rules.ts`, `nft-state.ts`; `src/ledger/open-findings.test.ts`, `src/ledger/nft-custody.test.ts` |
| S44 | **A `sub-revoke` may cut BELOW a payment the sub-account already made (2026-12-21).** `subRevokeError` checks the cut block is the sub's and the amount is its balance there; nothing binds `cutIndex` to the sub's head. One human pays from a sub-account, takes the goods, then revokes the sub with a cut before the payment: the sweep returns the amount to the main and the recipient's released credit goes back to pending for good (MEASURED: main back to its mint, shop pending 1,000). Cost: nothing; it is the designed "a thief's writes after the cut back nothing" pointed at an honest payee. Every payment from a sub-account is revocable by its main until something fixes the cut — candidates: the cut must be at or above the sub's last block covered by a cosigned checkpoint of the sub, and credits baked at the recipient's checkpoint survive a later cut (§4.6 prerequisite 6) | **FIXED 2026-12-24** (D25 + D27, §10.7): the cut carries k referees' cosignatures, never under a checkpoint of the sub or a claimed payment. Residual: all k can sign both | `src/engine/core/sub-accounts.ts`, `src/ledger/engine-ledger.ts`; `src/ledger/open-findings.test.ts` |
| S45 | **A cosigning relay took any archived send as proof (2026-12-24).** The archive stores a block on its signature; the cosigner's replay then re-seated every archived row it had not validated as a *proven* source (`restoreVerifiedBlock`). So a send placed behind a gap in its own chain — never replayed, spending money its author does not have — released its receive in the relay's view, and both relays would cosign the credit as shown: free money with a real checkpoint, no collusion. PoC failed on the old code (`relay/cosigner-evidence.test.ts`) | **FIXED 2026-12-24** — the cosigner replays held chains only (`restore: false`) | `relay/checkpoints.ts`, `src/ledger/engine-ledger.ts` |
| S46 | **A referee committed recalls and pools from blocks nobody cosigned (2026-12-24).** `noteArchivedBlock` read a `recall` or a checkpoint's `pooled` list off any validly signed block, by any account. One keypair could mark a stranger's send recalled or pooled at a relay: `/head-proof` 410, the receive counted pending by that cosigner. PoC failed on the old code (`relay/cosigner-evidence.test.ts`) | **FIXED 2026-12-24** — the outcome's k cosignatures and the send's owner are checked first | `relay/send-outcomes.ts` |
| S47 | **A light claim of an NFT never checked that the sender held it (2026-12-24).** `verifyPacket` proved the send block and its balance, nothing about the token: any attested human could "send" any token to a light client. Also a mint could name any token id, so a stranger could mint a known id first, and the true minter's chain was refused at its own mint | **FIXED 2026-12-24** — custody against the packet's history or the anchor's `tokensRoot`; a mint is valid only at its derived id (§4.2) | `src/engine/core/counterparty-proof.ts`, `src/engine/core/nft.ts`; `src/ledger/nft-custody.test.ts` |
| S48 | **"Persisted before signing" was not true (2026-12-24).** `atomicWrite` logged a failed write and returned, and the dirty flag was cleared before the write: on a full disk a referee signed a recall it would forget at the next restart, and the 503 path could not run | **FIXED 2026-12-24** for the two referee stores (`durableSaver`, rejects and stays dirty). The residue (an unreadable `.relay-send-outcomes.json` started empty, and any read error but a missing file did for both) is **FIXED 2026-12-24**: only an absent file is empty, anything else stops the relay. Three gaps in this remained, **FIXED 2027-01-02**: `/checkpoint` did not wait for the archive (a relay that forgot the head it signed over would sign over another block there), `/outcome` told a claim it had only in memory, and no directory was flushed after a rename, so a power cut could bring the old file back. A failed write of faces, names, recovery shares or key blobs was only logged, and the relay had answered for them already: **FIXED 2027-01-02**, they are on disk before the attestation or the yes leaves, and refused if they cannot be written. A wipe wrote the new generation before the emptied stores, so one that was cut off left a relay at the new generation with what was wiped, faces included: **FIXED 2027-01-02**, it is written down first that it has begun, the new generation comes last, and the next start finishes it (SUPERNODE.md → *Resets*). A relay told to stop did not write the blocks of its last 5 s, nor most other stores, and without libp2p wrote nothing: **FIXED 2027-01-02**. Still open: a kill or a crash loses up to 5 s of blocks and of account and file records, over which the relay signed nothing; they come again from their owners and the other relays | `relay/persist.ts`, `relay/send-outcomes.ts`, `relay/sub-cuts.ts`, `relay/checkpoints.ts`, `relay/attest.ts`, `relay/routes-identity.ts`, `relay/generation.ts` |
| S49 | **Two views that still differ by arrival or reload (2026-12-24), read from code while fixing S43–S44.** (a) A payment `receive` whose HELD source does not match (amount, recipient) is refused, but joins as pending when the source arrives later: a dishonest author's own chain ends at different blocks on different holders. (b) Credit from a sender frozen later is released or pending depending on what a node had seen when it reloaded, until the recipient's checkpoint covers it (then final, D27) | (a) **FIXED 2026-12-24** — such a receive joins and stays pending, whichever came first. (b) **OPEN**, bounded by D27 | `src/ledger/engine/block-rules.ts`, `src/ledger/engine/pending-credits.ts` |
| S50 | **A full recompute released forged credit when the recipient's key sorted first (2026-12-24).** A late recall, pool, cut or dating checkpoint re-derives D16 (`recomputeCredits`). It re-noted one chain at a time in key order, so a recipient ahead of its sender was judged while the sender's forged receive was not filed yet: the payment looked backed and was released. Alone, an attacker writes a forged receive, pays a second key that sorts first, and triggers the recompute with a recall or a device revoke of their own; full holders and cosigning relays then credit money that never existed. In the code since D21 (2026-12-20); found by a 60-shuffle test that failed on some random keys only | **FIXED 2026-12-24** — everything is filed before anything is judged (`PendingCredits.rebuild`) | `src/ledger/engine/pending-credits.ts`; `src/ledger/recompute-order.test.ts` |
| S51 | **Forgetting a send's outcome let a referee sign the opposite one (2026-12-24, latent).** `forgetSends`, meant for the pruning step and called by nothing, dropped entries bare. A payer whose claimed payment was dropped gossips the old send again; the referee files it as new, and 360 days later signs its recall. With the payee's credit final (D27) both hold the money. Every honest referee would do the same, so no collusion is needed | **FIXED 2026-12-24** — `forgetFinalSends` leaves one number per account, at or below which nothing is signed or re-filed (§4.6, prerequisite 3) | `relay/send-outcomes.ts`; `relay/settled-sends.test.ts` |
| S52 | **Sends pooled by a sub-account vanished from the UBI pot (2026-12-24).** The pot's scan skipped every chain without an attested open, devices included, so what a device's checkpoint pooled was debited and paid to nobody. Not an attack: a loss | **FIXED 2026-12-24** — a device's pooled sends count, its open and claims do not | `src/engine/core/ubi.ts`; `src/engine/core/ubi.test.ts` |
| S53 | **No face model supports one account per face for the whole network (2026-12-24).** Strangers are sometimes taken for one person, for some groups of people more often than others, so past some size honest newcomers are refused; no freely licensed model comes near 10¹⁰ people. A refused person has no second path. The figures are in the private research repo (D0b.9). | **open** — what clears a wrongly refused person: PROPOSALS D0b, question 4 | `relay/face.ts` (`findMatchingFace`), `MATCH_THRESHOLD` |
| S54 | **A second account by trying again (2026-12-24).** A returning person is sometimes not recognised, so repeated attempts can succeed. Reduced 2026-12-25 by the new model, not closed. All relays judge the same capture, so a larger quorum does not help. The figures are in the private research repo (D0b.9). | **open** | `relay/face.ts` |
| S55 | **A look-alike is merged into another person's entry (2026-12-24).** Where `FACE_MAX` > 1, a stranger under the match threshold gets the owner's nullifier and a slot. (Until 2027-01-02 the stored face also moved half-way towards them.) That stranger also passes the face factor of the owner's recovery. | **open** | `relay/face.ts` (`attestFace`) |
| S56 | **Recovery refuses the owner when a stranger's face is nearer (2026-12-24).** `releaseOnJudgement` takes the nearest entry and then requires the owner's nullifier; an owner well inside the gate of their own entry was refused, and the backoff steps. Now 1:1 against the bound human (`matchesHuman`). The nearest-entry rule stopped only a look-alike who had enrolled themselves; one who had not already passed. | **FIXED 2026-12-24** | `relay/recovery.ts` (`releaseOnJudgement`) |
| S57 | **One relay down stopped every enrolment, rebind and recovery session (2026-12-24).** Fixed the same day: a session may lack a relay that both drawn relays find unable to take part (§10.6, *A relay that is down*). Matters from three relays on; at n = k = 2 both are still needed. **Residual, accepted (D0b.4):** whoever can keep a relay unreachable from both drawn relays steers the draw to the rest. | **fixed** (residual accepted); never run between two real boxes | `relay/judge/absence.ts`, `tickets.ts` (`confirmAbsent`, `admitHello`); `absence.test.ts` |
| S58 | **The slot-release rule assumed k = 2 (2026-12-24, read from code).** With k ≥ 3 an attempt that stops after two signatures kept its slots for good; at `FACE_MAX` 1 an honest person who lost that key was locked out. `pickRoles` also draws only one checker. | **Half FIXED 2027-01-01**: a slot goes back when the others' signed answers add up to fewer than k − 1 spotchecks, at the judge and at the checkers (§10.2; tests with k = 3). **open**: `pickRoles`, the client and the judge service still work with one checker; before any k > 2 | `relay/face-slots.ts`, `src/core/judge-protocol.ts` (`pickRoles`) |
| S59 | **Face descriptors survived every network wipe and nothing removed them (2026-12-24).** They are biometrics of people with no account (images can be rebuilt from such descriptors), and they grew without a remover (§1.1). Now a testnet wipe erases the testnet faces, the `.bak` copy included; a restart or an update never does (DECISIONS 2026-12-24). | **FIXED 2026-12-24** | `relay/face.ts` (`eraseFaces`), `relay/generation.ts` |
| S60 | **Enrolment tells whether a face has an account (2026-12-24, read from code).** The refusal says "Face limit reached"; anyone who passes liveness as that person, or looks like them, learns it. A look-alike who enrols first also blocks the other person at `FACE_MAX` 1. | **open** | `relay/attest.ts` |
| S61 | **A relay file that could not be read was taken for an empty one, and the next save overwrote it (2026-12-24).** Faces, recovery shares, usernames, key blobs, the directory; an identity key was replaced by a new one; an unreadable generation became 0, so the relay "caught up" with its peers by wiping itself. One bad update would have done it on every relay at once. Now only a missing file means empty; anything else stops the relay with the file untouched (`readStored`). Still true: a generation file that is *missing* beside other data reads as 0. The block archive was missed then: a foreign or damaged one loaded as empty or cut short and was written over at the next save, and a loader that threw left a process without HTTP that pm2 showed as running. | **FIXED 2026-12-24**, the archive and the exit **2027-01-02** | `relay/persist.ts` (`readStored`), `relay/append-log.ts`, `relay/server.ts`, every loader |
| S62 | **A testnet reset also wiped another network's data on the same relay (2026-12-24, read from code).** The wipe cleared every store whatever the network, and a relay runs it on a peer's word: with mainnet on the same box, a testnet operator or one peer relay would have erased mainnet's archive, recovery shares and pay there. The first accounts of either network became the testnet's operators, too, and a username taken on one network was taken on the other. | **FIXED 2026-12-31**: each store gives up one network's entries alone; operators are accounts of the testnet; names are kept per network. A test names every store that can be cleared, so a new one cannot be forgotten. The manual recipe (SUPERNODE.md → *Resets*) still deletes whole files: not for a box with mainnet on it | `relay/generation.ts` → `STORES`, `relay/network-keys.ts` |
| S63 | **Nothing tells a reader who holds someone else's file (2026-12-25, read from code, DERIVED).** Holder addresses are kept only for files this device owns (`gossip-observations.ts`), and a file record names no holder, so any other reader asks the 8 providers it heard from last. With 10 copies that finds a holder 98 % of the time among 30 providers, 7.8 % among 1,000 and 0.08 % among 100,000; 30 copies among 1,000 is 22 %. Test networks are too small to show it. More copies do not fix it. | **FIXED 2026-12-26** by the owner-signed holder list (D32 (a), §8.5). A test with 40 providers fails to read without the list and reads with it (`storage/app-reads.test.ts`); not yet run on live relays. Hardened the same day after an adversarial review (trickling holders, lost lists, replay after the tombstone, one human's 17 keys, a hung relay, short sessions, API reads). Left: a list goes stale while the owner is offline and stops counting after 15 days, so a file whose owner is gone falls back to the providers a reader knows; a list a relay lost comes back within a day; where ONLY listed holders have the file, hostile ones sending just above 14 KB/s can delay it by up to about a minute, once per file (8, 24, 56 s); a relay that lacks the tombstone (rebuilt, or its store past 200,000 records) takes a replayed list for the rest of its 15 days; a reader cannot tell which lists come from one human, only honest relays filter that; a holder the reader does not know as a provider serves unpaid; the list shows everyone who holds a public file; an attested accomplice can still put another's address in its own beacon (S35), one dial and one small request per reader and file | `engine/content/holder-list.ts`, `sim/popular-file.ts` |
| S64 | **Every block was downloaded from up to 8 peers in full (2026-12-25).** Reads raced whole blocks and the transport cannot cancel a loser, so a read cost its holders up to 8× the bytes, and the reader too; a holder taking a copy did the same to the owner. | **FIXED 2026-12-25**: every candidate is asked for the first 16 KB, one is downloaded from, another joins only if it fails, stalls 2 s or takes 8 s (`smoke/peer-fetch.ts`). A test counts the bytes: 1 MB read from 8 holders sends 1.13 MB, was 8 | `sim/popular-file.ts` |
| S65 | **The rules that decide what is a copy did not reach holders known only from a relay page (2026-12-26, MEASURED on the shipping modules)** — nearly all of them in a large network. Three holders that failed together counted as 3 copies, 16 devices of one human as 16, and a confirmed holder was never spot-checked, so nothing renewed its lease. | **FIXED 2026-12-26** (D33.2, §8.2): the rules run over every known provider and holder, and one whose human is not shown is not counted. **Left:** relays must be updated first (SUPERNODE.md → *Mixed versions*); not measured in a running large network | `storage/holder-proofs.ts`, `storage/domains.ts`; `holder-counting.test.ts` |
| S66 | **Copying public device ids merged honest strangers (2026-12-26, MEASURED).** One human's 16 devices, each naming another provider's `deviceId`, turned 16 honest domains into 1: the owner counted 1 copy and repair found nobody it might add. S65's fix alone would have made this reachable for everyone. | **FIXED 2026-12-26** with S65: only proven hints merge (§8.2). Since 2027-01-02 a stated id no longer keeps anybody off a file either (`storage/selection.ts`). **Left:** until the proof of a shared device has arrived, two accounts on it may both get a file; they count as one copy once it has | `content/holder-proof.ts` |
| S67 | **One bad message stopped a whole relay (2026-12-26, MEASURED locally).** `ws` reports an oversized or malformed message as an `'error'` event, and the judge, spot-check and smoke-hub sockets had no listener, so Node ended the process. No ticket or key was needed, and it could be repeated after every restart, which stops sign-up and recovery for everyone. | **FIXED 2026-12-26**, live on both relays: each socket gets its listener before anything else, tested with an oversized and a malformed message (SCREENING §34a) | `relay/judge/service.ts`, `relay/smoke-hub.ts` |
| S68 | **A proven backing group can never be left (2026-12-26, MEASURED on the shipping modules).** Whoever can read a device's local storage can copy its backing key and sign their own devices with it. Merging is transitive and one human's devices are one, so one human with 2 devices and 8 leaked keys turned 9 domains into 1; after all 8 victims replaced their keys it was still 1, because a group is remembered as long as the holder. So the remedy in `research/2026-12-26/storage-node.md` §5.6 ("replaces the group key") does not work. Effect: undercounting and extra repair, never a lost copy. How a key would leak is ASSUMED. | **FIXED 2026-12-26** (decided the same day, `27fe845`, live the same day): a group lapses once its holder has signed a beacon more than a lease newer than its last one that named it, and a device renews its backing key every storage epoch (`device.ts`). **Left:** a pair can drop its declaration and be counted twice a lease later, but it can as well never declare; a victim whose own clock goes back stays joined for up to two leases. **Fixed the same day:** envelopes older than a lease are ignored (a 300-day-old one re-joined two people who had moved apart) | `content/holder-proof.ts`, `storage/holder-proofs.ts` (`noteBackings`, `groupsOf`), `node/device.ts` |
| S69 | **Readers can use up the limits an operator set on their own S3-style server (2026-12-27, by reading).** A block that is only there costs one request and its bytes, and any peer may ask. A used-up limit is a pause: nothing is lost, but the node takes no new files, and is replaced once paused longer than a lease. | **Accepted**: since rented storage is refused there is no bill, and the default is no limit | `smoke/block-server.ts`, `storage/tiered-backend.ts` |
| S70 | **Any peer could stop a storage server with one message (2026-12-27, MEASURED: 2 of 2 readers that closed mid-download, and one malformed request).** The WebRTC library ran each request without catching its errors, and the program exits on an unhandled one. By reading, a ten-character text message also reserved up to 4 GB, a frame could announce 4 GB, a read receipt had no size limit, and each reader that left kept a timer running, in browsers too. | **FIXED 2026-12-27**, before any server ran for anyone: `patches/@sinclair+smoke+0.8.9.patch` and a bounded receipt, each tested (`storage-node/headless-smoke-library.test.ts`, the live program test). Browsers get it with the next app publish. One peer may have 128 requests open since 2026-12-29, the next is closed. **Left:** no limit over all peers together: anybody can be many peers, and a common limit would let them shut out the others. |
| S71 | **A captured storage request worked at any provider its bearer named, for ever (2026-12-28, by reading; found by the attack on the holders' watching).** The owner signed the CIDs and the time, not whom it asked, the addresses to fetch from and to answer, or the network. A former holder could so put a file on strangers' disks in the owner's name, also after its deletion once relays had forgotten that (30 days), and point holders at an address of its choice. | **FIXED 2026-12-29** — `cachePayload` covers every field a holder acts on and the network; a delete names the network too. A cache request counts for 15 days (`cacheRequestExpired`, as a holder list does), half as long as a deletion is remembered. **Left:** a holder whose clock is more than 15 days ahead takes nothing in | `storage/payloads.ts`, `storage/cache-intake.ts`, `storage/delete-replace.ts` |
| S72 | **A file deleted or replaced through the API stayed announced (2026-12-29, by reading; found by the attack on the stand-ins).** Only the app's own button told the relays; `deleteContent` and `replaceContent` told the holders that were on. A holder that was off kept the file, and readers went on finding it. | **FIXED 2026-12-29** — `deleteContent` posts the withdrawal itself, and a replacement ends with it (`network/node.ts`, `app/files.ts`), tested in `node/content-withdrawal.test.ts` | `network/node.ts` |
| S73 | **One person could empty a relay's file records (2026-12-29, by reading).** Past 200,000 records the oldest went, by the time their signers wrote: first those of owners long away, and the withdrawals that keep a deleted file deleted. | **FIXED 2026-12-29** — shares per human, free keys together one share (`trimFairest`), as for holder lists | `relay/files.ts` |
| S74 | **Whoever had one file on a device could ask which others it holds (2026-12-28 to 29, by reading).** The shelf question checked the asker's claim on its first names and answered all 500. | **FIXED 2026-12-29** — of a block not held for the asker it says what it says of one it does not have | `smoke/shelf.ts`, `smoke-store.ts` |
| S75 | **A dozen questions a second stopped a relay (2026-12-29, found by reading, MEASURED).** Each `GET /files` read every record the relay has, up to 200,000: 81 to 137 ms each, for anybody, with no limit. Not only an attack: holders ask about each file they keep. | **FIXED 2026-12-29**: rows are kept by CID and by owner too (0.1 to 0.2 ms); only the page of the newest reads them all, at most once every 5 s at 200,000 (`relay/files.test.ts`). Costs about 85 MB more memory when full. No limit per address: a holder with many files asks often, and each question is cheap now | `relay/files.ts`, `relay/routes-archive.ts` |
| S76 | **A browser kept every file it ever opened (2026-12-29, by reading).** Nothing removed the bytes, "Clear cache" left them, and they counted as space taken: a device that offers storage and watches films ends up taking no more files. With the browser full, the failed save also failed the read. | **FIXED 2026-12-29** (`network/smoke/read-cache.ts`): at most 512 MB (ASSUMED), the longest unused first, none after 30 days unopened, not counted as space taken, first to go when an upload or a copy finds the browser full; a save that fails no longer fails the read. The account's own files read back are not in it. A server's disk already had its own order | `smoke/read-cache.test.ts`, `smoke-store.test.ts` |
| S77 | **A file published through the API was on no line (2026-12-29, found by mapping the API).** It never entered its owner's signed record, which the lines are made from: its holders took it for a spare after three days, and the first to go for a file that needs the room. | **FIXED 2026-12-29** (`api/neuronchain-api.ts` → `recorded`): given out or replaced through the API it is entered as the app does, public only when readable without a key; the storage fee then counts it | `api/neuronchain-api.test.ts` |
| S78 | **A block signed with another account's key entered the maker's own chain (2026-12-29, found by the API's test).** The ledger commits a block it made without checking it, so an app that mixed up two accounts' keys got a chain whose last block every other node refuses, and all after it. The app itself never mixes them. | **FIXED 2026-12-29** (`engine-ledger.ts` → `signOwn`): the key is compared with the account before anything is hashed or appended; the API says so in words | `ledger/engine-ledger.ts` |
| S79 | **A second device could freeze its own account for good (2026-12-29, by reading).** Two devices, or an app and a server, may hold one key. A payment, NFT or storage offer was signed on the newest block THIS device had, without asking whether the other had written since; two blocks for one place are equivocation, which is never forgiven. | **FIXED 2026-12-29** (`node.ts` → `writeOwn`, the one way to write on an own chain): what the relays hold beyond this device comes first. A relay that states a longer chain and shows none delays a person by seconds and cannot stop them; a server does not write then. Two devices writing in the same second still can: one key per device, by sub-accounts (§10.7), is the answer to that | `network/node/write-own.test.ts` |
| S80 | **A stranger's record could take over a name (2026-12-30, by reading; found by the attack on the signer).** An account record is signed by its own key only, so anybody can write "ana" into theirs. A device that met it took the name for that key, and a payment to "ana" went there. A relay kept such a record, too, and gave it out by key. | **FIXED 2026-12-30**: a name moves to a key only when the relays, asked for the NAME, say that key; a payment goes to the key that was found, and shows it; a relay refuses a record with a name it attested to another account | `node/account-resolution.ts`, `engine-ledger.ts` → `registerAccount`, `relay/accounts.ts` → `takenFrom` |
| S81 | **Joining twice froze the new account (2026-12-30, by reading; the same attack).** A device's first block carried the time it was made at. An app that repeated `joinAsDevice` after a lost answer made another first block: two for one place, never forgiven. | **FIXED 2026-12-30**: the block is dated when the key was made (`madeAt`), so every repeat is the same block, and calls for one key wait for each other | `api/neuronchain-api.ts` → `joinAsDevice` |
| S82 | **A closed window could lead to paying twice (2026-12-30, by reading; the same attack).** The app was told "the person said no" whenever the signer's window closed, also when the payment was already on its way; it then asked again under a new id. | **FIXED 2026-12-30**: refused only while the question was still open, `UNCERTAIN` from then on | `connect/client.ts`, `connect/page.ts` |
| S83 | **Removing one of two equal files removed both (2026-12-30, by reading; the same attack).** Equal bytes have one address. Two files of a person with the same content share their pieces, and removing or replacing one told the holders to delete them. An app could so delete, or claim as its own, a file it had only copied. | **FIXED 2026-12-30**: pieces another file of the owner needs are kept (`notShared`), and a file the person already had never becomes an app's | `storage-manager.ts`, `connect/signer.ts` |
| S84 | **A device's account could not be found (2026-12-30, by the browser test).** A device or server did not know its main account's name, so it had none itself; relays keep no record without one, and nobody could pay it from elsewhere. | **FIXED 2026-12-30**: it asks the relays for the name of the account that approved it | `node.ts` → `nameOwnDevice` |
| S85 | **A new account's first block could be lost for good (2026-12-30, by a browser test; seen live too).** It is gossiped once, often before the relays have joined its shard's topic. On the live network it reached only one of the two relays for several people, and was fetched from the other when somebody asked. If both miss it, nothing sends it again until the app meets another device or is opened anew: the account cannot be paid, cannot store, and loses its face slot. A relay that held a later block asked only for what came after that one, so it never got the first. | **FIXED 2026-12-30**: a relay asks from its first gap, and says so to the owner, whose app looks each minute anyway (soon after opening, too) and sends again what is missing, at most three times for one gap | `relay/engine-row-store.ts` → `whole`, `node/claims.ts` → `sendWhatRelaysLack` |
| S86 | **Only the storer's app asks whether there is room (2026-12-30, by design).** A changed app can store while the network is short, and use up the space kept for lost copies; it still pays the fee, and no device takes more than it offers. What a device says it keeps is its own word: 30 % of the people claiming to be empty leave 16 % of the files short in a full network (none lost), and half claiming to be full would stop new files. A relay that lists only full devices stops them for whoever asks it alone. | **fixed**, live since the rebuild of 2027-01-01 — from 90 % full by the referees' own count (§9) until below 85 % they list no more for an owner than it paid for when they learned of it, so such a file is an unpaid spare, the first to go. The count is of what each person was shown to keep, not of what a device says; the offer stays its word, and half of the people could still hide or pretend a shortage | `relay/day-pay.ts` → `noteFull`, `mayHave`; `storage/upload-room.ts` |
| S87 | **A block could be kept out of its own network (2026-12-31, found with S62).** A relay filed blocks by hash alone, and only a first block names its network. Anybody could post a stranger's payment on the other network's topic first: the relay then refused the real one, its chain had a gap there, and nothing after it could be served or cosigned. | **FIXED 2026-12-31**, the wait for early blocks included | `relay/engine-row-store.ts` → `put`, `byHash` |
| S88 | **A server whose disk is nearly full earned nothing (2026-12-31, by reading).** It said it was full, and code that asked only "is it paused" took that for unable to serve: it signed no shelf and no "check me", so nobody checked it, while it served everything and owners rightly counted it. After seven such days it would also have been last in line for new files. | **FIXED 2026-12-31**: only a server that cannot read part of what it holds stays out of the checks | `storage-manager.ts` → `servesAll` |
| S89 | **Looking at one's pay used up what earns it (2026-12-31, MEASURED in a browser on the local stack).** The open Storage tab asked the relays for pay, providers and files again on every event: up to 130 `/my-pay` a minute from one page. A relay takes 30 a minute from one address, and the shelf, the lines and the relays' own checks were counted with them, so a home that left the tab open in a busy network could be refused its daily shelf and lose the day's pay. | **FIXED 2026-12-31**: asked when the tab opens and every five minutes after; the relay counts `/my-pay` apart from what earns. Another program on the same address can still use up the shared limit of the posts, as with every limit per address | `ui/tabs.ts` → `askForStorage`, `relay/rate-limit.ts` → `ipMyPayLog` |
| S90 | **A relay did not hand every message to every client (2026-12-31, MEASURED on 127.0.0.1, `scripts/gossip-delay.mts`).** Clients are linked to relays alone, so what a relay does not pass on, nobody does. gossipsub's defaults are for a mesh of equals: a node passes a message at once to some 6-12 peers and tells a random few of the others at its next one-second beat; and each client named its relay a *direct peer*, which is never among the first. With one relay and 30 clients on one topic, 43 % of the messages never arrived and the others took a median of 1.3 s; with two clients none was lost, but each waited half a second. What was missed (a payment, a new block) was seen only when the client next asked the archive. | **FIXED 2026-12-31**: the relay keeps every subscriber in its mesh and takes a new one in as it subscribes; a client names no direct peer and keeps its relays dialled itself. The same measurement: 0 lost, median 9 ms (2 ms with two clients). An old open page beside a new relay is as before, no worse. A client on two relays now gets most messages twice (DERIVED) | `network/gossip-hub.ts`, `relay/p2p.ts`, `network/libp2p-network.ts` → `dialHomeRelays` |
| S91 | **Ten silent connections kept everybody out of a relay (known in part since 2026-12-19, proven on the live testnet relay 2026-12-31).** Browsers reach libp2p through Caddy, so all of them come from 127.0.0.1, and libp2p's limits (five new connections a second from one address, ten unfinished handshakes) were one limit for all. One laptop opening 40 connections a second that then said nothing: a visitor from another network joined 2 times of 8. | **FIXED 2026-12-31**: the box's firewall limits each address before any TLS work (128 open, 20 new a second after a burst of 100; IPv6 by /64), and the relay's own limits are the box's (1,000 open, 1,000 unfinished). The same attack: 8 of 8 joined, the attacker held 128. Left: some eight addresses together can still fill a relay's 1,000; more than about 60 people behind one shared address are refused some connections, and use another relay (ASSUMED sizes) | `relay/door.ts`, `scripts/neuron-door.nft`, `scripts/install-door.sh` |
| S92 | **A deleted file came back, or its deletion was never heard (2027-01-02, by reading).** (A) The device that had placed a file took another device's deletion into its index but went on repairing the file, with requests newer than the deletion: holders then refused the deletion, and the file stayed on ten to fifty disks for good. One person with two devices was enough. (B) A replacement made every old holder fetch the whole new version, which counted for nothing unless the holder was also chosen: for a file in slices up to fifty whole copies (DERIVED). The old version went before the new one was recorded, so a closed tab could lose both. (C) A deletion that no relay took within three minutes was never told again. (D) A holder wrote a stranger's deletion down as its own, and while such came at least every two days it never mended the lines of its own files that a lost device had placed (`owner-lines.ts` → `afterDeletion`). | **FIXED 2027-01-02** — (A) after each sync of its own records a device withdraws every file it still sends out that is not in its index and has a remembered withdrawal. That is judged by what is the case, and the file goes off the list of what is sent out only after its bytes, so a stop in between or a disk that fails is made good at the next sync. It names the root alone, because another file of the owner may list the same blocks (each holder's cascade spares those), signs just after the last request it made, and writes no storage commit, which the other device does. This also closes the 2026-12-19 item on shared inner blocks across devices; on one device `notShared` had. (B) A replacement is: give the new one out, record it, delete the old one. The message that swapped one for the other is gone. (C) §8.5. (D) Only an account of this device makes an own record, as of the signed time. **Corrected the same day, after an attack on the change (MEASURED in tests):** a deletion after the clock had run ahead was dated ahead too and refused by every relay, so it now bears two times (§8.5, `upTo`); past 200 deletions between two syncs the older ones were never heard of, so files are then asked about by CID (§8.5). **And again after a second attack (MEASURED in tests):** a deletion dated ahead named the file's blocks too, which are the same when the same public content is published again, so holders refused that until the time came, and the old request, sent again, could take the new copies. Every deletion now names the root alone, each holder's cascade finds the rest, and holders remember a time for the root only. Where the asking by CID had got to was forgotten at each start, so a device used for minutes at a time asked about the same files for ever: it is kept now. A disk that failed at the person's own deletion left the bytes in no list: the file now stays on this device's list until they are gone, and a replacement whose new version is out is not reported as failed. Where the disk took no record of the deletion either, nothing went and nobody but the holders heard: now the file is on the list of what is left to clear before anything is waited for, the relays are told and, in the browser, the bytes go whatever the disk does, the record is tried again when they are gone and then with each round of announcements, and the person may delete the file again until it is written. For that the browser's store now says when it did not write a file's record (`p2p/store.ts`); it used to keep that to itself. One relay could hide a genuine withdrawal by sending it with a field changed: only rows alike in every field are one now. It could still hide all of them by an answer that made the reading throw (no list, or a field nested 20,000 deep): each relay's answer is now read on its own, one that is no list counts as no answer, and of a row only the fields of a record are kept. A deletion made while the clock was ahead held up the mending of a lost device's lines until that time: it now counts from when the device finds the clock put right. **Left:** a browser whose disk never takes the record of a deletion lists the file again after a restart, without its bytes, until a relay shows the deletion or the person deletes it again. If the app was closed before they were all gone, the rest is still here: the record that the file is on this device goes only after its bytes, since a full disk would take no new one, and the rest goes with that same deletion. Bytes of a file this device had no such record of are on no list then. On a server none of this helps: the first write that a full data disk refuses ends the program, as any other write there does (`data-dir.ts`), before a byte of the file has gone. After the restart the file is listed as before, unless a relay had heard the deletion, so the operator makes room first and deletes it again. With a full page of withdrawals a deletion is heard of only when the file's turn comes, twenty files a sync: with 1,000 files of one's own up to 50 syncs, ten minutes or more apart (DERIVED), and until then the file is still placed. A deletion made while the clock is ahead reaches the relays when the clock is put right or its time has come. The very same root published again before the `upTo` of its deletion is refused; the app makes none, for each root bears its time. A holder asked while the clock was ahead keeps that time for the file's blocks as long as it holds them for the owner: if a second file with the same blocks was placed there before the first was deleted, the deletion of the second leaves those blocks there, uncounted, until space is short (by reading). A file published again elsewhere while another device carries out the old deletion can lose to it if that device had repaired it in between and not yet heard of the new announcement. | `storage-manager.ts` (`letGoWithdrawnElsewhere`, `deletionTime`, `publishDelete`, `stillToClear`), `storage/own-files.ts` (`withdrawalRecord`, `askByName`, `datedRight`), `account-resolver.ts` (`fetchFileRecords`), `content/file-index.ts`, `relay/deletion-clock.test.ts`, `app/files.ts`, `storage/withdrawn-elsewhere.test.ts` |
| S15 | **Username resolution ranks by self-reported `createdAt` across accounts** — a relay serving a later-dated record could redirect a name. Read from code, not yet attacked. | **FIXED 2026-10-17** (attacked first: the test reproduced the redirect) — records grouped by pub; two pubs for one name resolve to nothing, with the conflict reported, never the later one; the relay's attested registry claim is final; `node.resolveAccount` no longer falls back to the cached binding on a conflict. Ceiling: an attacker answering EVERY query still wins (needs client-side attestation checks, D0) | `resolveAccountFromRelays` (`src/network/account-resolver.ts`), `resolveAccount` (`relay/accounts.ts`), `src/network/node/account-resolution.ts` |
| S7 | **The 2-of-n custody split is one failure domain deep** (§10.5). Every relay set built so far was one cloudify zone (the three of 2027-01-01 included), and the rebuild checklist builds the same, so the finding stands unchanged. `custodyIsSplit` is tested but has no runtime caller, so nothing enforces the rule it states. | **open** — needs custodians on separate infrastructure | `src/core/shamir.ts` |
| R1 | **Identity is consensus-critical.** The capped age-weighted model removes the capital dimension, so consensus security reduces to honest human-majority — making the proof-of-personhood + global-dedup layer the most security-critical component. Addressed, not just accepted, by the three-layer defense-in-depth (§5.5). Residual: the personhood/dedup layer still warrants the most adversarial testing of any component, and Layer 3's weak-subjectivity checkpoints reintroduce a small, bounded dose of social trust. | **mitigated** — checkpoints not built | §5.5, §10 |
| R2 | **Biometric uniqueness at 10B** hits statistical false-match limits even with ZK dedup — pluggable attestations hedge this; don't rely on face alone. Measured 2026-12-24 and 2026-12-25: the limit is far below 10¹⁰ (S53; the figures are in the private research repo, D0b.9). | **open** | §10.4 |
| R3 | **Inflation tuning & activity-age gaming.** The capped reward-inflation model is removed (2026-12-29), so bonding has no reward offset at all (payouts unbuilt, §14.5); and "activity-based age" must be defined so participation can't be cheaply simulated by idle/scripted accounts (else age farming returns). | **open** | `consensus/weight.ts` |
| R4 | **The identity-commitment registry is itself global state** — keep it tiny (nullifiers only) and shardable, or anchor it externally if it grows. | **open** — registry unbuilt | `engine/core/identity.ts` |
| R5 | **Super-node incentives & shard security** (takeover/eclipse) are the make-or-break operational risks. The bonded-stake + slashing + randomized-committee design addresses the economics; the residual risks are **slashing/fraud-proof completeness** (a missed equivocation case = free attack), **randomness liveness/bias** (a stalled or grindable seed breaks committee assignment), and **bonding participation** (too few bonded validators per shard ⇒ small, bribable committees). Also: DHT eclipse resistance, minimum super-nodes per shard, attestation collusion bounds. Budget real design + adversarial-testing time for all of them. | **open** | `src/engine/consensus` |
| R6 | **10B pure-P2P is unsolved**; the tiered-hybrid topology is what makes it tractable — accept the (open-membership, redundant) super-node/relay tiers. | accepted | §3 |
| R7 | **Governance must not be assumed away**: the vote exists but is advice, for one operator's relays make the electorate; the upgrade path does not exist. Whoever publishes a build is trusted by all who load it. What anyone can do today: build the live commit and compare it with what every relay serves (`scripts/served-files.mts`), which shows one changed relay among several. | **open** — advice only | §14.1 |
| R8 | **Failure-domain inference has residual gaps.** Correlated downtime is evidence and not proof — equally consistent with one datacentre, one ISP, or one bad afternoon. It needs time to accumulate, so a fleet of fresh identities is indistinguishable from a fleet of fresh honest nodes until they have failed a few times. And an attacker able to DoS two honest holders simultaneously can make them *look* correlated and steer placement away from both: a sustained attack that degrades placement without stealing anything — a poor trade for them, but a real capability. | recorded, not solved | `engine/content/failure-domain.ts` |
| R9 | **The opportunistic cache hit rate has never been measured**, and every replication policy depends on caches absorbing 84–95% of reads on hot content. Holder serving capacity is assumed too, and Principle 1 guarantees a long low tail of small devices. **Both must be measured before the curve is tuned further.** | **open** — unmeasured. As wired it is close to nil at scale: a reader cannot find another reader (S63), and a file's known holders fill all 8 places | §8.3, `sim/demand-replication.ts` |
| R10 | **A settlement whose burn exceeded its mint was refused, and the burn was never charged**; an account that never registered as a provider never burned (`sim/storage-burn.ts`: 10 years of a 50 GB uploader collected 0%). | **GONE 2026-12-29** with the settle block and pay per read (HISTORY.md §5.2) | `ledger/engine/block-rules.test.ts` (a block of that type is refused) |
| R11 | **Moderation** (§14.4). | **decided and built 2027-01-01**: labels by people, filters by readers (D37); not run on live relays yet | §14.4 |
| R12 | **Multi-device custody's open question** — a pseudonymous device-group tag — awaits Lucian's call (§14.3). | **open** — decision; research of 2027-01-01 advises closing it, PROPOSALS D38 | §14.3 |
| R13 | **Browser-to-browser custody failed for the session after one lost negotiation, and owners forgot holders they had just observed.** Gossip reorders one sender's WebRTC signals (concurrent validation, IHAVE/IWANT), so a candidate overtook its description and was dropped; with both sides' candidates lost ICE never started, and smoke keeps a failed `RTCPeerConnection` until a reload, so every later push, pull, probe and custody proof between that pair timed out. Every block push had also failed on its body type. And discovery replaced its provider set with each 20-record salted page, so past 20 registrations an admitted holder fell out of the page, read as not live, and repair dropped it. MEASURED in T9 traces (2026-12-20), the causes of T9's 2/4–3/4 runs since D8 | **FIXED 2026-12-20** — signals carry a sender sequence and are handed on in it (gap wait `SIGNAL_GAP_MS`, held signals capped); a peer whose dials open no channel across two dial windows has its connection dropped and renegotiated; pushes send a `Uint8Array`, and block writes are serialised per path; discovery keeps a provider whose lease is live until it lapses; a read's custody stage joins the mesh fetches still in flight instead of abandoning them at the 1.5 s mesh deadline, which a fresh dial (1.6–2.7 s MEASURED) overran (SCREENING.md §22). **Residual:** a lost signal still costs that dial; `SIGNAL_GAP_MS` is ASSUMED; `MAX_PUSH_BYTES`' "measured" limit was this bug and is unmeasured. *A provider first seen in no page was never selected* — the relay's ring held every browser that ever registered (89 on the local dev relay, 64 of them without an archived open), so a fresh provider missed most 20-slot pages: **FIXED 2026-12-20**, pages list only providers with an archived open and a beacon heard within `DISCOVERY_LISTED_MS`, and the presence sweep is the ring's remover (§8.4; regression test `routes-archive.test.ts` → "a fresh provider is on its FIRST page…", fails on the old ring) | `src/network/smoke/hubs.ts`, `src/network/smoke/dial-health.ts`, `SmokeStore.peerFetch`, `src/network/smoke/path-writes.ts`, `ProviderLedger.setDiscovered`, `fetchInStages` |

---

### Open correctness and scale items (2026-12-15, updated 2026-12-19)

Not security findings, recorded so they are not lost:
- `confirmedProviders` is capped at `MAX_CONFIRMED_PER_CID` (2 ×
  `MAX_REPLICA_TARGET` = 60, `storage/confirmed-holders.ts`): when full, a live
  newcomer evicts lapsed holders oldest-first, otherwise it is refused; lapsed
  holders are dropped even when the owner key is not loaded, and `holderAddrs`
  is pruned with the set. Who counts as evidence: the owner's own observations
  only (D7, S11 fixed).
- The relay answers `/head-proof`, `/token`, `/pending-sends`, `/providers` and
  the username `/resolve` from indexes kept on write (`relay/engine-row-store.ts`,
  `AccountStore` in `relay/accounts.ts`) — O(answer), fixed 2026-12-19. `/files`
  still walks the file store per request (`handleFiles`), bounded at
  `MAX_FILE_RECORDS`. `/providers` keeps deregister tombstones by the signer's
  own timestamp, so fresh keys dated at the T2 bound (5 min ahead; further is
  deferred since 2026-12-19) can crowd honest departures out of the capped
  tombstone set — justified in the T3 audit (§4.5): a client's own probes
  evict a departed provider anyway.
- A provider's local earnings estimate can overstate what consensus pays.
- `/relay-info` lists only loopback multiaddrs (libp2p withholds unverified
  public ones; nothing reads them).
- **Built, with no caller** (`git grep` before believing any of them is wired):
  `EngineLedger.createUpdate` (profile updates travel in the signed account
  record, not on chain); and
  the account's post-quantum keys, which are generated and sealed with
  every account while nothing signs or encapsulates with them (recovery shares use
  one-time ML-KEM keys of their own, `src/core/sealed-box.ts`).
- Dev and test only: `e2e/device.ts` → `RELAY_BASES` defaults to localhost
  plus the two TLS relays; the automated rows still run with
  `E2E_RELAYS=http://localhost:9092`.
- **A client still RECEIVES its own shard, and for 15 min the shards of those who
  paid it or whose chain it pulled** (held and stored whole until 2027-01-02,
  §6.1): `O(N/4096)` bytes a shard, decoded and dropped. There is no cap on how
  many at once, so a busy shop hears much of the network. Leaving one's
  own shard must come last: relays archive from the topics clients keep open
  (`relay/topic-mirror.ts`), so first they take blocks by POST, then a delta goes
  to who asked, then topics are per account.
- **A payer whose chain is not held is not compared here**: a light claim keeps
  the send alone, so a second block in its place freezes the payer only when
  somebody who has both (a relay, `announceFork`) publishes the pair. For a
  returning payer the same holds of the blocks past the end we hold, until the pull
  of its chain (§6.1) is answered; the claim is written after 5 s either way. A proof
  whose history begins at a checkpoint past the fork and past that end shows nothing
  to compare either: the pulled blocks then do not link to ours, and nobody is frozen.
  Nor does a branch that leaves the chain below the checkpoint we hold it from and ends
  there: it takes a relay that hides the longer branch, and a restart puts the credit back to pending.
- **A pulled chain has no remover** (every paying device's is pulled: a light
  proof refuses a `sub-open`): `EngineLedger.purgeAccount` would have to clear
  `allBlocks` and the store too. Bounded by the people dealt with and by the 16
  devices each may have, not by size in time.
- **Chains can be asked for by anyone with a free key** (an inbox signal, or a
  send of a chain that does not exist): nothing of them is held (§6.1), but
  each costs relay requests and 15 min of its shard: who goes on sending signed
  signals from fresh keys, spread over the 4,096 shards, keeps a client hearing most
  of the network for as long as it goes on. And 256 at once push an honest pull out of the list
  (`node/interest.ts`) until the next minute's check.
- **The relay archive is held whole** (`relay/engine-blocks.ts`). Since 2027-01-02 a save appends what is
  new (`relay/append-log.ts`) and no longer rewrites the file, but three things stay `O(archive)`: memory
  (about 2 KB a block, MEASURED once on a laptop with synthetic blocks), the start, which reads
  every block and hashes it again (signatures are not checked again), and the cosigner's replay. The send outcomes, one entry per send,
  are written as changes too (`relay/send-outcomes.ts`); accounts and files are still rewritten whole. The next ceilings are in the hundreds
  of thousands of blocks (SUPERNODE.md → per-shard LSM store).
- **A proof still walks the payer's archived chain** (`relay/block-queries.ts`): it reads
  the rows in order and compares their hashes with the tree it kept (`SegmentTrees`, 50,000
  blocks in all). The hashing went on 2027-01-02: a block is checked in `O(log n)`
  (`core/accumulator.ts → LogTree`; 64 ms at 16k blocks before, MEASURED), and only a tree not
  asked about lately is made again. `/head-proof` and `/token` answer an address 300 times a minute (ASSUMED).
- Anyone may
  subscribe to `neuronchain/<net>/ws/<peerId>` and read offers (SDP/ICE, i.e. IP
  addresses) — fixing that means encrypting signalling to the target's key.

## 14. Unbuilt commitments

### 14.1 Governance — the vote is built as advice, the upgrade path is not

**The vote (D30, built 2027-01-01; rules `engine/core/vote.ts`, relay `relay/votes.ts`, device `app/votes.ts`, question `ui/votes.ts`).** Everybody votes on a new version, once and
alike, for 30 days; it is accepted with Yes from more than half of the group, which is everybody who used the software on 10 of those days plus everybody who voted. So who was there and
did not answer is a No, and staying away helps nobody. The app stops until its person has answered; they may change the answer until the end. That question is the app's, not a rule of
the network: another client can leave it out, and its people then count as No.

- **Nothing of it is on the chain** (the smallest chain wins, DECISIONS 2026-12-29; the study had a block for each ballot). A ballot, a backing and "used today" are signed statements.
  The relays keep them while the vote is open and then drop them. For 30 days more a relay keeps how it counted each of its people; what stays, for 400 days, is the proposal with the signed counts.
- **Who counts whom.** A relay counts the people *it* judged (§10.2), so the counts add up and no relay needs to hold everybody. Each publishes a root over its people, so a person
  can check how they were counted; the relay tells only who signs the question with that account's key. One missing count means no result, never a smaller one; after 14 days the vote
  ends without any. A key that signed two first blocks is one person: before counting, the relays tell one another whom they count, and whoever is named
  twice is settled by exchanging that key's first blocks.
- **Days are the relays' clock**, never the account's: a statement counts on the day it names and no other. Devices speak for their person; only the main account votes.
  A relay counts only once every other relay has told it of each day. One that was away for more than three days learns who was there from the others, and believes what both say:
  then one of them can keep somebody's silence from counting as No, by not naming them.
- **Proposals.** Any person may make one; it waits until three people, or one in a thousand, stand behind it. At most one vote begins a week: the relays each sign which they would
  begin, and it begins when more than half name the same, so a backer who shows up at one relay at midnight cannot split them. If all have named
  something, but not the same, it is the one named most, then the lowest. After its first day a vote begins at a relay only if more than half have it open: a pick held back for weeks
  would else begin one with a day left to answer. No relay begins one that too few people back by what it holds itself. Who backed one that fails waits 60 days, then 120, and so on.
- **No stranger can stop the app**: a vote is shown only if more than half of the *baked* relays say so, each in a signed answer with the app's own time in it. If no relay takes an
  answer the person goes on and is asked at the next start.
- **Who judges faces** (`attesters`): two thirds, and accounts younger than the question have no vote, or the judges could make their own electorate.
- **Found out, not prevented:** a relay that counts otherwise than its people signed. Every relay has every ballot, works out the others' counts too, and says where it differs; the app shows
  "the relays do not agree on this count" when more than half say so of one relay.

**Advice only, and why.** All three relays belong to one operator, and the relays make the electorate: they could decide any vote. It binds once they are several independent
parties with a shared register of faces (D0b); PRINCIPLES.md → 3 changes its wording then. **Each relay holds every statement today**, O(people) while a vote is open and 20,000
people at most (`MAX_PEOPLE`), like its other tables; the per-account relay groups that would bound it are unbuilt.

**Unbuilt:** (a) the **upgrade path**: whoever publishes a build is trusted by all who load it, and a page cannot check what its origin serves. It needs builds that come out the same
on two machines (measured on one only) and relays that install only what was accepted; (b) the **emergency switch-off** that lapses unless a vote confirms it within 30 days. Until then, keep
consensus-visible changes small, reversible and documented (§1.3).

### 14.2 DHT content and provider routing

Run super-nodes in **DHT server mode** and use `contentRouting.provide` /
`findProviders` for peer, shard, and content discovery — `O(log N)` lookups in
place of archive queries. **Not built**: the browser `kadDHT` is client-mode and
unused for content; `engine/content/dht.ts` models provider records. The DHT is
the long-term form for *provider* records and for the relay directory; the
directory's `/resolve` call site (`account-resolver.ts`) is the seam.

### 14.3 Multi-device custody: per-device chains (DECIDED 2026-08-16)

**Decision (Lucian):** an account may serve storage from MANY devices. Declared
capacity, stored bytes, uptime, score and rewards are all per-DEVICE. **Each
device gets its own chain**, with the account signing a delegation.

Two reasons, and the second is the one that rules out the obvious alternative:

1. An account is one chain and a chain has ONE writer. The heartbeat was an
   *unattended periodic* writer *(premise changed 2026-09-22: the heartbeat is
   deleted, but a checkpoint or a commit written by the app itself is the same
   kind of unattended writer, so the equivocation argument stands)*, so two devices on one chain eventually append at
   the same index — equivocation, which voids the balance and freezes the account
   network-wide. Today's per-device lock exists for exactly this, and it locked
   the user out rather than solving it.
2. **Devices must not be doxxed by sharing a chain.** One chain per person would
   publish how many devices they run, their uptime patterns, their country codes
   and their online hours, all correlated.

**Also decided: devices of one account NEVER count as two replicas.** They share
a failure domain — one owner, one home, one power cut — so counting them
separately overstates durability exactly where it matters.

#### The open question these two decisions create

They pull against each other, and against the mint:

- A **public** delegation ("device D belongs to account A") re-links precisely
  what separate chains separated, defeating reason 2.
- **No** delegation makes a device identity an unlinked keypair with no
  personhood — and personhood is what gates minting. *(Premise gone: a device's
  genesis names its main since 2026-12-20, and pay is per human since 2026-12-29.)*
- And perfect unlinkability makes the replica rule unenforceable: the network
  cannot decline to double-count devices it cannot tell are related.

**The shape that resolves all three is already in the system: the nullifier.**
An attester issues `nid#index` per human, and an engine *could* dedup it
without ever seeing the biometric — today only the creating device does (§10.1;
making it a consensus check is PROPOSALS D0/D0b). A device would take
`nid#device-N` — capped per human, verifiable by every node, with the chain never
naming the account. Replica dedup then keys on the shared `nid`.

The cost is a *pseudonymous device-group tag*: an observer can see that several
providers are one person, but not which person. **Awaiting Lucian's call on
whether that is acceptable** — if not, rule 2 cannot be network-enforced and
becomes an honour-system hint. (Related: since 2026-12-20 sub-accounts are wired
and double as per-device accounts, §10.7: each device has its own chain, and its
`sub-open` names its main publicly — the public delegation of the first bullet.)

**Until then, one device per account serves, and the guard fails CLOSED**
(`StorageManager.servesFromThisDevice`). It used to be "skip if the device ids
differ", which is false when the registration carries no `deviceId` — so every
device holding the account wrote storage blocks, and bob's chain forked at
indexes 17 and 18 on 2026-08-16; the relays published the evidence and the
account froze permanently. The question is now "is this provably mine?": a
missing id means no, so an account recovered onto a new device stays **inert**
until Serve rebinds it (`createStorageRegister` stamps the current
`getDeviceId()`), and the Storage tab says so (`registeredOnAnotherDevice`).
Recovery hands you a registration you never asked for, and defaulting to
serving would default to a race. S19 (§13) closed the same fail-open in replace
requests.

### 14.4 Moderation

**People label, readers filter, nobody removes** (D37, DECISIONS 2027-01-01;
why: `docs/research/2027-01-01/labels.md`). A person signs that an account or a
public file shows one of five things: pornography, graphic violence, spam, scam,
fake (`engine/core/label.ts`). Never on a chain. The relays (`relay/labels.ts`)
tell one another every 10 minutes and count once a day, each person once whatever
device they used. The app takes the middle of their signed numbers, of two the
lower; with one answer it says "not known". It shows how many people say so,
never who, and that no label does not mean safe. Strangers' numbers blur or hide
nothing unless the reader sets it (`ui/labels.ts`; kept on the device only); what
a publisher says of itself is blurred from the start.

- **Who and what**: a signer needs an attested open known to the relay. An account
  must be known there; a file needs a live record and a standing holder list,
  which the app gives relays for public files only. So a public file can be
  labelled only once somebody holds it. The app refuses a file it cannot show to
  be public before any relay hears its address. A list proves no more than its
  signer's word: who announces another's private file as their own and gives a list
  for it has relays take labels on it. No app shows or asks for those. Asking a
  list of every publisher would be worse: a second one without a list could then
  stop all labels on a file.
- **Bounds**: of a person 100 live (the newest stay) and 20 new a day; 200,000 a
  network, whoever has most loses first. **Removers**: 180 days unless said again,
  the signer's device revoked, a wipe. Withdrawing the file removes none: it only
  has no number until somebody publishes it again, or its publisher could drop
  them all over midnight.
- **Limits**: a real crowd can lie, and nothing here tells it from one that does
  not: hence "N people call this a scam", and how many of them came in the last
  seven days. Whoever runs a relay sees who said what. Fewer than five is all a
  relay says of one to four. 20 a day holds at each relay a person sends to, 100
  at all of them. Anybody may announce a file somebody else published, so "says so
  itself" needs all who publish it, and a second publisher can lift the blur. Who
  labelled a file and then publishes it alone is seen as having labelled it. Two
  relays that lie together decide the number.
- **Refusing a file on one's own disk** (`network/storage/refused.ts`; in the app, or
  `refuse` in a server's settings): what is here of it is served to nobody from then
  on and is off the disk within a day, for blocks on a shelf signed today wait for
  the day's end, as with a file its owner deletes. Its address is not taken in again
  by a request, a push, a replacement or a stand-in's call, nor as a part of another
  file. Nobody is told: to its owner this is a holder that does not have it, and a
  repair follows. What a request lists under a root may be anybody's, so its parts go
  only for those who had that file kept here; somebody else's claim on them stays.
  The refused block itself goes whoever it is held for, and a file that has it as a
  part is not taken in: whoever publishes a block of another's file as a file of its
  own, and has it refused, keeps that other file off the devices that refuse it.
  What is being taken in is written down first (`SmokeStore.taking`), or the parts of
  a file that never came whole would stay; of a file whose own block does not come
  nothing is fetched, so nobody can pile such notes up. What each claimant lists
  under a root is filed apart, and a block asked for as a file is one of its own,
  whoever lists it as a part. Left: a request that arrives in the few disk steps
  between a block's last claim going and its bytes going is told it is held, until
  the next daily check. By address only: the same content
  published anew is another file, and a small part its owner pushes without a request
  that awaits it can lie here for ten minutes. The price: the owner's line there no longer fits what is here, so
  until their app asks again the holder is not paid for their other files.
- **Not built**: lists by people one trusts; a relay operator refusing a file's record.

### 14.5 Other specified-but-unbuilt items

- **What a relay missed while it was off**: blocks whose author stayed away, and
  withdrawals of files (§6.3). Provider records heal by themselves.
- **Adaptive rate limits and gossip compression** (§6.2); **relay federation at
  runtime** (`RelayDirectory` has no caller, §6.2).
- **A live sustained load test** at target write rates with the invariant intact
  (`sim/sustained-load.ts` is the simulation).
- **Weak-subjectivity checkpoints** (§5.5).
- **Global commitment/nullifier registry** (§10.4).
- **Quota guard, archival pinning and GC** for media (§8.1).
- **Server storage nodes** (D33.1): handing copies over before leaving, and an HTTPS
  fast path.
- **Key blobs as ordinary leased content** with a replication target, instead of
  a relay-only special case (HISTORY.md → *G3*).
- A **windowed interaction count** in place of a follower count (§11.1).
- **Incentive payouts to super-nodes/relays**, paid for proven, current service
  only.
- App-layer `loadAccountChainSince(pub, ver)` (§4.1).
