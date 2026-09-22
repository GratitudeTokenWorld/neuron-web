# Scaling NeuronChain to 10B Users — Reference Architecture Roadmap

> **Target raised 1B → 10B (decided 2026-08-09).** The design was written
> against 1B; the *Measured baseline* below projects it at 10B and it holds,
> because nothing in the architecture depends on N — every role's cost is
> bounded by its declared capacity, and demand growth is met by fleet growth.
> The keyword is **decentralized**: no role — archival super-nodes included —
> is *required* to hold everything (full mirrors stay allowed as an opt-in
> durability bonus). Where "1B" appears in historical prose below, read it as
> the era the text was written in, not the ceiling.

## Context

NeuronChain today is a **full-replication, browser-as-full-node** P2P blockchain:
every node stores all blocks/accounts/file-index in RAM + IndexedDB and receives
every write via gossip. A code-grounded audit (this session) put its realistic
ceiling in the **low thousands of concurrent users** — ~5–6 orders of magnitude
short of 1B. The current feature set is otherwise strong: an optimistic
conflict-only DAG ledger with payments, libp2p networking, a content-addressed
distributed media store, and a cryptographically sound face+PIN+post-quantum
identity/recovery layer.

**Goal of this document:** a *reference architecture* showing how the **current
features** can be re-expressed so the core scales to 10B users. Success = a
credible, benchmarkable architecture where **per-node cost is bounded by the data
a node actually cares about, not by total network size.**

The single acceptance criterion everything below serves:

> **Scale invariant:** for any node, memory, storage, bandwidth, and CPU must be
> `O(own data + followed/subscribed data)` — never `O(total network)`. If any
> subsystem is `O(N)` in users, posts, files, or votes, it fails at 10B.

> **Implementation status (this repo IS the reference implementation).** This
> document is the design; `neuron-web/src` is its realization. Phases 0–4 plus the
> end-to-end capstone are built and tested (`npm test` — 458 passing, typechecked),
> and **all 7 verification invariants below are demonstrated by tests** (including
> #7, archival, and #4/#6 by dedicated adversarial tests). What remains is purely
> transport/integration that a simulation cannot prove — live libp2p+Kademlia, a
> randomness beacon + per-validator VRF proofs, the smoke-HTTP CDN, the biometric
> attestation provider, and load tests — each behind an interface already built
> here. See [`../README.md`](../README.md) for the per-module map and measured
> results. (This doc was originally written as a roadmap for a separate build; the
> design holds verbatim, but it is now implemented in this very repo.)

---

## Target topology: tiered hybrid

Pure browser-P2P at 10B is an unsolved problem; the realistic, benchmarkable path
is three cooperating tiers. The current code already implies this split (browser
clients + relay servers) — we formalize and scale it.

| Tier | Who | Holds | Role |
|------|-----|-------|------|
| **Light clients** | Browsers / mobile | Own account chain + followed accounts + subscribed shards | Create blocks, verify via proofs, serve own media |
| **Super / indexer nodes** | Volunteer/incentivized servers | One or more full shards, DHT server-mode, snapshots, archival history | Sharded consensus, state-sync source, content index, history durability |
| **Federated relay / attestation tier** | Community operators | No global state; NAT-traversal circuits + identity attestation | Connectivity + pluggable Sybil attestations |

Decentralization is preserved by making every tier **open-membership and
redundant** (anyone can run a super-node for a shard; many relays per region),
not by forcing every participant to hold everything.

---

## Participation model & lifecycle (DECIDED — 2026-06)

This supersedes the earlier "runs entirely in the browser" framing. That goal is
**explicitly dropped**: a browser physically cannot accept inbound connections
(NAT), stay online past tab-close, or escape its storage quota, so a durable,
reachable network *always* needs some always-on component (the relay was already
that). The real goal is **decentralization, achieved through diversity of
hardware/software**, not browser-purity.

> **Decision:** Decentralization = **open membership + redundancy + no required
> party in any single role** — *not* the absence of servers. A dedicated VPS, a
> Raspberry Pi, and a browser tab are all first-class as long as (a) anyone may
> run that role, (b) several do, and (c) none is load-bearing alone.

### Security keystone — trust the math, not the machine

The invariant that makes arbitrary hardware safe to mix: **clients verify
everything cryptographically** (signatures, Merkle proofs, fraud-proof safety +
VRF committee finality). A fast server may *serve* data and a Pi may *store* it,
but neither is an *authority*: a node can be slow or withhold, it can **never
forge or override**. "Fast/reliable server tier" therefore buys *performance and
durability only* — never trust. Every new node type must preserve this.

### Capability-based roles (one machine may wear several hats)

| Role | Typical host | Holds / does | Bound by |
|------|--------------|--------------|----------|
| **Light client** | browser / mobile | own + followed data; signs/verifies; serves + caches its own content | nothing (every user) |
| **Relay** | VPS / home w/ public addr | NAT traversal + connectivity brokering; **no global state** | reachability |
| **Validator / shard node** | mini-PC / VPS / Pi | ledger shard(s); bonded; runs committee finality | RAM working-set, reliability |
| **Storage node** | Pi+SSD / server | CID blob replicas + serving, held under a liveness **lease** (not owned — see Subsystem 4); earns rewards for *proven current* custody | **declared** disk capacity, I/O |
| **Archival / super-node** | VPS / server + on-disk DB | many shards' history + snapshots + state-sync | DB, bandwidth |
| **Gateway** | VPS / serverless | HTTP rendering of content for plain-URL/open-web access | bandwidth, cache |

Capacity is **heterogeneous and self-advertised**: a node declares how many
shards/replicas it can serve *hot* (RAM-bound) vs. *archive cold* (disk-bound).
The 2 TB-SD Pi reality means **storage capacity is cheap and abundant; the binding
constraints are RAM working-set and SD random-I/O** — which forces an **on-disk
LSM store (LevelDB/RocksDB), never in-RAM JSON**, a small hot index, and
append-structured writes (USB-SSD for write-heavy roles).

### NFTs = native ownership keys (no general VM)

An NFT is a **small native object** on the block-lattice: `{ tokenId, owner,
contentRef (CID), metadata }`. Mint / transfer / burn are signed block types,
verified exactly like a payment; the actual content (a post, a page, media) is
**loaded/rendered from the storage network on demand**, not stored on-chain.
"Content-as-NFT" and "page-as-NFT" need only these native operations + an
ownership index — **not** a Turing-complete contract VM (every node executing
untrusted code is the scaling enemy and a security minefield). A constrained,
sandboxed rules layer (royalties/allowlists/editions) MAY be added later if a
concrete need forces it; a general VM is explicitly out of scope until then.

### Shareability — the gateway tier uses open web standards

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

### Lifecycle — the "right mix" from early adoption to maturity

Every chain bootstraps centralized and decentralizes; state it honestly:

1. **Genesis:** the team runs a few super-nodes + relays (neuronweb.org today) to
   guarantee reachability + durability while load is tiny. Centralized *by
   necessity*, openly so.
2. **Growth:** per-role incentives pull in volunteer storage/relay/validator nodes;
   the team's share shrinks; redundancy targets rise.
3. **Maturity:** thousands of heterogeneous nodes; the team's are non-special and
   can vanish without impact.

To keep this honest rather than aspirational: publish **decentralization metrics**
(replicas per CID, distinct reachable relays, committee size + operator diversity
per shard) and run a **per-role incentive ramp** — an under-incentivized role is
where redundancy silently fails first.

---

## CLOSED: storage rewards were self-metered (2026-09-21 → fixed 2026-09-22)

The payout was `BASE_RATE × min(storedGB, capacityAtStart) × uptime`, and both
volume terms came from the provider being paid — `storedBytes` rode in its own
heartbeat, `capacityGB` was whatever it declared — while `validate` checked the
claim against terms computed from that same self-report. The verification was
circular: a provider storing nothing out-earned an honest 4 GB one by 2500×, so
the rational strategy was to store nothing.

**Fixed by inverting who reports.** Volume is now attested by the readers who
were served (`content/read-receipts.ts`), the receipts travel inside the
settlement block so every node re-derives the payout from the same bytes
(`content/storage-settlement.ts`), and custody is proven by sampled reads
rather than announced (`content/custody-sampling.ts`). The heartbeat and reward
block types are deleted. The adversarial control in `provider-ledger.test.ts`
was rewritten as the guarantee, exactly as its own comment predicted.

What replaced it is priced rather than proven, and that is stated where it
lives: collusion is bounded by a per-reader cap, a distinct-reader floor and
the identity gate, not made impossible (CUSTODY-PROOFS.md → 2b–2d).

## The storage economy, as decided and as built (2026-09-23)

Lucian's rules, and where each one lives. `docs/DECISIONS.md` has the full
decision→implementation map with supersessions.

**The rate.** Denomination was fixed long ago (`UNIT_DECIMALS = 3`, so every
on-chain amount is an integer number of milli-UNIT). Serving pays **1 UNIT per
GB**; storing beyond the free tier costs **10×** what serving earns, because
`STORE_SERVE_RATIO` equals `REDUNDANCY_TARGET` — the economics and the physics
agree by construction, since a stored byte really does occupy ten bytes of
fleet. Emission is **inflationary and tied to activity**: supply appears nowhere
on the right-hand side, so there is no feedback term and no ponzi dynamic
(Principle 6).

**Amounts are integers, and rounding goes against the claimant.** Mint rounds
down, burn rounds up. At 10B accounts a quantum of dust per account per period
would be 10M UNITS a period out of nothing. Settlement amounts are also a
consensus quantity recomputed by every node, so a float would let two correct
nodes disagree in the last bit and reject each other's block mid-chain.

**The free tier is 1 GB per human for life.** Decided by fleet footprint: at 10B
humans that is ~1.1% of world storage, against ~11.4% for 10 GB. It is *not*
justified by wash-reading — that finding was muted, and tying the tier to a read
cap re-imports a rebutted argument as a constraint.

**There is no flat per-pair read cap.** Three values were tried and all were
wrong in *shape*: a flat ceiling of C silently asserts that every reader-month
spreads over at least `monthlyBytes / C` providers, which is a topology claim
hiding inside a constant. Measured, a 1 GB ceiling left 39–50% of honest service
unpaid under Zipf provider selection, and it was regressive. What bounds credit
instead:

| bound | stops | measured |
|---|---|---|
| credit window = `period / STORE_SERVE_RATIO` | self-dealing (publish + fake reads) | −590 GB/period for a 100 GB attacker |
| sampled custody on held bytes | replica farming | `identities × heldBytes × windows`, zero at zero held |

Both are derived from something an attacker must actually pay for — burn, or
stored bytes that answer challenges drawn from a seed it does not control. The
window is therefore a **security parameter** and may not be shortened for the
comfort of re-readers: at a 1-day window self-dealing mints 3× what it burns.

**A read pays only when the cache could not have served it** (Lucian, msg 69).
This needs no global cache index, because credit is gated on *who served the
bytes*: a local hit sets `lastServedBy = undefined`, and a peer that is not a
registered provider is never credited. `SmokeStore.retrieve` is a two-stage
fetch — cache mesh first under a short deadline, registered providers only on a
miss — so custody is not billed for work the mesh had already done. That is the
fan-IN doctrine expressed in the payment layer: popularity adds capacity and
stops costing custody bandwidth.

**Known limitation.** A period whose burn exceeds its mint settles at **zero**
rather than going negative; the ledger has no debt primitive. Documented rather
than silently floored — see HANDOFF.

## The invariant has two dimensions (2026-09-21)

A technical refinement of the scale invariant, not a new principle — the goal
is unchanged, the maths was incomplete.

`O(own data + followed data)` is a statement about **an instant**: how much a
node holds and answers at a point in time. Two leaks found on the same day
satisfied it perfectly at every instant and still exhausted the box, because
they grew **over time** and never shrank:

- `BackfillLimiter` deleted keys that HEALED and kept forever the ones nothing
  ever answered — `O(distinct keys ever asked)`.
- The relay's three per-IP rate-limit maps (`ipVerifyLog`, `ipReleaseLog`,
  `ipBlobLog`) were never pruned at all. One entry per distinct source address,
  for the life of the process. With IPv6 a single /64 is 2^64 keys.

So the invariant is properly stated in two parts, and a design must satisfy
both:

> **Instantaneous:** for any node, memory/storage/bandwidth/CPU is
> `O(own data + followed data)` — never `O(total network)`.
>
> **Sustained:** no per-node structure grows monotonically with TIME or with
> the number of requests served. Every keyed structure that outlives a request
> names what removes an entry.

The second has a security corollary that the first does not: **state whose size
is chosen by an outsider is an attack surface, not a capacity question.** Rate
limiters are the sharpest case, because their bookkeeping is keyed by exactly
the thing an attacker varies — the control becomes the vector. Both leaks above
were in limiters.

Sweeping is usually free, and that is the test of a correct fix: the relay's IP
entries are already treated as absent once their window elapses, so deleting
them cannot change a decision (`window-limiter.test.ts` pins that as a
property). A sweep that would change behaviour is not a sweep, it is a policy
change wearing one.

The screening checklist this produces is [SCREENING.md](SCREENING.md).

---

## Design principles (apply everywhere)

> These are the *engineering* principles — how the system is built. They serve
> the project's core principles (what it is **for**), which are canonical and
> live in [PRINCIPLES.md](PRINCIPLES.md): for humanity without discrimination;
> free and open source forever; absolute decentralisation reached progressively,
> across as many kinds of device as possible, at tens of billions of human and
> machine users; every change filtered through those and tested proportionately;
> and the principles themselves revised with Lucian as the work teaches us more.
> **Where this document and PRINCIPLES.md conflict, PRINCIPLES.md wins** — and
> the conflict is a bug worth reporting. Two of its commitments are not yet
> built and must not be assumed away: the cross-node **code-sync/upgrade path**
> and the **node-operator vote** that ratifies it.


1. **Partition, don't replicate.** Shard global state by a partition key; a node
   holds only the shards it subscribes to.
2. **Interest-based propagation.** You receive a write only if you follow the
   author or subscribe to its shard — never a global firehose.
3. **Verify without holding.** Light clients verify others' state via Merkle
   commitments / proofs instead of replicating it.
4. **DHT for discovery, gossip for your neighborhood.** Find content/peers via
   the (already-present) Kademlia DHT; gossip only inside a shard.
5. **Bounded, archival history.** Never silently destroy data (today's prune
   does); move cold history to content-addressed archival held by super-nodes,
   committed by Merkle root.

### What the core principles rule OUT, concretely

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
  accessibility bug, not an invalid user — see CLAUDE.md → *Face matching*, and
  the measured finding that cross-session distance, not luminance, is what
  decides recoverability.
- **From Principle 2 (free and open).** The storage layer may never *require* an
  object store and no default config may point at a commercial one (the
  filesystem backend is the zero-dependency bottom layer and the CI target; S3
  is opt-in and operator-configured). Engine modules stay dependency-light
  (`@noble/*` only) for the same reason: every dependency is a party that could
  later charge rent or vanish.
- **From Principle 3 (progressive decentralisation).** A shortcut is only
  legitimate with an entry on CLAUDE.md's *Remove before production* list, a
  structural guarantee it cannot ship, and a named replacement beside it — the
  dev relay proxy is the worked example. And because the operator vote does not
  exist yet, any change to consensus-visible behaviour is a change to something
  that will eventually need ratifying: keep it small, reversible and documented.

---

## Subsystem 1 — State & replication (the ledger)

**Current limits** *(as surveyed at the start of this work; counterparty
replication is now fixed — see G2 under* Scale-invariant gaps *below)***:**
`allBlocks`/`accountChains`/`accounts` are global in-RAM Maps
([dag-ledger.ts:75-77](src/core/dag-ledger.ts#L75)); `MAX_CHAIN_MEMORY=5000`
**destructively deletes** old blocks ([dag-ledger.ts:662-666](src/core/dag-ledger.ts#L662));
startup replays the whole chain.

**Target design**
- **Partition key = synapse**, generalized from 4 → a large fixed space (e.g.
  4096) via the existing `getSynapseIndex(accountPub)`
  ([libp2p-network.ts:111-126](src/network/libp2p-network.ts#L111)). A node holds
  only: its own accounts' shards + shards of accounts it follows + (super-nodes)
  assigned shards.
- **Per-account chains are the unit of sharding.** They're already independent
  append-only chains with a `byAccount` IDB index and `loadAccountChain()`
  ([libp2p-network.ts:1270](src/network/libp2p-network.ts#L1270)) — sync one
  account without touching others.
- **Light-client verification:** add a per-account **Merkle accumulator** (root
  in each block header, or a running root) so a client can verify a followed
  account's head with an `O(log n)` proof from a super-node instead of replaying
  the chain. Reuse existing block hash-chaining
  ([dag-block.ts:167-191](src/core/dag-block.ts#L167)) as the leaf basis.
- **History without data loss:** replace destructive `pruneAccountChain` with
  **archival tiering** — cold blocks move to content-addressed storage
  (Subsystem 4) held by super-nodes; the account header retains the Merkle root
  so history stays provable. Hot RAM stays bounded.
- **Bootstrap via sharded snapshots:** reuse the snapshot pipeline
  ([core/snapshot.ts](src/core/snapshot.ts) `createSnapshot/parseSnapshot`,
  `topicSnapshots`, `applySnapshot` in node.ts) but make snapshots **per-shard**,
  so a node fetches only the shards it needs.
- **Incremental, account-scoped sync:** reuse `byBlockVersion`/`byVersion`
  indexes, `loadBlocksSince`/`loadChangedAccounts`, and the version watermarks in
  `resyncFromNet` ([node.ts:568-617]); add `loadAccountChainSince(pub, ver)`
  (combine `byAccount` + version filter) so a client pulls only deltas for
  accounts it follows.

**Reused:** synapse routing, per-account chains, snapshot pipeline, incremental
sync indexes, version counters. **New:** large synapse space + selective hold,
Merkle accumulators, archival tiering, account-scoped delta sync.

---

## Subsystem 2 — Consensus & finality

**Current model (keep it — it's good):** optimistic confirmation + **conflict-only**
stake-weighted voting; voting fires only on a same-parent fork
([vote.ts:4-13,67-101](src/core/vote.ts#L4)). This is already high-throughput.

**Current limit:** conflict votes go to a **global** `topicVotes`
([libp2p-network.ts:222,1088](src/network/libp2p-network.ts#L222)) and weighing
them needs global balances. Forks, however, are strictly per-account.

**Target design**
- **Shard-local conflict resolution.** A fork on `accountPub:previousHash` only
  concerns nodes holding that account's shard. Move votes from one global topic
  to **per-shard vote topics** (`votes/{synapse}`). Only shard members vote and
  tally. This is a localization of the existing `VoteManager`, not a rewrite.
- **Shard-scoped stake.** Verify voter stake from the shard's replicated state
  (`chainHeadHash` already lets a receiver check balance —
  [vote.ts:23,220-234](src/core/vote.ts#L23)); super-nodes assigned to a shard
  form its quorum, with light clients able to submit/observe.
- **Fraud proofs for cross-shard trust.** A light client trusts a followed
  account's head because a super-node's Merkle proof + the shard quorum's
  signatures attest it; mismatches are challengeable.
- **Finality stays local & fast:** the 2/3 threshold / 10s timeout
  ([vote.ts:45-46](src/core/vote.ts#L45)) now resolves within a small shard
  committee instead of waiting on a 10B-node broadcast.

**Reused:** entire `VoteManager`, optimistic path, abstain logic, `chainHeadHash`
balance proof. **New:** per-shard vote topics, shard committee membership, Merkle
fraud proofs for cross-shard reads.

### Threat model (must be addressed before this is safe)

This is Nano-style block-lattice Open Representative Voting, but **without** Nano's
PoW anti-spam, delegated online representatives, or scarce/acquired voting weight.
Concrete weaknesses found in the current code:

- **Free-mint stake amplification.** Voting weight = balance
  ([node.ts:354,357](src/network/node.ts#L354)); every account is minted 1,000,000
  UNIT free on open ([dag-block.ts:26](src/core/dag-block.ts#L26)). N Sybil accounts
  = N×1M free voting power, so the per-relay-face-DB Sybil weakness converts directly
  into unbounded consensus weight. **Consensus security ≤ Sybil resistance, and they
  multiply.**
- **Participating-stake threshold + apathy.** 2/3 is over stake *cast in the tally*
  ([vote.ts:181-182](src/core/vote.ts#L181)), not online/total. Honest nodes have no
  reward and nothing at stake; attacker is motivated ⇒ low turnout is cheaply captured.
- **Timeout single-voter win.** On 10s timeout the highest approve-stake wins below
  2/3 ([vote.ts:185](src/core/vote.ts#L185)); suppressing honest votes for 10s
  (eclipse/partition) finalizes a fork with one vote.
- **Nothing-at-stake.** Stake is liquid, never bonded, no slashing; the same balance
  votes on many conflicts then gets spent.
- **Single-shard takeover** — sharding lets you attack one shard, not the network.
- **Grindable shard placement** — `hash(accountPub) % N` is attacker-chosen; placement
  must come from an unbiasable beacon/VRF.
- **Cross-shard accountability gap** — sender-shard resolution lets a captured shard
  defraud recipients in other shards who get no vote.

### Hardening — committed design (age-weighted personhood)

**Model: one verified human ↔ one age-weighted vote.** Capital cannot buy
dominance; consensus weight comes from *being a unique, long-committed, active
human*, not from holding more units. This is uniquely possible here because the
identity layer (one human, one account) makes per-human weighting Sybil-safe.

Voting weight per account:

> **weight = saturating_activity_age × bonded(≤ CAP)**, with **CAP = 1M = the free
> mint**. Because the cap equals the mint, the stake term is ≈ flat for committed
> validators (everyone bonds up to 1M), so **age is the real differentiator** and
> the √-concave term is largely redundant (keep it only if CAP is ever raised
> above the mint). Net effect: a capped, roughly-equal stake per human, scaled by
> seniority.

1. **Bondable free mint, capped, locked.** The 1M open mint
   ([dag-block.ts:26](src/core/dag-block.ts#L26)) **is** bondable for voting, but
   bonding is **capped at 1M/account** and **locked** while bonded — a human secures
   the network *or* spends their mint in the app economy, not both (skin in the game).
   Bonding is opt-in: non-bonders are zero-overhead light clients; bonders become the
   shard validator/rep set.
2. **Saturating, activity-based age.** The age multiplier accrues from *sustained
   participation* (validated blocks, uptime, contribution) — not wall-clock — and
   **saturates** after a bounded period. This rewards commitment, defeats sleeper /
   aged-account farming, and prevents permanent early-cohort oligarchy. Newly created
   accounts carry little weight, so onboarding bursts (honest or hostile) can't
   suddenly swing consensus.
3. **Slashing for equivocation.** Signing two conflicting votes, or voting a
   fork later proven invalid, burns the bond. Replaces "weight = liquid balance" in
   `castVote` / `voteIfConflict` ([dag-ledger.ts:784-800](src/core/dag-ledger.ts#L784),
   [node.ts:318-360](src/network/node.ts#L318)); `VoteManager` tally math is reused,
   only the weight source + slashing hooks are new.
4. **Stake-bonded rate limit (cost to fork).** Per-account write/fork budget ∝ bonded
   stake + activity; generalizes the per-peer token bucket
   ([libp2p-network.ts:395-398](src/network/libp2p-network.ts#L395)). No PoW, no
   per-post fees.
5. **Unbiasable committees + per-shard seniority floor.** Account→shard and
   shard→committee come from an epoch randomness beacon / VRF — not the grindable
   `hash(accountPub) % N` ([libp2p-network.ts:121-126](src/network/libp2p-network.ts#L121)).
   Minimum committee size **and** a minimum aggregate-seniority floor per shard so a
   shard can't be filled with only young (low-weight) validators.
6. **Recipient-witnessed cross-shard finality.** Value-transfer finality anchors on the
   recipient's receive block + recipient-shard witnessing, with an optimistic challenge
   window + fraud proofs so a victim in any shard can contest. Fits the open/send/receive
   model and closes the cross-shard accountability gap.

**Attack bar:** control a majority of age-weighted, verified-human validators *within a
shard* — i.e. many real, aged, continuously-active humans (Sybil-blocked,
farming-resistant). Capital cannot substitute (1M cap). **Corollary / critical
dependency:** consensus security now reduces *entirely* to the integrity of the
proof-of-personhood + global-dedup layer — break that and you break consensus. The
identity layer is therefore consensus-critical, not just account-gating (see Subsystem 5).
This dependency is mitigated, not just accepted — see *Defense-in-depth* below.

### Defense-in-depth: surviving the honest-human-majority dependency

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
  attestation types (Subsystem 5); defeating global dedup then means defeating several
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

## Subsystem 3 — Networking & relays

**Current limits** *(as surveyed at the start of this work — the `accounts`
topic is now fixed, see G1 under* Scale-invariant gaps *below; the rest still stand)*
**:** every node subscribes to all block synapses + global
`votes`/`accounts`/`files` topics ([libp2p-network.ts:604-618](src/network/libp2p-network.ts#L604));
relay `maxReservations=1024` ([relay-server.js:487]); per-peer rate cap 10 msg/s
([libp2p-network.ts:397]); kadDHT present but **client-mode only and unused for
content** ([libp2p-network.ts:567]).

**Target design**
- **Interest-based subscription.** Subscribe only to: your synapses, the inbox
  topics of accounts you follow (`inbox/{pubShort}` already exists and is
  pub-sharded — [libp2p-network.ts:224]), and your assigned shards (super-nodes).
  No node ingests the global write stream.
- **Turn on the DHT.** Run super-nodes in **DHT server mode** and use
  `contentRouting.provide/findProviders` for peer, shard, and content discovery
  (currently unused) — replaces global gossip indexes with `O(log N)` lookups.
- **Relay tier that scales past 1024.** Deterministic relay assignment
  (hash(peer) → relay set) + DHT-published relay directory + many regional
  relays; the existing `PEER_RELAYS` mesh ([relay-server.js:529-550]) becomes a
  registered, discoverable federation rather than an env-var list. Reservation
  cap becomes per-relay horizontal scaling, not a global ceiling.
- **Adaptive rate limits & compression.** Raise/adapt the token bucket
  ([libp2p-network.ts:397]) by peer reputation; add gossip payload compression.
- **Bandwidth becomes follow-bounded:** a user receives `O(following)` writes,
  not `O(network)` — the core fix that makes social-scale feeds viable.

**Reused:** synapse topics, inbox sharding, peer-addr gossip, circuit relay v2,
token-bucket limiter, `PEER_RELAYS` mesh. **New:** selective subscription, DHT
server-mode + content routing, deterministic relay federation/directory.

---

## Subsystem 4 — Content & media storage

**Current limits:** 100MB uploads crash on IDB quota ([smoke-store.ts
store/cache paths]); DHT unused for content. The provider **economy**, the
**custody/repair** loop and the **file index** are no longer limits — see *What
of this is implemented* below and *The file index* further down. (The global
gossiped file index that used to head this list was replicated to every node —
`O(total files)`; it was closed 2026-08-15 the way G1 and G3 were, by holding
your own and asking about everyone else's.)

**Target design**
- **Nobody holds the global file index.** *(Shipped 2026-08-15, by verified
  archive query rather than by DHT — see the note below.)* A node keeps records
  for the files it OWNS, which is bounded by its own behaviour; anything else is
  asked for on demand (`GET /files`, `src/engine/content/file-index.ts`) and
  verified against the UPLOADER's own signature, with the payload rebuilt from
  the record's fields so an inflated size cannot ride a valid one. Announcements
  still gossip — that is how archives learn them — but no client keeps another
  account's.

  **Why not the DHT, which this document originally specified.** `kadDHT` in
  this build is client-mode only and unused for content, so "use the DHT" is a
  transport project before it is an index one; meanwhile the
  verified-archive-query path is built, deployed and probe-tested, and is what
  G1 and G3 both settled on for the same shape of problem. The DHT remains the
  better long-term answer for *provider* records (who holds these bytes) —
  `contentRouting.provide` / `findProviders`, with `engine/content/dht.ts`
  already modelling it. This item was about *file* records (what these bytes
  are), which is the half a bounded query answers well.
- **Keep the content-addressed CDN.** CIDs, 8MB chunking, OPFS/IDB tiering,
  manifests, Range requests, and HTTP-over-WebRTC
  ([smoke-store.ts](src/network/smoke-store.ts)) are a solid decentralized CDN —
  reuse wholesale; add cache headers + latency-ranked provider selection
  (provider `avgLatencyMs` already tracked).
- **Quota-aware, crash-proof large files.** Pre-check `navigator.storage.estimate()`
  before writes; force chunked OPFS path for large media; never write a monolithic
  >quota block to IDB (the current 100MB failure path).
- **Durable replication via super-nodes.** Keep `REDUNDANCY_TARGET`, spot-checks,
  receipts, and exponential-backoff repair
  ([storage-manager.ts:1198-1290,676-732](src/network/storage-manager.ts#L1198));
  pin durable copies on storage super-nodes, with light clients caching
  opportunistically — a cache is never counted toward `REDUNDANCY_TARGET`
  unless that node is assigned and proving possession.
- **Lifecycle/GC.** TTL + reference-count GC so per-node storage stays bounded.
- **Leased foreign replicas + rejoin cleanup (DECIDED — 2026-08-10).** See the
  next block; this is the rule that makes the storage tier *dynamic* rather
  than an ever-growing pile of stale copies.

### Durability is a FLOW property, not a stock (decided 2026-08-10)

The thing that keeps content alive is **not** a high number of copies sitting
somewhere. It is the network's ability to re-distribute the minimum replica
count, in real time, as holders disappear. Stated as the invariant to design
against:

> Content survives iff the network can restore `REDUNDANCY_TARGET` live
> replicas of any CID **faster than holders are lost**. Repair throughput ≥
> churn rate × object size. A replica count that includes offline or unproven
> holders is not a durability measurement — it is a guess.

Three consequences that the sync logic must implement, none of which fall out
of the existing push-replication code:

1. **A node holds foreign content under a LEASE, not a deed.** The lease is
   tied to liveness: miss heartbeats / spot-checks for longer than
   `MAX_OFFLINE`, and the network treats those replicas as gone and repairs
   them onto live nodes. `MAX_OFFLINE` is chosen relative to repair time — long
   enough that a brief restart is not punished, short enough that the repair
   completes before durability is actually at risk.
2. **On rejoin past `MAX_OFFLINE`, discard the held content and start fresh
   from declared capacity.** Those bytes were re-homed while the node was away;
   keeping them means holding copies of things the node is no longer assigned,
   which (a) consumes the capacity it just advertised for *current*
   assignments, (b) inflates apparent redundancy with copies nobody is counting
   on, and (c) grows without bound as a node accumulates everything it ever
   touched — the storage-tier version of the `O(N)` violation this whole
   document exists to remove. Below `MAX_OFFLINE`, a returning node keeps
   whatever it is *still assigned* (re-verified by CID) and drops the rest, so
   a quick restart costs no re-transfer.

   **Authorship is not custody, and buys no exemption.** Content a node
   publishes is *handed to the network* to distribute; the publisher does not
   retain it locally by default and is not automatically one of its replicas.
   So the lease rule applies uniformly to every byte of network content on a
   node, including bytes it authored. What a node keeps unconditionally is its
   own *ledger* state (account chain, keys, the ownership record naming the
   CID) — ownership lives on-chain, custody is a network assignment, and the
   two are deliberately decoupled. A user may still *pin* something for offline
   use, but a pin is a local convenience: it counts as a replica only while the
   node is assigned and proving possession like any other holder.

   The correctness consequence to design for: **a publish is not complete until
   the network confirms the minimum replicas.** Until then the uploader's copy
   is the only one, so it must be retained as staging and retried — otherwise
   closing the tab right after upload destroys the content. After that
   handoff the author's device may vanish permanently with no loss, which is
   the entire point of the arrangement.
3. **Only verified-live replicas count toward the target.** Repair triggers on
   the number of holders that have recently *proven* possession (the existing
   spot-check / receipt machinery), never on the number that once announced it.
   Otherwise a stale or parked copy silently substitutes for a real one, and
   the first honest failure takes the object below the threshold.

The rewards layer must follow the same rule: pay for *proven, current*
custody, so an offline node earns nothing for bytes the network has already
re-homed, and cannot park stale copies to farm storage rewards.

#### What of this is implemented (2026-08-15)

**Both halves, as of 2026-08-15.**

The **on-chain half** — the lease and the evidence that prices it. Four engine
block types on the provider's own account chain (`storage-register`,
`-deregister`, `-heartbeat`, `-reward`; payload in `block.storage`), with the
registry, lease liveness and reward arithmetic in the pure
`src/engine/content/provider-ledger.ts`.

The **repair half** is `src/engine/content/custody.ts` — pure policy, called by
`src/network/storage-manager.ts`, which is covered by no test at all (hence the
split). Each of the three consequences above, in order:

1. **Rejoin discard** is `planRejoin`. Past `MAX_OFFLINE_MS` a returning node
   discards every foreign byte and refills from declared capacity; inside the
   lease it keeps everything, so a reboot costs no re-transfer. It replaced an
   auto-deregister on a private 24 h rule, which was the wrong verb twice over:
   the lease already stops a silent node counting, and deregistering left the
   actual problem — a disk full of content the network re-homed hours ago —
   entirely in place.
2. **Publish handoff** is `MIN_REPLICAS` + `awaitHandoff`/`isHandedOff`/
   `stagingCids`. A publish is incomplete until two LIVE leases confirm; until
   then the CID is *staging* and is persisted, so closing the tab no longer
   destroys it. (The pre-existing in-memory `pendingCids` note did not survive a
   reload, which is precisely the failure the handoff exists to prevent.)
3. **Verified-live counting** is `liveHolders` + `planRepair`, and it is now the
   only count that may satisfy a target anywhere in the storage path. Lapsed
   holders are *dropped*, not merely uncounted, or the holder set grows without
   bound as the fleet churns.

Repair is triggered by USE (a failed read calls `repairOnReadFailure`) and by
consecutive spot-check failures — `FAILURES_BEFORE_EVICTION` = 2, because one
failed WebRTC dial through a flaky relay is not evidence of loss and evicting on
it made every relay hiccup start a repair round against holders that were fine.

**Measured, not asserted** (`src/engine/sim/repair.ts`, which drives the shipping
`planRepair`/`planRejoin` rather than a model of them). Holding churn, fleet and
lease fixed and varying only the repair budget, at ~7.9 replica-assignments lost
per hour:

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

- **The heartbeat IS the lease renewal.** `MAX_OFFLINE_MS` = 3 heartbeat
  intervals = 12h: two missed renewals of slack, so a reboot or a flaky hour
  costs nothing, while a departed node stops counting within half a day. Before
  the first heartbeat the lease runs from registration. `isLive()` /
  `liveProviders()` answer every custody question; the unfiltered
  `getStorageProviders()` answers routing ones (an address worth trying is not
  the same claim as a holder worth counting).
- **Reward = f(on-chain evidence), one function.** `rewardTerms()` is used both
  to issue a reward and to validate someone else's, so the two cannot drift —
  the legacy code kept two copies in sync by comment. Capacity is priced as
  declared at **epoch start** (a bump minutes before claiming pays nothing),
  metered on bytes actually reported held, capped by that declaration, scaled by
  counted heartbeats / 6. **Holding nothing earns nothing** — declared capacity
  is self-asserted, so paying for it pays for a claim rather than for custody.
  (This originally fell back to declared capacity when no bytes were reported, a
  backward-compatibility rule inherited from the legacy ledger whose premise —
  heartbeats predating the `storedBytes` field — does not exist for a block type
  that has always carried it. Since the field is optional, the fallback paid a
  full-capacity reward to anyone who simply omitted it. Reported by Lucian,
  2026-08-15.) The projected `earningRate` shown in the UI is computed by the
  same rule, so the displayed rate cannot promise what the reward will refuse.
- **A reward bills the day before its own block, and only that day**
  (`claimableEpochDay`, enforced in `validate`). Two problems collapse into one
  rule. Pricing the *running* day paid whatever fraction had elapsed, and since
  a claim closes the epoch permanently, a provider polling every 30 min locked
  in 1/6 of what it earned. And a claim for an *old* day would find its
  heartbeat evidence pruned past `RETAIN_EPOCHS` — so the same block was valid
  on a node still holding the history and rejected by one that had pruned it,
  mid-chain, stranding everything after it. Pinning the claim to the block's own
  timestamp keeps the evidence exactly one day old, so the retention window can
  never be reached and no second constant has to be kept below it. The rule is
  decidable from the block alone: a violating block is *malformed*, not merely
  unverifiable, so every node agrees without holding any state. (Issuance must
  therefore read the clock **once** for both the claim and the timestamp — twice
  across midnight builds a block that fails its own validation.)
- **An early heartbeat is accepted and not counted; only a flood is rejected.**
  Rejecting a validly-signed, correctly-linked block mid-chain truncates it, and
  every later block then fails as non-sequential (the failure that made NFTs
  vanish on reload) — so honest jitter must never be refused. But
  accept-and-ignore alone left chain growth unbounded, free to the spammer and
  paid for by every peer holding that shard. `MAX_HEARTBEATS_PER_EPOCH_HARD`
  (24/epoch, 4× the honest rate) is the one mid-chain rejection in the storage
  path, set far enough above any real provider that only a padding chain reaches
  it. Uptime credit still comes only from counted renewals.
- **Two independent guards on the mint.** A `storage-reward` is the only block
  type that creates UNIT, and its chain stays single and valid — so neither
  fraud proofs nor committees ever look at it. `addBlock` enforces balance
  conservation (`balance == head.balance + amount`) *and* the evidence ceiling;
  either alone is bypassable, and both are tested adversarially.
- **Leaving releases the LEASE; it does not launder the account's history.**
  The heartbeat interval is the whole reason 6 heartbeats prove 24 hours, and it
  was held on the live provider profile — which `storage-deregister` deletes. So
  `register → heartbeat → deregister → register → …` reset the clock every
  cycle, and a provider could bank a full day's uptime in **under a minute** and
  claim the entire reward for capacity it never held (measured before the fix:
  6/6 counted heartbeats in 60 s, paying exactly what an honest day pays). Found
  by Lucian, 2026-08-15. The interval clock and the first-registration time are
  now durable per account, so deregistering costs the lease and gains nothing.
  The general shape to watch for: **any anti-abuse clock an account can reset by
  destroying its own record is not a clock.**

#### One uptime number (fixed 2026-08-16)

"How much of the time is this provider up?" was computed in three places with
two different denominators. `updateScore` divided counted heartbeats by the
heartbeats due *since registration*; `StorageManager.getUptimePct` and both UI
call sites divided by a flat six. So the UPTIME column and the SCORE column
beside it described the same provider differently, and a freshly-rejoined
device read 17% next to a score that had priced it far higher. Reported by
Lucian, 2026-08-16. `ProviderLedger.uptimeFraction` is now the only definition,
and it returns `undefined` — rendered `—` — for a provider whose chain we do not
hold, because that is unknown rather than zero.

The same report exposed a second, larger problem: the Storage tab's **"Avg
Uptime"** and **"Avg Score"** were averages over providers whose chain the node
holds, which is its own accounts. On a two-device network each device averaged
exactly one sample — its own — so one showed 67%, the other 17%, and neither was
an average of anything. The sample size now travels with the figure, and none
reads `—`. This is not incidental: a node *cannot* know a stranger's uptime
history, by the Fan-IN decision immediately below. What it can honestly show
about a discovered provider is the freshness of its latest signed heartbeat, and
now does.

A second round of the same fault, found the next day by watching the number
move: a provider that never missed a renewal **oscillated between 100% and 83%**.
Both halves of the fraction were right and dividing one by the other was not.
The numerator counted renewals in a trailing window exactly one epoch wide; the
denominator was `epoch ÷ interval`. But a real timer fires at
`interval + jitter` — one-sided LATE, deliberately, because an early renewal
risks being refused as too-early and burning a chain block for nothing — so six
intervals span slightly MORE than one epoch. The oldest renewal aged out of the
window a few seconds before its replacement landed. Measured on the compressed
dev profile: 83% for 6.3% of samples.

The counting window now carries **half a heartbeat interval** of slack. Half,
not a whole one: a whole interval would also absorb a genuinely MISSED renewal
(a gap of two intervals) and hide the thing the metric exists to show. Pinned by
a test driven at an actual cadence rather than from hand-placed timestamps —
the variable no earlier test varied, and the one the bug lived in, exactly as
`eye-hold.ts` had to be tested at a frame RATE. Sustained lateness beyond the
slack still degrades the reading, which is signal: a provider renewing 20%
slower than the protocol asks is closer to losing its lease.

### Fan-IN: the invariant read from the other direction (decided 2026-08-15)

The scale invariant is usually stated as a bound on what one node must *hold*.
Lucian's point is that it is equally a bound on what one node must *answer*: a
popular provider — or a CID with ten million subscribers — must not do work
proportional to its audience. Everything below follows from that, and one of
the recommendations above did not survive it.

**The failed recommendation, kept as the worked example.** The natural way to
learn a provider's uptime is to subscribe to its shard and watch its heartbeats
arrive. It looks interest-scoped: you follow only the `k` providers holding your
content, and gossip fans out over a mesh, so the provider still publishes once.
But a **shard is a partition of accounts, not a unit of interest.** Subscribing
to one to watch a single account means ingesting every message for every account
in it — `O(N / numShards)`, which is ~2.4M accounts at the 10B target. Following
`k` providers is bounded; following `k` *shards* is not. Interest must be
addressed per-object, never per-partition.

**What replaces it.** Split the question in two, because the halves have very
different costs:

- **Liveness** (safety-critical: is this holder still there?) is already
  answered by the lease. `GET /providers` carries each provider's latest signed
  heartbeat, so freshness is directly checkable, and the answer is **identical
  for every asker** — see the caching rule below.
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
   toward `REDUNDANCY_TARGET`. The two roles are already separated above — this
   is the reason the separation matters. The replica target for hot content
   should rise with demand, sub-linearly.
3. **Verify lazily, on use, rather than continuously.** Continuous monitoring
   costs `O(watchers × watched)`. Discovering a dead holder when a fetch fails,
   and repairing then, costs `O(actual use)` — and content nobody reads is
   exactly the content whose holder liveness matters least to a reader (its
   durability is still the repair loop's job, driven by the lease, not by
   watchers).
4. **Aggregate at the tier that is allowed to be big, and require none of it.**
   Archives absorb fan-in by design. Because their answers are verifiable, no
   particular archive is load-bearing: any of them, or a peer holding a cached
   copy, is an equally good source. "No role is required to hold everything"
   applies to answering as much as to storing.
5. **Poll intervals must scale with population, and jitter.** A million clients
   on a fixed 10-minute timer synchronise into a thundering herd. Cadence should
   fall as observed population rises, with jitter — the same reasoning as the
   heartbeat's `±5 min` jitter, applied to queries.

**Implemented 2026-08-15**, in the repair loop and the publish handoff as
predicted:

- *Point 2* — `replicaTarget(reads)` raises a CID's ASSIGNED holders
  logarithmically with observed demand (a hundred reads buys one more holder, a
  thousand buys three), capped at `MAX_REPLICA_TARGET`. The target travels in the
  `CacheRequest` rather than being read from a local constant, because demand is
  observed by the OWNER and every other node sees a different slice of it —
  receivers clamp it, since it is a number an attacker writes. Opportunistic
  caches still absorb most of a spike for free and are still never counted.
- *Point 3* — `repairOnReadFailure`: a read is the cheapest liveness check there
  is, because it was going to happen anyway. A successful one counts as demand; a
  failed one says every source we knew is unreachable, and re-places the content
  immediately. Nothing polls a holder to find this out.
- *Point 5* — `pollIntervalMs(base, population)`: `T = base × √(P/ref)`, clamped,
  ±20 % jitter. Aggregate load on the answering tier grows as `√P` instead of `P`,
  and freshness degrades as `√P` instead of the interval growing linearly. It
  returns `base` below `refPopulation`, so a two-relay dev network pays nothing
  for a scale it does not have. Applied to the provider poll and the spot-check
  sweep — the two fixed cadences this section warned about.

### Demand-scaled replication: up AND down (2026-09-22)

**The rule** (Lucian): every file keeps a minimum of `REDUNDANCY_TARGET` = 10
copies; files read by many get more; and when reads fall the surplus is given
back. Optimising for performance, since people abandon an image at three
seconds.

The first half already shipped. **The second half did not, and could not**: the
input to `replicaTarget` was a lifetime read counter, so it only ever rose. A
CID that went viral once held conscripted capacity for the rest of its
existence. It was also the sustained half of the invariant failing inside a
cache — a value growing with history that nothing ever reduced.

**What changed.** `CustodySignals` now measures reads over a **sliding window**
(six buckets, one hour at production timing, scaling with `STORAGE_TIMING` like
every other storage duration). The sum is a real rate, so the target falls on
its own when reading stops, and `planRepair` returns a `release` list for the
surplus. Released holders **keep the bytes as uncounted spares** — the lease
obligation ends, the data does not — so if demand returns the copy is usually
still there and costs no transfer to re-lease. Same rule as a lapsed rejoin, and
the same reason: over-replication is cheap, under-replication is the risk.
Release never goes below `REDUNDANCY_TARGET`, and a one-holder hysteresis band
stops the target oscillating around a bucket boundary and paying bandwidth to
hold the same count.

**How fast should the copy count rise?** Lucian proposed one more copy per 10
reads an hour — linear, which is the textbook control law because it holds
reads-per-holder constant. Measured over a Zipf workload
(`sim/demand-replication.ts`), the comparison is not what either of us expected:

| Policy | Fleet storage | Copies for the hottest object | Cache hit rate it needs |
|---|---|---|---|
| Fixed 10 | 1.00× | 10 | 94.6% |
| **Log (ships)** | 1.17× | 27 | **85.3%** |
| **Linear, capped at 30** | 1.30× | 30 | **83.7%** |
| Linear, uncapped | 1.95× | **82,721** | 0% |

Three findings, in order of how much they changed the picture:

1. **"Linear would consume the fleet" is wrong about aggregate cost.** The Zipf
   tail is enormous and sits at the floor, so uncapped linear costs ~2× total,
   not 100×. The real objection is **concentration**: one viral object demanding
   82,721 copies, more than most networks have providers. That is also the
   attack, since demand is observed and reported by the owner.
2. **The cap does the work, not the curve.** Once both are capped at 30, log and
   linear need almost the same help from caches — 85.3% versus 83.7% — and
   differ by ~11% in fleet storage. The curve is nearly irrelevant; what matters
   is the cap and the opportunistic cache layer.
3. **The difference that is real: linear reaches the cap far sooner** (200
   reads/window versus ~5M for log), so it gives hot content its copies faster,
   which is the entire point of demand-scaling. The cap is what keeps that safe.

**What we do NOT know, and it is the number that decides this:** the
opportunistic cache hit rate. Every policy above, including the one that ships,
depends on caches absorbing 84–95% of reads on hot content, and we have never
measured it. Holder serving capacity is assumed too, and Principle 1 guarantees
a long low tail of small devices. **Both must be measured before the curve is
tuned further** — tuning it now would be fitting a constant to an assumption.

### Compressing manifests, screened (proposed by Lucian 2026-09-22)

**Verdict: do not compress. Fix the encoding instead** — it is smaller than the
compressed form *and* free to read, so compression is a worse version of a
change worth making anyway. Measured in `sim/manifest-encoding.ts`.

Measured, for a 4 GB file at the 8 MB chunk size (512 chunks):

| Encoding | Bytes | Share of file | Cost to read |
|---|---|---|---|
| Hex-JSON (ships today) | 46,130 | 0.00107% | `JSON.parse` 0.12 ms |
| gzip -9 of that JSON | 18,895 | 0.00044% | gunzip 0.16 ms |
| brotli | 17,020 | 0.00040% | 0.25 ms |
| **Raw 32-byte hashes, sizes derived** | **16,400** | **0.00038%** | **decode 0.06 ms** |
| Information-theoretic floor | 16,384 | — | — |

**Lucian's question — does decompression cost more than downloading what it
saves?** Against today's JSON, no: gunzip is 0.16 ms and the 27 KB saved takes
21.8 ms at 10 Mbit/s, 2.2 ms at 100 Mbit/s. Break-even is around **1.4 Gbit/s**,
so compressing *would* win on every consumer link.

That comparison is the wrong one, and this is the finding: **the binary encoding
is smaller than the gzip and costs nothing to decompress**, so it dominates on
both axes at every link speed and there is no crossover to reason about.

**Why compression gains so little.** A SHA-256 is incompressible by
construction — gzipping raw digests makes them *larger*. Everything gzip
recovers is the hex expansion (64 characters to carry 32 bytes) and the repeated
JSON scaffolding. Both are encoding defects with a direct fix, and the second
one is pure redundancy: every chunk's `size` is derivable from `size` and
`chunkSize`, so the field never needed to be sent at all.

#### The trinity, on compression specifically

- **Security — the decisive objection.** The manifest CID is
  `hashJson({size, chunkSize, chunks})` and `verifyManifest` recomputes it. If
  the compressed bytes were what got hashed, **the CID would depend on the
  compressor's version, level and implementation**, so the same file would
  address differently on different clients and content addressing would break.
  Any compression must therefore sit strictly below the canonical form, at
  transport only. A compressor also adds a decoder to a path that parses
  untrusted input, and with it decompression bombs — bounded here by the fact
  that `size` and `chunkSize` predict the chunk count before decoding, so the
  output length can be checked first. All of that is real work for 0.0004% of a file.
- **Performance.** ~27 KB saved on a 4 GB transfer. The binary encoding saves
  more, for less.
- **Decentralisation.** A compression format is a compatibility surface every
  node must agree on — effectively consensus-visible, needing the operator vote
  that does not exist yet. The binary encoding has the same property, which is
  why it is worth doing **once**, deliberately, rather than adding a format now
  and a second one later.

#### Scaling: where manifests actually matter

A manifest is one hash per chunk, so it is a **fixed share of the content it
describes** — flat within 2× from 100 MB to 1 TB. No file size makes a manifest
significant relative to its own file.

It bites in exactly one place: a node that holds **manifests without chunks** —
an index, a browser, a search tier. At a million 4 GB files that is 43 GB as
JSON against 15 GB binary, and there the 2.8× is the whole cost rather than a
rounding error on a transfer. That is the case to encode for, and it is also the
case to check the invariant against: `file-index.ts` keeps own-file records only,
so a heavy user with 10,000 large files pays ~160 MB of manifest against ~39 TB
of content — `O(own)`, as required.

**Not scheduled.** Nothing here is urgent at 0.001%; it is recorded so that when
the file-record format is next opened, it is opened once and with the numbers
already known.

### Saturation-driven replication, screened (proposed by Lucian 2026-09-22)

**The proposal.** Give each node a concurrent-read limit set by what kind of
device it is — a phone cannot take what a server can, detected or declared.
When a CID's holders reach that limit, place another permanent copy; when demand
falls, shed back to `REDUNDANCY_TARGET`. "This will ensure the network is never
over capacity and makes it performant."

**Verdict: adopt, with two changes.** It replaces an open loop with a closed
one, which is the right move — `replicaTarget` maps a read rate to a holder
count through a curve calibrated on nothing, unable to know the object's size,
the holders' speed, or whether caches already absorbed the spike. Saturation is
the quantity we actually care about, measured instead of inferred. It also
retires the largest unmeasured input in `sim/demand-replication.ts`: holder
serving capacity stops being an assumption and becomes an observation.
Implemented in `engine/content/device-capacity.ts`.

#### SECURITY — the gate, and it is where the design changes

1. **The saturation signal must be observed by READERS, never self-reported by
   holders.** A holder that can say "I am full" and thereby cause a new copy
   has turned one cheap message into real storage on someone else's disk. That
   is capacity conscription, and it is the self-metered reward finding
   (SCREENING.md → 11) pointed at storage instead of money. `planBySaturation`
   therefore takes reader-observed concurrency; a holder's declaration is used
   only to *interpret* it.
2. **Under-declaring is the attack, not over-declaring** — the direction that is
   easy to miss. Claiming to be a phone wins a smaller share of the work while
   still counting toward the replica floor: a lazy holder, paid in redundancy
   credit for doing less. Over-declaring is self-punishing, since failing to
   serve is exactly what readers measure. The answer is the one the reciprocity
   work already reached: credit follows *observed service*, so declaring little
   earns little.
3. **The cap stays, and this is why the loop cannot be fully closed.** Demand is
   ultimately a number an attacker can generate, so an uncapped loop converts
   fake reads into real storage on strangers' disks. `MAX_REPLICA_TARGET` is
   what bounds that.
4. **New minor surface:** a device class is a fingerprinting signal. The ladder
   is coarse (six values) partly for that reason.

#### PERFORMANCE — clearly better, with a control-theory caveat

Closed-loop on measured utilisation beats open-loop on a guessed rate, and it
handles heterogeneity that a read count cannot express at all: ten phones and
ten servers holding the same CID under the same demand now produce opposite
decisions, correctly.

The caveat is **lag**: placing a copy takes a transfer, so the loop always reacts
one replication delay late. Two mitigations, both tested:

- `HIGH_WATER` is 0.75, not 1.0 — react before saturation, not at it.
- A saturated CID closes the **whole** capacity gap at once rather than adding
  one holder per cycle, which would cost a replication delay per increment.

And **oscillation**, which is the failure mode a naive version would ship with:
releasing a holder RAISES the utilisation ratio, so a narrow band would release,
re-saturate, re-place, forever — paying a transfer per cycle to hold the same
number of copies. Hence a wide hysteresis band (0.35–0.75) and an explicit rule
that nothing is released if releasing it would push the ratio back above
`HIGH_WATER`. `device-capacity.test.ts` drives the loop to a fixed point in both
directions rather than asserting that it should reach one.

#### DECENTRALISATION — a direct gain, and it is the Principle 1 argument

A uniform read limit is a **resource floor in disguise**: it either excludes
small devices or assigns them work they cannot do. Declaring capacity lets a
phone participate honestly at a phone's scale, which is what "runs on as many
kinds of device as possible" has to mean operationally. No required party, no
coordination, all local observation.

#### What the proposal does NOT do, stated against its own claim

"Never over capacity" holds **per CID, for honest demand**. Three limits:

- The loop allocates shares of capacity; it cannot create capacity. When the
  whole fleet is saturated, every CID asking for more holders finds none, and
  the answer there is admission control and throttling, not more copies.
- Saturation is only measurable where there is traffic, so cold content is still
  governed by the durability floor alone — which is correct, and is why
  `REDUNDANCY_TARGET` is untouched by any of this.
- The default per-class concurrency numbers are **ASSUMED** (PRINCIPLES.md → 5).
  They are starting points for `calibratedCapacity` to correct, not findings,
  and they are labelled that way in the source.

**A copy means a new NODE** (Lucian, 2026-09-22): "two accounts on one machine
must not count as separate replicas". Distinctness is by **failure domain**, not
by public key. `planRepair` takes a `domainOf` mapper, counts live holders by
distinct domain, and refuses to place a second copy in a domain already
represented; `selectProviders` will not offer two keys from one `deviceId`; and
`liveHolderCount` counts domains too, so the placement rule and the health
number cannot disagree.

**How a domain is decided, and why `deviceId` alone was not good enough.** The
first cut grouped by `deviceId`, and that is **not a security control**:
`getDeviceId()` is `crypto.randomUUID()` in localStorage, so it is self-asserted
and an attacker changes it by typing. It catches an honest user running two
accounts in one browser, and nothing else.

What replaces it is the rule the reciprocity work reached from the other
direction — **observation replaces testimony**
(`engine/content/failure-domain.ts`). Do not ask a node what machine it is on;
watch when it fails. Two holders that go down together are one domain whatever
they claim, and the only way to look independent is to *be* independent, which
costs real separate infrastructure rather than a new identifier. `deviceId`
survives as a hint that can only **merge** holders, never split them: admitting
co-location costs the admitter something, so it is believable, while claiming
separateness is free.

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
- **It costs nothing extra.** The observations are the spot checks and reads
  that already happen, and history is bounded by a retention window.

**Residual risks, recorded rather than solved:** correlated downtime is evidence
and not proof — it is equally consistent with one datacentre, one ISP, or one
bad afternoon. It needs time to accumulate, so a fleet of fresh identities is
indistinguishable from a fleet of fresh honest nodes until they have failed a
few times. And an attacker able to DoS two honest holders simultaneously can
make them *look* correlated and steer placement away from both: a sustained
attack on two nodes that degrades placement without stealing anything, which is
a poor trade for them but a real capability.

### Fan-IN at a billion followers (measured 2026-09-21)

Lucian's question: what happens to an account with 1B followers? The Fan-IN
doctrine above covers popular *answers*; it does not cover a popular
*recipient*. Measured in `sim/fan-in.ts`, run in the unit suite.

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
  chooses to claim it. (This is already how `GET /pending-sends` works — the
  design was right before the reason for it was written down.)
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
a per-recipient cap — but **a bare cap is itself the attack**: with 1,000 slots,
1,000 dust sends from one account evict every real pending payment. The cap must
therefore carry a **per-sender share**, which prices eviction in *identities*
rather than in messages: at 1,000 slots and 4 per sender, flooding costs 250
identities, and an identity costs a nullifier — i.e. a human. That is the one
Sybil price this system charges, and here it is doing real work.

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

### Multi-device custody: per-device chains (DECIDED 2026-08-16)

**Decision (Lucian):** an account may serve storage from MANY devices. Declared
capacity, stored bytes, uptime, score and rewards are all per-DEVICE. **Each
device gets its own chain**, with the account signing a delegation.

Two reasons, and the second is the one that rules out the obvious alternative:

1. An account is one chain and a chain has ONE writer. The heartbeat is an
   *unattended periodic* writer, so two devices on one chain eventually append at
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
  personhood — and personhood is what currently gates minting
  (attestation → account → registration → `storage-reward`). Rewards meter on
  `storedBytes`, which is self-reported; spot-checks move *score*, not the
  on-chain ceiling. So unlimited unlinked provider identities could mint.
- And perfect unlinkability makes the replica rule unenforceable: the network
  cannot decline to double-count devices it cannot tell are related.

**The shape that resolves all three is already in the system: the nullifier.**
An attester issues `nid#index` per human and the engine dedups it globally
without ever seeing the biometric (Subsystem 5). A device would take
`nid#device-N` — capped per human, verifiable by every node, with the chain never
naming the account. Replica dedup then keys on the shared `nid`.

The cost is a *pseudonymous device-group tag*: an observer can see that several
providers are one person, but not which person. **Awaiting Lucian's call on
whether that is acceptable** — if not, rule 2 cannot be network-enforced and
becomes an honour-system hint.

### Storage backends are pluggable and OPERATOR-CONFIGURED (decided 2026-08-10)

A storage node's disk is an implementation detail behind one small CID-native
interface (`has` / `getBlock` / `putBlock` / `used` / `available` + a possession
proof). Content is immutable and keyed by its own hash, so the interface is
deliberately *narrower* than an object-store API — none of S3's mutable-key,
versioning, ACL or multipart semantics apply, and adopting them would mean
building a more complex API to do a simpler job.

| Adapter | Who uses it | Status |
|---|---|---|
| **Filesystem** | default for any server node; the CI target | zero dependencies — the honest bottom layer |
| **OPFS / IndexedDB** | browsers | exists (`smoke-store.ts`) |
| **S3-compatible client** | an operator who wants elastic capacity (Ceph RGW, MinIO, Garage, …) | **opt-in** |
| **Read-only S3 gateway** | existing tooling reading network content by CID | later, interop only (fits the gateway tier) |

> **Constraint (Lucian, 2026-08-10): any S3 adapter or gateway is MANUALLY
> CONFIGURED by the node operator — never a default, never auto-discovered,
> never assumed to exist.** The protocol must run with every node on plain
> local disk. This is the same "no required party" rule the participation model
> states, applied to storage backends: borrowing a provider's elastic disk is
> one operator's private choice, so no provider can become load-bearing for the
> network, and an operator who attaches one is still bound by the lease rules
> above (declared capacity, proven custody, repaired around when offline).
>
> Corollary for reviewers: nothing in the core may *require* an object store to
> be present, and no default config may point at one. We do **not** implement
> an S3 server — that is commodity work with mature free implementations, and
> it competes with the lease/repair logic that is the actual novelty here.

**Reused:** content addressing, chunking, smoke HTTP CDN, provider selection,
spot-check/receipt/repair machinery, storage-reward economics. **New:** DHT
content routing, interest-scoped announcements, quota guard, archival pinning,
GC, replica leases + rejoin cleanup, pluggable operator-configured backends.

---

## Subsystem 5 — Identity & Sybil resistance (pluggable attestations)

**Current limits:** per-relay plaintext face DB with **no global dedup**
([relay-server.js:134,157-169]) — more relays = weaker Sybil resistance; O(n)
linear face matching; ledger Sybil check is hash-only & effectively dead
([dag-ledger.ts:181-210]); biometric uniqueness is statistically + legally
untenable at 10B.

**Target design**
- **Key custody is the v3 split (2026-08-15), not the old combined key.** The
  v2 "face+PIN combined key" this section once called sound was NOT: the blob
  sealed the face descriptor under the PIN alone, so the public blob + a
  ~50-minute offline brute-force of 4 digits yielded the account keys and the
  biometric (proven by running the attack; kept as the v2-control test in
  `src/core/face-match.test.ts`). v3 seals keys under
  `XOR(faceBytes, pinBytes, shareBytes)` with the 32-byte share held ONLY by
  the attester relays, nid-bound, released to a live relay-matched face under
  server-side exponential backoff (`/recovery-share/release` —
  docs/SUPERNODE.md). Design rule that must survive any future rework: **no
  combination of factors stored inside one public object can exceed the
  strength of its weakest factor** — at least one factor must live with a
  party that can refuse to release it.
- **Generalize `RelayCredential` → typed attestations.** It already signs only a
  `claimHash` ([dag-block.ts:61-68], verified at
  [dag-ledger.ts:477-494](src/core/dag-ledger.ts#L477)). Extend to
  `{ attesterPub, sig, type, claimHash }` so an open block can require a **quorum
  of heterogeneous attestations** (e.g. ≥1 personhood + ≥1 stake) — block format
  and quorum logic stay.
- **Global dedup via an on-chain identity-commitment registry.** Replace per-relay
  face DBs with a single **commitment/nullifier set** (one identity → one
  nullifier), optionally zero-knowledge so the raw biometric never leaves the
  device. Uniqueness becomes global and privacy-preserving, killing both the
  cross-relay Sybil bypass and the plaintext-biometric legal exposure.
- **Biometric becomes one optional provider** behind the attestation interface,
  alongside proof-of-personhood services, stake, and social vouching. Liveness
  challenges (blink/smile/head-move) and IP limits
  ([face-verify.ts:155-310], [relay-server.js IP limits]) remain as reusable
  anti-bot signals for the biometric provider.
- **Relay tier → attestation-provider tier:** discoverable, redundant, no global
  state, sharded by commitment range if a shared ANN index is used.

**Reused:** account/key model, face+PIN+PQ recovery, liveness, IP limiting,
credential-quorum verification. **Replace:** per-relay face DB + hash-only ledger
count → global commitment registry + pluggable attestation quorum.

### OPEN security finding: the 2-of-n custody split is one domain deep (2026-09-22)

**Counting relays is the wrong question.** `src/core/shamir.ts` splits the v3
recovery share — the third key factor — across the attesters at k=2, and its
header says no single relay holds the factor. True of a *relay*, false of a
*custodian*: `shamirCombine` needs any two shares, so whoever reaches two shares
has the secret.

**Measured:** the two cloudify boxes answer each other in ~1.1 ms — one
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

### Implementation status & the single-attester SPOF (current build)

**What "nullifier" means here.** A nullifier is a per-human tag — the same human
always maps to the same nullifier — so the engine can enforce one-human-one-account
*without* storing the biometric. The attester assigns a random `nid` to a face the
first time it sees it; the per-account nullifier is `nid#index` (`FACE_MAX`=1 on
mainnet → only `nid#0`, =3 on testnet for dev). The engine derives
`commitment = hash("identity {nullifier} {accountPub}")` and keeps an append-only
**used-nullifier registry** that rejects any reuse
([`src/engine/core/identity.ts`](../src/engine/core/identity.ts),
wired in [`src/ledger/engine-ledger.ts`](../src/ledger/engine-ledger.ts) `openAccount`).
So "1 face → 1 account" = attester issues one nullifier per face **and** the engine
dedups it globally and permanently.

**This is currently a single point of failure — by design, deferred, not solved.**
The testnet runs a **single attester** (the relay). Two failure modes:
1. *Availability* — attester down ⇒ no new accounts can be created (existing accounts
   and payments are unaffected; only onboarding stalls).
2. *Trust* — the attester decides who is a unique human. A compromised/malicious
   attester can sign attestations for fake humans ⇒ mint unlimited nullifiers ⇒ break
   one-human-one-account. Because consensus is age-weighted **personhood**, breaking
   identity breaks consensus. This is the "identity is consensus-critical" risk above.

Also note `.relay-face-db.json` is a **per-relay, local** dev/operational artifact
(face → count), with **no cross-relay dedup**: run N independent relays and the same
human gets N distinct `nid`s ⇒ N nullifiers ⇒ N accounts that all pass engine dedup.
The engine only dedups a *given* nullifier.

**Planned remediation (Subsystem 5 + Subsystem 2 defense-in-depth):**
- **k-of-N quorum of independent attesters/methods.** The engine already verifies an
  attestation *quorum* (`checkQuorum` against an `identityPolicy`); raising the policy
  from 1 to k-of-N is a policy change, not a redesign — one compromised attester then
  isn't enough.
- **Federated, redundant attester tier** (discoverable, many relays) ⇒ no single
  attester required for liveness.
- **Global commitment/nullifier registry** replacing per-relay face DBs ⇒ closes the
  cross-attester gap; ideally a ZK-derived nullifier so no attester is trusted to
  assign `nid`.
- **Containment if breached anyway** (Layer 3): sharding + recipient-witnessed finality
  + slashing + fraud proofs + weak-subjectivity checkpoints bound the blast radius.

Acceptable for current single-attester testnet testing; **must** become quorum +
federation before production. This layer warrants the most adversarial testing of any
component in the system.

---

## Cross-cutting

- **Economic incentives & supply:** primary issuance is the **1M free mint per
  verified human**, plus a **small, capped inflation** that funds bonded
  validators/representatives, super-nodes, and storage providers — the existing
  storage-reward/heartbeat minting ([dag-ledger.ts storage-reward], REWARD_EPOCH)
  becomes one such reward stream rather than a contradiction. Supply ≈
  `1M × humans + bounded reward inflation`. Bonding is **capped at 1M/account and
  locked** while bonded, so securing the network has a real opportunity cost
  (locked mint) offset by reward inflation. Inflation rate is a security-budget
  parameter to tune (too high dilutes/gameable; too low under-incentivizes).
- **Observability & load-testing harness:** simulation able to spin up N virtual
  nodes and measure the scale invariant — without it, "scales to 10B" can't be
  confirmed.
- **Security:** shard takeover resistance (min super-nodes/shard), DHT eclipse
  resistance, attestation collusion bounds.

---

## Where this stands (updated 2026-08-15)

Phase status against the plan below, and what a new session should pick up.

| Phase | State | Evidence |
|---|---|---|
| 0 — Foundations | **done** | `src/engine/core` — accumulator, light-verify, identity/nullifier, attestations, partition |
| 1 — Partial replication + discovery | **done** | `src/engine/node` — delta sync, archival tiering, snapshots; live on both cloud relays |
| 2 — Sharded consensus + identity | **done** | `src/engine/consensus` (11 modules / 12 test files); 2-of-2 attester quorum exercised in TESTPLAN T1 |
| 3 — Storage CDN + tiered nodes | **STARTED 2026-08-10; parity 2026-08-15; repair, handoff, file index and S3 2026-08-15** | backend seam: `BlockBackend` + `MemoryBackend` (engine), a filesystem adapter and an **opt-in S3-compatible** one (`src/storage`, zero-dependency SigV4 pinned to AWS's published vectors). Provider economy on-chain: four `storage-*` engine block types, `provider-ledger.ts` (registry + **lease liveness** + reward evidence), reward minting guarded by balance conservation *and* an on-chain evidence ceiling, provider **discovery** by verified archive query (`GET /providers`). Custody policy in `content/custody.ts` — live-only replica counting, lapsed-holder repair, rejoin discard, population-scaled jittered cadences, demand-scaled serving capacity. Publish **handoff** (`awaitHandoff`/`stagingCids`, staging persisted). File index off the global topic → `GET /files` + `file-index.ts`. Repair-vs-churn **measured** in `sim/repair.ts`. Remaining: none of the Phase-3 list — see *Where this stands* |
| 4 — Scale hardening | **in progress 2026-09-21** | relay federation (`engine/net`), capped inflation (`engine/economy`), and **archive backfill for every store** — demand-driven, rate-limited, never a sync-on-rejoin, verified healing in production. Chains heal over gossip (`engine-delta-req` on a `/head-proof` miss); the account directory and file index heal over HTTP from peers (both already expose verified, self-signed records); inbound-transfer discovery heals by asking a peer WHICH SENDERS have sends for a recipient, then backfilling those chains. Still missing: **provider records**, **custody-proven incentive payouts — now known to be exploitable, not merely unbuilt** (see below), adaptive limits/compression, security bounds, and the sustained load test |
| Verification (below) | **RUN 2026-08-09** | full measured baseline + 10B projection — see *Measured baseline* under Verification |
| G1 / G2 (the two live `O(N)` violations) | **CLOSED 2026-08-10** | on-demand `/resolve` + `/pending-sends` + `/block`; proof-packet claims via `/head-proof` + `/token` (payments **and** NFTs); archive-side fork detection. Deployed on both cloud relays, manual matrix green, live probe 55/55 |
| G3 (a third `O(N)` violation, found later) | **CLOSED 2026-08-15** | the global `keyblobs` topic broadcast every account's encrypted-key blob to every node — G1's shape, hidden behind a security rationale. Replaced by targeted `POST`/`GET /keyblob`. See *Scale-invariant gaps* below |
| Key custody (identity, not a numbered phase) | **REWORKED 2026-08-15** | `pinVersion=3`: keys under `XOR(face, PIN, relay-held share)`, share Shamir 2-of-n across attesters, release gated by a relay-verified action sequence under server-side backoff, custody self-heals. Replaced a scheme that was PIN-strength only. Subsystem 5 + SUPERNODE.md |

The simulation baseline has been run and extended (see *Measured baseline*
below): the engine's block layer holds the invariant exactly, and the harness
also measures the **fix designs** for G1 (DHT directory), G2 (counterparty
proof packets) and decentralized archival, plus a 10B projection from the
measured constants — so each fix shipped against a before/after number.

**Both gaps are now implemented, deployed and manually re-tested** (see
*Scale-invariant gaps* below for the per-gap change lists). The manual E2E matrix
(TESTPLAN T1–T6) passed again on 2026-08-10 through the new paths; T7 (operator
reset) is exercised routinely in dev rather than as a matrix row.

What the manual runs surfaced — all fixed, and all instructive, because each
was a *consequence* of removing an O(N) crutch rather than a bug in the new
mechanism:

| Symptom | Cause | Fix |
|---|---|---|
| Offline transfer never claimed | offline discovery had been free-riding on the O(N) accounts firehose (a recovered device learned every account, so the startup refresh pulled every chain) | `GET /pending-sends` — interest-scoped inbound discovery |
| Search returned nothing | interest-scoped views rarely hold a searched block | `GET /block` archive fallback, verified client-side |
| Recovered account froze itself | claimed before its own chain finished syncing → self-fork = double-spend evidence | `ownChainIsCurrent` interlock on every claim path |
| Transfer routed to a destroyed account | stale pre-reset record survived locally and outranked the live one | generation filter at the cache boundary + relay-first username resolution + newest-registration ranking |
| "Reset testnet" did nothing to the network | operator gate read only the same-origin relay | epoch/operator aggregation across relays + relay generation follower |

Next — **Phase 3's build list has been complete since 2026-08-15**, and as of
2026-09-21 it is **partly verified on the live network**. T9 and T10 now run
unattended (the specs create their own accounts via the dev-only synthetic
face), which is what turned three latent defects into findings:

| Row | State |
|---|---|
| T8 steps 1–4 — provider lifecycle | **pass**. Capacity earns nothing until bytes are held; discovery is by archive query and renders `—` for what the observer cannot know; an immediate second heartbeat is refused; and a deregister does **not** reset the heartbeat clock |
| T8 step 5 — the reward | **pass**. Two conditions the test had to respect: the provider must be registered at the epoch's START (registering mid-epoch costs a full epoch before it is even eligible), and it must hold bytes worth paying for — `1000 × storedGB × counted/6` milli-UNIT truncates to **zero** below ~1 MB held |
| T9 — all steps | **pass**: handoff on two live leases, durable staging, release-then-repair, rejoin discard, and lapsed holders not counting |
| T10 — all steps | **pass**: archives answer with their own `total`, clients hold only their own files, the migration runs once, the chip reads `—`, and a withdrawal lands as a tombstone |

Three defects and three false greens came out of running them. The defects:
the publisher never released its copy, an account record could regress to a
stale unsigned balance, and a file's first announcement could be lost with only
a 5-minute re-announce behind it. The false greens are the more instructive
half, because every one of them was a test that could not fail:

- the harness scraped CIDs from a log line that **truncates to 20 characters**,
  so every lookup keyed on one silently missed — which is what made T9 step 3
  look like broken repair and two T10 rows look like lost announcements;
- a provider lookup ran with an **empty prefix**, and `includes('')` matches
  every row, so a discovery test went green against someone else's provider;
- "the rate is 0" was asserted against the whole row, where it is satisfied by
  the 0 in "5.0 GB".

And two silent rejections were made to speak, both found the same way — by a
test waiting on a log line no code path could emit: `repairOnReadFailure` now
says why it declined, and `issueRewardsIfEligible` says why a provider was not
paid (its comment said "log and continue" and it logged nothing, while polling
every 15 s under the compressed clock).

`GET /files` was never blocked on a relay deploy — it shipped in `2f66a4c`, an
ancestor of the deployed `e51cae0`. T8 step 5's day-boundary question is closed
by `STORAGE_TIMING=fast`.

Then **Phase 4**, which is where the remaining engineering is. The migration
seam (~121 app-layer type errors; see CLAUDE.md) can be paid down alongside, per
caller, as each is moved off the `DAGLedger` compatibility surface —
`storage-manager.ts` was moved this way and took the count from 182 to 123.

---

### Principle self-review — 2026-09-21 (archive backfill)

*Updated after the record stores landed.* Two things the second half changed:

- **The mechanism is per-STORE, not universal.** Chains ride
  `engine-delta-req` because relays already served it; the record stores use
  plain HTTP GET against a peer, because they already expose verified
  endpoints and every record is self-signed. Adding a gossip request type for
  them would have been new trust surface for no gain.
- **`pending-sends` was written off too early, and that was wrong.** The first
  pass recorded it as unbackfillable because its answer is assembled from
  arbitrary senders' blocks, so "there is no key to ask a peer by". The
  RECIPIENT is the key: a peer answers "what is addressed to X?" perfectly
  well, and its answer NAMES the senders — which is exactly what the chain
  backfill needs and could not otherwise discover. The peer's list is a hint
  about where to look, never data that is stored, so it cannot make this relay
  archive anything a sender did not sign. Guarded on the recipient being an
  account this relay already knows, because an empty `pending-sends` is the
  correct and common answer and firing on every one would ask peers about
  every stranger anyone probes.
- **A shared helper was NOT widened to fit.** `relayHttpBase` ignores tcp
  multiaddrs deliberately — it feeds the client's archive fan-out, where each
  base is another request per lookup (Fan-IN). Relays need the opposite, so
  they got their own `peerRelayHttpBase`. Making one function serve both would
  have quietly grown every client's query set to satisfy a relay's need.

Run per PRINCIPLES.md → 4 (trigger list in SCREENING.md → Using this), because a subsystem's behaviour changed in a way
other nodes can observe: relays now PUT something on the wire that they never
did before.

- **Scale invariant (3d) — the one that mattered.** The request is made only
  for what a client actually asked for and the archive could not serve:
  `O(actual queries)`, never `O(archive)`. The real hazard was not the healing,
  it was amplification — the common miss is a query for something that exists
  nowhere, so an unbounded version turns any stranger's URL scan into
  federation-wide gossip. Capped at 60/min per relay, which is `O(1)` traffic
  per relay regardless of network size, with per-key backoff and abandonment.
- **No required party (3a) — improved.** A relay no longer permanently lacks
  what a peer holds, so no single relay is the required one for a given
  account's proof.
- **Free and open (2).** Pure module, no new dependency.
- **Access (1).** Slightly positive: a client on a poor link gets an answer
  from whichever relay it can reach rather than needing the one that happens to
  hold the data.
- **Operator vote (3e).** Not consensus-visible — no block validity changes —
  but it IS federation-visible, and under the eventual upgrade/vote machinery
  a change to what relays broadcast is exactly the kind of thing operators
  would ratify. Recorded here so it is not forgotten when that exists.

**Remaining gap:** provider records. Everything else now heals. Also worth
stating plainly, because it was found by applying this section's own lens: the
limiter kept ABANDONED keys forever while deleting healed ones, so the module
whose job is to bound `O(queries)` cost was itself growing `O(distinct keys
ever asked)` — with a remote trigger. Bounded state over TIME is a different
property from bounded state at an instant, and the invariant as usually stated
only covers the second.

---

## Migration phases (for the new build)

Each phase is independently benchmarkable; do not advance until its invariant holds.

- **Phase 0 — Foundations.** Large synapse space + partition keys; per-account
  Merkle accumulator in block header; light-client verification protocol;
  identity-commitment registry schema; typed-attestation credential format.
  *Validate:* a light client verifies a followed account's head from a proof
  alone.
- **Phase 1 — Partial replication + discovery.** Selective shard/follow
  subscription; DHT server-mode + content routing; account-scoped delta sync;
  per-shard snapshots. *Validate:* per-node memory/bandwidth flat as simulated N
  grows 10×→100×→1000×.
- **Phase 2 — Sharded consensus + identity.** Per-shard vote topics + shard
  committees; pluggable attestation quorum; global dedup via commitments.
  *Validate:* fork resolution stays shard-local; same identity cannot mint a 2nd
  account across many attesters.
- **Phase 3 — Storage CDN + tiered nodes.** Provider + file discovery that no
  node holds globally (shipped as verified archive queries, `GET /providers` and
  `GET /files`; DHT provider records remain the long-term form — see Subsystem 4);
  interest-scoped file announcements; quota-guarded chunked media; super-node archival pinning +
  GC; **replica leases + rejoin cleanup**. *Validate:* 100MB+ media works; file
  discovery `O(log N)`; index size independent of total files; and the flow
  property — under continuous churn, every CID keeps `REDUNDANCY_TARGET`
  *verified-live* replicas, a node returning after `MAX_OFFLINE` drops its
  foreign bytes and refills to declared capacity, and per-node storage stays
  bounded by that declared capacity rather than by everything it ever held.
- **Phase 4 — Scale hardening.** Relay federation/directory — including
  **archive backfill between relays**, which does not exist today: the
  peer-relay poll syncs only the reset *generation*, so a relay that was down
  when a block was gossiped never learns it. That is general (sends, mints,
  account records, storage departures — anything from the outage window), not a
  storage problem, and it is bounded rather than dangerous: every archive answer
  is client-verified, clients take the UNION across relays, and a client's next
  full publish re-seeds whatever a relay missed.

  **Build it demand-driven, never as a rejoin sync.** A relay that syncs its
  whole archive on restart is `O(archive)` — the invariant violated on the
  answering side, which is the mistake this document exists to stop. Instead, a
  relay asked for something it does not hold (`/resolve` miss, `/head-proof`
  miss) asks its PEERS at that moment: `O(actual queries)`. It reuses
  `engine-delta-req`, which relays already serve but never make, and every block
  is hash+signature checked on ingest so a lying peer cannot inject anything.
  Same "verify and repair on use, not by watching" shape as Subsystem 4's repair
  loop (ARCHITECTURE.md → Fan-IN, principle 3).

  Also: incentive payouts to
  super-nodes/relays — paid for **proven, current custody only**, so an offline
  node earns nothing for bytes the network has re-homed and stale parked copies
  cannot farm rewards (Subsystem 4); adaptive limits/compression; security
  bounds. *Validate:* sustained load test at target write rates with the
  invariant intact, and a storage node that goes offline stops earning within
  `MAX_OFFLINE`.

---

## Verification — how to confirm "scales to 10B without issues"

Build a **discrete-event / multi-process simulation** (virtual nodes against the
real protocol code) and assert these **scale invariants** as simulated user count
sweeps several orders of magnitude:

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

Pass criteria: invariants 1–5 hold flat across the sweep; 6 verified by adversarial
multi-attester test; 7 verified by archival-retrieval test. Any `O(N)` curve =
not ready.

### Measured baseline (run 2026-08-09, `src/engine/sim`)

The harness was run and then **extended to cover what the original scenario was
structurally blind to**: the original `scenario.ts` routes only engine *blocks*
(no account directory → G1 invisible; no receive/counterparty path → G2
invisible). Four modules now measure each mechanism with real crypto at feasible
N, plus a projection to target scale. All are asserted in tests (`npm test`).

**1. Interest-routed blocks (`scenario.ts`) — invariants 1, 2, 4.** Per-node
cost is *exactly* the follow bound, flat across a 256× sweep
(follow=25, blocks/account=5):

| N | recv/node | store/node | KB/node | broadcast baseline | saving |
|---|---|---|---|---|---|
| 50 | 130 | 130 | 82.3 | 250 | 1.9× |
| 800 | 130 | 130 | 82.3 | 4,000 | 30.8× |
| 12,800 | 130 | 130 | 82.3 | 64,000 | 492.3× |

**2. G1 fix measured (`directory.ts`) — username directory as DHT records.**
One signed record = **328 B**; a client pays only for names it resolves (flat
16 KB for 50 names at any N), a server holds ≈ k/M of the directory, lookups
are O(log M) hops. Control: today's global `accounts` topic costs every node
the whole directory — and the *live* record is **4,889 B** (dominated by
`pqPub`/`pqKemPub`, which don't belong in a directory), re-published by every
node for every account it holds on a 20 s tick with an unconditional IDB write
per receipt. G1 is worse than "O(N) once"; it is O(N) per tick.

| N / servers | client KB | gossip baseline KB | server share | hops avg/max |
|---|---|---|---|---|
| 4,000 / 32 | 16.0 | 1,281 | 34.2% | 2.4 / 4 |
| 16,000 / 128 | 16.0 | 5,125 | 12.0% | 3.2 / 6 |
| 64,000 / 512 | 16.0 | 20,500 | 3.6% | 4.3 / 7 |

**3. G2 fix measured (`counterparty.ts`) — verify by proof, drop the chain.**
Real signed chains, real RFC-6962 proofs: the compact packet
`{open, head, open-proof, send, send-proof}` verifies a payment **and** the
sender's verified-human genesis in O(log n); tampering (wrong recipient, altered
amount, foreign block, truncated proof) is rejected.

| sender chain | full-chain pull (today) | proof packet (fix) | saving |
|---|---|---|---|
| 16 | 9.3 KB | 2.66 KB | 3.5× |
| 256 | 143.0 KB | 3.19 KB | 44.8× |
| 1,024 | 571.3 KB | 3.45 KB | 165.5× |

**4. Decentralized archival (`archival.ts`) — no required full replica.**
Each account's history gets exactly **K rendezvous-assigned holders** (HRW, same
math as the relay federation) out of an open fleet S — per-account granularity,
so there is no O(N/4096) per-shard floor. Sweeping N and S together 16×
(K=4): per-node load stays flat (≈ K·N·bytes/S), losing any node costs at most
that one holder, a joiner takes ≈ K/S of slots, and the largest node's share of
the archive shrinks 52% → 14% → 3.6%. **Full replicas remain opt-in** — an
operator may mirror everything (today's two dev relays do exactly that) as a
durability bonus, but the required redundancy is met without them, so they are
never load-bearing.

**5. Projection to 1B/10B (`projection.ts`) — from measured constants.**
Constants measured from real objects (block 569 B canonical, packet 2,993 B,
directory record 328 B), assumptions: chain length 200, follows 200, 2
posts/day, K=4, k=8, 2 TB archive nodes, 50M-record directory servers, 5,000-peer
relays, 5% concurrent:

| | 1B users | 10B users |
|---|---|---|
| Light client | 0.8 MB stored, 0.23 MB/day | **identical** (N-independent) |
| Archive total | 0.11 PB | 1.14 PB |
| Archive fleet (2 TB nodes) | 228 · share 0.44% | 2,276 · share 0.04% |
| Directory fleet | 160 · 16.4 GB each | 1,600 · share 0.06% |
| Relay fleet | 20,000 | 200,000 |
| Committee residual | 5.7 blk/s/shard | 56.5 blk/s/shard |

The decentralization law all of this encodes: **a node's cost is set by its
declared capacity, never by network size; demand growth is met by fleet growth,
so every node's share of any global dataset → 0.** The one honest O(N/shards)
residual is committee validation traffic — at 10B and 4,096 shards still only
~57 blocks/s per shard (one modest machine), but the projection asserts the
ceiling so growth past it forces the shard-count parameter up rather than
silently overloading validators.

---

## What is already sound

- Optimistic + conflict-only DAG voting model ([vote.ts](src/core/vote.ts))
- Independent per-account chains + IDB `byAccount`/version indexes + incremental sync
- Snapshot bootstrap pipeline ([core/snapshot.ts](src/core/snapshot.ts))
- Content-addressed chunked media store + HTTP-over-WebRTC CDN ([smoke-store.ts](src/network/smoke-store.ts))
- Face+PIN combined-key recovery, attempt-state, post-quantum keys ([face-store.ts](src/core/face-store.ts), [account.ts](src/core/account.ts))
- Generalizable signed-credential quorum ([dag-block.ts](src/core/dag-block.ts), [dag-ledger.ts:477-494](src/core/dag-ledger.ts#L477))
- Storage-reward economics + spot-check/receipt repair ([storage-manager.ts](src/network/storage-manager.ts))

## Scale-invariant gaps G1 + G2 — both CLOSED (and G3, found + closed later)

> **Status (2026-08-10): BOTH gaps are fully implemented, deployed and
> manually re-tested green** (TESTPLAN T1–T7 on the two-relay dev network,
> including the NFT round trip through the proof path).
> Payments **and NFTs** now claim via proof packets — no counterparty chain is
> held at all. Automated live probe: `scripts/g1-resolve-smoke.mts` (55 checks
> — run it after every relay deploy).

**G3 — the global `keyblobs` topic (found and closed 2026-08-15, with the v3
custody rework).** Same shape as G1 and missed by the G1 sweep because it hid
behind a security rationale ("gossiped for peer-independent recovery"): every
client subscribed to every account's encrypted-key blob — O(total users) per
node, re-broadcast on every create/recovery/PIN-change/face-change — and, once
the v2 crypto flaw made blobs PIN-strength, it doubled as a passive harvesting
surface for the most sensitive object in the system. Closed exactly like G1:
the topic is gone in both directions (`libp2p-network.ts`, `relay/server.ts`);
owners `POST /keyblob` to the relays they know, recovery `GET`s it on demand,
per-IP limited. Peer-held blob redundancy was not lost — it never really
existed (browsers evict IDB; the relay archive was already the tested recovery
path in T5). The recurring lesson, third time now: **"everyone should hold
this so nobody depends on anyone" always decays into "everyone holds
everything" — redundancy must be a bounded assignment (k named holders), never
a broadcast.** Phase 3's leased replication is the general mechanism; when it
lands, key blobs should become ordinary leased content with a replication
target instead of a relay-only special case.

**G1 — The global `accounts` topic is `O(N)`. CLOSED** (shipped 2026-08-09,
manually verified 2026-08-10). What shipped:
- **Clients no longer subscribe** to the global `accounts` topic
  ([`libp2p-network.ts`](../src/network/libp2p-network.ts) `start()`), and
  `publishLocalData` no longer echoes foreign records (which also kills the
  stale-anchor reversion risk outright). Owners still publish their OWN records
  on the topic (create/update/20 s tick) — O(own), invariant-clean.
- **Relays are the directory tier**: they archive engine-verified records from
  the topic (`.relay-accounts.json`) and serve them via **GET `/resolve`**
  (`?username=` or `?pub=`, plain CORS, no preflight). Forged records are
  dropped at the relay (signature check) and again at the client.
- **On-demand resolution**: `node.resolveAccount(identifier)` → local ledger →
  relay `/resolve` → signature-verify (`network/account-resolver.ts`, records
  self-sign `account:{pub}:{username}:{createdAt}:{faceMapHash}` with the
  engine key) → register + cache. Wired into the send flow, NFT transfer, token
  transfer, explorer search, the API surface (`api.send`, `api.resolveAccount`)
  and the recovery integrity check (which on a wiped device previously skipped
  silently). Create-path records are now engine-signed from the start
  (previously app-JWK-signed until the first 20 s tick re-signed them).
- Per-client directory cost is now O(contacts resolved), measured shape in
  `sim/directory.ts` (328 B record, flat per client). *At scale* the relay
  `/resolve` call is replaced by DHT `findProviders` — the call site
  (`account-resolver.ts`) is the seam; the record format doesn't change.
- **Explorer search follows the same rule.** A node's view is interest-scoped,
  so a searched TX is routinely not held locally and search returned "no
  results". `GET /block?hash=` serves it from the archive; the client verifies
  content hash + signature and renders it display-only (never applied to the
  ledger, which has no chain context for it).
- **Follow-up fix (same day): offline-transfer discovery.** The offline-claim
  path had been free-riding on the removed firehose — a recovered device
  learned every account that existed, and the startup refresh then pulled
  every chain, which is how sends made while the recipient was offline (or
  wiped) were found *by accident*. Interest-scoped replacement: relays answer
  **`GET /pending-sends?pub=`** from the engine-block archive (rows carry
  denormalized `type`+`recipient`); the client asks on startup, on recovery,
  and on a 60 s backstop, then pulls each unknown sender's chain through the
  existing verified delta path. O(own inbound); the relay's answer is a hint,
  never trusted state.

**G2 — Counterparty verification replicates whole chains. CLOSED** (payments
shipped 2026-08-09, NFTs 2026-08-10, both manually verified). What shipped:
- **Proof packets replace chain pulls for payments.** On an inbox signal or a
  `/pending-sends` hint, the recipient fetches **`GET /head-proof`** from a
  relay archive — `{open, head, send}` blocks + two RFC-6962 audit paths —
  verifies everything against the sender's own signatures
  (`engine/core/counterparty-proof.ts`, promoted from the sim harness:
  verified-human genesis, signed head, send inclusion), registers **exactly
  one block** (the send) via `EngineLedger.registerVerifiedSend`, and claims
  through the unchanged receive path. ~3.4 KB flat vs the O(chain) pull —
  the measured `sim/counterparty.ts` curve, now live. Falls back to the old
  chain pull if no relay can serve a packet.
- **The startup foreign-chain refresh burst is gone** — offline sends are
  found by `/pending-sends` (O(own inbound)), so per-node cost no longer
  grows with how many accounts ever paid this node (the merchant case).
- **Fraud safety moved with it, not weakened:** recipients no longer hold
  sender chains, so the ARCHIVE tier now notices same-height forks (height
  index in `relay/server.ts`) and gossips both blocks on the shard's conflict
  topic; every client freezes the equivocator through the existing
  self-verifying evidence path (`fraud.ts`), and the recipient subscribes to
  the sender's shard for the challenge window. Adversarial tests cover
  tampered amounts, mis-addressed claims, foreign-chain sends, truncated
  proofs, double-claims and frozen senders
  (`src/ledger/counterparty-claim.test.ts`).
- **Claim safety interlock (`ownChainIsCurrent`).** Every claim path — the
  pending-inbound check, the unclaimed sweep, the challenge-window claim, and
  the proof path — first confirms our local head is at least as fresh as the
  archive's view of *our own* chain (`headIndex` from `/pending-sends`). A
  receive built on a stale head forks the claimant's own chain, which is
  indistinguishable from a deliberate double-spend: on 2026-08-09 a
  wiped-device recovery claimed at +1.5 s, before its own chain had synced,
  and the new fork detector (correctly) froze it network-wide. When behind, the
  node resyncs and lets the 20 s/60 s backstops claim once current. If no relay
  answers at all it stays permissive — there is no archive view to be behind of,
  and blocking claims forever would deadlock an isolated dev network.
- **NFTs claim from proofs too** (2026-08-10). A transfer packet proves the
  *send* but cannot say what the token **is**: `contentRef` + metadata live in
  the `nft-mint` block on the **minter's** chain — a different account once the
  token has moved — and without it a claimed NFT renders as nothing. So an NFT
  claim verifies **two** independent proofs: the transfer packet, plus a
  **mint proof** (`GET /token?id=`) checked against the minter's own chain
  (`verifyMintProof`). The mint is fetched *before* the transfer is registered,
  so a token the node cannot describe never enters the unclaimed set. Both
  proofs share one `verifyChainInclusion` core, so neither shape can skip the
  head/inclusion check. No sender chain and no minter chain is held.
- **Two follow-ups the first live NFT round trip exposed** (both fixed the same
  day, both consequences of no longer holding counterparty chains):
  *(a)* ownership could not stay last-write-wins — replay is
  accountId-then-index, so on an A→B→A round trip B's older receive replayed
  after A's newer one and took the token back, permanently. Ownership is now
  derived from per-token **custody** (per account: the index of the latest
  block in its OWN chain touching the token, and whether that left it
  holding), which is order-independent because per-account chains are totally
  ordered. *(b)* proof-registered foreign blocks were memory-only, so a reload
  lost both the mint (token renders as nothing) and the sender's `nft-send`
  (the sender looks like the holder again). They are persisted and re-seated
  by `restoreVerifiedBlock`. Also: `nft-send` now signals the recipient's
  inbox like a payment — without it an NFT had no direct wake-up and appeared
  only on the 60 s poll or the next startup.

**Consequence to keep in mind (correct, not a bug):** node views are
*partial by design*. Before G2 a recipient kept the sender's whole chain; now it
keeps only its own chain plus the few foreign blocks a claim actually needed
(the proven send, and an NFT's mint record) — everything else was verification
input and is dropped with the proof. So each node holds a different, much
smaller slice, and the explorer is labelled "Transactions on this node" for
exactly that reason; a searched block outside the slice is fetched from an
archive (`GET /block`) and shown as such. A sender still cannot see whether the
recipient claimed a send without following the recipient's shard; a "claimed ✓"
indicator needs an inbox ack.

## Hard problems / honest open risks

- **10B pure-P2P is unsolved;** the tiered-hybrid topology is what makes it
  tractable — accept the (open-membership, redundant) super-node/relay tiers.
- **Identity is now consensus-critical (mitigated by defense-in-depth).** The capped
  age-weighted model removes the capital dimension, so consensus security reduces to
  honest human-majority — making the proof-of-personhood + global-dedup layer the most
  security-critical component. This is **addressed, not just accepted**, by the
  three-layer defense-in-depth in Subsystem 2 (humans×time resource strengthening; a
  second capital/multi-attestation moat; containment + reversibility + checkpoints +
  honest-minority fork). Residual: the personhood/dedup layer still warrants the most
  adversarial testing of any component, and Layer 3's weak-subjectivity checkpoints
  reintroduce a small, bounded dose of social trust.
- **Biometric uniqueness at 10B** hits statistical false-match limits even with
  ZK dedup — pluggable attestations hedge this; don't rely on face alone.
- **Inflation tuning & activity-age gaming.** The reward-inflation rate is a live
  security-budget knob; and "activity-based age" must be defined so participation
  can't be cheaply simulated by idle/scripted accounts (else age farming returns).
- **Identity-commitment registry** is itself global state — keep it tiny
  (nullifiers only) and shardable, or anchor it externally if it grows.
- **Governance is unbuilt, and must not be assumed away.** Principle 3 commits
  to changes being ratified by a majority of node operators. Neither half
  exists: (a) the **cross-node code-sync / upgrade path**, which is itself a
  place a required party could enter unnoticed, since whoever publishes the
  upgrade is trusted by everyone who applies it; and (b) the **operator vote** —
  who counts as an operator, how a vote is weighted without recreating
  one-machine-one-vote Sybil exposure, and how a node refuses an upgrade it did
  not ratify.
- **Moderation is undecided, and is a protocol question as much as a policy
  one.** Principle 1 is about access to the technology, so it does not by itself
  settle what the network does about abusive *content*. Nothing here has been
  chosen, and choosing badly is irreversible in a system with no required party
  to appeal to.
- **Super-node incentives & shard security** (takeover/eclipse) are the make-or-break
  operational risks; the bonded-stake + slashing + beacon-randomized-committee design
  addresses the economics, but the residual risks now move to: **slashing/fraud-proof
  completeness** (a missed equivocation case = free attack), **randomness-beacon
  liveness/bias** (a stalled or grindable beacon breaks committee assignment), and
  **bonding participation** (too few bonded validators per shard ⇒ small, bribable
  committees). Budget real design + adversarial-testing time for all three.
