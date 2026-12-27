#!/usr/bin/env bash
# Prepares a Linux server for the storage node program (src/storage-node/headless-program-main.ts) under systemd.
#
#   sudo REPO_DIR=/opt/neuron-web bash scripts/setup-storage-node.sh
#
# Settings (environment, all optional):
#   REPO_DIR    a checkout of this repository, already reviewed and in place   (default /opt/neuron-web)
#   DATA_DIR    the node's records and key                                     (default /var/lib/neuron-storage/data)
#   MARK_DIR    "this key has published": better on another disk than DATA_DIR (default /var/lib/neuron-storage-marks/marks)
#   BLOCKS_DIR  the blocks; may be a disk of its own, mounted here             (default $DATA_DIR/blocks)
#
# It makes a dedicated user, installs the dependencies, the settings directory and the unit, and enables the unit.
# It creates only the PARENTS of the three directories: the directories themselves, and their markers, are made by
# `init`, so a disk not mounted can never look like a first start. Idempotent. Sets no development switch.
set -euo pipefail

REPO_DIR="${REPO_DIR:-/opt/neuron-web}"
DATA_DIR="${DATA_DIR:-/var/lib/neuron-storage/data}"
MARK_DIR="${MARK_DIR:-/var/lib/neuron-storage-marks/marks}"
BLOCKS_DIR="${BLOCKS_DIR:-$DATA_DIR/blocks}"
SVC_USER=neuron-storage
CONF_DIR=/etc/neuron-storage
UNIT=/etc/systemd/system/neuron-storage.service

[ "$(id -u)" = 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
[ "$(uname -s)" = Linux ] || { echo "Linux only" >&2; exit 1; }
for d in "$DATA_DIR" "$MARK_DIR" "$BLOCKS_DIR"; do
  case "$d" in /*) ;; *) echo "$d: give an absolute path" >&2; exit 1 ;; esac
done
[ -f "$REPO_DIR/package.json" ] || { echo "$REPO_DIR is not a checkout of neuron-web" >&2; exit 1; }

NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "Node.js 24 or later is needed (not found)" >&2; exit 1; }
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 24 ] || { echo "Node.js 24 or later is needed (found $("$NODE" --version))" >&2; exit 1; }

id "$SVC_USER" >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$SVC_USER"

# Owned by root, readable by the service: it cannot change its own code.
(cd "$REPO_DIR" && npm ci --no-audit --no-fund)

# Parents only, mode 0700, owned by the service. A directory already there (a mount point) is handed to the service.
for d in "$DATA_DIR" "$MARK_DIR" "$BLOCKS_DIR"; do
  parent="$(dirname "$d")"
  # A parent that is one of the three (blocks inside the data directory) is init's to make too.
  case "$parent" in
    "$DATA_DIR"|"$MARK_DIR"|"$BLOCKS_DIR") ;;
    *) [ -d "$parent" ] || install -d -m 0700 -o "$SVC_USER" -g "$SVC_USER" "$parent" ;;
  esac
  if [ -d "$d" ]; then chown "$SVC_USER:$SVC_USER" "$d"; chmod 0700 "$d"; fi
done

install -d -m 0750 -o root -g "$SVC_USER" "$CONF_DIR"
if [ ! -f "$CONF_DIR/config.json" ]; then
  # offerGB is left out on purpose: the space offered costs the operator disk, so it has no default and the program refuses to start without it.
  cat > "$CONF_DIR/config.json" <<EOF
{
  "dataDir": "$DATA_DIR",
  "markDir": "$MARK_DIR",
  "blocksDir": "$BLOCKS_DIR"
}
EOF
  chown root:"$SVC_USER" "$CONF_DIR/config.json"; chmod 0640 "$CONF_DIR/config.json"
fi

install -m 0644 "$REPO_DIR/scripts/neuron-storage.service" "$UNIT"
install -d -m 0755 "$UNIT.d"
cat > "$UNIT.d/paths.conf" <<EOF
[Unit]
RequiresMountsFor=$DATA_DIR $MARK_DIR $BLOCKS_DIR

[Service]
WorkingDirectory=$REPO_DIR
ExecStart=
ExecStart=$NODE --import tsx $REPO_DIR/src/storage-node/headless-program-main.ts run --config $CONF_DIR/config.json
ReadWritePaths=-$(dirname "$DATA_DIR") -$(dirname "$MARK_DIR") -$(dirname "$BLOCKS_DIR") -$BLOCKS_DIR
EOF
systemctl daemon-reload
systemctl enable neuron-storage.service >/dev/null

RUN="sudo -u $SVC_USER sh -c 'cd $REPO_DIR && $NODE --import tsx src/storage-node/headless-program-main.ts"
cat <<EOF

Set up. Next:
  1. Add "offerGB" (the space you offer, in GB) to $CONF_DIR/config.json; optionally "label", "relays", "udpPorts".
     Open the udpPorts range (UDP, inbound) in the firewall if you set one.
     Optionally an S3 or S3-compatible account of yours behind the node: add "s3" (endpoint, bucket, region, optional
     prefix, pathStyle, credentialsFile), "localGB" (the disk in front of it) and "budget" (period, downloadBytes, reads,
     writes: each a number or "unlimited"). None has a default. The key goes in its own file, owned by $SVC_USER, mode 0600:
       {"accessKeyId": "...", "secretAccessKey": "..."}
     never in config.json or the unit's environment. One bucket and prefix per node.
  2. $RUN init'
     Paste the line it prints under Account -> Devices -> Add a server in the app, and check the code.
  3. Save the answer the app gives to a file, then:
     $RUN join --answer-file /path/to/answer'
  4. systemctl start neuron-storage && journalctl -u neuron-storage -f
     $RUN status'
EOF
