#!/usr/bin/env bash
# Installs neuron-door.nft as a service that survives a reboot. As root, on a relay box; run again after the rules change.
# Undo: systemctl disable --now neuron-door
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
tr -d '\r' < "$HERE/neuron-door.nft" > /etc/neuron-door.nft
nft -c -f /etc/neuron-door.nft
cat > /etc/systemd/system/neuron-door.service <<'EOF'
[Unit]
Description=Limits on new connections to the Neuron relay
DefaultDependencies=no
After=local-fs.target
Before=network-pre.target
Wants=network-pre.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/neuron-door.nft
ExecStop=/usr/sbin/nft delete table inet neuron_door
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable neuron-door
systemctl restart neuron-door
nft list table inet neuron_door >/dev/null
echo 'door: installed'
