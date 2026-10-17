# Super-node / relay operations

> **Current topology (2026-09-23): three bare-IP relays on cloudify.ro, all
> DELETED to stop billing — identities backed up.** Their last IPs
> (80.97.27.224, 80.97.27.112, 81.181.166.215) went with them: a rebuilt box gets
> a new IP, so every IP below is illustrative. peerIds and the procedure live in
> [CLOUD.md → Building or rebuilding a relay](CLOUD.md#building-or-rebuilding-a-relay).
> Until they are rebuilt, the only relay that exists is the one `npm run dev`
> spawns locally (run `LOCAL_ONLY=1` so it alone satisfies the attester quorum).
>
> **Two deployment shapes, one process.** The dev boxes run with no domain, no
> nginx and no TLS: provisioning is [`scripts/setup-relay-box.sh`](../scripts/setup-relay-box.sh),
> ports are exposed directly, browsers dial `/ip4/<ip>/tcp/9090/ws` and call
> `http://<ip>:9092`, relays federate over `/ip4/<ip>/tcp/9091`. That works only
> from `http://localhost` pages (mixed content blocks it from https; the tunnel
> goes through the dev relay proxy — CLAUDE.md → *Remove before production*).
> The nginx/TLS/domain sections below are the **production** shape, which no
> box currently runs. Test matrix: [TESTPLAN.md](TESTPLAN.md).
>
> *History, condensed:* the first deployments were `neuronweb.org` (super-node
> #1) and `akashicrecords.dev` (#2), both behind nginx. Both are **dead** — never
> account for them. What they taught is kept below where it still applies: the
> nginx route list, federation needing reciprocal `PEER_RELAYS`, and that a
> fresh relay does not learn history by itself.

The same process (`relay/server.ts`) plays three roles. From Phase 1 it is also an
**archival super-node**.

| Role | What it does |
|------|--------------|
| **Relay** | libp2p circuit-relay v2 + GossipSub routing so browsers behind NAT reach each other. Mirrors every `neuronchain/<ver>/*` topic peers use, so it forwards the dynamic per-shard + inbox topics. |
| **Attester** | Signs engine personhood attestations over `deriveCommitment(nullifier, accountId)` (face-verify HTTP endpoints). One-human-one-account via nullifier dedup. |
| **Archival super-node** | Persists every engine block it sees (`ARCHIVE`), and serves account-chain **delta requests** from that archive — the durable shard holder that makes recovery-after-wipe work. |

> **No relay is canonical.** Every relay is an opt-in archive; the three dev
> boxes happen to be full mirrors, which is a durability bonus, never
> load-bearing. As the network grows, add more (sharded, K-redundant — see
> *Scaling* below).

---

## Ports

| Port | Purpose | Dev boxes (bare IP) | Production shape |
|------|---------|---------------------|------------------|
| `9090/tcp` (`PORT`) | libp2p **WebSocket** listener — what browsers dial | public | behind nginx (`wss …/relay-ws` → `:9090`) |
| `9091/tcp` (`PORT+1`) | libp2p **plain TCP** listener — relay-to-relay federation; every `PEER_RELAYS` multiaddr on the dev boxes is `/ip4/<ip>/tcp/9091/p2p/<peerId>` | public (the other relays must reach it) | open to peer relays only, or federate over the nginx `wss` path instead |
| `9092/tcp` (`PORT+2`) | HTTP API (below) + the `/smoke-hub` WS | public | behind nginx |
| `3478/udp+tcp` | **TURN** (coturn, a separate daemon — not this process) | public | public |
| `49160–49200/udp` | TURN relay ports | public | public |

Security group `neuron-relay` opens all of the above (CLOUD.md). TURN is
optional: without `.relay-turn-secret` the relay offers none and clients fall
back to STUN. In the production shape keep 9090/9092 **localhost-only** and let
only nginx (443) face the public.

---

## HTTP API (port 9092)

Everything a client needs that gossip cannot give it on demand. **All of it is
untrusted**: every response is self-certifying (account-signed records,
account-signed blocks, Merkle inclusion proofs) and re-verified client-side, so
a relay can *serve* or *withhold*, never forge. That is what lets the archive
tier answer queries without becoming an authority.

| Route | Answers | Verified by the client with |
|---|---|---|
| `GET /relay-info` | `ready` (p2p layer dialable yet), peerId, multiaddrs, `wsPort`, `signingPub`, `faceVerifyUrl` (empty today — see *nginx*), `operators`, `generation` | — (bootstrap/discovery; the reset epoch is cross-checked against the other relays, see *Resets*) |
| `GET /resolve?username=\|pub=&network=` | one account record (**G1** directory tier) | record self-signs `account:{pub}:{username}:{createdAt}:{faceMapHash}` with the account's engine key |
| `GET /pending-sends?pub=&network=` | `{ headIndex, sends[] }` — transfers addressed to `pub`, plus the archive's head index for `pub`'s own chain | a hint only: each send is then pulled/proven; `headIndex` gates claiming (see below) |
| `GET /head-proof?pub=&send=&network=` | counterparty proof packet (**G2**): sender's open + head + send blocks with two RFC-6962 audit paths | `verifyPacket` — verified-human genesis, signed head, send inclusion |
| `GET /token?id=&network=` | an NFT's mint proof (**G2**): the MINTER's open + head + `nft-mint` blocks with audit paths | `verifyMintProof` — token id match, mint inclusion on a verified-human chain |
| `GET /block?hash=&network=` | one archived block, for explorer search | content hash + account signature; display-only, never applied to the ledger |
| `GET /providers?network=&limit=` | storage providers this archive knows: each one's latest `storage-register`, hex-encoded, plus recent `storage-deregister` TOMBSTONES so a departure actually reaches every node (omitting the provider is not enough — clients take the union across relays, so one relay still serving the stale register would resurrect it). Bounded (default 20, cap 50); departures do not consume a slot and stop being served after 2 x MAX_OFFLINE. Only these two types are decoded — `storage-settle` blocks carry reader receipts and can run to tens of KB, so matching the whole `storage-` prefix would turn a cheap question into an amplifier. There is no heartbeat any more (deleted 2026-09-22): addresses and bytes held travel in the provider's signed off-chain **presence beacon** (`content/presence.ts`), which the client merges over this durable half | each block verified client-side (`foldProviderBlocks`) — the relay serves the PROVIDER's own signatures, so it can choose what to show but cannot invent, inflate or forge. Ask several relays for the union |
| `GET /files?network=[&cid=][&owner=][&withdrawn=1][&limit=]` | file records this archive holds, plus `total` (**this archive's** count, never a network total). Bounded (default 50, cap 200). Closed the last `O(N)` in storage: clients used to ingest a global `files` topic and persist a record for every file on the network | each record verified client-side (`foldFileRecords`), which REBUILDS the signed payload from the record's own fields — so a relay cannot invent a file, inflate a size, or attribute one to the wrong account. Withdrawals are served as tombstones (`removed: true`), because absence cannot tell a holder a file was withdrawn. `withdrawn=1` returns ONLY those — how a provider learns to drop content the owner deleted while it was not listening, bounded by the retention window rather than by how much it holds |
| `POST /face-verify/challenge` \| `/verify` | personhood attestation (attester role) | attestation signature + quorum on the open block |
| `POST /keyblob` \| `GET /keyblob?username=\|pub=&network=` | targeted key-blob store/fetch (replaced the global `keyblobs` gossip topic 2026-08-15 — an O(N) broadcast and harvesting surface) | blob opens only with face+PIN+share (v3); `linkedAnchor` re-checked against the on-chain record at recovery. Per-IP limited |
| `POST /recovery-share` | store this relay's **Shamir 2-of-n share** of the account's v3 secret, bound to the owner's `nid` | signed `recovery-share:{accountId}:{network}:{x}:{share}:{ts}` by the account's engine key (the x-coordinate is inside the signature so it cannot be stripped/renumbered); newest signed `ts` wins |
| `POST /recovery-share/challenge` | draw this relay's ordered action sequence (3 distinct of 5) for one release attempt | single-use session; a stolen performance matches a fresh draw ~1-in-60, under the release backoff |
| `POST /recovery-share/release` | **the recovery gate**: release this relay's share after verifying the trajectory proof + `nid` match | `verifyTrajectory` (ordered actions, ratio floor, human pacing, one-person descriptors — pure module, vitest-pinned) then every descriptor matched to the account's `nid`; per-account exponential backoff (3 free, then 30s·4ⁿ up to 24h) + per-IP cap; response ECDH-wrapped to the client's ephemeral key |
| `GET /recovery-share/status?accountId=&network=` | `{has, x, ts}` — whether this relay holds a share and from which split. **No secret material** | client-side only: feeds `planShareRefresh`, which decides whether custody redundancy has degraded |
| `GET /turn-credentials` | time-limited TURN credentials, coturn REST scheme: `username = <unix-expiry>:neuron`, `credential = base64(HMAC-SHA1(secret, username))`, 1 h ttl, `urls` for udp + tcp on `TURN_PORT` at `PUBLIC_HOST` (default: the Host header the client used). **404** when this relay has no `.relay-turn-secret` | — the secret never leaves the box (a long-term credential baked into the bundle would hand the relay's bandwidth to anyone with devtools). Unauthenticated on purpose: coturn's `total-quota` caps allocations and the credential expires within the hour; gate it on an account signature if that stops being enough |
| `POST /log-reload` | dev telemetry sink, appended to `reload.log` | — |

**Two relays must release before an account recovers.** The secret is Shamir
2-of-n across the attesters, so this box's `.relay-recovery-shares.json` is
information-theoretically independent of it: reading the file yields nothing,
and a single rogue relay cannot reconstruct. Any 2 of n suffice, so one relay
being down does not block recovery.

**Share sets self-heal (`GET /recovery-share/status` + client refresh).** `n`
used to be fixed at account creation, so an account created while only two
attesters were reachable stayed **2-of-2 forever** — one custodian loss from
unrecoverable — and a relay returning later never received a share. The client
now re-splits across every reachable attester whenever it legitimately holds
the secret: after creation, after a successful recovery, and once per session
for any local account with the secret cached. The relays' newest-signed-`ts`-wins
rule makes that a rotation, not a new mechanism.

The refresh is **expand-only** and counts only current-generation holders
(`planShareRefresh`, unit-tested): re-splitting across *fewer* relays than
currently hold shares would overwrite good custodians with a smaller set, so a
transient outage during a refresh must never be able to reduce durability. A
relay still holding an older split is not a usable custodian (shares from
different splits do not combine) and is counted as missing. `status` returns
only `{has, x, ts}` — never share bytes.

**Write order is the safety property** (`refreshShareRedundancy` /
`orderRefreshTargets`, `src/network/recovery-share.ts`). Writing a new-split
share to a relay invalidates the old share it held, so a "write to everyone at
once" that partly fails can strand one new share and leave the old holders one
short — that broke a live dev account on 2026-08-15. The refresh therefore runs
in two phases under one invariant: **at every moment either the old generation
or the new one has ≥2 holders.** (1) Non-holders first (including stale-split
holders, which have nothing usable to lose); if **none** accepts, abort without
touching the holders. (2) Then convert the holders one at a time — a failed
conversion leaves that relay's old share intact — and convert all of them, so
the next session sees one consistent generation. Unreachable relays are left out
of the count rather than counted as non-holders. A relay can only custody for a
human it has attested (it binds `accountId → nid` at store time), so one that
was down at creation refuses with 409 and cannot be healed onto by a session
sweep, which has no live descriptor; creation and recovery, which do, can.

**`/recovery-share/release` is the exception to "a relay can serve or withhold,
never forge".** The share is not client-verifiable content — it is a secret the
relay custodies, and the face match that gates it runs ON the relay (against its
own face DB, read-only). That makes this the one endpoint where the relay is an
*authority*, which is deliberate: the whole point is rate limiting that an
attacker cannot reset, and only a party the attacker must talk to can provide
that. The blast radius of a rogue relay stays bounded — share + blob still
needs the PIN (600k-iteration PBKDF2 per guess), i.e. exactly the pre-v3 bar.

Two subtleties worth knowing before changing any of this:

- **`headIndex` is a safety interlock, not a convenience.** A client whose own
  chain trails the archive must finish syncing before it claims anything: a
  receive built on a stale head forks the claimant's *own* chain, which is
  cryptographically indistinguishable from a deliberate double-spend and gets
  the account frozen network-wide. (That is exactly what a wiped-device
  recovery did on 2026-08-09 — claimed at +1.5 s, forked itself, and every
  reload minted another sibling.)
- **`/head-proof` refuses a gappy or forked archive** (it requires the
  contiguous chain `0..head`, since the accumulator commits every leaf). The
  client then falls back to the delta chain-pull, where a conflict surfaces as
  evidence instead of a bad proof.

---

## Runtime files (in `.relay-data/` under the repo root)

All relay runtime state lives in the gitignored **`.relay-data/`** directory
(override with `RELAY_DATA_DIR`; per-file `*_FILE` env overrides still win).
**Never commit these; back them up** (losing the peer-id or attester key changes
the node's identity and breaks the baked bootstrap address).

| File | Contents | If lost |
|------|----------|---------|
| `.relay-peer-id.json` | libp2p identity → this box's peerId (see the table in CLOUD.md) | baked bootstrap addrs (`vite.config.ts`, `relay/vite-plugin.ts`, the E2E harness, the smoke probes) stop resolving for clients. Backed up in `.relay-backups/<box>/` |
| `.relay-attester-key.json` | attester signing key | existing attestations no longer verify against this attester |
| `.relay-signing-key.json` | relay signing key | re-announce needed |
| `.relay-face-db.json` | enrolled face descriptors + per-face account counts | face Sybil limit resets |
| `.relay-engine-blocks.json` | archived engine blocks (the archive) | re-fills from gossip, but recovery durability is degraded until it does |
| `.relay-keyblobs.json` | archived encrypted key-blobs (for peer-independent recovery; arrive via `POST /keyblob`) | recovery impossible until the owner's next blob update re-stores it (no gossip re-fill any more) — the other relays' copies are the redundancy |
| `.relay-recovery-shares.json` | **v3 recovery shares** — this relay's Shamir 2-of-n share of each account's third key factor, nid-bound, with server-side backoff state. Written `0600`; **never** logged or served except via the face-gated release. One share alone reveals nothing about the secret | affected accounts can never complete a fresh-device recovery again once fewer than 2 relays hold a share (devices with the secret cached still work). Check the OTHER relays' copies before wiping this file |
| `.relay-usernames.json` | username→accountId registry (uniqueness; first-attested wins) | username uniqueness resets — duplicates could be attested |
| `.relay-accounts.json` | account-record archive (G1 directory tier): engine-verified records served via `/resolve` | re-fills from owners' 20 s publish ticks; until then clients can't resolve usernames this relay alone knew |
| `.relay-files.json` | file-record archive: uploader-signed records served via `/files`. Verified on ingest (WebCrypto ECDSA over a payload rebuilt from the record's fields), so a forged record cannot evict a real one. Capped at 200k records, oldest dropped **with a log line** | re-fills from owners' periodic re-announcements; until then the Storage tab's file count reads low on this relay |
| `.relay-operators.json` | the first 3 accountIds attested — the only accounts allowed to wipe this relay | anyone could re-claim an operator slot. Cleared by an operator reset (the next 3 accounts re-elect — see *Resets*) |
| `.relay-generation.json` | the reset epoch (a bare number), served in `/relay-info` | reads as 0: this relay then follows any peer reporting higher within 60 s, but clients that already hold a higher generation will not be told to wipe by it |
| `.relay-turn-secret` | coturn shared secret (hex), created by hand during TURN setup (CLOUD.md → TURN). `0600`, never committed | `/turn-credentials` 404s and clients fall back to STUN-only; regenerate and put the same value in `/etc/turnserver.conf` |
| `reload.log` | dev telemetry appended by `POST /log-reload` | nothing — diagnostic only. Remotely appendable but bounded: each line is cut to 1 KiB, and the file is rotated to `reload.log.1` once it passes 1 MiB (one old file kept), so it tops out near 2 MiB |

---

## Environment variables

| Var | Default | Notes |
|-----|---------|-------|
| `PORT` | `9090` | WS listener; plain TCP (federation) is `PORT+1`, HTTP is `PORT+2` |
| `PEER_RELAYS` | empty | comma-separated multiaddrs of the *other* relays, each ending `/p2p/<peerId>`. Dev boxes: `/ip4/<ip>/tcp/9091/p2p/<peerId>`, one per other box. Drives federation **and** the 60 s generation follower **and** backfill — an unset value fails silently (see ⚠ below) |
| `ARCHIVE` | on | `ARCHIVE=0` → pure relay, no engine-block archival |
| `DEBUG_ARCHIVE` | off | `1` → per-block / per-request `[Archive]` and `[Backfill]` lines |
| `RELAY_DATA_DIR` | `.relay-data` | base directory for every file below |
| `PEER_ID_FILE` / `SIGNING_KEY_FILE` / `ATTESTER_KEY_FILE` | `.relay-peer-id.json` / `.relay-signing-key.json` / `.relay-attester-key.json` | identity — the three files kept in `.relay-backups/` |
| `FACE_DB_FILE` | `.relay-face-db.json` | |
| `ENGINE_BLOCKS_FILE` | `.relay-engine-blocks.json` | the archive |
| `KEYBLOBS_FILE` | `.relay-keyblobs.json` | |
| `RECOVERY_SHARES_FILE` | `.relay-recovery-shares.json` | secret — see *Runtime files* |
| `ACCOUNTS_FILE` | `.relay-accounts.json` | G1 directory |
| `USERNAMES_FILE` | `.relay-usernames.json` | |
| `FILES_FILE` | `.relay-files.json` | file-record archive |
| `OPERATORS_FILE` | `.relay-operators.json` | |
| `GENERATION_FILE` | `.relay-generation.json` | reset epoch |
| `RELOAD_LOG_FILE` | `reload.log` | `/log-reload` sink |
| `TURN_SECRET_FILE` | `.relay-turn-secret` | absent → no TURN, `/turn-credentials` 404s |
| `TURN_PORT` | `3478` | advertised in `/turn-credentials`; must match coturn's `listening-port` |
| `PUBLIC_HOST` | empty (= the request's Host header) | address advertised for TURN; set it if the relay sits behind a proxy under a different name |
| `TRUSTED_PROXIES` | empty | comma-separated IPs of reverse proxies whose `X-Forwarded-For` is honoured. Loopback is always trusted; from any other peer the header is ignored and the socket address counts (see *nginx* → per-IP limits) |
| `FACE_MAX_TESTNET` | `3` | accounts per face on testnet (mainnet is fixed at 1); `2` makes the limit testable in 3 enrolments |
| `RELAY_MAX_MEMORY` | `1G` | read by `relay/ecosystem.config.cjs` → pm2 `max_memory_restart` (leak backstop, not a throughput cap). `setup-relay-box.sh` defaults it to `1500M` on the 2 GB boxes when `~/.relay-env` sets none |

All `*_FILE` paths default to `$RELAY_DATA_DIR/<name>`; an explicit `*_FILE`
override wins.

> ⚠ **Starting the relay without `PEER_RELAYS` silently DE-FEDERATES it.**
> `ecosystem.config.cjs` has no `env` block on purpose — it inherits
> `PEER_RELAYS` from the shell that runs `pm2 start` / `pm2 restart --update-env`
> — and a non-interactive `ssh host "pm2 …"` has no login shell, so it reads
> neither `~/.profile` nor anything it sources. The relay then comes up
> perfectly healthy: `/relay-info` answers 200, the archive loads, clients
> connect. It simply never talks to the other relays again, so nothing
> federates, the generation follower and backfill go quiet, and every
> cross-relay behaviour fails for a reason nothing logs. Done accidentally on
> 2026-09-21 while clearing a debug flag; found because the backfill probe
> stopped healing.
>
> **Where the value lives: `~/.relay-env`.** `setup-relay-box.sh` creates it,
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
> Check it took: `pm2 jlist` → the app's `pm2_env.PEER_RELAYS` must be set.
> `pm2 save` persists the process list so a reboot restores it.

`LOCAL_ONLY` is a **dev-only** flag (it gates the Vite dev plugin + client build); the
standalone `npm run relay` ignores it. **Do not set it on the server.**

---

## Setup, restore and updates

The relay is **`relay/server.ts`, run via `tsx`** (`npm run relay`) under pm2 as
`neuron-relay`, and needs `src/engine/` + `node_modules` — it is the repo, not a
standalone file. (The pre-engine deployments ran a self-contained
`relay-server.js`, often as root; that shape is gone.)

- **A new or restored box:** [CLOUD.md → Building or rebuilding a relay](CLOUD.md#building-or-rebuilding-a-relay)
  owns the procedure — create, provision with `setup-relay-box.sh`, drop the
  identity files in **before** first start, federate, verify in order.
- **Updates:** `git pull && npm ci && pm2 restart neuron-relay` per box
  (`npm ci`, not `npm install`: a lockfile rewritten on the box silently aborts
  the next `git pull` — bit us 2026-08-09; re-running `setup-relay-box.sh` does
  the same thing idempotently). Then check `pm2 jlist` restart counts **after**
  60 s — `relay/` is covered by no typecheck and no test, and an undefined
  variable in a 60 s timer once crash-looped two boxes 47 times unnoticed — and
  run `npx tsx scripts/g1-resolve-smoke.mts` (expect ALL CHECKS PASSED).
- `pm2 logs neuron-relay` on boot should show `Loaded N engine block(s)` and
  `HTTP/face-verify server listening on port 9092`.

> **Security:** run as a normal user (not root; the dev boxes use `ubuntu`).
> Ports 9090–9092 are >1024 so no root is needed; in the production shape nginx
> (root) owns 443.

---

## nginx (TLS termination + reverse proxy) — production shape

No current box runs this (the dev boxes are bare-IP); it is what the dead
domain deployments ran, kept current with the route list. **This is also the
real fix for the dev relay proxy**: TLS in front of the relays plus a real
`faceVerifyUrl` in `/relay-info` lets an HTTPS page reach them directly.
Every HTTP route in the API table must be proxied — a missing `location` is a
silent 404 that clients read as "this relay does not have it":

```nginx
server {
  listen 443 ssl;
  server_name relay.example.org;
  # ... ssl_certificate / ssl_certificate_key ...

  # libp2p WebSocket relay  (matches /tcp/443/wss/http-path/relay-ws in the bootstrap addr)
  location /relay-ws {
    proxy_pass http://127.0.0.1:9090/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 86400s;   # don't kill idle libp2p streams
  }

  # smoke content-CDN hub (WebSocket)
  location /smoke-hub {
    proxy_pass http://127.0.0.1:9092;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 86400s;
  }

  # attester + relay info + the archive query API (see "HTTP API" above)
  location /face-verify   { proxy_pass http://127.0.0.1:9092; }
  location /relay-info    { proxy_pass http://127.0.0.1:9092; }
  location /resolve       { proxy_pass http://127.0.0.1:9092; }
  location /pending-sends { proxy_pass http://127.0.0.1:9092; }
  location /head-proof    { proxy_pass http://127.0.0.1:9092; }
  location /token         { proxy_pass http://127.0.0.1:9092; }
  location /block         { proxy_pass http://127.0.0.1:9092; }
  location /providers     { proxy_pass http://127.0.0.1:9092; }
  location /files         { proxy_pass http://127.0.0.1:9092; }
  location /keyblob       { proxy_pass http://127.0.0.1:9092; }
  location /recovery-share { proxy_pass http://127.0.0.1:9092; }   # + /challenge /release /status
  location /turn-credentials { proxy_pass http://127.0.0.1:9092; }
  location /log-reload    { proxy_pass http://127.0.0.1:9092; }   # dev telemetry; omit in production

  # the web app (static dist) — if served from here
  location / { root /srv/neuron-web/dist; try_files $uri /index.html; }
}
```

**Per-IP limits need the real client address.** `getClientIp` honours the first
`X-Forwarded-For` entry **only** when the socket peer is loopback or listed in
`TRUSTED_PROXIES`; from anyone else the header is ignored and the socket
address counts. `isLocalIp` exempts loopback, the private ranges and `unknown`
from the per-IP attestation cap. (Fixed 2026-09-23: before that the header was
read from ANY client, so `X-Forwarded-For: 127.0.0.1` — or a fresh value per
request — made every per-IP cap advisory.) What that leaves for an operator:

- Behind nginx *without* `proxy_set_header X-Forwarded-For $remote_addr;`,
  every request arrives from `127.0.0.1` and is exempt — the proxy silently
  switches the per-IP limits off. Set that header (overwrite, don't append).
- A proxy on **another host** must be listed in `TRUSTED_PROXIES`, or every
  request is keyed on the proxy's address — all clients share one bucket.
  The per-account recovery backoff is unaffected — it is keyed on the account.

If the same host serves the **web app**, build it **without** `LOCAL_ONLY` so
the bootstrap addrs stay baked: `npm run build` (output in `dist/`), and check
the remove-before-production list in CLAUDE.md first.

---

## Monitoring

`pm2 logs neuron-relay` — useful lines:
- `[Archive] Loaded N engine block(s)` — on boot.
- `[Archive] Stored <type> acct=… idx=… shard=…` — a block was archived.
- `[Archive] Delta req acct=… shard=… have=… → served N/total` — a peer pulled a chain.
- `[Attester] personhood attestation acct=… face=k/MAX` — an account was attested.
- `[Backfill] healed …` / `asked peers for …` — a miss was repaired from a peer.
- `[Archive] WIPED by … → generation N` — an operator reset, or the follower
  catching up with a peer.

The per-block `[Archive] Stored …` lines, empty `Delta req … served 0/…` lines
and the `[Backfill] not asking …` decisions are gated behind `DEBUG_ARCHIVE=1`.
Startup, reset, `healed`, `[Backfill] asked peers …` and any `Delta req` that
served at least one block always print.

---

## Backups

**Identity is the only thing that must survive.** The peer-id, signing-key and
attester-key files are the ones you cannot regenerate without a find-and-replace
across every file that bakes the addresses; in development mode everything else
is disposable. The local repo keeps exactly those three per box in
`.relay-backups/<box>/` (gitignored) — that is what the 2026-09-23 deletion
preserved, and what CLOUD.md's restore procedure drops back in.

Once a network holds data worth keeping, also cron a copy of the whole data
directory off-box:
```bash
tar czf relay-backup-$(date +%F).tgz .relay-data/
```
`.relay-recovery-shares.json` and `.relay-turn-secret` inside it are secrets —
store the tarball like a key.

---

## Data integrity & permissions

The relay is a **cache, not the source of truth** — engine blocks are
account-signed + accumulator-committed, key-blobs open only with face+PIN+share
(v3), and any loss re-derives from clients + gossip + the other super-nodes. So
tampering with a store file is mostly *detectable denial*, not theft. The one
exception is `.relay-recovery-shares.json`: it is custody, not cache — a secret
per account, replicated only on the attester relays, and reading it is the
"rogue relay" case in the threat model (still PIN-gated, but treat the file
like the identity keys). On top of that, the relay
hardens its own persistence (Tier 1):

- **Atomic writes.** Every store file is written via temp → `fsync` → `.bak`
  snapshot → atomic `rename`, so a crash/power-loss mid-write can't truncate or
  corrupt it, and a reader never sees a half-written file. The `.tmp`/`.bak`
  sidecars are gitignored.
- **Verify-on-load.** The engine-block archive re-decodes + hash/signature-checks
  every entry on boot; tampered/corrupt blocks are dropped (and counted in the
  `Loaded N engine block(s) (dropped X invalid)` log line), never served.
- **Key files are written `0o600`** (owner-only). Files created *before* this
  landed must be tightened once, by hand:
  ```bash
  chmod 600 .relay-attester-key.json .relay-signing-key.json .relay-peer-id.json
  ```
  The attester key is consensus-critical (it signs personhood) — guard it, and let
  the **2-attester quorum** (`REQUIRED_ATTESTERS` = 2 in production builds) be
  the structural defense so one stolen key isn't enough.

**Recommended (optional, not required):** run the relay as a **dedicated non-root
user**. It contains the blast radius if the process is ever remotely exploited
(an RCE gets that user's files, not root on the box). It is *not* necessary on a
dedicated single-purpose box (there's little else to contain, and it doesn't
protect the attester key either way), and it does **not** require regenerating the
node — just `adduser`, `chown` the existing relay folder (identity preserved), and
re-register pm2 under that user. Do it if you ever co-locate other services or want
defense-in-depth.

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
(add more relays), not by uncapping a single box.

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
never throttles requests/connections. `setup-relay-box.sh` already starts the
relay through it with `RELAY_MAX_MEMORY=1500M` (2 GB boxes) unless
`~/.relay-env` sets a value, which wins — re-running the script keeps it. To change the
value, put it in `~/.relay-env` next to `PEER_RELAYS` and restart with the file
sourced — never `pm2 delete` + `pm2 start` from a shell that lacks it (the ⚠
under *Environment variables*):
```bash
echo 'export RELAY_MAX_MEMORY=1500M' >> ~/.relay-env   # ≈70–80% of box RAM
cd ~/neuron-web && set -a && . ~/.relay-env && set +a
pm2 delete neuron-relay && pm2 start relay/ecosystem.config.cjs && pm2 save
pm2 jlist    # confirm pm2_env.PEER_RELAYS survived
```
The real fix for memory-at-scale is the on-disk LSM store (Tier 3 / *Scaling*), not
a tighter cap.

**3. Raise the file-descriptor limit** (this *helps* scaling — libp2p opens many
fds; the default 1024 is exhausted as connections grow):
```bash
# add to /etc/security/limits.conf (or the relay user's systemd unit):
#   <user>  soft  nofile  65535
#   <user>  hard  nofile  65535
ulimit -n        # verify in the relay's shell after re-login
```

**4. Per-IP request limiting at nginx (optional, scaling-safe).** Caps a single
abusive IP, not total throughput. Keep the rates generous:
```nginx
# http{} block:
limit_req_zone  $binary_remote_addr zone=relay:10m rate=20r/s;
limit_conn_zone $binary_remote_addr zone=relayconn:10m;
# inside the 443 server{}:
limit_req  zone=relay  burst=40 nodelay;
limit_conn relayconn 50;
```
Tune up if legitimate clients ever hit it. Do **not** add a global (non-per-IP)
cap — that *would* limit network growth.

**5. Health + disk monitoring.** A simple external check on `/relay-info`
(uptime) plus a disk-space alert catches the two most common silent failures.
`certbot renew --dry-run` once to confirm TLS auto-renewal is armed.

**Knobs to raise as you grow (not now):** `maxReservations` (1024 browser
circuits/relay) and the per-circuit data limit — raise these, or better, add more
relays, when a single box approaches saturation.

---

## Resets & operators

A network reset is honored **only** when **signed by an operator** — the first
`OPERATOR_COUNT` (3) accounts this relay ever attests, recorded in
`.relay-operators.json` and served (with the current `generation`) in `/relay-info`.
An operator reset wipes **everything, everywhere**: the relay's stores (engine
blocks — which includes every `storage-*` block — key-blobs, recovery shares,
usernames, account records and the file-record archive) **and** every connected
client's local data (clients verify the operator signature before wiping;
late/offline clients converge via the `generation` in `/relay-info` on next
start/refresh).

**Client-side, "everything" means all four layers** (unified 2026-08-16 — the
three reset paths used to disagree, and only the device that pressed the button
did the whole job):

| Layer | Cleared | Holds |
|---|---|---|
| IndexedDB | `applyReset` | engine blocks (incl. `storage-register`/`-deregister`/`-settle`), accounts, tracked CIDs, the own-file index, key-blobs |
| Engine ledger | `EngineLedger.reset()` | the provider registry (own and discovered), and the **durable** first-registration time that seeds the joining grace — it survives a `storage-deregister` by design (so re-registering cannot refresh the grace), but not a network reset |
| Content store | `SmokeStore.clearAllContent()` | the actual cached bytes: smoke FS `/blocks`, `/cached`, `/cached-meta`, `/chunk-index`, `/cache-groups`, plus OPFS chunks |
| localStorage | `wipeLocalDeviceState()` | wallet keys, the content library, enrolled face maps |

The content-store row is the one that used to be skipped on every device but the
operator's. Nothing else will ever clear those bytes: `reclaimLapsedLeases`
walks the local **provider record**, which the reset has just destroyed, and
since the rejoin reversal (2026-09-21) it keeps lapsed bytes as spare
redundancy anyway — so without this row they sit there consuming declared
capacity and inflating reported `storedBytes` forever.
Face **slot counts** are zeroed too — they count accounts, and the wipe just
destroyed every account — while each face's descriptor + `nid` are **kept**, so
one human still maps to one nullifier across a reset (otherwise
one-human-one-account would reset with the chain, making reset a Sybil tool).
Any **non-operator** "Reset Testnet" is **ignored** by the relay and by all other
clients — it only clears that one user's own device (which then re-syncs). This
stops a stray browser from nuking the shared network while letting a founder
reset it.

### Convergence — a reset must reach every relay and every browser

Two independent split-brains bit on 2026-08-09; both are now closed, and both
are worth understanding before touching this code:

- **Clients aggregate across relays, not just the same-origin one.**
  `fetchNetworkStatus()` takes the **max `generation`** and the **union of
  `operators`** over the same-origin relay *and* the baked cloud relays. Reading
  only the same-origin relay meant (a) a reset applied on the cloud boxes left
  every browser on the old epoch — still holding, and resolving from, records of
  accounts the reset had destroyed, which misrouted a payment to a dead account;
  and (b) when that relay's operator list re-elected, the client-side gate
  decided "not an operator" and silently downgraded a network reset to a
  device-only wipe, which is why face limits appeared to survive resets. The
  union is only a **UX gate** — every relay still verifies the reset signature
  against **its own** operator list.
- **Relays follow their peers.** Each relay polls `PEER_RELAYS`' `/relay-info`
  every 60 s; a peer reporting a **higher** generation is proof of a reset this
  relay missed (it was restarting, had no operators yet, or joined later), so it
  performs the same full wipe. Content is client-verified, so following a peer's
  epoch *number* trusts it with cache lifetime only, never with content.

Net effect: a reset landing on any one relay propagates to all of them within
~60 s, and browsers converge on their next start or 2-minute poll.

- **Establishing operators:** the first 3 accounts created after the relay starts
  (with an empty operators file) become the operators. Back up `.relay-operators.json`.
- **Authorized reset:** an operator clicks Reset Testnet from a browser whose
  *first* local account is that operator account; the client signs the reset and
  the relay wipes (`[Archive] WIPED by operator …`). The operators list is
  **cleared too**, so the next 3 accounts attested after the wipe become the new
  operators. (It used to be kept — but a wipe destroys every account chain *and*
  every key-blob, so the old operator accounts are unrecoverable by anyone;
  keeping them made the first reset a one-way door with no live account able to
  authorize the next one.)
- **A non-operator reset clears only that browser** — the relays and other
  clients ignore it, and the device keeps the network's current generation so it
  simply re-syncs. (Before 2026-08-09 it also bumped its own generation, which
  silently made the device deaf to all inbound gossip; see `clearAll`.)
- **Bootstrap / manual wipe** (no operators yet, or you want to force one). Bump
  the generation and zero the face counts as well, or clients will not converge
  and the face limit will bar accounts that no longer exist:
  ```bash
  pm2 stop neuron-relay
  cd .relay-data
  rm -f .relay-engine-blocks.json .relay-keyblobs.json .relay-usernames.json \
        .relay-accounts.json .relay-files.json .relay-operators.json \
        .relay-recovery-shares.json                         # operators re-elect
  # ^ shares go with the accounts they unlock: a wipe destroys the chains, so
  #   keeping orphaned third factors around would only be attack surface.
  node -e 'const f=require("fs");
    f.writeFileSync(".relay-generation.json", String(<NEW_GEN>));
    const db=JSON.parse(f.readFileSync(".relay-face-db.json","utf8"));
    for (const e of db) e.count = 0;            // keep descriptor + nid
    f.writeFileSync(".relay-face-db.json", JSON.stringify(db));'
  cd .. && pm2 start neuron-relay
  ```
  Do it on **one** relay and the generation follower carries it to the others
  within 60 s; do it on the local dev relay too if you run one, since browsers
  take the max epoch across all of them.

---

## Scaling (how this stays fast + safe at 10B accounts)

The principle: **shard so nothing is whole, index by accountId so nothing is scanned,
verify so nothing is trusted.**

- **Shard the archive across many super-nodes.** No node is *required* to hold all
  4096 shards (opt-in full mirrors stay welcome as a durability bonus — the three
  cloud dev relays were exactly that). At 10B accounts one shard ≈ 2.44M accounts, so whole-shard
  assignment puts an O(N/4096) floor under every holder; the measured target shape
  (`src/engine/sim/archival.ts`) assigns **per-account** via rendezvous (HRW) instead —
  K holders per account out of an open fleet, each node bounded by its declared
  capacity, largest node's share of the archive → 0 as the fleet grows.
- **Storage engine:** the JSON archive here is fine for the first node / testing. At
  scale, swap `.relay-engine-blocks.json` for a **per-shard LSM store (RocksDB/LevelDB)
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
Every relay so far has been a **full replica** (the three cloud boxes included),
so these two only pay off once storage is actually **partitioned across many
holders** — they are deferred to the Bucket B networking refactor:
- **DHT discovery (Slice 4b):** `kadDHT` server-mode + `contentRouting.provide/findProviders`
  to map `shard → holders` in O(log N). With full-replica relays, `findProviders` just
  returns the relays already in the baked bootstrap list — no new information yet.
- **Per-shard snapshot bootstrap (Slice 4c):** `createShardSnapshot`/`applyShardSnapshot`
  over the content CDN. Needs an `EngineLedger → AccountStore` head-proof bridge
  (accumulator inclusion proofs) — itself B-shaped. A browser only holds own+followed
  (tiny), so account-scoped **delta pull** already bootstraps it instantly. Relay
  backfill no longer waits on this — see *Archive backfill* below.

---

## Running several super-nodes: federation, backfill, validation

The dev network ran **three** relays (`neuron-relay-1..3`, CLOUD.md), each an
archive super-node + attester. All three are baked into the client
(`vite.config.ts` `__BOOTSTRAP_ADDRS__`; relay-3 since 2026-09-26) and into the
local dev relay's federation default (`relay/vite-plugin.ts` `PEER_RELAYS`), so
a browser dials and asks all three to attest. The boxes are deleted, and a
rebuild gets new IPs — CLOUD.md → *Building or rebuilding a relay* lists every
file that bakes them. Several relays give **redundant
reachability** and **redundant durability**; to make them a true federation:

**1. Reciprocal `PEER_RELAYS`.** Each relay lists **every other** relay, so
their GossipSub meshes merge (otherwise browsers on relay A can't see relay B's
traffic) and the 60 s generation follower and backfill have someone to ask. On
the bare-IP boxes, over plain TCP on `PORT+1`:

```bash
# ~/.relay-env on neuron-relay-1 (one line; relay-2 and relay-3 name the other two likewise)
export PEER_RELAYS=/ip4/80.97.27.112/tcp/9091/p2p/12D3KooWBmGKkfC9C9fGLhdCn7uSVGMcfD2urSpnULbWe7vuVymU,/ip4/81.181.166.215/tcp/9091/p2p/12D3KooWSibFRXUPy3nGmisaBsPhz21enj572wcR5bguLs8ceRzh
```

then `set -a && . ~/.relay-env && set +a && pm2 restart neuron-relay --update-env && pm2 save`
(see the ⚠ under *Environment variables* for why the file and the explicit
source both matter). Behind nginx the multiaddr is the `wss` path instead —
`/dns4/<host>/tcp/443/wss/http-path/relay-ws/p2p/<id>` — which the relay can
dial because `server.ts` patches the WebSockets `dialFilter` to accept
`http-path`.

**2. Archive backfill — automatic, demand-driven on a MISS (landed 2026-09-21).**
A relay that was down (or new) when something was gossiped never hears it
again. It now heals on use: when a query misses, it asks its peers for exactly
that thing, through `BackfillLimiter` (`src/engine/net/archive-backfill.ts`,
pure and vitest-pinned — per-key cooldown with backoff, an in-flight cap, a
per-minute ceiling, abandonment after repeated empty answers, and a TTL so the
limiter's own map cannot grow without bound). What it heals:

| Miss on | Asks peers for |
|---|---|
| `/head-proof` (chain absent, gappy or behind) | the account's chain, via `engine-delta-req` over gossip |
| `/resolve` | the account record |
| `/files?cid=` (not an unfiltered browse) | that file record |
| `/pending-sends` returning nothing | who holds inbound for `pub`, then each named sender's chain |

It is **never a sync-on-rejoin**: that would be `O(archive)` on the answering
side, the fan-in violation (ARCHITECTURE.md → Fan-IN). A miss is the cheapest
evidence that this archive is behind, and it was going to happen anyway; the
limiter stops a stranger's typo from becoming federation-wide gossip. Healed
items log `[Backfill] healed …` unconditionally; refusals are `DEBUG_ARCHIVE`
lines. The live probe is `npx tsx scripts/backfill-smoke.mts`.

**Not backfilled, by design or not yet:** key-blobs (re-stored on the owner's
next blob update), recovery shares (the client re-splits across every reachable
attester once per session — *Share sets self-heal*, above), and the username
registry (a relay that missed a claim can attest a duplicate name until it
learns of it). A generation bump is carried by the follower, not by backfill,
and clears the limiter.

**3. Browser validation.** Confirms cross-relay sync end-to-end — TESTPLAN T2/T3
are the full rows:
- **Browser A**: create account *alice*, note balance.
- **Browser B**, different profile/incognito: create *bob*.
- A sends UNIT → bob. **Expect:** bob's balance updates in Browser B (cross-relay
  delivery), and on reload both persist. Recover bob on a third wiped browser →
  balance restored with any one relay stopped (redundant durability).
- *Committee finality* shows `final` only with a real per-shard validator population; a
  1–2 account testnet stays optimistic `confirmed` (the fraud-proof challenge window is
  the backstop) — that's expected, not a bug.

### Multi-attester personhood — built

The engine enforces a **k-of-N distinct-attester** quorum on account open
(`checkQuorum`; `src/ledger/multi-attester.test.ts`). The client collects an
attestation from every attester it can reach and the open block must carry at
least `REQUIRED_ATTESTERS`: **2 in production builds, 1 under `LOCAL_ONLY`**
(`vite.config.ts`, overridable with `REQUIRED_ATTESTERS=<n>`). So the
single-attester SPOF of Phase 1 is closed; federation of attesters (an open,
growing set rather than a baked list) is the long-term fix
(ARCHITECTURE.md → §10 *Identity and key custody*).

⚠ **OPEN: every relay so far shared one failure domain.** The three cloud boxes
sat in one cloudify availability zone (`nova`, relay-1↔relay-2 ~1.1 ms). Nothing
in the code gates on domains, so nothing under test was affected — but the
attester quorum and the Shamir 2-of-n recovery split are only as independent as
their operators and datacentres, and three co-located custodians are one
seizure. ARCHITECTURE.md → §10.5 *OPEN security finding: the 2-of-n custody split is
one domain deep*; `custodyIsSplit` / `domainsToCompromise` in `src/core/shamir.ts`.
