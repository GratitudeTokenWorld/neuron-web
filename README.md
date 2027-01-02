# neuron-web

A social dApp built to stay decentralised at human scale: a browser app (UI,
libp2p transport, face + PIN + network-share identity) on a **sharded,
age-weighted-personhood ledger engine** designed so that every node's cost is
`O(own data + followed data)`, never `O(total network)`, at 10 billion users.

- What the project is **for**, and the filter every change is judged against:
  [`docs/PRINCIPLES.md`](docs/PRINCIPLES.md) — for humanity without
  discrimination, free and open source forever, absolute decentralisation
  reached progressively.
- The design, threat model and open security findings:
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). What was decided:
  [`docs/DECISIONS.md`](docs/DECISIONS.md). What awaits a decision:
  [`docs/PROPOSALS.md`](docs/PROPOSALS.md).
- Ops: relay / super-node [`docs/SUPERNODE.md`](docs/SUPERNODE.md), cloud
  provisioning [`docs/CLOUD.md`](docs/CLOUD.md), the manual + automated E2E
  matrix [`docs/TESTPLAN.md`](docs/TESTPLAN.md).
- Working rules for contributors (and agents): [`CLAUDE.md`](CLAUDE.md).

**This is a development testnet.** Data is disposable, there are no real users
or funds, and the list of dev-only workarounds that must not ship is in
`CLAUDE.md` → *Remove before production*.

## Run

```sh
npm install
npm run dev          # Vite dev server + auto-spawned local relay → http://localhost:5173
npm run relay        # standalone relay / super-node (tsx relay/server.ts)
npm run build        # → dist/ (static bundle)
npm run preview      # serve the built bundle locally
npm test             # vitest: src/**/*.test.ts and relay/**/*.test.ts
npm run typecheck    # engine, storage, relay and the app layer
npm run e2e          # Playwright against a RUNNING dev stack (e2e/)
npm run tunnel       # https tunnel to the dev server, for testing on a phone
```

Two public dev relays are baked into the client
([`docs/CLOUD.md`](docs/CLOUD.md) → *Relay boxes*), so plain `npm run dev` joins
them. To run standalone — the local relay is then the whole network:

```powershell
# PowerShell (`VAR=x cmd` is bash-only and sets nothing here)
$env:LOCAL_ONLY = '1'; npm run dev
# headless accounts for the E2E specs (dev-only synthetic face) + a 120× storage clock:
$env:LOCAL_ONLY = '1'; $env:TEST_FACE = '1'; $env:STORAGE_TIMING = 'fast'; npm run dev
$env:E2E_RELAYS = 'http://localhost:9092'; npm run e2e
```

Open the app at `http://localhost:5173` (a secure context, so the camera
works, that still allows plain `ws://` / `http://` to a bare-IP relay).

Deploying = serving `dist/` as static files and running the relay on a
reachable server (`scripts/setup-relay-box.sh`; pm2 via
`relay/ecosystem.config.cjs`). The two cloud relays run behind Caddy for TLS and
also serve the built app (SUPERNODE.md → *TLS termination*, CLOUD.md).

## Layout

```
index.html, vite.config.ts   app shell and build config (bakes the bootstrap relays)
src/main.ts                  entry: boots, then wires the UI modules
src/ui/                      the browser UI, one module per area
src/api/                     app-facing API
src/core/                    identity: face capture + liveness (face/), matching, PIN crypto,
                             Shamir, the relay-judging protocol; legacy app types
src/network/                 node orchestrator (node/), libp2p transport (p2p/), smoke-store
                             content CDN (smoke/), storage manager (storage/), archive queries
src/ledger/                  EngineLedger — the app ↔ engine bridge
src/engine/                  the pure, tested core (@noble/* only, runs in Node):
  core/        hashing, P-256 keys, blocks, Merkle accumulator, attestations, identity,
               checkpoints, recall, sub-accounts, NFTs
  node/        partial replication, delta sync, archival tiering
  consensus/   VRF sortition, committees, age-weighted weight, slashing, fraud proofs
  content/     CIDs, chunking, provider ledger + lease clock, custody, presence,
               storage fee and daily checks, file index
  net/         relay directory, archive backfill limiter, bounded stores
  sim/         reproducible scale and economy measurements
src/storage/                 Node-side block backends: filesystem (default), packed files, your own S3-style server (opt-in);
                             used only by tests so far
src/storage-node/            WebRTC adapter for a Linux storage node (a proof, unused by the app)
relay/                       relay / super-node: server.ts entry + one module per concern
e2e/                         Playwright specs and the device harness
scripts/                     box provisioning, OpenStack wrappers, live relay probes
public/models/               face-check model weights (licences alongside)
docs/                        see above
```

## Status

- **Tests:** 3,214 unit tests in 271 files (2026-12-26), typecheck clean across
  all four configs. Playwright: 13 spec files, run per area on a local-only
  stack (one relay); the whole suite last ran in one go (23/23) on 2026-10-17,
  and no cross-relay browser row has run (docs/TESTPLAN.md).
- **Ledger and consensus** — the app runs on `EngineLedger`: per-account chains,
  fraud-proof safety, ECVRF committee finality, native NFTs, checkpoints (at least
  yearly) cosigned by the relays, recall of unclaimed payments after 360 days, and
  device sub-accounts that count as the same human. Committee finality
  needs a real validator population to mean anything; a small testnet stays at
  optimistic `confirmed`. There is no contract VM, by design.
- **Identity** — an account opens only with two attestations from the relays
  built into the app: one relay judges the live face check, a second
  spot-checks it, and every node checks the pair when it validates the open
  block. Keys are sealed under `XOR(face, PIN, relay-held share)`, the share
  Shamir 2-of-n across the attesters and released only on each relay's own
  judgement of a live face check, under server-side backoff. ⚠ **Open:** both
  relays are run by one operator in one failure domain (ARCHITECTURE.md §10.5,
  §13).
- **Scale invariant** — the four `O(N)` paths (account directory, counterparty
  chains, key-blobs, the global file index) are closed by bounded,
  client-verified archive queries: a relay can serve or withhold, never forge.
- **Storage** — content-addressed, with an on-chain provider registry. A copy
  counts toward redundancy only while its holder's lease is live, and a lease
  is renewed by *observed service*, not self-report; one human's devices count
  as one copy; repair is triggered by use; storing is free while others
  keep no more than 10 GB for you (1 GB of files in ten copies; a tenth of that
  for a person who gives the network less than 12.5 GB of space), and beyond that it
  costs a fee, set aside on the storer's own chain and paid to the people who
  keep the copies for every day a check finds them there. Durability
  under churn is measured in `src/engine/sim/` (index: ARCHITECTURE.md §12.2).
- **Governance** — decided (DECISIONS.md, D30: a vote of active verified humans,
  built into the app, advisory until the attesters are independent) and **not
  built**.
- **Relays** — two cloud relays, rebuilt 2026-12-26, in one provider's single
  zone. A production build needs both up to open an account or recover on a
  fresh device (quorum and Shamir k are both 2). Account creation and recovery
  were tried on them with a real camera on 2026-12-26; the other browser rows
  have not run against them (docs/TESTPLAN.md).

## License

MIT — see [`LICENSE`](LICENSE).
