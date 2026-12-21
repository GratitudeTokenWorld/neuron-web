# Cloud infrastructure — cloudify.ro (Acvile) via OpenStack

Runbook for provisioning super-nodes / relays on the cloudify.ro platform, which
exposes a standard **OpenStack** API (Keystone v3 + Nova + Neutron + Cinder + Glance).

**State (2026-12-19): two relay boxes are live** — `neuron-relay-1` and
`neuron-relay-2` ([Relay boxes](#relay-boxes)), rebuilt from zero at Lucian's
instruction; the three before them were deleted on 2026-10-17 when work paused.
To rebuild, follow the [Rebuild checklist](#rebuild-checklist).
**Confirm with Lucian before creating, resizing or deleting any cloud resource**
(read-only `list`/`show` are fine).

## Access

| | |
|---|---|
| Auth URL | `https://identity.eu-east-1.acvile.cloud/v3` |
| Region | `eu-east-1` |
| Auth type | `v3applicationcredential` (application credential, not user/password) |
| Credentials file | `lucian.openrc` — repo root, **gitignored**, never commit |
| Project ID | `cd80da3ceccb474390e75dd5029155db` |
| CLI | `python-openstackclient` in `.openstack-venv/` (gitignored) — installed **unpinned** (latest at setup time; 10.2.1 when last set up), into a venv made with `py -3.13`, so the Python launcher and a 3.13 interpreter must be installed |

The credential file holds a live `OS_APPLICATION_CREDENTIAL_SECRET`. Treat it like
a private key: never paste it into a commit, an issue, a log, or a chat. If it
leaks, revoke it in the cloudify.ro console and reissue.

### Setup (one-time)

```powershell
powershell -File scripts/os-setup.ps1     # creates .openstack-venv + installs the CLI
```

### Running commands

Two wrappers with the same contract — read `lucian.openrc`, run the venv's
`openstack` with your arguments. **Use the one that matches your shell; the
wrong one fails SILENTLY.** PowerShell has no handler for a `.sh` file, so
`./scripts/os.sh …` from PowerShell runs nothing and prints nothing, and
`bash scripts/os.sh …` resolves to WSL's bash, which has no distro here.
**If an openstack command prints no table, it did not run.**

```powershell
# PowerShell (the primary shell in this repo)
.\scripts\os.ps1 flavor list
.\scripts\os.ps1 server list
```

```sh
# Git Bash
./scripts/os.sh flavor list
./scripts/os.sh server list
```

Verify access at any time with `token issue`. The commands below are written
for PowerShell (`os.ps1`, backtick line continuations); in Git Bash substitute
`./scripts/os.sh` and `\`.

## Platform notes

| Operation | Via API |
|---|---|
| Auth, list/show everything, quota | ✅ |
| Networks, subnets, routers, sec-groups, volumes | ✅ (these persist) |
| Keypairs (API-created) | ❌ one was silently deleted after ~40 min — create keys in the panel |
| Keypairs (panel-created) | ✅ sync into Nova and persist (`neuron-ops`) |
| `server create` | ✅ (ACTIVE in under a minute) |

**If `server create` misbehaves, probe the platform before debugging our
usage.** A platform-wide compute outage (2026-08-08, one day) looked like:
builds stuck at `scheduling`/`spawning`, `BUILD → ERROR`, fault hidden, no host
assigned — from cloudify's own panel too. Boot one probe; if it shows that
pattern, stop and wait. (cloudify's own docs use a stale example flavor and
image; ours are below.)

Standing rules: **Ubuntu 26 images only** (`base-ubuntu-26.04`
`e321df69-7b8f-4d0b-9375-88a10eb42527`). SSH key: panel-registered `neuron-ops`
(local private key `~/.ssh/neuron-ops`).

**Public IPs are free and per box — no floating IPs** (Lucian, 2026-10-17).
Every new box gets a new, unique public IPv4 and IPv6 address at no charge. So
a box is disposable *including its address*: a replacement comes back on a
**new IP**, and the baked
addresses are updated (*Baked addresses* below). That edit is the normal cost of
a rebuild, not an exceptional one. The `public` network is `shared` +
`router:external` with its own public subnets (`80.97.27.0/24`,
`81.181.166.0/24`, `217.156.93.0/24`, `185.104.181/183.0/24`, IPv6), so a box
boots straight onto it and its interface carries the public address. If
`server create --network public` errors, create the same spec in the panel.

## Relay boxes

> **⚠ REMOVED 2026-12-21 at Lucian's instruction — no relay is running.** Both
> servers are deleted; the table and notes below describe them as they were,
> kept as the record to rebuild from. What follows from it until a rebuild:
> the baked addresses and attester keys name dead boxes, so the served app
> link is gone, T1/T5 (real camera) cannot run, both probes fail, and
> `npm run dev` can only create accounts with `LOCAL_ONLY` (+ `TEST_FACE`).
> The local E2E stack is unaffected.
>
> **State at removal** (everything needed to recreate; no secret was copied —
> the boxes' keys, TURN secrets and face databases went with them, as
> *nothing is backed up* requires):
>
> | | |
> |---|---|
> | Servers | `neuron-relay-1`, `neuron-relay-2`; flavor `b2i.2c-2g` (2 vCPU, 2 GB RAM, 40 GB disk); image `base-ubuntu-26.04` (`e321df69-7b8f-4d0b-9375-88a10eb42527`); network `public` (one IPv4 + one IPv6 each); AZ `nova`; key `neuron-ops`; security group `neuron-relay`; no volume, no floating IP; created 2026-12-19 |
> | Kept in the project | security group `neuron-relay` (ingress tcp 22, 80, 443, 3478, 9090, 9091, 9092; udp 3478, 49160–49200; all egress) and key pair `neuron-ops` — both free, both needed by the rebuild |
> | Software (installed by `scripts/setup-relay-box.sh`) | Ubuntu 26.04 LTS; Node 26.15.1, npm 11.21.3; pm2 7.1.4 (+ `pm2-logrotate`, systemd startup enabled); Caddy 2.11.9; coturn 4.6.1; no swap, no crontab |
> | Code and network | `da6caea` on both; **generation 8** (wiped 2026-12-20 22:35 UTC, no account created since); the served app in `/var/www/neuron-app` was a build of the same commit |
> | `~/.relay-env` | two variables only: `PEER_RELAYS` (the other box, `/ip4/<ip>/tcp/9091/p2p/<peerId>`) and `TLS_HOST` (`<a-b-c-d>.nip.io`) |
> | `/etc/caddy/Caddyfile` | exactly what the setup script writes (compared before deletion, comments aside) |
> | Resource use | 4.2 GB disk, ~0.8 GB RAM each |
> | Repo on the boxes | clean (`git status` empty) — nothing existed only there |
>
> **To recreate:** *Rebuild checklist* below, unchanged — two boxes of the same
> flavor and image on `public`, bundle + setup script, federate, then because
> the new boxes have new IPs, peerIds and attester keys: update the baked
> addresses (`vite.config.ts`) and the baked attester keys
> (`engine/core/trusted-attesters.ts`), start a fresh network (the boxes start
> empty; pick a generation above 8 so any old browser data is dropped), upload
> the built app (*App* below), verify with both probes.
>
> **Changed since removal, never run on a relay (2026-12-21, `31efa52`,
> `971742f`, `ed1ecfd`, `b7c4fe4`):** consensus rules (S33 is now a credit
> rule, the stale-source rule, the S42 claim-evidence gate) and the referee's
> `claim` (committed only for a receive signed by the send's recipient) — so
> the first deploy is a fresh network by construction, and every old browser
> profile must be dropped by the generation bump above. Relay-side this is
> code only: the archive file format is unchanged (the `sourceHash` index is
> rebuilt at load). Untested against live boxes: `/outcome` as the claim
> evidence a client waits for (unit-tested against fakes only), the
> cross-relay recall race. After the probes, run `e2e/transfer` with a short
> `RECALL_AFTER_MS` on a LOCAL_ONLY stack before trusting D21 on the boxes.
>
> Left in the account, not this session's and not touched: an unattached
> network port named `probe-port` (185.104.183.102, DOWN) — ask Lucian before
> deleting it.

Two boxes, live since 2026-12-19 — built from zero at Lucian's instruction
(exactly two, the cheapest flavour). Nothing is backed up: a rebuild gets fresh
identities and new IPs. The three earlier boxes were deleted on 2026-10-17;
their addresses are in HISTORY.md → §1.6.

| Box | IPv4 | IPv6 | TLS hostname | peerId |
|---|---|---|---|---|
| `neuron-relay-1` | 185.104.183.95 | 2a06:1fc0:0:1::6bd | `185-104-183-95.nip.io` | `12D3KooWNpWJcz8dcT2kjkXhVXPKvT4brN1bmmKn7LJqXhW5SysU` |
| `neuron-relay-2` | 185.104.183.196 | 2a06:1fc0:0:1::669 | `185-104-183-196.nip.io` | `12D3KooWGCGJL25LkEb2dZ9B9Vgca6ZU24VKg8a3MEY2s5DpRWTP` |

**TLS (since 2026-12-19).** Each box runs Caddy on 443 for its hostname:
`https://<host>/…` → the HTTP API (9092, including the `/smoke-hub`
WebSocket) and `wss://<host>/relay-ws` → libp2p WebSocket (9090). Clients bake
`/dns4/<host>/tcp/443/wss/http-path/relay-ws/p2p/<peerId>` and derive the API
base `https://<host>` from it; `PEER_RELAYS` federation stays on
`/ip4/<ip>/tcp/9091`. Port 80 serves only the ACME challenge and a redirect.
- The hostname is the box's IPv4 with dashes under **nip.io** — a public
  wildcard DNS service, no account, nothing to register. Not sslip.io: the dev
  machine's ISP resolver answers every `*.sslip.io` name (even `sslip.io`) with
  `81.196.9.130` (measured 2026-12-19; 1.1.1.1 and 8.8.8.8 answer correctly).
  Either service is a third party the address depends on — a testnet
  expedient; a real domain removes it.
- Certificates: Let's Encrypt (90 days), obtained and **renewed by Caddy
  itself** (it renews ~30 days before expiry, over port 80 or 443; ZeroSSL is
  its fallback issuer) — no cron, no certbot. Check:
  `echo | openssl s_client -connect <host>:443 -servername <host> 2>/dev/null | openssl x509 -noout -dates`;
  logs: `journalctl -u caddy`.
- Plain `9090` and `9092` stay open. 9092 is still load-bearing: relays (and
  the `npm run dev` relay) reach each other's API at `http://<ip>:9092`,
  derived from their tcp `PEER_RELAYS` (backfill, the generation follower).
  SUPERNODE.md → *TLS termination* lists what closing each needs.

Verified 2026-12-19: `/relay-info` `ready:true` with these peerIds, valid
certificates on both hostnames, a libp2p dial over wss to each, STUN/TURN
answering from outside, both probes passing over https (TESTPLAN.md → *Result
log*).

**App (since 2026-12-20, testnet convenience).** Each box also serves the
built client at `https://<host>/` from `/var/www/neuron-app` (Caddy serves a
path only if it names a file there; everything else still goes to the API), so
a phone or laptop can test from a link, with no dev server and no tunnel. It is
a plain `npm run build` (none of the dev shortcuts; check `dist/` as CLAUDE.md
says), and either box can be used — each origin keeps its own browser storage.
Update it after a client change:

```sh
npm run build    # then, from the scratchpad: tar --force-local -czf app.tgz -C dist .
scp -i ~/.ssh/neuron-ops app.tgz ubuntu@<IP>:/tmp/app.tgz
ssh -i ~/.ssh/neuron-ops ubuntu@<IP> 'sudo rm -rf /var/www/neuron-app.new && sudo mkdir -p /var/www/neuron-app.new && sudo tar -xzf /tmp/app.tgz -C /var/www/neuron-app.new && sudo chmod -R a+rX /var/www/neuron-app.new && sudo rm -rf /var/www/neuron-app && sudo mv /var/www/neuron-app.new /var/www/neuron-app'
```

Any static host would do the same job: the client needs nothing from the box
it is served from (it reaches both relays through the baked addresses).

Deployed 2026-12-20 22:35 UTC: `da6caea` (D21 recall + UBI pot, sub-accounts,
binary manifests) to both boxes and both served apps, with a manual wipe on
BOTH boxes to **generation 8** (SUPERNODE.md → *Resets*; face descriptors and
nids kept, counts and bindings zeroed; nothing kept aside). After 60 s: online,
0 unstable restarts; `g1-resolve-smoke` 86 checks and `backfill-smoke` passed.

To run without them — a standalone stack, or while a box is down:
`$env:LOCAL_ONLY='1'; $env:TEST_FACE='1'; npm run dev` and
`$env:E2E_RELAYS='http://localhost:9092'`.

### Rebuild checklist

From zero, ≈ 30 min, most of it waiting. Written for the current two boxes; for
N, extend the name and IP lists and give each box's `PEER_RELAYS` every other
box. Lucian authorised cheapest-box rebuilds; still confirm before creating.
Run from the repo root in Git Bash unless marked PowerShell. Substitute the
IPs/peerIds you get.

1. **Create** (PowerShell) — boots straight onto `public`, no floating IP:
   ```powershell
   foreach ($n in 'neuron-relay-1','neuron-relay-2') {
     .\scripts\os.ps1 server create $n --flavor b2i.2c-2g --image e321df69-7b8f-4d0b-9375-88a10eb42527 `
       --network public --security-group neuron-relay --key-name neuron-ops --wait -f value -c name -c addresses }
   ```
2. **SSH host keys.** cloudify recycles IPs, so an old `known_hosts` entry may
   mismatch. Check the new key against the box's own console before trusting it:
   `.\scripts\os.ps1 console log show <box>` → the `SSH HOST KEY FINGERPRINTS`
   block; then `ssh-keygen -R <IP>` and connect with
   `-o StrictHostKeyChecking=accept-new`. A box may refuse SSH for a minute while
   it boots.
3. **Ship the code and provision** (Git Bash). The setup script clones GitHub
   `origin` when `~/neuron-web` does not exist; when local `main` is ahead of
   GitHub, ship a bundle and clone that first (`-b main` matters — a bundle has
   no HEAD). The script installs Node 26, pm2 + logrotate, coturn (STUN/TURN
   on 3478; `SETUP_TURN=0` skips it) and Caddy (TLS on 443 for
   `<a-b-c-d>.nip.io`, written to `~/.relay-env` as `TLS_HOST`; `SETUP_TLS=0`
   skips it), raises the fd limit, runs `npm ci` and starts the relay; it waits
   up to 30 min for first-boot `unattended-upgrades` to release the dpkg lock.
   The security group already opens 80 and 443; Caddy gets the certificate on
   its own within a minute:
   ```sh
   git bundle create /tmp/neuron.bundle main
   for ip in <IP1> <IP2>; do
     scp -i ~/.ssh/neuron-ops /tmp/neuron.bundle scripts/setup-relay-box.sh ubuntu@$ip:/tmp/
     ssh -i ~/.ssh/neuron-ops ubuntu@$ip "git clone -q -b main /tmp/neuron.bundle ~/neuron-web && sudo bash /tmp/setup-relay-box.sh" &
   done; wait
   for h in <a-b-c-d>.nip.io <e-f-g-h>.nip.io; do curl -s https://$h/relay-info | grep -o '"bootstrapAddr":"[^"]*"'; done
   ```
4. **Federate** — each box names every other box, comma-separated; with two,
   each names the other. Replace only the `PEER_RELAYS` line — the file also
   holds `TLS_HOST`, so never `>` it:
   ```sh
   # relay-1: PEER_RELAYS=/ip4/<IP2>/tcp/9091/p2p/<peerId2>   relay-2: PEER_RELAYS=/ip4/<IP1>/tcp/9091/p2p/<peerId1>
   ssh -i ~/.ssh/neuron-ops ubuntu@<IP> "sed -i '/^export PEER_RELAYS=/d' ~/.relay-env && echo 'export PEER_RELAYS=…' >> ~/.relay-env && cd ~/neuron-web && set -a && . ~/.relay-env && set +a && pm2 restart neuron-relay --update-env && pm2 save"
   ssh -i ~/.ssh/neuron-ops ubuntu@<IP> "pm2 jlist" | grep -o '"PEER_RELAYS":"[^"]*"'    # must be non-empty
   ```
5. **Update the baked addresses** in every file listed under *Baked addresses*
   below (old IP → new IP — in both the dotted and the dashed hostname form —
   and old peerId → new peerId; each box's `/relay-info` `bootstrapAddr` is
   the exact string to bake; an old IP may be reused
   by a DIFFERENT box, so replace through placeholders, never in sequence), plus
   the *Relay boxes* table here. `git grep` the old IPs/peerIds afterwards — it
   must find nothing outside `docs/HISTORY.md`. Run the touched unit tests
   (`src/network/dev-relay-proxy.test.ts`, `src/network/account-resolver.test.ts`,
   `src/network/smoke-store.test.ts`, `src/engine/sim/presence-scope.test.ts`)
   and commit.
6. **Reboot if patched.** After first-boot upgrades finish
   (`pgrep -f '^/usr/bin/python3 /usr/bin/unattended-upgrade$'` returns
   nothing), any box with `/var/run/reboot-required` gets
   `sudo systemctl reboot`, one at a time; pm2 and coturn come back on their own.
7. **Verify, in order:**
   - `curl https://<host>/relay-info` (no `-k`) → `"ready":true` on every box,
     each with the peerId you baked — this also proves the certificate;
   - `pm2 jlist` restart counts after 60 s (only your own restarts);
   - STUN/TURN from outside: a STUN Binding Request to `<IP>:3478` answers
     Binding Success; an unauthenticated TURN Allocate answers 401 realm `neuron`;
     `/turn-credentials` → 200;
   - `npx tsx scripts/g1-resolve-smoke.mts` → ALL CHECKS PASSED: 22 checks per
     relay + 17 network-wide (61 with two relays). Since D14 its probe identity is
     signed on each box over ssh (`scripts/probe-identity.mts`), so it needs the
     ops key (`PROBE_SSH_KEY`, default `~/.ssh/neuron-ops`), and it checks
     `/judge/status` reports a judge and `/judge/dev-synthetic` is 404. Its cross-relay checks are
     the federation test — not `[Relay] Connected to peer relay: …` in
     `pm2 logs`: only the side that dials logs it, and the 60 s redial skips
     peers already connected (`relay/p2p.ts` → `dialPeerRelays`), so one box of
     a pair may never log it. `npx tsx scripts/backfill-smoke.mts` → ALL CHECKS
     PASSED;
   - `generation` agrees across every box's `/relay-info` (0 on a fresh chain is
     correct).

What they run: `b2i.2c-2g`, `base-ubuntu-26.04`, **Node 26**, pm2-managed, an
archive super-node + attester each ([SUPERNODE.md](SUPERNODE.md), bare-IP
shape), coturn, security group `neuron-relay`, key `neuron-ops`, no floating IP,
no volume, reciprocally federated — each box's `PEER_RELAYS` names the other as
`/ip4/<ip>/tcp/9091/p2p/<peerId>`, kept in **`~/.relay-env`**. Provisioned from
a git bundle of local `main` at `18c4803`; updated in place to `cae5dbe`, `583dc88` (D1), `d72b5df` (D0, with a testnet wipe to generation 2), then `a6771a4` (TLS, by re-running the setup script) on 2026-12-19 (relay-2 rebooted for its OS updates); on 2026-12-20 to `bab0f69`, then `cf9dd11` (T1 presence + framing fix; both probes green, restart counts steady after 60 s), then `22e227c` (S40 presence gate + the `[Presence]` count line; no wipe; both probes green, restart counts steady after 60 s), `be87feb` (D11), then `03e3c89` at 13:24 UTC (D14 recovery step — each custodian releases only on its own judgement; no wipe: the stored share shape is unchanged; g1 probe 73/73, backfill green, restart counts steady after 60 s), then `a3977b1` at 14:30 UTC (D19 checkpoints — **testnet wipe to generation 7**, relay-1 by hand, relay-2 by the follower; g1 probe 77/77, backfill green, restart counts steady after 60 s), `d50ba19` and `81a25e8` (no wipe), then `901e852` at 20:33 UTC (sign-up retry reuses its key; no wipe; both probes green, restart counts steady after 60 s) — relay and served app together each time. Caddy 2.11 fronts each box (above). SSH:
`ssh -i ~/.ssh/neuron-ops ubuntu@<IP>`. npm on the boxes and locally enforces
`min-release-age=30` days (repo `.npmrc`); the `react-native-webrtc` peer tree
is stubbed out via package.json `overrides` (it is never executed).

**Both are baked into the client** (`vite.config.ts`
`__BOOTSTRAP_ADDRS__`) and into the dev relay's default `PEER_RELAYS`
(`relay/vite-plugin.ts`), the E2E harness and the two probes; *Baked addresses*
below lists every file.

⚠ **Two boxes leave no slack.** A build needs `REQUIRED_ATTESTERS` = 2
attestations (`vite.config.ts` → `requiredAttesters` floors a build at 2), and
creation aborts unless the recovery share reaches 2 custodians; the share is a
Shamir split at k=2 (`SHAMIR_K`) across the attesters. A production build bakes
only these two boxes, so it needs **both** up to open an account, and both to
release for a fresh-device recovery (two custodians, k=2): one box down blocks
both. With three, one could be down. The dev stack hides this — `npm run dev`
adds the local relay as a third attester and custodian (3 attestations, a
2-of-3 split).

⚠ **Both share one failure domain.** cloudify exposes a single availability
zone (`nova`). That is fine for everything being tested — different IPs is all
the software looks at, and nothing gates on domains. It matters for **mainnet
key custody**: the Shamir recovery share is 2-of-n at k=2, so an adversary
reaching any two shares reconstructs it, and two co-located custodians are one
seizure. See ARCHITECTURE.md → §10.5 *OPEN security finding: the 2-of-n
custody split is one domain deep*, and `custodyIsSplit` / `domainsToCompromise`
in `src/core/shamir.ts`.

## Account state (2026-12-19)

- **2 neuron servers** (`neuron-relay-1`, `neuron-relay-2`) **+ 1 unrelated**,
  **0 floating IPs, 0 volumes.** The unrelated server, `p2e-c5a-1`, is not part
  of this project — never touch it. Keypair: `neuron-ops` (panel-made, kept).
- Networks: **`public`** (`0a92fd7a-…`, `router:external` + `shared`; boxes boot
  on it directly) and **`neuron-net`** (`10.10.0.0/24`) + **`neuron-router`**,
  left over from an earlier floating-IP layout and unused.
- Security groups: `default`, and **`neuron-relay`** — ingress TCP 22, 80,
  443, 9090, 9091, 9092 (SSH, ACME + redirect, TLS for the API and libp2p wss,
  libp2p WS, libp2p TCP federation, HTTP API) plus the STUN/TURN rules TCP+UDP
  3478 and UDP 49160–49200, all IPv4 `0.0.0.0/0` (no IPv6 ingress; the nip.io
  names resolve to IPv4 only). 80 and 443 were added on 2026-12-19. It persists
  independently of the servers.
- Availability zone: `nova` (the only one). Volume types: `gp-nvme`, `NVMe`,
  `HDD`, `NVMe_Multiattach`, `HDD_Multiattach`, `__DEFAULT__`.

### Quota

| Limit | Value |
|---|---|
| Instances | 20 |
| vCPUs | 128 |
| RAM | 160 GB |
| Volumes / volume GB | 50 / 2000 |
| Keypairs | 100 |

## Server types (flavors)

Four families. `ID` or `Name` both work in `server create --flavor`.

| Family | Shape | Sizes |
|---|---|---|
| **`b2i.*`** (`118260xx`) | burstable, 1 GB RAM per vCPU, small disk | `2c-2g` (40 GB) → `16c-16g` (320 GB) |
| **`c5a.*`** (`4005xx`) | compute-optimised, 1.5 GB per vCPU | `4c-6g` (100 GB) → `16c-24g` (320 GB) |
| **`gp2.*`** (`8260xx`) / **`ga3.*`** (`7003xx`) | general purpose, 2 GB per vCPU | `2c-4g` (80 GB) → `64c-128g` / `96c-192g` (720–960 GB) |
| **`ai.bw.*`** (`9017003xx`) | GPU (RTX 2000/4000, ×1 and ×2), **disk 0 → must boot from volume** | `8c-16g` → `12c-24g` |

Sizing note for this project: a relay/super-node is RAM- and bandwidth-bound (the
archive is currently in RAM — see [SUPERNODE.md](SUPERNODE.md) → Scaling), so
prefer the 2 GB-per-vCPU `gp2.*`/`ga3.*` line over burstable `b2i.*` for anything
holding real archive state. The dev boxes use the cheapest `b2i.2c-2g`. Since
D14 each relay also runs a liveness-judge worker: 326–345 MB (MEASURED
2026-12-20), which leaves ~1.16 GB available on a `2c-2g` box — one worker, one
judged session at a time per relay; a second worker or a busy archive wants the
4 GB line.

## Images

Curated `base-*` images are the ones to use (`base-debian-13`, `base-almalinux-10`,
`base-ubuntu-*`, `base-centos-stream-10`, …), plus prebuilt app images
(`app-coolify-ubuntu-24.04`, `app-nvidia-ai-ubuntu-24.04`). Legacy uncurated entries
(`Debian 8`, `CentOS 7`, `Ubuntu 18.04 LTS`) also exist — don't use them.

Watch out: several names are **duplicated across different IDs** (`base-almalinux-8`
appears 3×, `base-centos-stream-9` 2×). Always resolve to an ID first —
`.\scripts\os.ps1 image list --name base-debian-13 -f value -c ID` — and pass the ID,
or `server create` may pick a different build than you expect.

```powershell
.\scripts\os.ps1 image list --status active
.\scripts\os.ps1 image show <id>
```

## Building or rebuilding a relay

The *Rebuild checklist* above is this procedure for every box at once; this
section is the same steps for **one** box, with the reasons. A new relay and a
replacement are the same thing — both get a new IP and a fresh identity (the
relay generates its keys on first start; nothing is restored). **Ask Lucian
first: boxes are billable and outward-facing.**

Relay-box spec: **`b2i.2c-2g`** (cheapest: 2 vCPU / 2 GB / 40 GB), **Ubuntu 26**,
on the `public` network, security group `neuron-relay`.

**1. Create the server and note its IP.**

```powershell
.\scripts\os.ps1 server create neuron-relay-1 `
  --flavor b2i.2c-2g --image e321df69-7b8f-4d0b-9375-88a10eb42527 `
  --network public --security-group neuron-relay --key-name neuron-ops --wait
.\scripts\os.ps1 server show neuron-relay-1 -c addresses
# GPU flavors have disk 0 → add: --boot-from-volume 100 --volume-type gp-nvme
```

**2. Provision** with [`scripts/setup-relay-box.sh`](../scripts/setup-relay-box.sh)
(idempotent; run as root or via sudo; the relay runs as `RELAY_USER`, default
`ubuntu`). It clones GitHub `origin` unless `~/neuron-web` already exists:

```sh
scp -i ~/.ssh/neuron-ops scripts/setup-relay-box.sh ubuntu@<IP>:/tmp/
ssh -i ~/.ssh/neuron-ops ubuntu@<IP> "sudo bash /tmp/setup-relay-box.sh"
```

When local `main` is ahead of GitHub, ship the exact commit and clone it first:

```sh
git bundle create /tmp/neuron.bundle main
scp -i ~/.ssh/neuron-ops /tmp/neuron.bundle scripts/setup-relay-box.sh ubuntu@<IP>:/tmp/
ssh -i ~/.ssh/neuron-ops ubuntu@<IP> "git clone -q -b main /tmp/neuron.bundle ~/neuron-web && sudo bash /tmp/setup-relay-box.sh"
```

⚠ A bundle clone's `origin` is `/tmp/neuron.bundle`, and `/tmp` does not
survive a reboot. To update such a box, copy a new bundle to the **same path**
first, then either `git -C ~/neuron-web pull /tmp/neuron.bundle main && npm ci
&& pm2 restart neuron-relay`, or re-run the setup script. If the bundle is missing its `git pull
--ff-only` fails with a `WARN` and the script carries on with the checkout
already on the box — so a re-run without a fresh bundle does **not** update
the code.

What the script does **not** do: open cloud-firewall ports (the security group
does — 80 and 443 must be open before it runs, or Caddy cannot get a
certificate) or federate (step 3). Read the peerId and the address to bake from
`https://<a-b-c-d>.nip.io/relay-info` (the script prints the local one at the
end).

**3. Federate.** Each box names **every other box**, comma-separated, in
**`~/.relay-env`** — the file `setup-relay-box.sh` creates, sources from
`~/.profile`, and sources explicitly itself before starting pm2. Not
`~/.profile`: a non-interactive `ssh host "…"` reads neither, and re-running the
setup script sources only `~/.relay-env` before `pm2 restart --update-env`, so a
value kept only in `~/.profile` is silently dropped and the box de-federates
while looking healthy (SUPERNODE.md → *Environment variables*). Source it in the
same command as the restart, because pm2 keeps the old environment unless you
pass `--update-env`. Because every rebuilt box has a new IP, **every other box's
`PEER_RELAYS` must be updated too.**

```sh
ssh … "sed -i '/^export PEER_RELAYS=/d' ~/.relay-env; echo 'export PEER_RELAYS=/ip4/<other>/tcp/9091/p2p/<otherPeerId>' >> ~/.relay-env"   # one entry per other box, comma-separated
ssh … "cd ~/neuron-web && set -a && . ~/.relay-env && set +a && pm2 restart neuron-relay --update-env && pm2 save"
ssh … "pm2 jlist" | grep -o '"PEER_RELAYS":"[^"]*"'    # must be non-empty
```

(Delete-then-append on purpose: re-running must not stack stale lines, and
`>` would drop the file's other settings — `TLS_HOST`, written by the setup
script, and any `RELAY_MAX_MEMORY`.)

**4. Update the baked addresses** (*Baked addresses* below), then update the
*Relay boxes* table.

**5. Verify, in this order:**

1. `curl https://<a-b-c-d>.nip.io/relay-info` (no `-k`) — `ready: true`, the
   peerId is the one you baked, and `bootstrapAddr` is the wss address.
2. Restart counts **after 60 s**, not immediately (`pm2 jlist`; a crash-loop on
   a 60 s timer once went unnoticed for 47 restarts). A box whose HTTP port is
   already taken logs `[Relay] FATAL: HTTP API cannot listen …` and exits 1 on
   every start.
3. STUN/TURN from outside (*TURN* below).
4. `npx tsx scripts/g1-resolve-smoke.mts` and
   `npx tsx scripts/backfill-smoke.mts` — each ends **ALL CHECKS PASSED** (both
   sign their probe identity on the boxes over ssh — the ops key must work).
   `curl https://<host>/judge/status` → `judging: true, slots: 1`; the relay log
   shows `[Judge] 1 worker process(es) ready`.
5. Generation converges across every box's `/relay-info`. It starts at 0 on a
   fresh chain, which is correct and not a fault.

### Baked addresses

A relay's client address is
`/dns4/<a-b-c-d>.nip.io/tcp/443/wss/http-path/relay-ws/p2p/<peerId>` (its
HTTP API `https://<a-b-c-d>.nip.io`), and its federation address
`/ip4/<IP>/tcp/9091/p2p/<peerId>`. They are baked into these files — replace the
old IP (dotted and dashed) and peerId in each:

- client bootstrap: `vite.config.ts` (`__BOOTSTRAP_ADDRS__`), `relay/vite-plugin.ts`
- tests and probes: `e2e/device.ts` (`RELAY_BASES`), `scripts/g1-resolve-smoke.mts`,
  `scripts/backfill-smoke.mts`, `src/network/dev-relay-proxy.test.ts`,
  `src/network/account-resolver.test.ts`, `src/network/smoke-store.test.ts`
  (relay-1's IP only), `src/engine/sim/presence-scope.ts` (relay-1's IP only)
- docs: this file, `docs/TESTPLAN.md`
- the box's **attester key** (a rebuild only): *Baked attester keys* below

`git grep -n -e '<old IP>' -e '<old-ip-dashed>'` after the edit must find
nothing outside `docs/HISTORY.md`. The env vars `PEER_RELAYS` + `BOOTSTRAP_ADDRS` override the
baked values for a dev stack without any edit (`E2E_RELAYS` for the specs).

### Baked attester keys

Since D0 (2026-12-19) consensus trusts only the attester keys baked into
`src/engine/core/trusted-attesters.ts` (k = 2): relay-1 (`185.104.183.95`)
`02f5f79e…`, relay-2 (`185.104.183.196`) `0387dc38…`. Each relay's key lives in
`.relay-data/.relay-attester-key.json` and survives wipes, so a redeploy keeps
it; a **rebuilt** box gets a new key. After a rebuild: read the new key from
`curl https://<a-b-c-d>.nip.io/relay-info` (`attesterPub`) or the relay's startup log
(`[Attester] personhood attester pub: …`), replace it in
`trusted-attesters.ts`, ship a new client build, and wipe (every open attested
by the old key stops validating). Never copy the key *file* anywhere.

## Teardown

```powershell
.\scripts\os.ps1 server delete neuron-relay-1 --wait
.\scripts\os.ps1 volume list; .\scripts\os.ps1 volume delete <id>
.\scripts\os.ps1 floating ip list     # must be empty — an idle one still bills
```

The box's IP and identity go with it; update the other boxes' `PEER_RELAYS`
and the baked addresses.

## TURN (coturn) — content transfer across NAT

Smoke's WebRTC needs a relay of its own: STUN discovers a peer's public address
but cannot carry data, so two peers behind symmetric NAT (every mobile carrier)
have no path without TURN (measured: a 101 MB transfer to a phone failed in
both directions on STUN alone). coturn on each relay box provides both — it is
also the clients' **only STUN server** (`stun:<relay>:3478`, derived from the
baked bootstrap addresses; no third party).

**`setup-relay-box.sh` installs and configures it** (skip with `SETUP_TURN=0`):
it generates `~/neuron-web/.relay-data/.relay-turn-secret` once (kept on
re-runs, so issued credentials stay valid), and writes `/etc/turnserver.conf`:

```
use-auth-secret
static-auth-secret=<that secret>
realm=neuron
listening-port=3478
min-port=49160
max-port=49200
external-ip=<PUBLIC_IP>     # default: the box's outbound IPv4; set PUBLIC_IP if the box is behind NAT
no-tls
no-dtls
no-cli
```

Security group (`neuron-relay`) — the rules already exist, so a rebuild needs
none of this; for a new group, **run from PowerShell with `os.ps1`, not
`os.sh`**:

```powershell
.\scripts\os.ps1 security group rule create --ingress --protocol udp --dst-port 3478:3478   --remote-ip 0.0.0.0/0 neuron-relay
.\scripts\os.ps1 security group rule create --ingress --protocol tcp --dst-port 3478:3478   --remote-ip 0.0.0.0/0 neuron-relay
.\scripts\os.ps1 security group rule create --ingress --protocol udp --dst-port 49160:49200 --remote-ip 0.0.0.0/0 neuron-relay
```

**Verify from OUTSIDE, not from the config.** A raw STUN Binding Request to
`<ip>:3478` must answer `Binding Success` (port genuinely open), and an
unauthenticated TURN Allocate must answer `401` with `realm="neuron"` (a relay,
not merely a STUN responder, and not giving bandwidth away).
`systemctl is-active coturn` proves neither.

Clients never see the secret: the relay mints time-limited credentials at
`GET /turn-credentials` (coturn REST scheme, 1 h ttl; 404 when the secret file
is absent) and the client caches them to 90% of that. When no relay mints any,
the client keeps the STUN-only list and re-asks every 30 s.
