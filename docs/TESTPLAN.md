# Manual E2E test plan — multi-relay dev network

This matrix exercises what the unit suite cannot: live libp2p transport,
cross-relay federation, the camera/liveness pipeline, and multi-browser sync.

**Much of it is no longer manual.** Account creation is automated by the
dev-only synthetic face (`src/core/test-face.ts`), so T8–T10 run unattended
through Playwright — see `.claude/skills/e2e-browser-test/SKILL.md`. What still
needs a human is anything requiring a REAL face through the camera: T1's live
capture, T5/T5.3 recovery through a judged session (the synthetic path
replaces the session with the dev route — `e2e/recovery.spec.ts` covers the
plumbing and the release match only), and any judgement about how the capture
UI actually looks and feels.

**What each row needs, and where it stands:**

| Rows | Needs | Status |
|---|---|---|
| T1, T5, T5.3 | a **real camera**, and (for the 2-attester quorum and the 2-of-n share split) at least **two relays** | old client-judged flow last green 2026-08-15. Since D14 (2026-12-20) liveness is judged on the relays: T1 and T5 were run by Lucian on 2026-12-26 on the rebuilt relays (◐, results in the private repo, D0b.9); still to run: a mask, a phone, the five-run pass rate, the spoofs |
| T2, T3, T4, T6, T7 | a real camera for account creation by hand; their cross-relay halves need the cloud relays | last green 2026-08; **cross-relay halves unrun against the relays rebuilt 2026-12-19** (only the two live probes have run on them) |
| T8, T9, T10 | nothing but the local stack (`npm run e2e`) | green, **local-only** — every "on every relay" sub-step unrun. Whole suite in one go 23/23 on 2026-10-17; latest per spec in the Result log (T9 4/4 through 2026-12-21) |

**Test proportionately** (PRINCIPLES.md → 4): run the rows a change touches,
not the whole matrix; run the whole matrix before a deploy or a phase boundary.

**Topology under test:** 3 cloud relays (super-node archive + attester each) +
your local dev relay + 2–3 browser profiles.

> Two cloud relays were rebuilt on 2026-12-28 and a third added on 2027-01-01 ([CLOUD.md → Relay boxes](CLOUD.md#relay-boxes)). A rebuild gets new IPs, so
> update this table and the baked addresses then ([CLOUD.md → Rebuild checklist](CLOUD.md#rebuild-checklist)).
> A production build needs any **two** of the three for account creation
> and fresh-device recovery. Since D14 the local dev relay takes no part in a
> non-`LOCAL_ONLY` creation: only the baked relays can judge and spot-check, and
> the recovery share goes to those (T1).

| Relay | IP | TLS hostname | peerId | Baked into the client? |
|---|---|---|---|---|
| relay-1 | `185.104.183.48` | `185-104-183-48.nip.io` | `12D3KooWMawuZnCVxwjmY16rUGf3rsrUxBvGmiMsXuViQQdsPTU3` | yes (wss) |
| relay-2 | `185.104.181.231` | `185-104-181-231.nip.io` | `12D3KooWPsXCMBPtiaoJD6LGY3yHZZ1Dpdsf3ZzKCseRWqjYHZKu` | yes (wss) |
| relay-3 | `185.104.181.53` | `185-104-181-53.nip.io` | `12D3KooWJAfRc2Xh4gkfparoWwAFbEVUyRXzHGMrb1TP7W1dBVcL` | yes (wss) |

## Before you start

**With the cloud relays up**, plain `npm run dev` is enough for the manual
rows: both are the baked defaults (bootstrap list in `vite.config.ts`,
dev-relay federation in `relay/vite-plugin.ts`). The automated rows (T8–T10)
run **standalone** with `LOCAL_ONLY=1` — repeated runs would spend the cloud
relays' per-IP attestation cap (see T9) — and so does anything while a cloud
relay is down (PowerShell; `VAR=x cmd` is bash-only and sets nothing here):

```powershell
npm run dev                                              # manual rows, real camera (cloud relays + local)
$env:LOCAL_ONLY = '1'; $env:TEST_FACE = '1'; $env:STORAGE_TIMING = 'fast'; npm run dev   # T8–T10, standalone (wipe first)
```

`LOCAL_ONLY=1` bakes no bootstrap relays, gives the dev relay no peers and
lowers the dev-server quorum to 1 attester, so the one local relay is the whole
network: it attests, archives and holds the single (unsplit) recovery share.
Anything that says "every relay", "cross-relay" or "2-of-n" below cannot be
answered by that stack.

The env vars below only *override* the baked targets — e.g. pointing at
replacement boxes before the baked addresses are edited (get peerIds from
`curl https://<a-b-c-d>.nip.io/relay-info`). `PEER_RELAYS` *replaces* the dev relay's
default list; `BOOTSTRAP_ADDRS` is *appended* to the baked bootstrap list:

```powershell
$env:PEER_RELAYS = '/ip4/<IP1>/tcp/9091/p2p/<PEERID1>,/ip4/<IP2>/tcp/9091/p2p/<PEERID2>'
$env:BOOTSTRAP_ADDRS = '/ip4/<IP1>/tcp/9090/ws/p2p/<PEERID1>,/ip4/<IP2>/tcp/9090/ws/p2p/<PEERID2>'
```

A `relay/` edit needs a dev-server restart, not a Vite reload.

Rules that will save you a debugging session:

- **On a desktop, open the app at `http://localhost:5173` — not the LAN IP.**
  `localhost` is a secure context (camera works) and reaches both the local
  relay (`ws://`) and the cloud relays (`wss://`/`https://`). A LAN IP is *not*
  a secure context, so the camera is refused outright.
- **On a phone, the `npm run tunnel` URL is the only option.** Face capture
  needs a secure context, so there is no `http://` route to a camera on a
  phone. Since 2026-12-19 the cloud relays are baked as TLS addresses, so the
  tunnel page reaches them directly, from the phone's own address; the
  same-origin relay is the dev machine's. A raw-IP
  `BOOTSTRAP_ADDRS` relay is not reachable from it (mixed content).
  Not yet exercised from a phone.
- Two "users" = two browser *profiles* (or normal + incognito), so each has its own
  IndexedDB. Same machine is fine.
- Relay logs while testing: the local dev relay prints into the `npm run dev`
  terminal; a box, `ssh ubuntu@<IP> "pm2 logs neuron-relay --lines 50"`.
  Attestations log as `[Attester] personhood attestation acct=…`, archived blocks as
  `[Archive] Stored …` (only with `DEBUG_ARCHIVE=1`).
- Testnet face limit is **3** accounts/face (`FACE_MAX`; `FACE_MAX_TESTNET`
  overrides it); mainnet is 1. The username of a verify that never produces an
  open block is released after 15 min; its face slot is given back only once
  the other attesters sign that the key can never open, at most one slot per
  face per day (`relay/face-slots.ts`, ARCHITECTURE §10.2).
- Relays cap attestation at **24 per IP per 24 h** (testnet), judge tickets at
  40, recovery releases at 30 and key-blob fetches at 60 (`relay/rate-limit.ts`,
  SUPERNODE.md → *Limits and refusals*). Only **loopback** is exempt: everything that reaches the local
  relay through the dev server (the page's own origin — a phone on the tunnel
  included) arrives from `127.0.0.1` and is never limited, while a client
  calling a relay's `:9092` directly from another machine is. The cloud relays
  see every device behind the dev proxy as the dev machine's one address. The
  windows are in memory — restarting a relay clears them.
- A 1–2 account network stays at optimistic `confirmed`, not `final` — committee
  finality needs a real validator population. **Not a bug.**

## T1 — Account creation, judged by the relays (D14)

> **Needs a real camera and both cloud relays** — since D14 (2026-12-20) the
> camera session is judged on a relay, not in the browser, and no relay attests
> a descriptor sent to it. This run is also **the measurement the server-side
> thresholds are waiting for**: the liveness thresholds are the client's
> (measured on browser traces), now applied by wasm to JPEG frames on the
> relay, and the new sweep-frame identity gate (0.90 since the 2026-12-25 model) has never seen a real
> camera. Nothing about D14's thresholds is final until this row is green.

Run it from the dev server **without** `LOCAL_ONLY` and **without**
`TEST_FACE` (`npm run dev`, a real camera at `http://localhost:5173`, then a
phone over the tunnel). The client asks both cloud relays for a ticket; the
two tickets pick which relay **judges** the whole session (frames stream to it
over `wss`) and which **spot-checks** it afterwards. The local dev relay is not
in the baked set, so it takes no part. Expect exactly **2** attestations
(`personhood-judged` + `personhood-spotcheck`); with either relay down nobody
can create an account (the screen says "The face check could not start…", the
log tab "Reached 1 of the 2 attester relays needed").

Since v3 the judge and the checker also each receive a **Shamir share**
(`[Recovery] share stored … nid=…` in both logs); creation aborts if fewer than
2 accept one.

**Before starting, on each box:** `pm2 logs neuron-relay --lines 0 | grep Judge`
(leave it running). Every judged session ends in one line on the judge —
`[Judge] judged acct=… frames=… faces=… framegap=…ms sweepDist=… | <presence>` or
`[Judge] check failed: <kind>[:<reason>] stage=<setup:frame|setup:leg1-3|setup:baseline|action:X|rest:X|capture:N>
passed=<actions> [near=… moved=…f] [ear=…] frames=… faces=… noface=… multi=… undecodable=… stalls=… fallback=… turnback=…
framegap=…ms size=… luma=… frac=<last>/max<largest> [sweepDist=…] eyes=[…] pose=[…] restarts=… [second=[…]] | faces=… first=…ms maxgap=…ms missrun=…f nowmiss=…f openGap=…ms
limit=1000ms+10f ceiling=6000ms elapsed=…ms [lost]` — and one on the checker: `[Judge] spot-checked … (N
frames, replayed <action>, sweepDist=… restDist=…)` or `spot-check failed:
<reason>`. **Copy every one of those lines into the result log**, passes
included: `sweepDist` / `restDist` are the distances the 0.90 identity gates
saw, `frames` over `elapsed` is the frame rate the thresholds ran at,
`framegap` the longest interval between two analysed frames, `maxgap` /
`missrun` / `openGap` the longest no-face run in ms and in frames (the open one
is the run that was still going when it ended), `stage` where it ended, `frac`
the face size (eye span / square side: the sweep wants ≤ 0.30 at the start and
≤ 0.42 at any time), `fallback` frames found only by the second look at the
other input size, `turnback` frames in which a
face lost mid-turn was told "Turn back a little", `passed` the actions done before
it ended, `near` / `moved` (on an action's timeout) how close it came and the frames
told to stop moving, `eyes` whether the picture changed when the eyes closed (logged
only, D0b.8), `second` the runner-up box of each multi-face frame, and, when
close-eyes timed out, `ear=open…/need…/got…`: how far the eyes were asked to
close and how far they did. Also turn on the client trace
(`localStorage.neuron_debug='1'`) and keep the `[face]` lines.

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
   demand, three times); exactly one face must be in shot throughout. **The
   sweep cannot be skipped:** not finishing it within 60 s fails the run with
   "Could not set up the camera…", and no face at all within 20 s ends it
   sooner. Then
   a **"Relax your face"** baseline taken at that settled distance, then **five
   actions in a random order drawn per enrollment** — smile, open mouth, raise
   eyebrows, close eyes, and a head turn — each animated, each with a 15 s budget and each
   requiring the action to be **held ~0.3 s** (a momentary flicker does not
   count; **close-eyes needs a real 0.5 s hold** — a blink does not pass, and
   its bar stays empty until the eyes are about half closed); then **capture**
   — hold still for 3 samples. The order is drawn **by the judging relay** and
   each action is revealed only when it starts — check it differs between runs.
   Before the session: "Connecting…" and, if the judge is busy,
   "In line: N ahead"; after it, "Calculating…" and "Checking…" (D34)
   for a few seconds while the frames it draws upload.
   **Continuity:** from the first action to the last sample your face may not
   leave the frame for more than about **1 s** (on the relay: 1 s and 10 analysed
   frames, never more than 6 s) — gaps between stages included. Worth
   testing deliberately: cover the lens for ~2 s mid-sequence and confirm the run
   aborts with "Out of frame or too dark! …" in the capture panel (toast:
   "Out of frame / Too dark!") rather than continuing.
   (Same message covers a dark room — the detector cannot tell the two apart,
   and a covered lens must stay a failure, so they share one wording.)
   **Anti-spoof checks worth trying:** sliding your body sideways must NOT satisfy
   the head turn (expect "Keep your head in place — turn, don't move"); holding a photo up must fail every
   action. The **setup depth sweep** is the strongest of them — a real head changes
   *shape* as it approaches (the eyes are nearer the lens than the jaw, so they
   magnify faster), while a phone, tablet or print is flat and merely scales.
   Two spoof tests worth running deliberately: (a) hold a face on a phone screen
   and move it toward the camera — size grows, shape does not, expect **"Flat
   image detected — use your real face"**; (b) have a second person step into
   frame, or hold a photo beside your own face — expect **"Only one face in
   frame"**.

   > **Run (b) at every stage, not just setup:** during an action, during a
   > between-action pause, and during the three capture samples. Each must
   > abort with "Only one face in frame". (`detectSingleFace` returns the best
   > of two faces, which once let a photo beside a live head supply the
   > enrolled descriptor; every stage now uses `detectAllFaces`.)
   >
   > **Limits, so this is not over-trusted:** the detector finds *faces*. It has
   > no concept of a phone, a tablet or a hand — an object only registers if a
   > face is visible on it and scores above `SOLO_SCORE` (0.3). A small, dim, or
   > angled photo can still fall under that bar. The depth sweep, not this gate,
   > is what catches a screen presented *as* the face.
   > **Masks and sunglasses (D0b.8):** the app asks people to take them off, nothing refuses them. Do one run in
   > dark sunglasses and one in a mask, and record the stage each ends in. A run that PASSES means the ask is not
   > enough and an enforced check is needed (what was tried: the private research repo, D0b.9).
   > Every relay line of a session that passed close-eyes ends in `eyes=[closed:R/L open:R/L level:R/L n=…]`: how much
   > the picture around each eye changed when it closed, against the same person's open eyes (`face/eye-patch.ts`).
   > Logged only, nobody is refused on it. To choose a limit, runs are needed with bare eyes, clear glasses, tinted
   > glasses and sunglasses, several people, bright and dim; the figures go to the private repo.
   > Every relay line also carries `pose=[turn:far/end depth:far/end hold:turn/depth cm:near/far err:hold/turn n=…]`, the
   > head in 3D (`face/pose3d.ts`), and `restarts=`, how often setup started over. Logged only. To choose limits, runs are
   > needed with several people, cameras and lights, and with photos and screens held at every angle; figures: private repo.
2. Expect the app log to read `FaceID: judged by <pub>… on N frames`, then
   `FaceID: 2 attestation(s) collected`.
3. **Pass:** account opens; balance = 1,000,000 UNIT. Run it **five times**
   (different light, laptop and phone) and record each pair of `[Judge]`
   lines — the pass rate and the distances are the result, not one green run.
4. **Spoofs, now judged server-side** (each must fail, and its `check failed:`
   kind recorded): a phone screen moved toward the camera (`setup:flat`); a
   second face at each stage (`multi` / `setup:multi-face`); a printed photo
   (fails the sweep or the actions); a frozen virtual camera if you have one
   (`static`).
5. **Fail signatures to watch for:**
   - "The face check could not start…" with "Reached 1 of the 2 attester
     relays needed" in the log tab → a relay is down or its `/judge/status` is
     not `judging: true`.
   - `check failed: setup:timeout` with `faces=0` and a dark `luma` → light;
     with `maxgap` of seconds → the uplink stalled (record it: uplink is D14's
     access cost).
   - `check failed: identity` or `spot-check failed: depth-sweep frame … is not
     the sampled face` on an honest run → the sweep-frame gate false-rejects at
     close range: send the `sweepDist` values, do not retune by hand.
   - `spot-check failed: action … not reproduced` on an honest run → the two
     relays' detectors disagreed on real frames (they agreed on the bench).
   - A relay answering `Face limit reached` or `username taken` — the relay's
     own text is shown in the status line.
   - Attestation succeeds but account invisible in Browser B → see T2.

---

## T2 — Account sync across relays

> **Cross-relay row — unrun against rebuilt relays.** On `LOCAL_ONLY` it proves
> only that one relay resolves.
>
> Clients do not ingest a global `accounts` topic (G1). Browser A learns about
> `bob` **on demand** — the explorer search / send flow calls the relays'
> `GET /resolve?username=bob` and verifies the record's signature locally. So
> bob will NOT appear in A spontaneously; he appears when A first searches for
> or sends to him. Sanity-check the endpoint directly:
> `curl "http://<relay-1>:9092/resolve?username=bob&network=testnet"` (expect
> the JSON record within ~20 s of bob's creation — the owner's publish tick;
> 404 `not found` until then). A relay that attested the name answers with that
> account only; one that did not answers only while exactly one account claims
> the name. Also expect `[Archive] Stored account record user=…` in relay logs
> with `DEBUG_ARCHIVE=1`.

1. Browser B (other profile) → create `bob` (same face is fine on testnet, limit 3).
2. In Browser A, **search for `bob`** (explorer search) or start a transfer to
   him. **Pass:** bob's account + username resolve in A within ~10 s without
   either browser talking to the other directly (close B's tab first for a
   stricter test: A must get bob's record from a relay `/resolve` and his chain
   from a relay archive, not from B).
3. Reload Browser A (F5). **Pass:** alice persists, balance intact, no re-enrollment.
4. `curl https://<relay-1-host>/relay-info` and the other relays: same `generation`, and all
   relays' logs show bob's open block archived (`[Archive] Stored open …` —
   printed only when the relay runs with `DEBUG_ARCHIVE=1`).

## T3 — Transfer

Background: a transfer is sender `send` block + recipient `receive` (claim) block.
The recipient claims via the unclaimed-receive sweep (`autoClaimPending`,
`src/ui/transfer-view.ts`). Runs on one relay; the "relays" in the offline
variants are whichever archives the client can reach.

1. Browser A: send 1,000 UNIT to `bob`. **Pass (sender):** alice's balance drops
   immediately; block status `pending` → `confirmed` after the challenge window.
2. Browser B (open): **Pass (recipient):** bob's balance rises without manual action
   within ~15 s (auto-claim sweep), with no `(+… pending)` beside it. Since D16 a
   receive whose send bob neither holds nor has G2-proven counts as pending, not
   spendable; a pending figure that never clears is a failure
   (`e2e/transfer.spec.ts` automates this step).
3. **Offline-recipient variant:** close B entirely; A sends another 1,000. Reopen B
   after a minute. **Pass:** the sweep claims the pending send on startup — balance
   includes it.
   > **How this works:** the client asks the relays
   > `GET /pending-sends?pub=<bob>&network=testnet` on startup / recovery / every
   > 60 s, then claims from each send's `/head-proof` packet, or delta-pulls the
   > sender's chain when no packet is served (fully verified either way — the
   > relay's answer is only a hint). Probe it directly with curl if a claim
   > seems stuck.
   **Wiped-recipient variant** (needs recovery, so a real camera): close B, A sends,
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
   same-browser receive works; bob can see/render the content. Then send it
   back (A→B→A) and reload both — the round trip must not truncate either chain.
3. B burns it (if UI exposes burn). **Pass:** gone from both.
4. Reload both. **Pass:** ownership state survives.

> **All three face flows run the same session**: account creation, **recovery**
> (T5) and change-face each run setup (framing + depth sweep) → the challenge
> actions → 3 capture samples under one presence guard, judged on the relays
> (`judgedCapture`, `judgedRecoveryCapture`, `judgedRebindCapture` in
> `src/ui/capture.ts`); only a device that already holds its share recovers
> through the same steps checked locally (`challengeAndCapture`). Expect the full
> sequence when testing T5, not just a face scan.

## T5 — Recovery after wipe (redundant durability)

> **Needs a real camera and ≥2 relays.** Since 2026-12-20 recovery is the D14
> recovery step: the share is **Shamir 2-of-n across the attesters**, and each
> custodian releases its piece only on ITS OWN judgement of the live session —
> the picked judge on the whole session, the picked checker on frames it draws
> — when the face IT computed matches the account's bound face. One session,
> the same as enrollment (setup + every expression + one turn + 3 samples),
> then "Calculating…" and "Checking…". Watch the relay logs — expect on the judge
> `[Judge] recovery judged acct=… sweepDist=… release=yes` and
> `[Recovery] share released by judge acct=… x=N`, on the checker
> `[Judge] recovery spot-checked acct=… release=yes` and
> `[Recovery] share released by checker …`; on a refusal
> `[Recovery] release DENIED acct=… (judge|checker: face does not match this account)`.
> Headless (synthetic face, LOCAL_ONLY, one relay, judge replaced by the dev
> route): `npx playwright test e2e/recovery.spec.ts` — the owner recovers, a
> stranger is refused by the relay's match. What only a real camera tests is
> everything below.

1. Browser B: note bob's balance. Wipe site data completely (DevTools → Application
   → Clear storage), or use a third profile.
2. Recover bob: username + PIN + the judged session. **Pass:** account restores
   with full balance and history — key-blob via `GET /keyblob`, BOTH relays log
   `share released`, chain from the delta archive. With two relays and k = 2
   both must be up: losing either blocks fresh-device recovery (a device with
   the share cached needs no relay).
   **Negative checks, run deliberately:**
   - **Wrong face:** a second person attempts bob's recovery with the right
     username + PIN. **Pass:** the judge passes the session (they are live) and
     refuses the release — "face does not match this account", relay log
     `release DENIED … judge: face does not match`; after 3 such attempts the
     relays refuse the next ticket and hello with `locked - try again in Ns`,
     and wiping the browser does NOT reset that timer.
   - **Photo:** hold a printed or on-screen photo of bob. **Pass:** the session
     fails at setup (the depth sweep) or an action — no `share released` line.
   - **Splice:** bob does the setup sweep, then someone else (or a photo of
     someone else) takes over for the actions and samples. **Pass:**
     `[Judge] check failed: identity …`, no release.
   - **Record what the session measured:** the `sweepDist=` on the judge's
     `recovery judged` line and `sweepDist=/restDist=` on the checker's, for
     every passing recovery (they set the identity gate's real margin).
   - PIN-only offline attack is dead by construction (pinned by the v2-control
     test in `src/core/face-match.test.ts`) — nothing to test manually.
3. **PIN change / face change on a fresh device** (v3): both require the cached
   share, so straight after a wipe they must refuse with "run Recover Account
   once" — and work again after one successful recovery. **Pass:** both
   behaviours observed.
4. **Recover under DIFFERENT lighting from the one you enrolled in** (T5.3) — this is the
   case that used to fail, so it is now part of the pass condition, not a bonus.
   Enroll a fresh account in a dim room (lamp off, curtains drawn), then recover it
   in good natural light, and once the other way round. **Pass:** both recover.

   > Recovery compares the live scan to the stored canonical on **raw** descriptors
   > at `MATCH_THRESHOLD` — the same threshold the relay's Sybil check uses.
   > Comparing the *quantized* pair enforces a much tighter limit and once made a
   > dim-room account unrecoverable in daylight by its own owner
   > (`src/core/face-match.test.ts` pins the regression).
   >
   > With `localStorage.neuron_debug = '1'` the flow logs two `[face]` lines that
   > must be read together — enrollment quality, and the distance recovery
   > actually decided on:
   >
   > ```
   > [face] enroll quality spread mean=… max=… (warn …, reject …) luma=…
   > [face] recovery match distance=… threshold=… margin=… PASS/FAIL
   > ```
   >
   > **The second line is the one that matters.** Capture it for every recovery,
   > passing or failing: a threshold can only be judged against the spread of
   > distances real successes produce, and a bare failure cannot tell a stranger
   > from the owner missing by a hair. Measured figures go to the private repo
   > (D0b.9).
   >
   > Enrollment spread does **not** track lighting (measured 2026-08-15: a dim
   > room scored no worse than daylight, and auto-gain hides darkness from luma).
   > So `ENROLL_SPREAD_LIMIT` stays a backstop against captures that cannot work
   > at all, not a lighting gate. A rejected capture shows *"The captures of your
   > face did not agree with each other"* and enrolls nothing.

## T6 — Username uniqueness + face limit

1. Third profile: try creating another `alice` (different face if you have a
   volunteer; same face otherwise). **Pass:** with a different face, rejected —
   the relay answers 409 `username taken` (a name belongs to the first HUMAN
   attested for it; the same human may re-claim it for a new account). Either
   way the client refuses a name it already knows locally ("Username taken").
2. Create accounts with the same face until the testnet limit (3) is exceeded —
   the 4th must be rejected. **Pass:** attester returns the face-limit error and
   the client shows it cleanly.
   Note the count is **per relay** (each keeps its own face DB), so a create that
   reaches only one attester leaves the relays' counts out of step; check each
   if the rejection point surprises you.

## T7 — Operators & reset (do this LAST)

The first 3 accounts attested by a fresh relay become its operators (`.relay-operators.json`).
Steps 1–3 run on one relay; the relay→relay propagation in step 3 is a
cross-relay check, unrun against rebuilt relays.

1. `curl https://<relay-1-host>/relay-info` → `operators` contains alice (first 3).
2. From a *non*-operator profile: Reset Testnet. **Pass:** relays ignore it
   (`[Archive] Ignored reset — not an authorized operator`; only that browser
   clears + resyncs).
3. From alice (first account in that browser): Reset Testnet. **Pass:** every relay
   wipes (`[Archive] testnet WIPED by operator` on the ones that received it,
   `WIPED by` the peer follower on the rest within ~60 s), `generation`
   increments on every `/relay-info`, and every open browser clears on next
   refresh.

## Running T8–T10 in a sitting: compressed timing

At production timing the lease is 12 hours and a pay period 30 days, so
T8's grace step and T9 step 5 are untestable in one session.
`STORAGE_TIMING=fast` divides every storage duration by 120 — 2-minute tick,
12-minute epoch, 6-minute lease — leaving every ratio identical, so the rules
exercised are the rules that ship. The profile is honoured only by the dev
server (`vite serve`); a build always bakes `normal`.

```powershell
# 1. WIPE FIRST. Storage days and pay periods are counted in the profile's own
#    clock, so an existing chain's days are meaningless under the other profile.
#    (Relay side: docs/SUPERNODE.md → Resets. Client side: clear site data.)
# 2. Restart the dev server. BOTH devices load from it, so both get the profile.
#    (Add $env:LOCAL_ONLY = '1' for a standalone stack.)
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
production timing and disagrees with the other about which storage day
it is, so it rejects the other's checkpoints mid-chain, and its
leases run 120× longer — the two will look like they are on different
networks, because in the way that matters they are.

Timings below are written at production values; divide by 120 under `fast`
(4h tick → 2min, 24h epoch → 12min, 12h lease → 6min).

⚠ **Keep the phone tab foregrounded and the screen awake.** A mobile browser
throttles a hidden tab's timers to a crawl, which stops the 20 s re-publish —
the only backstop for a gossip message that raced the mesh and was dropped. A
provider registered on a backgrounded phone can stay invisible to the entire
network, because every other device learns providers by ASKING the archives and
no archive ever received the block. Returning to the foreground re-publishes
(`Foreground after Ns — re-publishing local state` in the app log), but under
`fast` timing a 6-minute lease also lapses while you are away, so the tab being
visible is part of the test setup, not a nicety.

## T8 — Storage provider lifecycle (steps 1–4 automated; passed 2026-10-17, local-only)

> The lease is **observed service** (`CustodyLiveness`), a new provider is live
> for one **joining grace** window (`MAX_OFFLINE_MS`, 12 h / 6 min fast) so
> joining is possible, routing details ride a signed off-chain **presence
> beacon**, and payment is by the day a file is kept and checked (not
> covered here — see the gap at the end). There is no heartbeat, uptime column
> or per-epoch reward (DECISIONS.md #29/#40).
>
> **Automated:** `e2e/provider-lifecycle.spec.ts` (register → discovery →
> deregister → re-register) covers steps 1–4. Its step 4 checks only that the
> provider reappears in its **own** table, not on the other device. Step 5 (the
> joining grace is not reset by a re-register) is not in the spec — waiting out
> a lease there is too slow — and is pinned by
> `src/engine/content/provider-ledger.test.ts` instead. **Cross-relay
> discovery (the union across several `/providers` answers) is unrun.**

Two devices, each with an account. Run under `STORAGE_TIMING=fast` so step 5
fits in a sitting (`LOCAL_ONLY=1` + `TEST_FACE=1` + `E2E_RELAYS` if the cloud
relays are not rebuilt — T9 has the stack line).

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
   Bytes held / region, if shown, come from the signed presence beacon (the
   region is derived from the device's IANA time zone — no lookup service).
   Discovery is `GET /providers` — it does **not** arrive by gossip; the two
   accounts are almost certainly in different shards.
3. **Deregister.** Stop Serving on the first device. **Pass:** its row
   disappears on both devices — the other within one discovery poll (or at
   once on reopening the Storage tab). It must **stay** gone: `/providers`
   serves the `storage-deregister` as a tombstone, because clients take the
   union across relays and one relay still serving the stale register would
   otherwise resurrect it.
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
   unobserved provider live forever. Then have the other device fetch something
   from it (T9 step 1 does this): a successful read is evidence, and Status
   returns to `serving`.

   > ⚠ **Known gap, check it rather than assume it:** an observer only learns a
   > provider's registration time from the **latest** register block
   > (`provider-discovery.ts` sets `registeredAt: reg.timestamp`). A device that
   > first discovers the provider *after* the re-register — a fresh profile, or
   > one reloaded since — therefore starts a fresh grace for it and shows
   > `serving`. Record what each device shows; a mismatch is this gap, not a
   > test failure.

**Not covered:** a whole pay period. The lines, shelves, statements, close and collecting run through both relays'
real code in `relay/day-pay-devices.test.ts` and `day-pay-archive.test.ts`; the commit is covered by
`e2e/storage-charge.spec.ts`.

## T9 — Publish handoff and repair (passed 2026-10-17, local-only — see the result log)

Everything below is observable in the console; the policy itself is unit-tested
(`src/engine/content/custody.test.ts`, `src/engine/sim/repair.test.ts`), so what
this checks is the WIRING — which is the half no test covers.

**Automated:** `e2e/custody.spec.ts` (`npm run e2e`). The spec **creates its own
accounts** — no face capture, no fixture — using the dev-only synthetic face
(`src/core/test-face.ts`); every account it creates is a **distinct synthetic
human** (its own face seed), so the 3-accounts-per-face cap is never what a run
hits. Run the stack as:

```powershell
$env:LOCAL_ONLY = '1'; $env:TEST_FACE = '1'; $env:STORAGE_TIMING = 'fast'; npm run dev
# second window, for the specs (T8–T10):
$env:E2E_RELAYS = 'http://localhost:9092'; npm run e2e
```

`E2E_RELAYS` is the list of archive bases the specs query (`e2e/device.ts`
`RELAY_BASES`); its default is the local relay plus the two cloud boxes. On a
`LOCAL_ONLY` stack, or while a cloud box is down, set it to the local relay:
each unreachable base costs a connect timeout per poll round — enough to push
the file-index specs past their test timeout.

`LOCAL_ONLY` is not optional for repeated runs: a cloud relay caps attestation
at 24 per IP per 24 h, and once that is spent every creation fails with
`only 0 attester relay(s) responded`. The local relay exempts **loopback** (the
specs' browsers run on this machine) and `LOCAL_ONLY` drops
`REQUIRED_ATTESTERS` to 1, so it alone satisfies the quorum — and test traffic
stops spending the shared relays' Sybil quota. The spec skips
itself on the production clock rather than asserting something unreachable.

Devices: A (uploader) and B (registered storage provider, serving) — **plus C
for step 1**, and five providers for step 3 (A releases its copy only at
`RELEASE_AT` = 5 proven failure domains). `MIN_REPLICAS` is 2 and the uploader is never one of them
(authorship is not custody), so on a two-account network `Handoff complete` can
never be logged: the handoff needs the uploader plus TWO other live providers.
That is the rule working, not a bug, but it makes those steps unreachable with
two devices.

1. **Handoff completes.** On A, upload a small file to the Storage tab.
   **Pass:** `[StorageManager] Cache request published…`, then B logs
   `[StorageManager] Cached …`, and A logs
   `Handoff complete for <cid>… (N live holders) — safe to close`.
   The count is **live** holders — B must have a current lease for it to rise.
2. **Staging is durable.** Stop B (or upload while no provider is live). **Pass:**
   A logs `… is STAGING on this device only` and the CID is still retried after a
   **page reload** — the record is persisted, not in memory. Start B: the retry
   loop hands it over and the handoff-complete line appears without a re-upload.
3. **Repair on read failure.** A releases its own copy only at `RELEASE_AT`
   (5) proven failure domains (DECISIONS.md D6), so this step needs **six**
   accounts: A plus five providers on distinct devices. With fewer, A logs
   `Keeping own copy of <cid>… — N live failure domain(s); it is released at 5 proven`
   and keeps it (what `e2e/custody.spec.ts` now checks with two providers).
   With six, wait for A's
   `Released own copy of <cid>… — N proven failure domain(s) have custody (authorship is not custody)`
   (N ≥ 5). Then stop **every** provider and open the file on A by CID. **Pass:** the read fails and A logs
   `Read failed for <cid>… — repairing now (N live holder(s))` and immediately
   re-replicates rather than waiting for a timer. Nothing should be polling B in
   the meantime — repair is triggered by USE, not by watching.
4. **One flaky fetch is not data loss.** Watch a spot-check round while B is
   briefly unreachable (e.g. its relay reconnects). **Pass:** no eviction on the
   first unanswered check; only a second in a row logs
   `Evicting <pub>… from <cid>… after 2 checks in a row without an answer`. A single one
   followed by a success must leave the holder set unchanged. (A holder that answers that it does not have the
   file loses its place at once: `… after it said it does not have it`.)
   ⚠ **Tested only in part.** The spec checks that no healthy holder is evicted
   (`none(/Evicting /)`); it does not make one check fail and the next succeed.
   Run this step by hand until it does.
5. **Rejoin past the lease KEEPS.** A returning node retains the bytes as
   uncounted spare redundancy and says so
   (`keeping N CID(s) as uncounted spare redundancy`). The lapse stops the copy
   COUNTING toward `REDUNDANCY_TARGET` — that is step 6 — it does not delete
   redundancy the network paid to create. Space is reclaimed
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
   and likewise deletes nothing. The lease is measured from B's last
   **observed service** (or its registration if never read) —
   `ProviderLedger.leaseClock`.
6. **Lapsed holders stop counting.** While B's lease is lapsed (and before B
   returns), open A's Storage tab and find the file's row in the content
   library by **filename** (the CID cell is elided). **Pass:** the holders cell
   shows no live holder: `0 live (N ever)`, or `Local only` once two failed spot
   checks evicted B (they reach holders known only from `/providers` too). After
   B returns, repair asks it again and the cell reads `1 live`. (Do not wait for the
   `Re-replication: … at 0/10 live` log line: the loop returns early when no
   provider is live, so in this state it never prints.)

## T10 — File index is not global (passed 2026-10-17, local-only — cross-relay steps unrun)

A client holds only its own file records and asks the archives' `GET /files`
for the rest (it used to ingest and persist a record for every file on the
network).

**Automated:** `e2e/file-index.spec.ts`. Note the timing this row depends on:
the first file announcement is fire-and-forget, and the recovery is a
re-announce 5 s after start, 3 s after a peer connects, and then **every 5
minutes**. A freshly uploaded file can therefore take a full interval to reach
an archive — allow for it rather than treating the gap as a delivery bug.

1. **Archives answer.** `curl "http://localhost:9092/files?network=testnet"`
   (and each cloud relay).
   **Pass:** `{"records":[…],"total":N}` on every relay; `total` is that
   archive's own count of live files, not a network figure. The "every relay"
   half is unrun against rebuilt relays.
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
   absence — a holder has to be able to *learn* the file was withdrawn), and A
   itself confirms the withdrawal from the archive. The tombstone stays visible
   for 30 storage epochs (30 days; 6 h under `fast`), then the relay retires it
   (`[Archive] Retired N expired tombstone(s)`).

## Findings from the first automated T9/T10 run (2026-09-20)

1. **A handed-off publisher never dropped its copy** — ☑ fixed (T9 step 3).
2. **An account's archive record can regress to a stale balance.** ⚠ Open —
   needs Lucian's call. `saveAccount` republishes a caller-supplied object under
   a monotonically increasing `_version`, and the relays keep the highest
   version: two accounts created seconds apart settled at
   `_version=1, balance=1000000` and `_version=3, balance=0`, the later record
   carrying LESS state. How much it matters depends on whether any client
   decision reads `/resolve`'s balance.
3. **A file's first announcement can be lost** — ☑ mitigated: it is checked
   against an archive and re-published if absent, then the 5-minute re-announce
   is the backstop. The failures first blamed on this were a harness bug (a
   truncated CID); the helper now rejects anything under 40 characters.

## Result log

| # | Test | Result | Notes |
|---|------|--------|-------|
| T1 | Account creation judged by the relays (D14) | ☑ **accepted by Lucian 2026-12-28** | "Consider all tests passed": accepted on the runs so far; what follows lists what was not run. **Run on 2026-12-26 on the rebuilt relays; results are in the private repo (D0b.9).** Not run: a mask, a phone, the five-run pass rate, the spoofs. 2026-12-20: the first real-camera runs all failed `presence` (a clock-only absence guard tuned to the browser's frame rate, and a sweep that drove faces too close to be found) — fixed `cf9dd11`; the first judged PASS (a phone, relay-2) then stuck on "Captured" (a cold, unbounded model warm-up) — fixed `db565c2`: the models warm before the camera starts and every later phase has a deadline. Automated: the judge ↔ checker protocol over real sockets with a scripted face (`relay/judge/*.test.ts`), the browser → relay stream with Chrome's synthetic camera (fails `setup:timeout` with no face, as it must), and creation through the dev route (E2E transfer + custody). Last green of the old client-judged flow: 2026-08-15 |
| T2 | Cross-relay account sync | ☑ (2026-08) | Through G1 `/resolve` (on-demand, not spontaneous). Cross-relay; unrun against rebuilt relays and since `/resolve` became registry-final |
| T3 | Transfers + offline claim | ☑ (2026-08) | Through G2 `/head-proof` packets; offline **and** wiped-recipient variants. Step 2 automated (`e2e/transfer.spec.ts`; 4/4 on 2026-12-24, local-only, with a checkpoint, a recall and an NFT round trip); the offline and wiped variants not re-run since D15/D16 |
| T4 | NFT mint/transfer/burn | ☑ | Re-verified 2026-08-10 incl. the A→B→A round trip: ownership sticks across refreshes and the claim lands without one. Discovery via inbox signal + `/pending-sends`; claims verify transfer packet + `/token` mint proof |
| T5 | Recovery after wipe — judged release (D14) | ☑ **accepted by Lucian 2026-12-28** | "Consider all tests passed": accepted on the runs so far; what follows lists what was not run. **Run on 2026-12-26 on the rebuilt relays; results are in the private repo (D0b.9).** Rebuilt 2026-12-20 (D14 recovery step: each custodian releases on its own judgement), so the old flow's green does not carry over. Automated: the attacks over real sockets with a scripted face (`relay/judge/recovery.test.ts`) and the headless plumbing (`e2e/recovery.spec.ts`, LOCAL_ONLY + TEST_FACE: a stranger refused by the relay's match, the owner recovered from a wiped profile; since 2026-12-24 also a judged rebind, and a thief holding the PIN refused). Old flow: **fully green on v3, 2026-08-15** — any 2 of 3 custodians, one relay stopped, a photo refused, and a lockout that survived a browser wipe (3 free, then 30 s, 2 min, 8 min, 32 min … to 24 h; hammering during a lockout does not extend it) |
| T5.3 | Recovery across a lighting change | ☑ | Both directions verified 2026-08-15 (dim → daylight, bright → dim), pre-v3 and with the face model of that time; the distances are D0b.9 material. Not known to have been re-run since the model changed (2026-12-25) |
| T6 | Username uniqueness + face limit | ☑ (2026-08) | Slot counts zero on an operator reset, `nid` preserved. Real camera (two humans for the username half) |
| T7 | Operator-gated reset | ☑ (2026-09) | Exercised repeatedly in dev (epoch propagates relay→relay in ~60 s); the propagation half is cross-relay, unrun against rebuilt relays |
| T8 | Storage provider lifecycle | ☑ (steps 1–4, local-only) | **Passed 2026-10-17** (`e2e/provider-lifecycle.spec.ts`; 13/13 with smoke + storage-ui on 2026-12-15 and 2026-12-19): register, discovery via `GET /providers` with `—` for what the observer cannot know, deregister removes it, re-register brings it back (own table only). Step 5 is unit-pinned (`provider-ledger.test.ts`), not run in the browser; cross-relay discovery unrun. (A ☑ dated before 2026-09-23 was for the deleted heartbeat/reward flow.) |
| T9 | Publish handoff + repair | ☑ (local-only) | **4/4 twice in a row 2026-12-20** after the dial and discovery fixes (SCREENING.md §22), and 4/4 in each recorded run since (last 2026-12-21). **Passed 2026-10-17** (step 4 vacuous — see the ⚠ there). Step 1 needs **three** accounts (MIN_REPLICAS is 2 and the uploader never counts itself). Step 6 is read off the RENDERED holder count (`0 live (1 ever)`). Run steps 5+6 isolated (`-g "steps 5"`) if a full-file run stalls on account creation |
| T10 | File index is not global | ☑ (local-only) | 6/6 on 2026-12-20 (binary codec), and with smoke + storage-ui 16/16 after D8. **Passed 2026-10-17** on one relay — the "every relay" halves unrun. First pass 2026-09-21: archives answer with their own `total`, a client holds only its own files, the one-time migration runs once, the chip reads `—` rather than a bare 0, and a withdrawal lands as a `removed:true` tombstone. Earlier "archive never received it" failures were a **truncated CID in the harness**, not delivery |
| — | Mobile capture (part of T1) | ☑ | 2026-08-15: account created on a phone through the tunnel. Required three fixes — the capture guide was letterboxed on a portrait feed, close-eyes was unpassable below ~8 fps, and the attesters were unreachable over `https`. Face flows had never been run on a phone before |

**To read on the next real-camera T1** (the synthetic face cannot exercise any
of it):
- close-eyes passes promptly on a laptop and on a slow phone (with
  `localStorage.neuron_debug = '1'`, watch `[face] eyes … closure=…ms held=`
  for restarts mid-hold); its bar stays empty until the eyes are about half
  closed, then fills over the 500 ms hold;
- a person who does not finish the depth sweep in 60 s fails with "Could not
  set up the camera…" — check that is rare; collect `maxgap` from real passes
  to re-judge the 1 s absence limit;
- a `multi` failure: decide from its logged `second=[s…/ov…/sz…]` boxes
  whether it was a split head or a real second face;
- "Preparing…" before the camera, "Calculating…" / "Checking…" after the
  session, and on the relays the `[Judge] spot …` lines;
- the sign-up retry (901e852): cancel the PIN once and retry — the log should say
  "reusing 2 attestation(s)", with no second camera session; or reload mid-flow
  and retry — the relays should log `(retry)`, not a new slot.

### Run log (condensed)

Every run below is on the local-only stack (`LOCAL_ONLY` + `TEST_FACE`, mostly
the fast clock, `E2E_RELAYS=http://localhost:9092`), so nothing in it is
cross-relay. Unit counts are pass (+ expected-fail) / files; typecheck was 0 on
all four configs and the build clean (dev strings absent from `dist/`) in each.
"Probes" = `g1-resolve-smoke` + `backfill-smoke` after the deploy. The full
entries are in git history (this file before 2026-12-26).

| date | change | unit suite | browser specs | deployed |
|---|---|---|---|---|
| 2026-12-24 | start from a checkpoint (pruning prerequisites; statement v4) | 2,760 / 249 | smoke 5/5, devices 1/1, recovery 4/4, transfer 4/4 (`RECALL_AFTER_MS=60000`) | no; one relay, so two cosigners and a checkpoint start over HTTP not covered |
| 2026-12-24 | D24, D25, D27 (NFT custody, cosigned cuts, final credits) | 2,710 / 245 | smoke 5/5, transfer 4/4 (NFT there and back), devices 1/1 | no; two referees over HTTP and a revoke with one down not covered |
| 2026-12-21 | S42, per-claimant S33 guard, stale-source rule, settle pruning | 2,580 + 4 / 235 | smoke 5/5, recovery 3/3, transfer 2/2 then 3/3 with a short horizon (recall cosigned; a claimed send refused), storage-charge 3/3, read-economy 1/1, custody 4/4 | no relays then. The S42 gate itself is tested only against fakes of `/outcome`. Nothing deletes |
| 2026-12-20/21 | D21, sub-accounts, binary manifests, pruning rule | 2,476 + 1 / 224 | transfer 3/3, devices + smoke 6/6, read-economy + storage-charge + recovery 7/7, custody 4/4 | later, with a wipe (generation 8). Not run: the cross-relay recall race, a real phone adding a device |
| 2026-12-20 | a sign-up retry reuses its account key | signup-attempt 8/8, attest 10/10 | signup-retry 2/2 + smoke 5/5 | yes, no wipe; probes pass |
| 2026-12-20 | face slots given back, frame gate, S40 (c), one-line camera header | 2,410 + 1 / 215 | smoke + recovery + transfer 10/10, camera-status 3/3 | yes, no wipe; g1 81/81 |
| 2026-12-20 | T1 stuck on "Captured": model warm-up, a deadline on every phase | 2,379 + 1 / 213 | smoke + recovery 8/8 | yes, no wipe; g1 77/77 |
| 2026-12-20 | D19 yearly checkpoint | 2,361 + 1 / 211 | smoke 5/5, transfer 2/2 (a checkpoint written and cosigned before spending received funds), read-economy 1/1, storage-charge 3/3, custody 4/4 | yes, wipe → generation 7; g1 77/77 |
| 2026-12-20 | D11 large-file (throughput) half | 2,330 + 2 / 208 | smoke + storage-ui + read-economy 11/11, custody 4/4; a one-off live leg measured 5.74 MiB/s | yes, no wipe; probes pass |
| 2026-12-20 | S40 presence gate; listing-window measurement | 2,300 + 2 / 208 | smoke + storage-ui 9/9 + 1 skipped, custody 4/4 | yes, no wipe; probes pass |
| 2026-12-20 | T9 flakiness: six product defects and a harness race (SCREENING §22) | 2,156 + 2 / 199 | custody 4/4 twice, read-economy 1/1, smoke 5/5 | client only |
| 2026-12-20 | D11 shared calibration results | 2,245 + 2 / 207 | custody 4/4 + smoke 5/5 (results signed, posted and served back) | relay, no wipe; probes pass |
| 2026-12-20 | #69 exact, S39 (b), S38 (f) | 2,263 + 2 / 207 | smoke + read-economy + transfer 7/7 | yes, no wipe; probes pass |
| 2026-12-20 | discovery lists only the present | 2,258 + 2 / 207 | custody 4/4, 3/4 (dial residual R13), 4/4, 4/4; storage-ui 5/5 | relay, no wipe; probes pass |
| 2026-12-20 | binary block codec (retention step 1) | 2,139 + 2 / 197 | smoke 5/5, transfer 1/1, storage-charge 3/3, file-index 6/6, read-economy 1/1 on a rerun, custody 2/4 (dials) | yes, wipe → generation 5; g1 57/57 |
| 2026-12-20 | D2 storage charge on the storer's chain | 2,090 + 2 / 196 | smoke 5/5, storage-charge 3/3, storage-ui 4 + 1 skipped, transfer 1/1, read-economy 1/1, custody 2/4, 3/4, 0/1 (dials; the same at the parent commit) | yes, wipe → generation 4; g1 57/57 |
| 2026-12-20 | D10 app reads reach the read economy | 2,035 + 2 / 192 | smoke 5/5, read-economy 1/1, storage-ui 5/5, file-index + transfer 7/7, custody 4/4 | client only |
| 2026-12-20 | D9, D15, D16 (timestamps, sender arithmetic, pending credit) | 2,017 + 1 / 191 | smoke + storage-ui 10/10, transfer 1/1 | yes, wipe → generation 3; g1 57/57 |
| 2026-12-20 | D8 ask, carry, tell only the parties | 2,001 + 2 / 190 | smoke + storage-ui + file-index 16/16, custody 4/4 (0/4, 1/4, 1/4 before three fixes the unit suite missed) | yes; g1 57/57 |
| 2026-12-19 | D7, D6, D18 | 1,987 + 2 / 189 | storage-ui 5/5, custody 4/4 | client only |
| 2026-12-19 | TLS (Caddy) in front of both relays | 1,944 + 2 / 187 | none | yes; g1 57/57 over https |
| 2026-12-19 | storage, p2p and ledger fixes; D1; D0 | 1,860 + 9 / 182 | smoke + storage-ui + provider-lifecycle 13/13, custody + file-index 10/10, later 19/19 | yes; D0 wiped to generation 2; g1 57/57 |
| 2026-12-19 | relays rebuilt as two boxes | — | — | probes only (g1 57/57); STUN and TURN answer |
| 2026-12-15 | cleanup, owner-signed key blobs | — | smoke + storage-ui + provider-lifecycle 13/13 | — |
| 2026-10-17 | **last whole-suite run: 23/23 in one go** (18 min) at `8420c18` | — | T8, T9, T10, storage-ui, smoke | probes 75/75 against the three relays of the time |

MEASURED along the way, still relied on: the large-file sample (WAN HTTPS,
warm, `scripts/throughput-curve.mts`: 128 KiB 10.0, 1 MiB 20.9, 2 MiB
35.8 MiB/s; WebRTC loopback, `throughput-curve-rtc.mts`: 1 MiB 31.6 MiB/s),
hence a 128 KiB floor and a 1 MiB sample; and the presence re-post gaps
(`scripts/presence-gaps.mts`, loopback, 3 providers, 40 min: 492 gaps, p50
period + 9 ms, p99 + 24 ms, max + 47 ms, period 15 s), which cannot set
`DISCOVERY_LISTED_MS` (kept at 90 min) because loopback loses nothing and
Playwright pages are never throttled.

**One relay, so every cross-relay sub-step is unrun:** cross-relay provider
discovery, T10 steps 1 and 5 "on every relay", propagation between archives,
and the browser rows T2/T3/T7 against the rebuilt boxes. T9 step 4 passes
only vacuously (see the ⚠ under that step).

**Automated pre-check** (needs the cloud relays up). Before the manual matrix,
run the live probe — it covers everything about the archive API that does *not*
need a face:

```sh
npx tsx scripts/g1-resolve-smoke.mts    # 81 checks (31 per relay × 2 + 19); expect ALL CHECKS PASSED
```

It publishes a signed account record and a real signed sender chain to relay-1
only, then asserts every relay in its list (relay-1 and relay-2, via federation) resolve the record, reject a
forged higher-`_version` one, refuse an unsigned or wrong-key key blob, report the pending send addressed to an offline
recipient with the right `headIndex`, and serve a `/head-proof` packet that
verifies. A failure here means the manual run will fail too — fix it first.

> Re-runs require the cloud boxes to be up (after a rebuild — CLOUD.md →
> *Rebuild checklist* — update the addresses baked into the probe) and to run
> current code: per box `git pull && npm ci && pm2 restart neuron-relay`
> (`npm ci`, not `npm install`, so the lockfile is never rewritten on the box;
> a box cloned from a bundle pulls from the bundle — CLOUD.md),
> then check `pm2 jlist` restart counts again after >60 s. If you ran a
> manual (non-operator) wipe, bump the generation and zero the face counts on
> **one** relay per SUPERNODE.md → *Resets*; the follower carries it to the rest.

File failures with: browser console log, the relay log (`pm2 logs` from every
box, or the `npm run dev` terminal for the local relay), and which
browser/profile was which account.
