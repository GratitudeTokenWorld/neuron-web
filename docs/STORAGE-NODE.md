# Running a storage node on a Linux server

A storage node keeps copies of other people's files on your server's disk and serves them. It joins your account as
one of your devices, so what it earns is on that device's own chain, and your main key never leaves your browser.
The design is in [ARCHITECTURE.md §8.6](ARCHITECTURE.md).

> New (2026-12-27) and tested on one machine only: not yet over the internet, and not with a file sent from a browser.
> The network is a testnet, so expect resets.

## What you need

- Linux with systemd, x64 or arm64. systemd 254 or later spaces its restarts better; older ones work.
- Node.js 24 or later. Installing the dependencies downloads a ready-made WebRTC library; on a system it is not built
  for (32-bit ARM, Alpine), you need a C++ compiler and CMake.
- A disk with room for what you offer, plus 256 MB that the node keeps free.
- UDP reachable from outside. The node cannot check this itself yet, and its status says "not known".

## Set up

1. Put a checkout of this repository in `/opt/neuron-web`, then run the setup script. It creates the user
   `neuron-storage`, the settings file and the service.

   ```sh
   sudo REPO_DIR=/opt/neuron-web bash scripts/setup-storage-node.sh
   ```

   To keep the blocks on a disk of their own, mount it first and add `BLOCKS_DIR=/mnt/disk/blocks`.
2. In `/etc/neuron-storage/config.json`, add `offerGB`: how much space you offer. It has no default.
3. Run the `init` command the script printed. It prints a request and a short code. In the app, open
   Account → Devices → Add a server, paste the request, check that the code is the same, and approve.
4. Save the app's answer to a file the `neuron-storage` user can read, and run the printed `join` command with it.
5. Start it: `sudo systemctl start neuron-storage`.

Always run `init`, `join` and `status` as the `neuron-storage` user, as the script prints them. Run as root, they
leave files the service cannot read.

## Settings

| Key | Meaning |
|---|---|
| `dataDir` | the node's key, its records and the list of what it holds. **Losing it loses the device** |
| `markDir` | a note that this key has been used, outside `dataDir`; on another disk if you can |
| `blocksDir` | the stored blocks; by default inside `dataDir`. One node per directory |
| `offerGB` | the space you offer, in GB (1 GB = 1024³ bytes) |
| `label` | the device's name in your account; by default the host name |
| `relays` | the relays to use; by default the ones the app uses |
| `udpPorts` | `[first, last]`: the UDP ports to use, so that a firewall can open just those |

An unknown key stops the start. S3 accounts are not supported yet.

## Day to day

- `status` shows what the node holds, whether the relays have its registration, and whether its own writes are
  waiting for a relay. A figure it cannot measure reads "not known".
- `journalctl -u neuron-storage` shows the log. It never contains keys.
- **Never run two copies of the same `dataDir`**, for example a server and its restored backup. Two writers on one
  account freeze it for good. A backup older than the last block refuses to start for this reason.
- **Lowering `offerGB`** works down to what the node holds for files. Below that it refuses to start, because it would
  delete copies that people count on. There is no command yet to hand those copies over and leave.
- **While a relay is down**, the node keeps serving files. It writes nothing new to its chain until most of its relays
  hold its last block; with two relays, that means both.
- **When it refuses to start**, the log says why. The service retries what may pass by itself, such as a relay outage or
  a disk not mounted yet, for as long as it takes. It stops (exit code 78) on what only you can fix.
- **After a network reset** it stops and keeps its data. Move `dataDir`, `markDir` and `blocksDir` away, and set it up
  again as a new device.
