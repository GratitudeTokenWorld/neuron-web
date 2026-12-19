#!/usr/bin/env bash
# D14 measurement: relay-side face judging cost on a relay box (b2i.2c-2g).
# Reproduce from the repo root (box: Node >= 22, npm >= 11.6 for min-release-age):
#   D=docs/research/2026-12-19/face-bench
#   ssh BOX 'mkdir -p /tmp/facebench/models'
#   scp $D/package.json $D/*.mjs $D/run.sh .npmrc BOX:/tmp/facebench/
#   scp public/models/* BOX:/tmp/facebench/models/
#   ssh BOX 'cd /tmp/facebench && npm install --no-audit --no-fund --ignore-scripts --cache /tmp/facebench/.npm-cache && rm -rf .npm-cache'
#   (on a tmpfs /tmp, prune: find node_modules -name "*.map" -delete — 199 MB of RAM otherwise)
#   ssh BOX 'cd /tmp/facebench && nohup setsid bash run.sh > run.log 2>&1 < /dev/null &'   # ~20 min, results in out/
# Safety: kills the benchmark if MemAvailable drops under MIN_AVAIL_MB (the live relay shares the box).
set -u
cd "$(dirname "$0")"
OUT=out; mkdir -p "$OUT"
DUR=${DUR:-300}; MIN_AVAIL_MB=${MIN_AVAIL_MB:-350}; GAP=${GAP:-30}
# PLAN entries are PROCESSESxCHECKS_PER_PROCESS. One process measured ~300 MB RSS
# (wasm heap), so 4 checks run as 2 processes x 2 checks to stay under ~1 GB
# beside the relay; with 2 vCPUs and single-threaded wasm, 2 busy processes
# already saturate the CPU, so the 4-check contention is the same.
PLAN=${PLAN:-"1x1 2x1 2x2"}

pm2_state() { pm2 jlist 2>/dev/null | node pm2-state.mjs; }

sampler() {  # $1 = tag; one JSON line per 5 s
  while :; do
    read -r _ user nice sys idle iowait irq softirq steal _ < <(grep '^cpu ' /proc/stat)
    avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
    rss=$(ps -eo rss=,args= | awk '/node .*(check-sim|stages)\.mjs/{s+=$1} END{print int(s/1024)}')
    relay=$(curl -s -o /dev/null -m 5 -w '%{http_code} %{time_total}' http://127.0.0.1:9092/relay-info)
    echo "{\"tag\":\"$1\",\"ts\":$(date +%s),\"user\":$user,\"nice\":$nice,\"sys\":$sys,\"idle\":$idle,\"iowait\":$iowait,\"irq\":$irq,\"softirq\":$softirq,\"steal\":$steal,\"load1\":$(cut -d' ' -f1 /proc/loadavg),\"availMB\":$avail,\"benchRssMB\":$rss,\"relayInfo\":\"$relay\"}"
    if [ "$avail" -lt "$MIN_AVAIL_MB" ]; then
      echo "{\"abort\":\"MemAvailable ${avail} MB < ${MIN_AVAIL_MB} MB\"}"
      pkill -f 'node check-sim.mjs'; pkill -f 'node stages.mjs'
    fi
    sleep 5
  done
}

{ echo "date: $(date -u +%FT%TZ)"; echo "nproc: $(nproc)"
  lscpu | grep -E '^(Model name|CPU\(s\)|Thread|Core|Socket|Hypervisor|Virtualization|L3)'
  free -m; echo "node $(node -v) npm $(npm -v)"; df -h /tmp | tail -1; du -sh node_modules; } > "$OUT/sysinfo.txt" 2>&1
pm2_state > "$OUT/pm2-before.jsonl"

sampler stages > "$OUT/sys-stages.jsonl" & SP=$!
MALLOC_ARENA_MAX=2 node stages.mjs > "$OUT/stages.json" 2> "$OUT/stages.log"
kill "$SP"; sleep "$GAP"

for P in $PLAN; do
  NP=${P%x*}; NC=${P#*x}; TAG="c$((NP * NC))"
  sampler "$TAG" > "$OUT/sys-$TAG.jsonl" & SP=$!
  pids=()
  for k in $(seq 1 "$NP"); do
    MALLOC_ARENA_MAX=2 FPS=10 DURATION_S=$DUR CHECKS=$NC ID="$TAG-p$k" node check-sim.mjs > "$OUT/check-$TAG-p$k.jsonl" 2> "$OUT/check-$TAG-p$k.err" &
    pids+=($!)
  done
  wait "${pids[@]}"
  kill "$SP"; sleep "$GAP"
done

pm2_state > "$OUT/pm2-after.jsonl"
date -u +%FT%TZ > "$OUT/DONE"
