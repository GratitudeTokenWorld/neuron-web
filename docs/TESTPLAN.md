# Manual E2E test plan — multi-relay dev network

This matrix exercises what the unit suite cannot: live libp2p transport,
cross-relay federation, the camera/liveness pipeline, and multi-browser sync.

**Much of it is no longer manual.** Account creation is automated by the
dev-only synthetic face (`src/core/test-face.ts`), so T8–T10 run unattended
through Playwright — see `.claude/skills/e2e-browser-test/SKILL.md`. What still
needs a human is anything requiring a REAL face through the camera: T1's live
capture, T5/T5.3 recovery (the synthetic path produces no trajectory proof, by
design), and any judgement about how the capture UI actually looks and feels.

**Test proportionately** (PRINCIPLES.md → 4): run the rows a change touches,
not the whole matrix; run the whole matrix before a deploy or a phase boundary.

**Topology under test:** 3 cloud relays (super-node archive + attester each) +
your local dev relay + 2–3 browser profiles.

> ⚠ The three cloud relays are **deleted** (paused 2026-10-17). Rebuild with
> [CLOUD.md → Resume checklist](CLOUD.md#resume-checklist--rebuild-all-three--30-min-most-of-it-waiting) — new IPs, so update this table and the baked addresses then.
> Rows that need no second relay can also run against the local dev relay alone
> with `LOCAL_ONLY=1` (`REQUIRED_ATTESTERS` 1, no cloud dialling).

| Relay | Last IP | peerId | Baked into the client? |
|---|---|---|---|
| relay-1 | `81.181.166.215` | `12D3KooWA72kZDiP46qWmggSmwbm4PSFcou36uGzRPkyRePgg8dn` | yes |
| relay-2 | `80.97.27.220` | `12D3KooWF1y2FfHpkhs4samCdtWFV2RfiZjvAuJ4oV3pUvkwUPbC` | yes |
| relay-3 | `80.97.27.187` | `12D3KooWKE1LeYgrwDq2FtNuAcdVRH3QyoNsquE2BCntKpgk1tZV` | yes (since 2026-09-26) |

## Before you start

All three relays are the **baked defaults** (bootstrap list in `vite.config.ts`,
dev-relay federation in `relay/vite-plugin.ts`), so plain `npm run dev` is enough. A rebuild gets new IPs, so the baked values must be
updated then (CLOUD.md → *Baked addresses*). The env vars below exist to
*override* the targets (e.g. pointing at replacement boxes before the baked
addresses are edited — get peerIds from `curl http://<IP>:9092/relay-info`).
`PEER_RELAYS` *replaces* the dev relay's default list; `BOOTSTRAP_ADDRS` is
*appended* to the baked bootstrap list:

```powershell
npm run dev    # defaults point at relay-1, relay-2 and relay-3

# only to override:
$env:PEER_RELAYS = '/ip4/<IP1>/tcp/9091/p2p/<PEERID1>,/ip4/<IP2>/tcp/9091/p2p/<PEERID2>,/ip4/<IP3>/tcp/9091/p2p/<PEERID3>'
$env:BOOTSTRAP_ADDRS = '/ip4/<IP1>/tcp/9090/ws/p2p/<PEERID1>,/ip4/<IP2>/tcp/9090/ws/p2p/<PEERID2>,/ip4/<IP3>/tcp/9090/ws/p2p/<PEERID3>'
```

Rules that will save you a debugging session:

- **On a desktop, open the app at `http://localhost:5173` — not the LAN IP.**
  `localhost` is a secure context (camera works) that still allows plain `ws://` and
  `http://` to the raw-IP relays. A LAN IP is *not* a secure context, so the camera
  is refused outright.
- **On a phone, the `npm run tunnel` URL is the only option, and it now works.**
  Face capture needs a secure context, so there is no `http://` route to a camera
  on a phone. The tunnel is `https`, which used to block every plain-`http://`
  call to the raw-IP relays as mixed content — silently reducing account creation
  to *"1 of 2 attesters responded"* and leaving the phone with only the
  same-origin dev relay for every archive query. The dev server now proxies each
  bootstrap relay under `/dev-relay/<n>` so both work. ⚠ That proxy is a **dev-only
  workaround that must be deleted before any shipped build, testnet included** —
  CLAUDE.md → *Remove before production*.
- Two "users" = two browser *profiles* (or normal + incognito), so each has its own
  IndexedDB. Same machine is fine.
- Relay logs while testing: `ssh ubuntu@<IP> "pm2 logs neuron-relay --lines 50"`.
  Attestations log as `[Attester] personhood attestation acct=…`, archived blocks as
  `[Archive] Stored …` (with `DEBUG_ARCHIVE=1`).
- Testnet face limit is **3** accounts/face (`FACE_MAX_TESTNET`); mainnet is 1.
  Slots are provisional: a verify that never produces an open block is released
  after 5 min, so abandoned attempts no longer burn the limit.
- A 1–2 account network stays at optimistic `confirmed`, not `final` — committee
  finality needs a real validator population. **Not a bug.**

## T1 — Account creation with 2-of-2 attesters (the previously-broken flow)

The build defaults to `REQUIRED_ATTESTERS=2` (non-LOCAL_ONLY), so account creation
*must* reach two distinct attesters or fail with "Need 2 independent attesters".

> **Expect `4 attestation(s) collected`, not 2** — that is correct, and it
> confuses everyone once. The client attests against the relays it knows —
> the three **baked** cloud relays *plus your auto-spawned local dev relay*,
> which is a full attester with its own key and `signingPub`. `REQUIRED_ATTESTERS` is the
> quorum *minimum*; the client collects from every attester it can reach.
> Browsers never attest — a browser node has no signing key and no
> `/face-verify` endpoint, so a second browser profile adds nothing here.
> Production builds bake only the three cloud relays (no local dev relay), so
> they collect 3, and a build never requires fewer than 2 (`vite.config.ts`
> `requiredAttesters` floors it, whatever `REQUIRED_ATTESTERS` says).
>
> Since v3 the same four relays also each receive a **Shamir share** of the
> account's recovery secret (`[Recovery] share stored … nid=…` in each log).
> Creation **aborts** if fewer than `REQUIRED_ATTESTERS` accept a share — an
> account whose share can never be reconstructed is unrecoverable by
> construction. Creating while a relay is down yields a narrower split; the
> client self-heals it later (SUPERNODE.md → share refresh).

1. Browser A → Create Account → username `alice` → face + PIN enrollment.
   The capture UI shows a **seven-box step tracker** (0 = setup, 1–5 = the five
   actions, 6 = capture; each turns green with a checkmark as it completes), a
   centre-out green bar, a rising tone, and a wireframe guide over the
   (mirrored) feed. Boxes **0 and 6 are the two phases made of three sub-steps**
   (the three depth legs; the three capture samples) and fill a third of the box
   at a time, left to right, so neither looks stalled while you complete three
   separate things. The run ends with box 6 ticked and the bar full at both
   edges (plus the confirmation chime) — held briefly so it can be seen.
   The feed is 90% of viewport width on mobile and 50% of viewport height on PC. It runs a **setup stage** first — frame your
   head ("move closer" / "move back" / "hold your head level"), then a
   **three-leg depth sweep: closer → back → closer** — a white inner ring tracks
   your distance and lands exactly on the dashed target oval at 100% (and
   shrinks back on the "move back" leg), while the two small arrows above and
   below say which WAY to travel: they point and drift **inward** to tighten the
   shot on a "move closer" leg and **outward** to widen it on "move back" (the
   ring is a distance readout, the arrows are the instruction) — which dials in
   the distance
   *and* proves the face is three-dimensional (the perspective must reverse on
   demand, three times); exactly one face must be in shot throughout — then
   a **"relax your face"** baseline taken at that settled distance, then **five
   actions in a random order drawn per enrollment** — smile, open mouth, raise
   eyebrows, close eyes, and a head turn — each animated, each with a 12 s budget and each
   requiring the action to be **held ~0.3 s** (a momentary flicker does not
   count); then **capture** — hold still for 3 samples. The drawn order is
   written to the app log (`challenge sequence …`) — check it differs between runs.
   **Continuity:** from the first action to the last sample your face may not
   leave the frame for more than **1 s** — gaps between stages included. Worth
   testing deliberately: cover the lens for ~2 s mid-sequence and confirm the run
   aborts with "Out of frame or too dark!" rather than continuing.
   (Same message covers a dark room — the detector cannot tell the two apart,
   and a covered lens must stay a failure, so they share one wording.)
   **Anti-spoof checks worth trying:** sliding your body sideways must NOT satisfy
   the head turn (expect "Keep your head in place — turn, don't move"); holding a photo up must fail every
   action. The **setup depth sweep** is the strongest of them — a real head changes
   *shape* as it approaches (the eyes are nearer the lens than the jaw, so they
   magnify faster), while a phone, tablet or print is flat and merely scales.
   Two spoof tests worth running deliberately: (a) hold a face on a phone screen
   and move it toward the camera — size grows, shape does not, expect **"flat
   image detected"**; (b) have a second person step into frame, or hold a photo
   beside your own face — expect **"only one face in frame"**.

   > **(b) is the one that broke.** Until `SOLO_SCORE`, only the setup stage
   > looked for a second face; the actions and capture used `detectSingleFace`,
   > which does not fail on two faces — it returns the highest-scoring one. A
   > live head could perform every action while a photo beside it supplied the
   > enrolled descriptor. Run (b) at **every** stage, not just setup: during an
   > action, during a between-action pause, and during the three capture samples.
   > Each must abort with "only one face in frame".
   >
   > **Limits, so this is not over-trusted:** the detector finds *faces*. It has
   > no concept of a phone, a tablet or a hand — an object only registers if a
   > face is visible on it and scores above `SOLO_SCORE` (0.3). A small, dim, or
   > angled photo can still fall under that bar. The depth sweep, not this gate,
   > is what catches a screen presented *as* the face.
2. During "Contacting relay nodes": expect challenges from ≥2 relays. The status
   log then reads `FaceID: 4 attestation(s) collected` (three cloud relays + the
   local dev relay; fewer means a relay was unreachable — the count, not the
   quorum, is what tells you).
3. **Pass:** account opens; balance = 1,000,000 UNIT.
4. **Cross-relay dedup:** watch every relay's log — each should log the attestation.
   The nullifier from attester #1 is what the open block commits.
5. **Fail signatures to watch for** (the old bugs):
   - `1/2 attestations` → the client couldn't reach attester #2. Check
     `http://80.97.27.220:9092/relay-info` returns `signingPub`, and that the browser
     console shows no CORS error on `/face-verify/challenge` (needs `x-network` in
     `Access-Control-Allow-Headers` — fixed in `624d0d8`).
   - Attestation succeeds but account invisible in Browser B → see T2.

## T2 — Account sync across relays (the "did not sync" bug)

> **Changed by G1 (2026-08-09):** clients no longer ingest the global `accounts`
> topic. Browser A learns about `bob` **on demand** — the explorer search / send
> flow calls the relays' `GET /resolve?username=bob` and verifies the record's
> signature locally. So bob will NOT appear in A spontaneously; he appears when
> A first searches for or sends to him. Sanity-check the endpoint directly:
> `curl "http://81.181.166.215:9092/resolve?username=bob&network=testnet"` (expect
> the JSON record within ~20 s of bob's creation — the owner's publish tick).
> Also expect `[Archive] Stored account record user=…` in relay logs with
> `DEBUG_ARCHIVE=1`.

1. Browser B (other profile) → create `bob` (same face is fine on testnet, limit 3).
2. In Browser A, **search for `bob`** (explorer search) or start a transfer to
   him. **Pass:** bob's account + username resolve in A within ~10 s without
   either browser talking to the other directly (close B's tab first for a
   stricter test: A must get bob's record from a relay `/resolve` and his chain
   from a relay archive, not from B).
3. Reload Browser A (F5). **Pass:** alice persists, balance intact, no re-enrollment.
4. `curl http://81.181.166.215:9092/relay-info` and RELAY2: same `generation`, and both
   relays' logs show bob's open block archived (`[Archive] Stored open …` —
   printed only when the relay runs with `DEBUG_ARCHIVE=1`).

## T3 — Transfer (the "transfers did not work" bug)

Background: a transfer is sender `send` block + recipient `receive` (claim) block.
The recipient claims via the unclaimed-receive sweep (`autoClaimPending`) — the fix
history here is `6ca3d64`, `97e1c9d`, `e99abc4` (claim ordering/replay).

1. Browser A: send 1,000 UNIT to `bob`. **Pass (sender):** alice's balance drops
   immediately; block status `pending` → `confirmed` after the challenge window.
2. Browser B (open): **Pass (recipient):** bob's balance rises without manual action
   within ~15 s (auto-claim sweep).
3. **Offline-recipient variant:** close B entirely; A sends another 1,000. Reopen B
   after a minute. **Pass:** the sweep claims the pending send on startup — balance
   includes it.
   > **How this works post-G1:** the client asks the relays
   > `GET /pending-sends?pub=<bob>&network=testnet` on startup / recovery / every
   > 60 s, then delta-pulls each reported sender's chain (fully verified — the
   > relay's answer is only a hint). Probe it directly with curl if a claim
   > seems stuck. The pre-G1 build found offline sends only by accident: the
   > O(N) accounts firehose taught every device every account, and the startup
   > refresh pulled every chain.
   **Wiped-recipient variant (the 2026-08-09 regression):** close B, A sends,
   then recover bob in a FRESH private window (full wipe). **Pass:** after
   recovery, bob's balance includes the pending send within ~90 s (recovery
   `/pending-sends` check + delta pull + challenge window + sweep), and the
   send's TX appears in bob's explorer (he now holds alice's chain).
4. Reload both browsers. **Pass:** balances identical after reload (claims are
   on-chain, not local state).
5. **Double-spend guard (fraud proofs):** nothing to do manually — but if a balance
   ever *rises* on reload, capture both browsers' logs + relay archives immediately.

## T4 — NFTs (native ownership — this is the "smart contract" surface)

> ⚠ There is **no contract VM to test**: `createDeploy`/`createCall` are deferred
> stubs returning "not available", *by design* (ARCHITECTURE.md rejects a general VM;
> content ownership is native NFTs instead — B1/B2 commits). Test NFTs:

1. Browser A: mint an NFT (content + metadata). **Pass:** NFT appears with alice as
   owner; visible from Browser B after sync.
2. A transfers the NFT to `bob`. **Pass:** ownership flips in both browsers;
   same-browser receive works (`97e1c9d`); bob can see/render the content.
3. B burns it (if UI exposes burn). **Pass:** gone from both.
4. Reload both. **Pass:** ownership state survives.

> **All three face flows share one anti-spoofing path** (`challengeAndCapture`):
> account creation, **recovery** (T5) and change-face (Security settings) each run
> liveness → 3 random challenge actions → 3 capture samples under one presence
> guard. Recovery is the one that hands over the keys and the key-blob is public
> by design, so it gets the same treatment as enrollment — expect the full
> sequence when testing T5, not just a face scan.

## T5 — Recovery after wipe (redundant durability)

> **Changed by the v3 custody split (2026-08-15) — the whole flow needs a
> re-run.** Accounts are sealed under face+PIN+**recovery share**; the share is
> **Shamir 2-of-n across the attesters**, so recovery must satisfy **two**
> relays. Each draws its OWN ordered action sequence
> (`POST /recovery-share/challenge`) and the capture performs both back to back
> in one presence-guarded session — so on a fresh device expect a **longer
> sequence than enrollment** (setup + 3 actions per relay + 3 capture samples),
> with the drawn sequences written to the app log. The old keyblobs gossip is
> gone: the blob arrives via `GET /keyblob`. Watch the relay logs — expect
> `[Recovery] share released acct=… x=N` on at least two relays, and
> `[Recovery] release DENIED … (trajectory rejected: …)` on a refused attempt.

1. Browser B: note bob's balance. Wipe site data completely (DevTools → Application
   → Clear storage), or use a third profile.
2. Recover bob: username + face + PIN. **Pass:** account restores with full balance
   and history — key-blob via `GET /keyblob`, share released after the relay-side
   face match, chain from the delta archive. Do this once with relay #1 stopped
   (`pm2 stop neuron-relay`) to prove recovery survives losing a custodian;
   restart afterwards. Each relay holds a **Shamir fragment**, not the share
   (`src/core/shamir.ts`, 2-of-n — 2-of-4 on the full dev stack), so "relay #2
   alone" is not enough — with #1 down, the two releases come from any two of
   relay #2, relay #3 and the local dev relay. A single reachable relay recovers only accounts
   whose split fell back to the legacy full-secret record.
   **New negative checks, run deliberately:**
   - Wrong-face release: have a second person attempt bob's recovery with the
     right username + PIN. **Pass:** "No relay released the recovery share:
     face does not match this account", relay logs `release DENIED`, and after
     3+ attempts the relay answers with a lockout (`locked - try again in Ns`) —
     wiping the browser must NOT reset that timer (it lives on the relay).
   - **Photo release (the attack the trajectory gate closes):** hold a printed
     or on-screen photo of bob and attempt recovery with the right PIN. It should
     fail at the capture stage (the depth sweep or an expression it cannot
     perform); if a photo ever gets past the client, the relay must still refuse
     with `trajectory rejected: …`. **Pass:** no share released, either way.
   - **One relay down still recovers** (Shamir any-2-of-4: three cloud relays +
     the local dev relay): stop one cloud relay, recover — any two of the three
     survivors supply the shares. For a stricter check stop two cloud relays, so
     the last cloud relay + the local dev relay must both release.
     **Pass:** recovery completes.
   - PIN-only offline attack is dead by construction (pinned by the v2-control
     test in `src/core/face-match.test.ts`) — nothing to test manually.
3. **PIN change / face change on a fresh device** (v3): both require the cached
   share, so straight after a wipe they must refuse with "run Recover Account
   once" — and work again after one successful recovery. **Pass:** both
   behaviours observed.
3. **Recover under DIFFERENT lighting from the one you enrolled in** — this is the
   case that used to fail, so it is now part of the pass condition, not a bonus.
   Enroll a fresh account in a dim room (lamp off, curtains drawn), then recover it
   in good natural light, and once the other way round. **Pass:** both recover.

   > **Verified 2026-08-15, both directions:** dim → natural light `distance=0.295
   > margin=0.155 PASS`; bright → dim `distance=0.285 margin=0.165 PASS`. Both
   > measure ~0.51 quantized, so both failed before the fix. The two agreeing to
   > within 0.01 is the point — a lighting change costs a stable ~0.29 either way.

   > Recovery compares the live scan to the stored canonical on **raw** descriptors
   > at 0.45 — the same threshold the relay's Sybil check uses. It previously
   > compared the *quantized* pair, which enforced ~0.21 raw and made a dim-room
   > account unrecoverable in daylight by its own owner (`src/core/face-match.test.ts`
   > pins the regression). Existing accounts need no migration: the stored
   > descriptor never changed, only the gate.
   >
   > With `localStorage.neuron_debug = '1'` the flow logs two `[face]` lines that
   > must be read together — enrollment quality, and the distance recovery
   > actually decided on:
   >
   > ```
   > [face] enroll quality spread mean=… max=… (warn 0.23, reject 0.45) luma=…
   > [face] recovery match distance=… threshold=0.45 margin=… PASS/FAIL
   > ```
   >
   > **The second line is the one that matters.** Capture it for every recovery,
   > passing or failing: a threshold can only be judged against the spread of
   > distances real successes produce, and a bare failure cannot distinguish a
   > stranger (~0.9) from the owner missing by a hair (0.46).
   >
   > Enrollment spread does **not** track lighting — measured 2026-08-15, a dim
   > room with a phone flashlight scored *better* (max 0.150) than decent natural
   > light (0.154), and luma read 147 vs 172 because auto-gain hides darkness. So
   > `ENROLL_SPREAD_LIMIT` stays a backstop against captures that cannot work at
   > all, not a lighting gate. A rejected capture shows *"The captures of your face
   > did not agree with each other"* and enrolls nothing.

## T6 — Username uniqueness + face limit

1. Third profile: try creating another `alice` (different face if you have a
   volunteer; same face otherwise). **Pass:** rejected — username already attested
   (`6f6317b`, per-human `nid` claim `5befd13`).
2. Create accounts with the same face until the testnet limit (3) is exceeded —
   the 4th must be rejected. **Pass:** attester returns the face-limit error and
   the client shows it cleanly.
   Note the count is **per relay** (each keeps its own face DB), so a create that
   reaches only one attester leaves the two boxes' counts out of step; check both
   if the rejection point surprises you.

## T7 — Operators & reset (do this LAST)

The first 3 accounts attested by a fresh relay become its operators (`.relay-operators.json`).

1. `curl http://81.181.166.215:9092/relay-info` → `operators` contains alice (first 3).
2. From a *non*-operator profile: Reset Testnet. **Pass:** relays ignore it (only
   that browser clears + resyncs).
3. From alice (first account in that browser): Reset Testnet. **Pass:** every relay
   wipes (`[Archive] WIPED by operator` on the ones that received it,
   `WIPED by` the peer follower on the rest within ~60 s), `generation`
   increments on every `/relay-info`, and every open browser clears on next
   refresh.

## Running T8–T10 in a sitting: compressed timing

At production timing the lease is 12 hours and a settlement period 30 days, so
T8's grace step and T9 step 5 are untestable in one session.
`STORAGE_TIMING=fast` divides every storage duration by 120 — 2-minute tick,
12-minute epoch, 6-minute lease — leaving every ratio identical, so the rules
exercised are the rules that ship. (The tick was the heartbeat interval; the
heartbeat is gone since 2026-09-22 and the unit was renamed `STORAGE_TICK_MS`.
Since 2026-09-23 the profile is honoured only under `vite serve`, so a build can
no longer ship it.)

```powershell
# 1. WIPE FIRST. Settlement periods are floor(ts / period), so an existing
#    chain's period numbering is meaningless under the other profile.
#    (Relay side: docs/SUPERNODE.md → Resets. Client side: clear site data.)
# 2. Restart the dev server. BOTH devices load from it, so both get the profile.
$env:STORAGE_TIMING = 'fast'; npm run dev

# `VAR=x cmd` is bash-only and sets NOTHING in PowerShell. In Git Bash use:
#   STORAGE_TIMING=fast npm run dev
# `$env:` persists for the window: Remove-Item Env:STORAGE_TIMING to undo.
# 3. Restart the tunnel too if a phone is testing — `npm run tunnel` mints a NEW
#    trycloudflare hostname each start, and a phone left on the old URL fails
#    every same-origin archive query with ERR_NAME_NOT_RESOLVED.
npm run tunnel
```

**Confirm before testing, two ways:** the app log shows
`⚠ Storage timing: FAST (2min tick / 12min epoch / 6min lease) — dev only, must
match on every device` at startup (production logs `Storage timing: production
(…)`, so the absence of a line is never the signal) — on the phone too, so no
DevTools needed — and the Storage tab shows a `⚠ Timing  fast (2m tick)` chip.
Both must appear on *both* devices. If one is missing it, that device is on
production timing and disagrees with the other about which settlement periods
exist, so it rejects the other's `storage-settle` blocks mid-chain, and its
leases run 120× longer — the two will look like they are on different
networks, because in the way that matters they are.

Timings below are written at production values; divide by 120 under `fast`
(4h tick → 2min, 24h epoch → 12min, 12h lease → 6min).

⚠ **Keep the phone tab foregrounded and the screen awake.** A mobile browser
throttles a hidden tab's timers to a crawl, which stops the 20 s re-publish —
the only backstop for a gossip message that raced the mesh and was dropped. A
provider registered on a backgrounded phone can stay invisible to the entire
network, because every other device learns providers by ASKING the archives and
no archive ever received the block. Returning to the foreground now re-publishes
(`Foreground after Ns — re-publishing local state` in the app log), but under
`fast` timing a 6-minute lease also lapses while you are away, so the tab being
visible is part of the test setup, not a nicety.

## T8 — Storage provider lifecycle (REWRITTEN 2026-09-23 — automated steps passed 2026-09-26, local-only)

> **Rewritten for the post-heartbeat code.** The old T8 tested a heartbeat
> interval, `RATE/DAY` / `UPTIME` columns and a per-epoch reward — all deleted
> 2026-09-22 (DECISIONS.md #29/#40). Its ☑ in the result log is for that
> deleted flow. What replaced them: the lease is **observed service**
> (`CustodyLiveness`), a new provider is live for one **joining grace** window
> (`MAX_OFFLINE_MS`, 12 h / 6 min fast) so joining is possible, routing details
> ride a signed off-chain **presence beacon**, and payment is reader-signed
> receipts settled automatically (not covered here — see the gap at the end).
>
> **Automated:** `e2e/provider-lifecycle.spec.ts` (rewritten 2026-09-23 —
> register → discovery → deregister → re-register) covers steps 1–4. Its step 4
> checks only that the provider reappears in its **own** table, not on the
> other device. Step 5 (the joining grace is not reset by a re-register) is not
> in the spec — waiting out a lease there is too slow — and is pinned by
> `src/engine/content/provider-ledger.test.ts` instead.

Two devices, each with an account. Run under `STORAGE_TIMING=fast` so step 5
fits in a sitting (`LOCAL_ONLY=1` + `TEST_FACE=1` + `E2E_RELAYS` if the cloud
relays are not restored — T9 has the stack line).

1. **Register.** Storage tab → pick an account, capacity, Serve.
   **Pass:** toast `Registered as storage provider: N GB`, the status line
   counts down `Announcing presence in Ns…` and ends
   `✓ Announced — you are now discoverable to peers`, and the app log shows
   `Presence announced for <username>`. The own-provider panel shows the
   declared GB with `empty — declared capacity earns nothing`, and latency `-`
   (nothing has been fetched from you yet).
2. **Discovery.** On the *other* device, open the Storage tab (opening it
   re-asks the archives). **Pass:** within ~15 s the first device appears in
   the provider table — columns **Provider / Capacity / Status / Latency /
   Spot Check / Score** — with its capacity, **Status `serving`** (a fresh
   registration is inside its joining grace, so the lease is live), and `—` in
   Latency, Spot Check and Score. Those dashes are correct: this node holds none
   of the other's chain and has fetched nothing from it; hovering says which.
   Bytes held / country, if shown, come from the signed presence beacon.
   Discovery is `GET /providers` — it does **not** arrive by gossip; the two
   accounts are almost certainly in different shards.
3. **Deregister.** Stop Serving on the first device. **Pass:** its row
   disappears on both devices — the other within one discovery poll (or at
   once on reopening the Storage tab). It must **stay** gone: `/providers`
   serves the `storage-deregister` as a tombstone, because clients take the
   union across relays and one relay still serving the stale register would
   otherwise resurrect it (found in the old T8 step 4, 2026-08-16).
4. **Re-register.** Serve again on the same account. **Pass:** it reappears on
   the other device within a poll, Status `serving` while the ORIGINAL grace
   window is still running.
5. **Re-registering does NOT reset the joining grace.** Register, keep the
   provider unread (upload nothing to it, so no spot check or read ever
   succeeds), and wait past one lease window from the **first** registration
   (6 min under `fast`), deregistering and re-registering along the way.
   **Pass:** on the registering device the provider reads **`(lapsed)`** once
   the window from the first registration has passed, however recently it
   re-registered — `firstRegisteredAt` is durable across a deregister
   (`ProviderLedger.durable`), so a deregister/re-register cycle cannot keep an
   unobserved provider live forever (the same reset once banked a day's
   heartbeat uptime in a minute). Then have the other device fetch something
   from it (T9 step 1 does this): a successful read is evidence, and Status
   returns to `serving`.

   > ⚠ **Known gap, check it rather than assume it:** an observer only learns a
   > provider's registration time from the **latest** register block
   > (`provider-discovery.ts` sets `registeredAt: reg.timestamp`). A device that
   > first discovers the provider *after* the re-register — a fresh profile, or
   > one reloaded since — therefore starts a fresh grace for it and shows
   > `serving`. Record what each device shows; a mismatch is this gap, not a
   > test failure.

**Not covered — separate row needed:** automatic settlement (`storage-settle`:
reader receipts → minted credit − storage burn, spread by `settlementSlot`,
floored at zero). No manual claim path exists to press, and no TESTPLAN row or
E2E spec exercises settlement end-to-end yet.

## T9 — Publish handoff and repair (passed 2026-09-26, local-only — see the result log)

Lease + repair and the publish handoff landed 2026-08-15. Everything below is
observable in the console; the policy itself is unit-tested
(`src/engine/content/custody.test.ts`, `src/engine/sim/repair.test.ts`), so what
this checks is the WIRING — which is the half no test covers.

**Automated:** `e2e/custody.spec.ts` (`npm run e2e`). The spec **creates its own
accounts** — no face capture, no fixture — using the dev-only synthetic face
(`src/core/test-face.ts`). Run the stack as:

```powershell
$env:LOCAL_ONLY = '1'; $env:TEST_FACE = '1'; $env:STORAGE_TIMING = 'fast'; npm run dev
# second window, for the specs (T8–T10):
$env:E2E_RELAYS = 'http://localhost:9092'; npm run e2e
```

`E2E_RELAYS` is the list of archive bases the specs query (`e2e/device.ts`
`RELAY_BASES`); its default still names the three deleted cloud boxes, and each
unreachable base costs a connect timeout per poll round — enough to push the
file-index specs past their test timeout. Set it to the local relay while the
cloud relays are deleted.

`LOCAL_ONLY` is not optional for repeated runs: the cloud relays cap attestation
at 24 per IP per 24 h, and once that is spent every creation fails with
`only 0 attester relay(s) responded`. The local relay exempts local IPs and
`LOCAL_ONLY` drops `REQUIRED_ATTESTERS` to 1, so it alone satisfies the quorum —
and test traffic stops spending the shared relays' Sybil quota. The spec skips
itself on the production clock rather than asserting something unreachable.

Devices: A (uploader) and B (registered storage provider, serving) — **plus C
for steps 1 and 3** (step 3 needs a completed handoff before A releases its
copy). `MIN_REPLICAS` is 2 and the uploader is never one of them
(authorship is not custody), so on a two-account network `Handoff complete` can
never be logged: the handoff needs the uploader plus TWO other live providers.
That is the rule working, not a bug, but it makes those steps unreachable with
two devices — this header said two because it predates the decision.

1. **Handoff completes.** On A, upload a small file to the Storage tab.
   **Pass:** `[StorageManager] Cache request published…`, then B logs
   `[StorageManager] Cached …`, and A logs
   `Handoff complete for <cid>… (N live holders) — safe to close`.
   The count is **live** holders — B must have a current lease for it to rise.
2. **Staging is durable.** Stop B (or upload while no provider is live). **Pass:**
   A logs `… is STAGING on this device only` and the CID is still retried after a
   **page reload** — the record is persisted, not in memory. Start B: the retry
   loop hands it over and the handoff-complete line appears without a re-upload.
   (Before this, closing the tab right after an upload destroyed the content.)
3. **Repair on read failure.** With the file replicated (A + two providers, B
   and C, as in step 1), wait for A to release its own copy — A logs
   `Released own copy of <cid>… — N live holder(s) have custody (authorship is not custody)`
   (N ≥ 1; a release against 0 live holders is a failure). Then stop **both** B
   and C and open the file on A by CID. **Pass:** the read fails and A logs
   `Read failed for <cid>… — repairing now (N live holder(s))` and immediately
   re-replicates rather than waiting for a timer. Nothing should be polling B in
   the meantime — repair is triggered by USE, not by watching.
4. **One flaky fetch is not data loss.** Watch a spot-check round while B is
   briefly unreachable (e.g. its relay reconnects). **Pass:** no eviction on the
   first failure; only a second consecutive failure logs
   `Evicting <pub>… from <cid>… after 2 consecutive failures`. A single failure
   followed by a success must leave the holder set unchanged.
   ⚠ **Not really tested yet.** The spec's only check for this step is
   `none(/Evicting .* after 1 consecutive failure/)`, which can never fail:
   eviction fires only at a streak of ≥ 2 (`FAILURES_BEFORE_EVICTION`), and the
   line always says "failures". Run this step by hand until the spec drives a
   real flaky-then-recovered holder.
5. **Rejoin past the lease KEEPS (reversed 2026-09-21).** It used to discard;
   it now retains the bytes as uncounted spare redundancy and says so
   (`keeping N CID(s) as uncounted spare redundancy`). The lapse still stops
   the copy COUNTING toward `REDUNDANCY_TARGET` — that is step 6 — it just no
   longer deletes redundancy the network paid to create. Space is reclaimed
   under real pressure (`planEviction`), never on a clock. (A restart here means a restart: a
   browser profile that keeps its IndexedDB. A context re-opened from a saved
   session alone is a *wiped* device holding the same keys, and it has nothing
   to discard, so the step would pass without testing anything — the spec uses
   a persistent `userDataDir` for this reason.) Stop B for more than one lease —
   **12 h at production timing, 6 minutes under `STORAGE_TIMING=fast`** — then
   start it. **Pass:** B logs
   `Rejoin <pub>…: lease lapsed … ago (max …) — keeping N CID(s) as uncounted spare redundancy`,
   its stored bytes are **unchanged** (nothing is deleted — N matches what it
   held before stopping), and it goes on serving them. Restarting B inside the
   lease instead logs nothing for the rejoin (`lease live — keeping all N
   CID(s), no re-transfer needed` is the plan's reason, printed only on a lapse)
   and likewise deletes nothing. The lease is now measured from B's last
   **observed service** (or its registration if never read), not from a
   heartbeat — `ProviderLedger.leaseClock`.
6. **Lapsed holders stop counting.** While B's lease is lapsed (and before B
   returns), open A's Storage tab and find the file's row in the content
   library by **filename** (the CID cell is elided). **Pass:** the holders cell
   reads `0 live (N ever)` — the count that drives repair is live leases, and a
   holder that once confirmed is explicitly not one. (Do not wait for the
   `Re-replication: … at 0/10 live` log line: the loop returns early when no
   provider is live, so in this state it never prints.)

## T10 — File index is no longer global (passed 2026-09-26, local-only — cross-relay steps unrun)

The last `O(N)` in storage closed 2026-08-15: clients used to ingest and persist
a record for every file on the network. `GET /files` was deployed to the cloud
relays before they were deleted, and any restore at current HEAD includes it.

**Automated:** `e2e/file-index.spec.ts`. Note the timing this row depends on:
the first file announcement is fire-and-forget, and the recovery is a
re-announce 5 s after start, 3 s after a peer connects, and then **every 5
minutes**. A freshly uploaded file can therefore take a full interval to reach
an archive — allow for it rather than treating the gap as a delivery bug.

1. **Archives answer.** `curl "http://81.181.166.215:9092/files?network=testnet"`
   **Pass:** `{"records":[…],"total":N}` on every relay; `total` is that
   archive's own count, not a network figure. ☑ **Verified 2026-09-20** on both
   cloud boxes.
2. **A client holds only its own.** On device B (which owns no files), note the
   Storage tab's content library, have A upload a file with a distinctive
   filename, wait ~20 s, and look again (`node` is not exposed on `window`, so
   there is no console check). **Pass:** B's library gains no row and does not
   contain A's filename, while A's library does and the upload is visible in
   `/files` on the relays.
   Before this change B would have held A's record.
3. **The migration runs once.** On a device that ran an older build, watch the
   startup log. **Pass:** `Dropped N foreign file record(s) — the index is
   own-files-only now`, once, and 0 on the next start (the IDB store is the
   thing that had to be emptied; filtering live gossip alone would have left it).
4. **The stat is honest.** Storage tab → the chip reads **Files (archived)** and
   shows `—` until an archive answers, never `0`.
5. **Withdrawal propagates.** Delete a file on A. **Pass:** `/files?cid=<cid>`
   on every relay returns the record with `"removed":true` (a tombstone, not an
   absence — a holder has to be able to *learn* the file was withdrawn).

## Findings from the first automated T9/T10 run (2026-09-20)

Three things the runs surfaced that are **decisions, not test bugs**. None is
actioned — they need Lucian's call.

1. **A handed-off publisher never drops its copy.** ☑ **FIXED** — it now
   releases once holders have *proven* custody (a receipt is a claim; the
   holders are asked to produce the bytes first). Original text follows.

    The custody rule says the
   publisher "keeps no copy by default and is not automatically a replica", but
   the implementation only stops COUNTING it: handoff logs `safe to close`,
   emits `storage:handoff-complete`, and nothing deletes the bytes.
   `clearCached()` will not either — its doc comment says it "Leaves own
   uploaded blocks intact". Because `repairOnReadFailure` returns early for any
   node that does not own the cid, the only node that can trigger repair is the
   one that always holds the content, which makes **T9 step 3 unreachable as
   written**. Either the publisher should drop its bytes after handoff (matching
   the rule, and freeing the disk), or the rule and this step should say the
   publisher keeps an uncounted cached copy.

2. **An account's archive record can regress to a stale balance.**
   `saveAccount` republishes a caller-supplied object and stamps a monotonically
   increasing `_version`; the relays resolve conflicts by highest version. Two
   accounts created seconds apart: one settled at `_version=1, balance=1000000`,
   the other at `_version=3, balance=0` — the later record carrying LESS state.
   Whether `/resolve`'s balance is load-bearing for any client decides how much
   this matters.

3. **A file's first announcement can be lost.** It is fire-and-forget; published
   into a mesh with no subscriber it is simply dropped, and the only recovery
   was the 5-minute re-announce. An announcement is now *verified* against an
   archive and re-published if absent (four bounded attempts), so a miss says so
   instead of being silent.

   **Correction (2026-09-21):** the "archive never received it" failures that
   originally motivated this were NOT a delivery problem. `uploadFile` in the
   E2E harness scraped the CID from `distributeContent: cid=${cid.slice(0,20)}…`
   — a **truncated** 20-character prefix that looks exactly like a CID and
   matches nothing. Every lookup keyed on it missed silently: `/files?cid=`
   never matched (read as "the archive doesn't have it") and
   `trackedCids.get()` found no entry (read as "repair is broken"). With the
   full CID, T10 step 2b passes in **1.2 s**. The verify-and-retry is still
   worth having — the failure mode it closes is real — but it was not the cause
   of anything observed here. A truncated identifier that still parses as one is
   a nasty failure shape; the helper now reads the CID from the result panel and
   rejects anything under 40 characters.

## Result log

| # | Test | Result | Notes |
|---|------|--------|-------|
| T1 | 2-attester account creation | ☑ | Re-verified 2026-08-15 on v3: 3 attestations (2 cloud + local dev relay) and a **2-of-3 Shamir split** stored on all three (`[Recovery] share stored` ×3, x=1/2/3) |
| T2 | Cross-relay account sync | ☑ | Through G1 `/resolve` (on-demand, not spontaneous) |
| T3 | Transfers + offline claim | ☑ | Through G2 `/head-proof` packets; offline **and** wiped-recipient variants |
| T4 | NFT mint/transfer/burn | ☑ | Re-verified 2026-08-10 incl. the A→B→A round trip: ownership sticks across refreshes and the claim lands without one. Discovery via inbox signal + `/pending-sends`; claims verify transfer packet + `/token` mint proof |
| T5 | Recovery after wipe (1 relay down) | ☑ | **Fully green on v3, 2026-08-15**, all four sub-checks. (a) Fresh-device recovery via the face-gated release with all three custodians up — used local x=1 + cloud x=2 and never contacted the third, proving any-2-of-3. (b) Same with relay-2 stopped: `distance=0.158 margin=0.292 PASS`. (c) Photo attempt fails at the action steps before the relay gate is reached; a scripted motionless proof is refused server-side with `ratio 0.02 below 0.9`. (d) **Lockout survives a browser wipe:** 5 scripted bad releases armed a 2-min per-account backoff on all three relays; a completely wiped profile then performed both relay-drawn sequences correctly and was still refused with `locked - try again in 27s`. Note hammering during a lockout does NOT extend it (429 returns before the counter), so escalation costs the attacker real waiting: 3 free, then 30s, 2m, 8m, 32m… to 24h |
| T5.3 | Recovery across a lighting change | ☑ | Both directions verified 2026-08-15: dim→light `0.295`, bright→dim `0.285`, threshold `0.45` (~0.51 quantized — both would have failed before the fix). Pre-v3 run, but the biometric gate it measured is unchanged by v3 |
| T6 | Username uniqueness + face limit | ☑ | Slot counts zero on an operator reset, `nid` preserved |
| T7 | Operator-gated reset | ☑ | Exercised repeatedly in dev (epoch propagates relay→relay in ~60 s) |
| T8 | Storage provider lifecycle | ☑ (steps 1–4, local-only) | **Passed 2026-09-26** (`e2e/provider-lifecycle.spec.ts`, rewritten 2026-09-23) on `LOCAL_ONLY` + `TEST_FACE` + `STORAGE_TIMING=fast` with `E2E_RELAYS=http://localhost:9092`: register, discovery via `GET /providers` with `—` for what the observer cannot know, deregister removes it, re-register brings it back (own table only). Step 5 is unit-pinned (`provider-ledger.test.ts`), not run in the browser; cross-relay discovery unrun while the relays are deleted. The ☑ that stood here before was for the **deleted heartbeat/reward flow** and says nothing about the current one; kept for the record: ALL STEPS PASS (2026-09-21, `e2e/provider-lifecycle.spec.ts`): register shows declared capacity and a **zero** rate (capacity earns nothing — you are paid for bytes held), the other device discovers it via `GET /providers` and renders `—` for everything it cannot know, an immediate second heartbeat is refused with `interval not reached (next in 2min)`, re-registering after a deregister is **still** refused (the clock does not reset), and the reward issues non-zero one epoch behind with a duplicate claim refused. Two things the run taught: steps 1/3/4 must be ONE ordered test (the interval is 2 min under `fast`, so split up the "early" heartbeat is no longer early), and the reward needs bytes worth paying for — `1000 × storedGB × counted/6` truncates to zero below ~1 MB held |
| T9 | Publish handoff + repair | ☑ | **Re-passed 2026-09-26** local-only (see the note below; step 4 vacuous). **ALL STEPS PASS** (2026-09-21, `e2e/custody.spec.ts`). Step 1 needs **three** accounts (MIN_REPLICAS is 2 and the uploader never counts itself). Steps 3+4 were unreachable for three separate reasons, all now fixed — the publisher never dropped its copy, the availability check inherited a 10-minute deadline, and the repair trigger was keyed on "nothing came back" rather than "content unavailable". Step 6 is read off the RENDERED holder count (`0 live (1 ever)`) instead of a log line behind an early return and a backoff. Run steps 5+6 isolated (`-g "steps 5"`) if a full-file run stalls on account creation |
| T10 | File index is no longer global | ☑ | **Re-passed 2026-09-26** local-only (one relay — the "every relay" halves unrun). **ALL STEPS PASS** (2026-09-21, `e2e/file-index.spec.ts`): archives answer with their own `total`, a client holds only its own files, the one-time migration drops a planted foreign record once and not again, the chip reads `—` rather than a bare 0, and a withdrawal lands as a `removed:true` tombstone. The earlier "archive never received it" failures were a **truncated CID in the harness**, not delivery — step 2b now passes in 1.2 s |
| — | Mobile capture (part of T1) | ☑ | 2026-08-15: account created on a phone through the tunnel. Required three fixes — the capture guide was letterboxed on a portrait feed, close-eyes was unpassable below ~8 fps, and the attesters were unreachable over `https`. Face flows had never been run on a phone before |

> **⚠ T1 needs a real-camera re-run** after `9ccd1ae` (liveness logic fixes the
> synthetic face cannot exercise): close-eyes must still pass promptly on a
> laptop and a slow phone (watch `[face] eyes … closure=…ms held=` for restarts
> mid-hold); the close-eyes bar now stays empty until the eyes are about
> half-closed, then fills over the 500 ms hold; a user who does not finish the
> depth sweep in 60 s now fails with "Could not set up the camera…" instead of
> passing — check that is rare.
>
> **2026-10-17, final run after all eight splits and the follow-up fixes
> (`8420c18`): 23/23 passed in one run (18 min)** on the local-only stack.
> Two earlier failures that day were real: the E2E helper reused one synthetic
> face per name (the 4th "alice" hit the 3-per-face cap), and an owner could
> never confirm its own withdrawal (its archive probe dropped tombstones).
>
> **2026-10-17, after the UI / storage-manager / relay splits:** the full suite
> (23 tests) on the same local-only stack — 22 passed in 31.8 min; T9 steps 3+4
> timed out in its `beforeAll` (account setup past 15 min, the known late-run
> creation stall) and **passed alone in 2.7 min** (`-g "steps 3"`). Live probes
> against the three rebuilt cloud relays: `g1-resolve-smoke` 75/75,
> `backfill-smoke` all pass. Cross-relay browser rows still unrun.
>
> **T8, T9, T10, `storage-ui` and `smoke` passed 2026-09-26** — the first run
> after the heartbeat deletion and the 2026-09-23 changes — on a local-only
> stack (`LOCAL_ONLY=1`, `TEST_FACE=1`, `STORAGE_TIMING=fast`, specs run with
> `E2E_RELAYS=http://localhost:9092`). One relay, so every **cross-relay**
> sub-step is still unrun: cross-relay provider discovery, T10 steps 1 and 5
> "on every relay", and propagation between archives. T9 step 4 passes only
> vacuously (see the ⚠ under that step).

**Automated pre-check.** Before the manual matrix, run the live probe — it
covers everything about the archive API that does *not* need a face:

```sh
npx tsx scripts/g1-resolve-smoke.mts    # 75 checks (20 per relay × 3 + 15); expect ALL CHECKS PASSED
```

It publishes a signed account record and a real signed sender chain to relay-1
only, then asserts every relay in its list (relay-1..3, via federation) resolve the record, reject a
forged higher-`_version` one, report the pending send addressed to an offline
recipient with the right `headIndex`, and serve a `/head-proof` packet that
verifies. A failure here means the manual run will fail too — fix it first.

> Re-runs require the cloud boxes to exist (restore per CLOUD.md) and to run
> current code: per box `git pull && npm ci && pm2 restart neuron-relay`
> (`npm ci`, not `npm install`, so the lockfile is never rewritten on the box),
> then check `pm2 jlist` restart counts again after >60 s — see CLAUDE.md relay
> caution. If you ran a
> manual (non-operator) wipe, bump the generation and zero the face counts on
> **one** relay per SUPERNODE.md → *Resets*; the follower carries it to the rest.

File failures with: browser console log, `pm2 logs` from every relay, and which
browser/profile was which account.
