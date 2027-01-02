# Running a storage node on a Linux server

A storage node keeps copies of other people's files on your server's disk and serves them. It joins your account as
one of your devices, so what it earns is on that device's own chain, and your main key never leaves your browser.
The design is in [ARCHITECTURE.md §8.6](ARCHITECTURE.md).

> New (2026-12-27) and tested on one machine only, with real browsers storing and reading files; not yet over the internet.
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
| `leaving` | `true` when you want to switch this server off for good; see *Switching it off for good* |
| `refuse` | `["…", "…"]`: addresses of files you do not want on this server. Restart the service after a change. What it has of them goes within a day, and others keep their copies. While the person whose file it is stays away, you may not be paid for their other files |
| `label` | the device's name in your account; by default the host name |
| `relays` | the relays to use; by default the ones the app uses |
| `udpPorts` | `[first, last]`: the UDP ports to use, so that a firewall can open just those |

| `s3`, `localGB`, `budget` | your own S3-style server behind the node; see below |

An unknown key stops the start.

## Your own S3-style server behind the node

Optional, and only useful if you already run one, for example floci, Garage, SeaweedFS or Ceph. It holds every block, and
the node's own disk keeps the ones people read most. With a plain disk, leave this out.

**Rented storage is not supported.** The network is for people who earn with their own disks, so the node refuses to start
unless `endpoint` is on this machine or on your own network: a private address, a name without a dot, or one ending in
`.local`, `.lan`, `.internal` or `.home.arpa`.

> Tested with floci and with a simulated server. floci is made for testing software: check that yours keeps its files on
> disk before you rely on it.

```json
"offerGB": 500,
"localGB": 20,
"s3": {
  "endpoint": "http://127.0.0.1:4566",
  "bucket": "my-neuron-blocks",
  "region": "us-east-1",
  "credentialsFile": "/etc/neuron-storage/s3-credentials.json"
}
```

- **`offerGB`** is then the space you offer on that server, and **`localGB`** the disk in front of it.
- **`budget`** is optional: what the node may ask of the server in a day or a month (UTC), such as
  `{ "period": "month", "downloadBytes": "200GB", "reads": 1000000, "writes": "unlimited" }`. Without it there is no limit.
  Listing and deleting count as `writes`.
- **When a limit is used up**, the node deletes nothing and serves what is on its disk. It tells the network it is paused,
  gets no new files, and resumes when the period ends. If it cannot read from the account for more than 12 hours, people
  stop counting its copies until it resumes.
- **The key** goes in a file of its own, mode 0600, owned by `neuron-storage`:
  `{"accessKeyId": "…", "secretAccessKey": "…"}`. Or let systemd hand it over: see `LoadCredential` in the service file.
  Never put it in `config.json` or in the service's environment; the node refuses to start.
- **The key needs** permission to list the bucket and to get, put and delete its objects, and nothing else.
- **Several nodes on one server count as one copy**, because losing the server would lose all of them. The first node
  puts a small object named `.neuron-group` at the bucket's root, and every node on the bucket uses it. So:
  - Let every node's key read and write `.neuron-group`, even one limited to its own prefix. Without it, `status` says
    that the node is counted apart, and people hold fewer real copies than they think.
  - If you use two buckets of one server, copy the object from one to the other.
  - **Never make the bucket public.** Whoever can read this object can have their devices counted as one with yours, and
    you would be given fewer files. To shut someone out, delete the object: the next node to look creates a new one,
    and the others follow within 3 hours.
  - Everyone who shares a bucket counts as one person for storage, on all their devices.
- **Give each node its own `prefix`**, never an empty one on a shared bucket, or its own bucket, and turn off Object Lock and versioning: a locked bucket refuses the
  node's writes, and a versioned one keeps deleted blocks on your disk.
- **`https`** is required, except on the same machine. For a private certificate authority, set
  `NODE_EXTRA_CA_CERTS` in the service. `"allowHttp": true` allows plain `http` on a network only you can reach.
  `"pathStyle": false` is for servers that need the bucket in the host name.
- **The clock must be right** to within 15 minutes, or the server refuses every request. The node keeps trying until it is.

Set this up before `init`, which claims the bucket for this node. Moving an existing node to or from such a server is not
supported yet.

## Day to day

- `status` shows what the node holds, whether the relays have its registration, and whether its own writes are
  waiting for a relay. A figure it cannot measure reads "not known".
- **What it earns** is counted together with your other devices and goes to your main account by itself. `status` shows what your
  account has earned so far this period. Pay is ready after 30 days, and your browser takes it in with the next checkpoint it writes.
  **Open your main account in a browser at least once in three years**: older pay is gone. `status` says how much waits and until when.
- **Failed checks cost.** Seven days of wrong answers in a 30-day period, from a damaged disk for example, and the server gets nothing for that period; your other
  devices keep theirs. Seven of the last 30 days on without passing, and you get new files only when nobody else can take them.
- `journalctl -u neuron-storage` shows the log. It never contains keys.
- **Never run two copies of the same `dataDir`**, for example a server and its restored backup. Two writers on one
  account freeze it for good. A backup older than the last block refuses to start for this reason. Two that run at once
  find each other within about half an hour: one of them stops with exit code 78 and says so, the other goes on. Delete
  the data directory of the one that stopped. For a second server, run `init` on an empty directory and pair it.
- **The disk fills up to about 11 GB before any file comes.** The node writes test data into `blocksDir/filler`, so that others can check that your
  space is really there. It takes half of one core for about an hour, once. Files come first, and the folder makes room for them by itself. You may delete it; it is made again.
- **Lowering `offerGB`** works down to what the node holds for files. Below that it refuses to start, because it would
  delete copies that people count on. To give those copies up, let the server leave.
- **A damaged or missing block** takes its file off the list of what you hold; the file's other blocks stay as spares and
  are reused if the block comes back.
- **While a relay is down**, the node keeps serving files. It writes nothing new to its chain until most of its relays
  hold its last block: two of today's three.
- **When it refuses to start**, the log says why. The service retries what may pass by itself, such as a relay outage or
  a disk not mounted yet, for as long as it takes. It stops (exit code 78) on what only you can fix.
- **After a network reset** it stops and keeps its data. Move `dataDir`, `markDir` and `blocksDir` away, and set it up
  again as a new device.

## Switching it off for good

1. Set `"leaving": true` in the settings and restart the service. The server takes in nothing new. It keeps serving what
   it holds, and is still paid for it, while other devices copy its files.
2. Wait until `status` says `leaving: yes: no file counts on it any more`. That takes as long as the people whose files
   you hold take to open the app: only their own devices choose who replaces you.
3. Stop the service, and remove the device in the app under Account → Devices.

You may stop earlier. The files are then like those of any device that disappeared: copied from the others that have
them, but later. In a network with fewer than eleven people who store, nobody can replace you, and `status` never says so.

To stay after all, remove `leaving` and restart: the files you still hold count again.
