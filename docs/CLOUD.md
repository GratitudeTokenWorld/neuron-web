# Cloud infrastructure — cloudify.ro (Acvile) via OpenStack

Runbook for provisioning super-nodes / relays on the cloudify.ro platform, which
exposes a standard **OpenStack** API (Keystone v3 + Nova + Neutron + Cinder + Glance).

**State (2026-12-15): nothing is running.** All three relay boxes were deleted
on 2026-10-17 (work paused);
to bring them back follow the [Resume checklist](#resume-checklist--rebuild-all-three--30-min-most-of-it-waiting).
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
Every new box gets a new, unique public IP at no charge. So a box is disposable
*including its address*: a replacement comes back on a **new IP**, and the baked
addresses are updated (*Baked addresses* below). That edit is the normal cost of
a rebuild, not an exceptional one. The `public` network is `shared` +
`router:external` with its own public subnets (`80.97.27.0/24`,
`81.181.166.0/24`, `217.156.93.0/24`, `185.104.181/183.0/24`, IPv6), so a box
boots straight onto it and its interface carries the public address. If
`server create --network public` errors, create the same spec in the panel.

## Relay boxes — DELETED 2026-10-17 (paused; rebuild from zero on resume)

All three boxes were deleted when work paused. **Nothing billable remains**
(0 servers, 0 floating IPs, 0 volumes). Nothing is backed up — the next build
gets fresh identities and new IPs.

Last addresses, for reference only (they will NOT come back, and are still
what the code bakes until the next rebuild updates them):

| Box | Last IP | Last peerId |
|---|---|---|
| `neuron-relay-1` | 81.181.166.215 | `12D3KooWA72kZDiP46qWmggSmwbm4PSFcou36uGzRPkyRePgg8dn` |
| `neuron-relay-2` | 80.97.27.220 | `12D3KooWF1y2FfHpkhs4samCdtWFV2RfiZjvAuJ4oV3pUvkwUPbC` |
| `neuron-relay-3` | 80.97.27.187 | `12D3KooWKE1LeYgrwDq2FtNuAcdVRH3QyoNsquE2BCntKpgk1tZV` |

Until they are rebuilt, run the dev stack and E2E standalone:
`$env:LOCAL_ONLY='1'; $env:TEST_FACE='1'; npm run dev` and
`$env:E2E_RELAYS='http://localhost:9092'` — otherwise every client dials dead
IPs. The two live probes (`scripts/g1-resolve-smoke.mts`,
`scripts/backfill-smoke.mts`) target the dead addresses and cannot run.

### Resume checklist — rebuild all three (≈ 30 min, most of it waiting)

Lucian authorised cheapest-box rebuilds from zero; still confirm before
creating. Run from the repo root in Git Bash unless marked PowerShell.
Substitute the IPs/peerIds you get.

1. **Create** (PowerShell) — boots straight onto `public`, no floating IP:
   ```powershell
   foreach ($n in 'neuron-relay-1','neuron-relay-2','neuron-relay-3') {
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
   no HEAD). The script installs Node 26, pm2 + logrotate and coturn (STUN/TURN
   on 3478; `SETUP_TURN=0` skips it), raises the fd limit, runs `npm ci` and
   starts the relay; it waits up to 30 min for first-boot `unattended-upgrades`
   to release the dpkg lock:
   ```sh
   git bundle create /tmp/neuron.bundle main
   for ip in <IP1> <IP2> <IP3>; do
     scp -i ~/.ssh/neuron-ops /tmp/neuron.bundle scripts/setup-relay-box.sh ubuntu@$ip:/tmp/
     ssh -i ~/.ssh/neuron-ops ubuntu@$ip "git clone -q -b main /tmp/neuron.bundle ~/neuron-web && sudo bash /tmp/setup-relay-box.sh" &
   done; wait
   for ip in <IP1> <IP2> <IP3>; do curl -s http://$ip:9092/relay-info | grep -o '"peerId":"[^"]*"'; done
   ```
4. **Federate** — each box names the other two (`>` replaces the file):
   ```sh
   # per box: PEER_RELAYS=/ip4/<otherA>/tcp/9091/p2p/<peerIdA>,/ip4/<otherB>/tcp/9091/p2p/<peerIdB>
   ssh -i ~/.ssh/neuron-ops ubuntu@<IP> "echo 'export PEER_RELAYS=…' > ~/.relay-env && cd ~/neuron-web && set -a && . ~/.relay-env && set +a && pm2 restart neuron-relay --update-env && pm2 save"
   ssh -i ~/.ssh/neuron-ops ubuntu@<IP> "pm2 jlist" | grep -o '"PEER_RELAYS":"[^"]*"'    # must be non-empty
   ```
5. **Update the baked addresses** in every file listed under *Baked addresses*
   below (old IP → new IP and old peerId → new peerId; an old IP may be reused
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
   - `curl http://<IP>:9092/relay-info` → `"ready":true` on all three, each
     with the peerId you baked;
   - `pm2 jlist` restart counts after 60 s (only your own restarts), and
     `pm2 logs` shows `[Relay] Connected to peer relay: …` for both peers;
   - STUN/TURN from outside: a STUN Binding Request to `<IP>:3478` answers
     Binding Success; an unauthenticated TURN Allocate answers 401 realm `neuron`;
     `/turn-credentials` → 200;
   - `npx tsx scripts/g1-resolve-smoke.mts` → 77/77 (with three relays), and
     `npx tsx scripts/backfill-smoke.mts` → ALL CHECKS PASSED;
   - `generation` agrees across all three `/relay-info` (0 on a fresh chain is
     correct).

What they ran: `b2i.2c-2g`, `base-ubuntu-26.04`, **Node 26**, pm2-managed, an
archive super-node + attester each ([SUPERNODE.md](SUPERNODE.md), bare-IP
shape), coturn, security group `neuron-relay`, reciprocally federated — each
box's `PEER_RELAYS` names the other two as `/ip4/<ip>/tcp/9091/p2p/<peerId>`,
kept in **`~/.relay-env`**. SSH: `ssh -i ~/.ssh/neuron-ops ubuntu@<IP>`. npm on
the boxes and locally enforces `min-release-age=30` days (repo `.npmrc`); the
`react-native-webrtc` peer tree is stubbed out via package.json `overrides` (it
is never executed).

**All three are baked into the client** (`vite.config.ts`
`__BOOTSTRAP_ADDRS__`) and into the dev relay's default `PEER_RELAYS`
(`relay/vite-plugin.ts`), the E2E harness and the two probes; *Baked addresses*
below lists every file.

⚠ **All three shared one failure domain.** cloudify exposes a single
availability zone (`nova`). That is fine for everything being tested —
different IPs is all the software looks at, and nothing gates on domains. It
matters for **mainnet key custody**: the Shamir recovery share is 2-of-n at
k=2, so an adversary reaching any two shares reconstructs it, and three
co-located custodians are one seizure. See ARCHITECTURE.md → §10.5 *OPEN
security finding: the 2-of-n custody split is one domain deep*, and
`custodyIsSplit` / `domainsToCompromise` in `src/core/shamir.ts`.

## Account state (2026-10-17, after the pause)

- **0 servers, 0 floating IPs, 0 volumes.** Keypair: `neuron-ops` (panel-made, kept).
- Networks: **`public`** (`0a92fd7a-…`, `router:external` + `shared`; boxes boot
  on it directly) and **`neuron-net`** (`10.10.0.0/24`) + **`neuron-router`**,
  left over from an earlier floating-IP layout and unused.
- Security groups: `default`, and **`neuron-relay`** — ingress TCP 22, 9090,
  9091, 9092 (SSH, libp2p WS, libp2p TCP federation, HTTP API) plus the
  STUN/TURN rules TCP+UDP 3478 and UDP 49160–49200. It persists independently
  of the servers.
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
holding real archive state. The dev boxes use the cheapest `b2i.2c-2g`.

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

The *Resume checklist* above is this procedure for all three at once; this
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
does), federate (step 3), or TLS. Read the peerId from `/relay-info` (the
script prints it at the end).

**3. Federate.** Each box names the **other two**, comma-separated, in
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
ssh … "echo 'export PEER_RELAYS=/ip4/<otherA>/tcp/9091/p2p/<peerIdA>,/ip4/<otherB>/tcp/9091/p2p/<peerIdB>' > ~/.relay-env"
ssh … "cd ~/neuron-web && set -a && . ~/.relay-env && set +a && pm2 restart neuron-relay --update-env && pm2 save"
ssh … "pm2 jlist" | grep -o '"PEER_RELAYS":"[^"]*"'    # must be non-empty
```

(`>` rather than `>>` on purpose: re-running must not stack stale lines. If the
file holds other settings such as `RELAY_MAX_MEMORY`, edit it instead.)

**4. Update the baked addresses** (*Baked addresses* below), then update the
*Relay boxes* table.

**5. Verify, in this order:**

1. `curl http://<IP>:9092/relay-info` — `ready: true`, and the peerId is the
   one you baked.
2. Restart counts **after 60 s**, not immediately (`pm2 jlist`; a crash-loop on
   a 60 s timer once went unnoticed for 47 restarts). A box whose HTTP port is
   already taken logs `[Relay] FATAL: HTTP API cannot listen …` and exits 1 on
   every start.
3. STUN/TURN from outside (*TURN* below).
4. `npx tsx scripts/g1-resolve-smoke.mts` and
   `npx tsx scripts/backfill-smoke.mts` — each ends **ALL CHECKS PASSED**.
5. Generation converges across all three `/relay-info`. It starts at 0 on a
   fresh chain, which is correct and not a fault.

### Baked addresses

A relay's address is `/ip4/<IP>/tcp/9090/ws/p2p/<peerId>` (and `…/tcp/9091/…`
for federation), and it is baked into these files — replace the old IP and
peerId in each:

- client bootstrap: `vite.config.ts` (`__BOOTSTRAP_ADDRS__`), `relay/vite-plugin.ts`
- tests and probes: `e2e/device.ts` (`RELAY_BASES`), `scripts/g1-resolve-smoke.mts`,
  `scripts/backfill-smoke.mts`, `src/network/dev-relay-proxy.test.ts`,
  `src/network/account-resolver.test.ts`, `src/network/smoke-store.test.ts`
  (relay-1's IP only), `src/engine/sim/presence-scope.ts` (relay-1's IP only)
- docs: this file, `docs/TESTPLAN.md`

`git grep -n '<old IP>'` after the edit must find nothing outside
`docs/HISTORY.md`. The env vars `PEER_RELAYS` + `BOOTSTRAP_ADDRS` override the
baked values for a dev stack without any edit (`E2E_RELAYS` for the specs).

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
