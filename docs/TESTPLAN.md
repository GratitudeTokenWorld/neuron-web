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
| T1, T5, T5.3 | a **real camera**, and (for the 2-attester quorum and the 2-of-n share split) at least **two relays** | last green 2026-08-15; **T1 must be re-run on a real camera since D14 (2026-12-20)**: liveness is now judged on the relays, and that run is what sets the server-side thresholds |
| T2, T3, T4, T6, T7 | a real camera for account creation by hand; their cross-relay halves need the cloud relays | last green 2026-08; **cross-relay halves unrun against the relays rebuilt 2026-12-19** (only the two live probes have run on them) |
| T8, T9, T10 | nothing but the local stack (`npm run e2e`) | full suite 23/23 on 2026-10-17, **local-only** — every "on every relay" sub-step unrun. 2026-12-19 (local-only): T8 specs 13/13, T9 + T10 10/10. 2026-12-20 after D8 (local-only): T9 4/4, T10 + smoke + storage-ui 16/16 |

**Test proportionately** (PRINCIPLES.md → 4): run the rows a change touches,
not the whole matrix; run the whole matrix before a deploy or a phase boundary.

**Topology under test:** 2 cloud relays (super-node archive + attester each) +
your local dev relay + 2–3 browser profiles.

> The two cloud relays were rebuilt on 2026-12-26 ([CLOUD.md → Relay boxes](CLOUD.md#relay-boxes));
> the three before them were deleted on 2026-10-17. A rebuild gets new IPs, so
> update this table and the baked addresses then ([CLOUD.md → Rebuild checklist](CLOUD.md#rebuild-checklist)).
> With two cloud relays a production build needs **both** for account creation
> and fresh-device recovery. Since D14 the local dev relay takes no part in a
> non-`LOCAL_ONLY` creation: only the baked pair can judge and spot-check, and
> the recovery share goes to those two (T1).

| Relay | IP | TLS hostname | peerId | Baked into the client? |
|---|---|---|---|---|
| relay-1 | `185.104.183.235` | `185-104-183-235.nip.io` | `12D3KooWAMF9ayzQ5ZzyamP3kfmpW5M5amx5UYPrqeX9TJ8qEKMR` | yes (wss) |
| relay-2 | `185.104.181.173` | `185-104-181-173.nip.io` | `12D3KooWFnPycrNLF6BLmpS2VikcjRoyYLPqShEpZnhyajkFXWJQ` | yes (wss) |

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
- Testnet face limit is **3** accounts/face (`FACE_MAX_TESTNET`); mainnet is 1.
  Slots are provisional: a verify that never produces an open block is released
  after 5 min, so abandoned attempts do not burn the limit.
- Relays cap attestation at **24 per IP per 24 h** (testnet), enrolment
  challenges at 240 and recovery challenges at 60 (SUPERNODE.md → *Limits and
  refusals*). Only **loopback** is exempt: everything that reaches the local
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
can create an account ("Reached 1 of the 2 attester relays needed").

Since v3 the judge and the checker also each receive a **Shamir share**
(`[Recovery] share stored … nid=…` in both logs); creation aborts if fewer than
2 accept one.

**Before starting, on each box:** `pm2 logs neuron-relay --lines 0 | grep Judge`
(leave it running). Every judged session ends in one line on the judge —
`[Judge] judged acct=… frames=… faces=… framegap=…ms sweepDist=… | <presence>` or
`[Judge] check failed: <kind> stage=<setup:frame|setup:leg1-3|setup:baseline|action:X|rest:X|capture:N>
frames=… faces=… noface=… multi=… undecodable=… stalls=… fallback=… contrast=… turnback=… framegap=…ms size=… luma=…
frac=<last>/max<largest> [sweepDist=…] | faces=… first=…ms maxgap=…ms missrun=…f nowmiss=…f openGap=…ms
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
other input size, `contrast` frames found only in the contrast copy, `turnback` frames in which a
face lost mid-turn was told "Turn back a little", and, when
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
   "Could not set up the camera…". Then
   a **"Relax your face"** baseline taken at that settled distance, then **five
   actions in a random order drawn per enrollment** — smile, open mouth, raise
   eyebrows, close eyes, and a head turn — each animated, each with a 12 s budget and each
   requiring the action to be **held ~0.3 s** (a momentary flicker does not
   count; **close-eyes needs a real 0.5 s hold** — a blink does not pass, and
   its bar stays empty until the eyes are about half closed); then **capture**
   — hold still for 3 samples. The order is drawn **by the judging relay** and
   each action is revealed only when it starts — check it differs between runs.
   Before the session: "Connecting…" and, if the judge is busy,
   "In line: N ahead"; after it, "Calculating…" and "Checking…" (D34)
   for a few seconds while the frames it draws upload.
   **Continuity:** from the first action to the last sample your face may not
   leave the frame for more than **1 s** — gaps between stages included. Worth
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
   - "Reached 1 of the 2 attester relays needed" → a relay is down or its
     `/judge/status` is not `judging: true`.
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

> **All three face flows share one anti-spoofing path** (`challengeAndCapture`):
> account creation, **recovery** (T5) and change-face (Security settings) each run
> setup (framing + depth sweep) → the challenge actions → 3 capture samples
> under one presence guard. Recovery is the one that hands over the keys and the key-blob is public
> by design, so it gets the same treatment as enrollment — expect the full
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

   > **Verified 2026-08-15, both directions:** dim → natural light `distance=0.295
   > margin=0.155 PASS`; bright → dim `distance=0.285 margin=0.165 PASS`. Both
   > measure ~0.51 quantized, so both failed before the fix. The two agreeing to
   > within 0.01 is the point — a lighting change costs a stable ~0.29 either way.

   > Recovery compares the live scan to the stored canonical on **raw** descriptors
   > at 0.90 (0.45 with the model before 2026-12-25) — the same threshold the relay's Sybil check uses. Comparing the
   > *quantized* pair enforces ~0.21 raw and makes a dim-room account
   > unrecoverable in daylight by its own owner (`src/core/face-match.test.ts`
   > pins the regression).
   >
   > With `localStorage.neuron_debug = '1'` the flow logs two `[face]` lines that
   > must be read together — enrollment quality, and the distance recovery
   > actually decided on:
   >
   > ```
   > [face] enroll quality spread mean=… max=… (warn 0.45, reject 0.90) luma=…
   > [face] recovery match distance=… threshold=0.9 margin=… PASS/FAIL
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
   wipes (`[Archive] WIPED by operator` on the ones that received it,
   `WIPED by` the peer follower on the rest within ~60 s), `generation`
   increments on every `/relay-info`, and every open browser clears on next
   refresh.

## Running T8–T10 in a sitting: compressed timing

At production timing the lease is 12 hours and a settlement period 30 days, so
T8's grace step and T9 step 5 are untestable in one session.
`STORAGE_TIMING=fast` divides every storage duration by 120 — 2-minute tick,
12-minute epoch, 6-minute lease — leaving every ratio identical, so the rules
exercised are the rules that ship. The profile is honoured only by the dev
server (`vite serve`); a build always bakes `normal`.

```powershell
# 1. WIPE FIRST. Settlement periods are floor(ts / period), so an existing
#    chain's period numbering is meaningless under the other profile.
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
no archive ever received the block. Returning to the foreground re-publishes
(`Foreground after Ns — re-publishing local state` in the app log), but under
`fast` timing a 6-minute lease also lapses while you are away, so the tab being
visible is part of the test setup, not a nicety.

## T8 — Storage provider lifecycle (steps 1–4 automated; passed 2026-10-17, local-only)

> The lease is **observed service** (`CustodyLiveness`), a new provider is live
> for one **joining grace** window (`MAX_OFFLINE_MS`, 12 h / 6 min fast) so
> joining is possible, routing details ride a signed off-chain **presence
> beacon**, and payment is reader-signed receipts settled automatically (not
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

**Not covered — separate row needed:** automatic settlement (`storage-settle`:
reader receipts → minted credit, spread by `settlementSlot`; since D2 the
storage charge is on the storer's own chain, and its commit is covered by
`e2e/storage-charge.spec.ts`). No manual claim path exists to press, and no TESTPLAN row or
E2E spec exercises settlement end-to-end yet.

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
   first failure; only a second consecutive failure logs
   `Evicting <pub>… from <cid>… after 2 consecutive failures`. A single failure
   followed by a success must leave the holder set unchanged.
   ⚠ **Not really tested yet.** The spec's only check for this step is
   `none(/Evicting .* after 1 consecutive failure/)`, which can never fail:
   eviction fires only at a streak of ≥ 2 (`FAILURES_BEFORE_EVICTION`), and the
   line always says "failures". Run this step by hand until the spec drives a
   real flaky-then-recovered holder.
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

1. **A handed-off publisher never dropped its copy** — ☑ fixed: it releases
   once holders have *proven* custody (T9 step 3 depends on it).
2. **An account's archive record can regress to a stale balance.** ⚠ Open —
   needs Lucian's call. `saveAccount` republishes a caller-supplied object under
   a monotonically increasing `_version`, and the relays keep the highest
   version: two accounts created seconds apart settled at
   `_version=1, balance=1000000` and `_version=3, balance=0`, the later record
   carrying LESS state. How much it matters depends on whether any client
   decision reads `/resolve`'s balance.
3. **A file's first announcement can be lost** (fire-and-forget into a mesh
   with no subscriber) — ☑ mitigated: an announcement is verified against an
   archive and re-published if absent (four attempts over ~3 min), then the
   5-minute re-announce is the backstop. The failures first blamed on this were
   a harness bug — a CID scraped from a log line that truncates it; the helper
   now reads the full CID and rejects anything under 40 characters.

## Result log

| # | Test | Result | Notes |
|---|------|--------|-------|
| T1 | Account creation judged by the relays (D14) | ◐ **Lucian, real camera** | **Run on 2026-12-26 on the rebuilt relays; results are in the private repo (D0b.9).** Not run: a mask, a phone, the five-run pass rate, the spoofs. **2026-12-20 18:43: first judged PASS (relay-2), then stuck on "Captured" — a cold, unbounded template step on the phone; fixed, run log below the table.** **First real-camera run 2026-12-20 09:43–09:45 UTC, both relays: 6/6 failed `presence`** — relay-1: `frames=46 faces=38 maxgap=544ms luma=201` · `38/25 365ms 120` · `37/24 522ms 144` · `33/23 383ms 158`; relay-2: `30/25 572ms 125` · `29/21 436ms 162` (all 640×480, misses=0; `maxgap` was then the interval between analysed frames). Two later attempts failed the same way within setup: relay-2 10:07 `frames=8 faces=1 maxgap=293ms luma=170`, relay-1 10:29 `frames=7 faces=1 maxgap=340ms luma=186` — one face found, then 2–3 misses (consistent with a face too close to be found, which the old log could not show). Fix deployed to both boxes 10:45 UTC (`cf9dd11`). **Causes (fixed the same day):** (1) the one presence guard was clock-only, 1000 ms, tuned at the browser's ~80–100 ms a sample (~10 misses); the relay analyses a frame every 365–572 ms, so it was 2–3 misses — the guard now needs 1000 ms AND 10 consecutive analysed frames without a face (6 s ceiling); the new relay-rate test fails on the old rule as T1 did (`presence stage=setup:frame … framegap=577ms … lost`); (2) the sweep drove faces past what the detector finds: measured on 18 real faces re-framed as the client's q85 640×480 frames through the relay's worker (`scripts/judge-detect-rate.mts`), hit rate at 320 holds ~16/18 from frac 0.25 to 0.42 and falls to 10/18 at 0.50, and falls hardest when the face outline is cut off by the frame edge (0.28 of frames at 320 when cut off by > 0.2 eye spans, 0.87 with ≥ 0.3 spans of room); input 224 finds 0.68 and 0.96 there. JPEG q85 vs q100 made no difference (±1/18). The old start limit (frac 0.341) made the first "closer" leg end at 0.427 — a face already filling the oval (frac ≈ 0.35, DERIVED from the oval and the measured eye-span/jaw 0.597) was told "closer" and left the frame (Lucian). **Changed:** start ≤ 0.30 and no closer than 0.15 eye spans to an edge ("Move back"), the "back" leg ends only ≤ 0.30, "closer" is never cued past 0.42 or with the outline cut off, a lost close face reads "Move back"; a frame with no face at one input size is looked at again at the other (recorded at the size used, so the checker replays it); setup keeps its instruction through 1–2 missed frames (no "Show your face" flicker: 700 ms AND 3 frames); every failure line names the stage, miss causes, face size and the no-face run in ms and frames. **Next attempt — look for:** no "Move closer" while the face already fills the oval; on a failure, `stage=` and `missrun=`/`openGap=` say where and for how long the face was lost, `frac=` whether it was too close, `noface`/`fallback` how often the detector missed. Rebuilt 2026-12-20: the session is judged on a relay and spot-checked by the other, so the old row no longer applies. Automated so far: the judge ↔ checker protocol over real sockets with a scripted face (`relay/judge/*.test.ts`), the browser → Vite → relay → worker stream with Chrome's synthetic camera (605 frames sent, 391 analysed in 60 s, failed `setup:timeout` with no face, as it must), and creation through the dev route (E2E transfer + custody). Never run: a real face through the judge — the thresholds and the sweep-frame gate are unconfirmed until it is. Last green of the old client-judged flow: 2026-08-15 |
| T2 | Cross-relay account sync | ☑ (2026-08) | Through G1 `/resolve` (on-demand, not spontaneous). Cross-relay; unrun against rebuilt relays and since `/resolve` became registry-final |
| T3 | Transfers + offline claim | ☑ (2026-08) | Through G2 `/head-proof` packets; offline **and** wiped-recipient variants. Step 2 automated (`e2e/transfer.spec.ts`, 2/2 on 2026-12-20, local-only, after D19 — the second step passes received funds on through a cosigned checkpoint); the offline and wiped variants not re-run since D15/D16 |
| T4 | NFT mint/transfer/burn | ☑ | Re-verified 2026-08-10 incl. the A→B→A round trip: ownership sticks across refreshes and the claim lands without one. Discovery via inbox signal + `/pending-sends`; claims verify transfer packet + `/token` mint proof |
| T5 | Recovery after wipe — judged release (D14) | ◐ **Lucian, real camera** | **Run on 2026-12-26 on the rebuilt relays; results are in the private repo (D0b.9).** **Rebuilt 2026-12-20** (D14 recovery step): each custodian releases on its own judgement of the session; the trajectory release below no longer exists, so its green does not carry over. Automated: the attacks over real sockets with a scripted face (`relay/judge/recovery.test.ts`, 15/15), and the headless plumbing (`e2e/recovery.spec.ts`: 3/3 on 2026-12-20, LOCAL_ONLY + TEST_FACE — creation, a stranger refused by the relay's match (`release DENIED … fails=1`), the owner recovered from a wiped profile (`share released by dev-synthetic … legacy full share`); smoke 5/5 in the same run). Never run: a real face through a judged recovery on the two relays. Before 2026-12-20, old flow: **Fully green on v3, 2026-08-15**, all four sub-checks. (a) Fresh-device recovery via the face-gated release with all three custodians up — used local x=1 + cloud x=2 and never contacted the third, proving any-2-of-3. (b) Same with relay-2 stopped: `distance=0.158 margin=0.292 PASS`. (c) Photo attempt fails at the action steps before the relay gate is reached; a scripted motionless proof is refused server-side with `ratio 0.02 below 0.9`. (d) **Lockout survives a browser wipe:** 5 scripted bad releases armed a 2-min per-account backoff on all three relays; a completely wiped profile then performed both relay-drawn sequences correctly and was still refused with `locked - try again in 27s`. Note hammering during a lockout does NOT extend it (429 returns before the counter), so escalation costs the attacker real waiting: 3 free, then 30s, 2m, 8m, 32m… to 24h |
| T5.3 | Recovery across a lighting change | ☑ | Both directions verified 2026-08-15: dim→light `0.295`, bright→dim `0.285`, threshold `0.45` (~0.51 quantized — both would have failed before the fix). Pre-v3 run, but the biometric gate it measured is unchanged by v3 |
| T6 | Username uniqueness + face limit | ☑ (2026-08) | Slot counts zero on an operator reset, `nid` preserved. Real camera (two humans for the username half) |
| T7 | Operator-gated reset | ☑ (2026-09) | Exercised repeatedly in dev (epoch propagates relay→relay in ~60 s); the propagation half is cross-relay, unrun against rebuilt relays |
| T8 | Storage provider lifecycle | ☑ (steps 1–4, local-only) | **Passed 2026-10-17** (`e2e/provider-lifecycle.spec.ts`) on `LOCAL_ONLY` + `TEST_FACE` + `STORAGE_TIMING=fast` with `E2E_RELAYS=http://localhost:9092`: register, discovery via `GET /providers` with `—` for what the observer cannot know, deregister removes it, re-register brings it back (own table only). Step 5 is unit-pinned (`provider-ledger.test.ts`), not run in the browser; cross-relay discovery unrun. (A ☑ dated before 2026-09-23 was for the deleted heartbeat/reward flow.) |
| T9 | Publish handoff + repair | ☑ (local-only) | **4/4 twice in a row 2026-12-20** after the dial/discovery fixes, and again after discovery began listing only the present (`ca4ae1c`; one 3/4 between, on dials) (run log below; the 2/4–3/4 runs since D8 were product defects, SCREENING.md §22). **Passed 2026-10-17** (see the note below; step 4 vacuous). First pass: **ALL STEPS PASS** (2026-09-21, `e2e/custody.spec.ts`). Step 1 needs **three** accounts (MIN_REPLICAS is 2 and the uploader never counts itself). Steps 3+4 were unreachable for three separate reasons, all now fixed — the publisher never dropped its copy, the availability check inherited a 10-minute deadline, and the repair trigger was keyed on "nothing came back" rather than "content unavailable". Step 6 is read off the RENDERED holder count (`0 live (1 ever)`) instead of a log line behind an early return and a backoff. Run steps 5+6 isolated (`-g "steps 5"`) if a full-file run stalls on account creation |
| T10 | File index is not global | ☑ (local-only) | **Passed 2026-10-17** on one relay — the "every relay" halves unrun. First pass: **ALL STEPS PASS** (2026-09-21, `e2e/file-index.spec.ts`): archives answer with their own `total`, a client holds only its own files, the one-time migration drops a planted foreign record once and not again, the chip reads `—` rather than a bare 0, and a withdrawal lands as a `removed:true` tombstone. The earlier "archive never received it" failures were a **truncated CID in the harness**, not delivery — step 2b now passes in 1.2 s |
| — | Mobile capture (part of T1) | ☑ | 2026-08-15: account created on a phone through the tunnel. Required three fixes — the capture guide was letterboxed on a portrait feed, close-eyes was unpassable below ~8 fps, and the attesters were unreachable over `https`. Face flows had never been run on a phone before |

> **⚠ T1 needs a real-camera re-run** — since D14 these same decisions run on the judging relay (its `[Judge]` lines, T1), and earlier, after `9ccd1ae` (liveness logic fixes the
> synthetic face cannot exercise): close-eyes must still pass promptly on a
> laptop and a slow phone (with `localStorage.neuron_debug = '1'`, watch
> `[face] eyes … closure=…ms held=` for restarts mid-hold); the close-eyes bar
> stays empty until the eyes are about half-closed, then fills over the 500 ms
> hold; a user who does not finish the depth sweep in 60 s fails with "Could
> not set up the camera…" instead of passing — check that is rare.
>
> Also since 2026-12-19: the presence clock arms at the first face (a slow
> first inference no longer fails setup on "out of frame"), a sweep may not
> start nearer than `START_MAX_FRAC` (users told "Move back" first), and each
> action has 15 s. Every outcome logs `FaceID: … [faces= first= maxgap=
> limit=]` — collect `maxgap` from real passes to re-judge the 1000 ms limit.
>
> **2026-12-20 18:40–18:44 UTC, T1 on a phone (served app, both relays) — the
> first real-camera session the judge PASSED, then stuck on "Captured":**
> ```
> relay-2 18:40:42 [Judge] check failed: static stage=setup:frame frames=43 faces=7 noface=36 … fallback=1 framegap=501ms size=640x480 luma=68 frac=0.194/max0.286 | … first=5008ms maxgap=2867ms missrun=10f … lost
> relay-1 18:43:03 [Judge] check failed: multi stage=action:look-left frames=105 faces=101 noface=0 multi=4 … framegap=703ms size=480x640 luma=121 frac=0.318/max0.441 | … elapsed=28260ms
> relay-2 18:43:56 [Attester] personhood-judged acct=02148d2cdc0d… face=1/3 (new)
> relay-2 18:43:57 [Judge] judged acct=02148d2cdc0d… frames=192 faces=192 framegap=695ms sweepDist=0.277 | … missrun=0f … elapsed=49972ms
> relay-1: nothing after 18:43:03 (no spot hello, refusal or error)
> ```
> **Cause:** the cue line and the status line are one element (`#cameraStatus`),
> so "Captured" still showing means the client never reached "Second relay
> checking…" — it was inside `faceMapFromFrames`, the only await between them,
> and relay-1's silence agrees (no spot socket opened). That was the browser's
> FIRST inference of all three nets: since D14 nothing runs them during the
> session, so it paid the whole WebGL compile with no status and no deadline —
> **6.1–7.8 s cold vs 0.26–0.74 s warm on a desktop at 1–6× CPU throttle**
> (MEASURED, `scripts/facemap-cold.mts`, sample2 ×3, headless Chrome; CPU
> throttling does not slow the GPU process, so a phone GPU is slower by an
> unmeasured factor), unbounded if the context is lost (SCREENING §27).
> **Fixed:** `loadModels` warms every net at both input sizes before the camera
> starts (7.5–9.1 s, under "Preparing face recognition…", 120 s deadline);
> after a pass the client shows "Computing your face template…" (30 s
> deadline, then a failure with a retry), then "Contacting the second
> relay…" / "Sending N frames…" / "Second relay checking N frames…" with a
> deadline on every phase (`SPOT_DEADLINES`, `JUDGE_DEADLINES`); the browser
> analyses each sample at the input size the judge recorded it at; the checker
> logs hello accepted, need sent, frames received (count, KB, ms), upload or
> analysis timeout, and the verdict with upload/analysis times, and gives up
> analysis after `spotAnalyseMs` (60 s). **Not changed — `static`:** 10
> byte-identical frames from the client at the start of setup (first face at
> 5 s, a 2.9 s gap between analysed frames, luma 68): the client re-encoded a
> camera feed that had stopped updating — a frozen/starting phone camera, not
> a photo; the person saw "The camera image stopped changing — a frozen camera,
> or a still picture". Proposal (Lucian): send only new video frames
> (`requestVideoFrameCallback`), so a short freeze becomes a stall the presence
> guard already tolerates for 1 s/10 frames instead of a `static` abort; the
> relay's rule stays. **Not changed — `multi`:** 4 of 105 frames during a
> portrait look-left with a large face (frac max 0.441), after the worker's
> merge of boxes overlapping > 50 %. Unknown whether a split head or a real
> second face: the failure line now logs each runner-up box as
> `second=[s<score>/ov<overlap>/sz<size>]`; decide from those, not from this
> run. **Next attempt — look for:** "Preparing face recognition…" for a few
> seconds before the camera; after "Captured", the template and second-relay
> statuses in turn, and on relay-1/-2 the `[Judge] spot …` lines. Verified:
> unit suite **2,379 pass + 1 expected-fail / 213 files** (new: a silent
> checker/judge at every phase ends in an error within its deadline —
> `relay/judge/client-deadlines.test.ts`; the checker's analysis and upload
> timeouts and its phase logs — `service.test.ts`; a hung or throwing template
> step is a rendered failure — `src/ui/post-judge.test.ts`), typecheck 0 on
> all four, build clean (dev strings absent), `e2e/smoke` + `e2e/recovery`
> 8/8 (LOCAL_ONLY + TEST_FACE). Not verifiable here: a phone GPU's warm-up time.
> **Deployed** `db565c2` to both relays and both served apps 19:15 UTC, no
> wipe (pm2 stable after 77 s, unstable 0); `g1-resolve-smoke` 77/77,
> `backfill-smoke` all pass. Left by the stuck attempt: relay-2's face entry for
> that face at count 1/3, bound to key `02148d2cdc0d…`; no open block, the
> provisional username released at 18:59 (FACE_USE_TTL) — a retry is not
> blocked (a new key takes slot 2/3 on relay-2).
>
> **2026-12-24, start from a checkpoint (pruning prerequisites 1, 2, 3, 7, 9;
> NOT deployed, checkpoint statement v4: the next network starts wiped):** full
> `npm test` **2,760 pass / 249 files**, typecheck 0 (four configs), build clean.
> LOCAL_ONLY + TEST_FACE stack, fresh relay data: `smoke` 5/5, `devices` 1/1,
> `recovery` 4/4 (new: a judged rebind; a thief with the PIN is refused), and
> with `RECALL_AFTER_MS=60000` `transfer` 4/4. One relay, so k = 1: **not
> covered** — two cosigners, and a checkpoint start over HTTP
> (`/checkpoint-start`, `/checkpoint-earlier`), which no client uses yet.
>
> **2026-12-24, D24, D25, D27 (NFT custody, cosigned cuts, final credits; NOT
> deployed, checkpoint v3 and a new `sub-revoke` field: the next network starts
> wiped):** full `npm test` **2,710 pass / 245 files**, typecheck 0 (four
> configs), build clean. LOCAL_ONLY + TEST_FACE stack, fresh relay data,
> `RECALL_AFTER_MS=60000`: `smoke` 5/5, `transfer` 4/4 (new: an NFT there and
> back, the holder's custody checkpoint written first), `devices` 1/1 (the relay
> cosigned the cut). One relay, so k = 1: **not covered** — two referees over
> HTTP, a revoke with one referee down, and the live probe's new `/sub-cut` check.
>
> **2026-12-21, pruning prerequisites — S42, the per-claimant S33 guard, the
> stale-source rule, settle pruning (`31efa52`, `971742f`, `ed1ecfd`,
> `b7c4fe4`; NOT deployed — there are no relays; consensus rules changed, so
> the next network starts wiped):** full `npm test` **2,580 pass + 4 expected-fail / 235 files** (S35, S43 twice, S44), typecheck 0
> (four configs, exit code checked), build clean (`neuron_test_face|SYNTHETIC
> FACE`, `/dev-relay/`, `dev-synthetic` absent from `dist/`; the same grep
> matches a control pattern). On a wiped LOCAL_ONLY + TEST_FACE stack (fast
> clock, one relay, identity kept): `smoke` 5/5, `recovery` 3/3, `transfer`
> 2/2 (+ the recall step skipped without a short horizon), `storage-charge`
> 3/3, `read-economy` 1/1, `custody` (T9) 4/4 (13.2 min). Stack wiped and
> restarted with `RECALL_AFTER_MS=60000`: `transfer` 3/3 — relay `[Outcome]
> recall cosigned` for the unclaimed send, `recall refused …: send already
> claimed` for the claimed one. **Not covered in a browser:** the S42 gate
> itself (a receive first seen past the horizon waiting for the referees'
> `claim`) — the spec's receives are all seen young; it is tested in
> `ledger/s42-claim-evidence.test.ts` and `node/claim-evidence.test.ts`
> against fakes of `/outcome`, never against a live referee. Not run:
> anything cross-relay, the live probes (no boxes), `devices`, `storage-ui`,
> `provider-lifecycle`, `file-index` (T10). **Nothing deletes:** `prunePlan`
> is still a selection no store acts on (ARCHITECTURE §4.6 → *Why nothing
> deletes yet*).
>
> **2026-12-20/21, Part B — D21, sub-accounts, manifests, pruning rule
> (`f5bd16f`, `a58b605`, `fd65acd`, `bb7e5d3`; NOT deployed, needs a wipe):**
> full `npm test` **2,476 pass + 1 expected-fail / 224 files**, typecheck 0
> (four configs), build clean (dev strings absent from `dist/`; the recall
> horizon bakes 360 days). On a wiped LOCAL_ONLY + TEST_FACE stack
> (`RECALL_AFTER_MS=60000`, `STORAGE_TIMING=fast`): `e2e/transfer` 3/3 — an
> unclaimed send recalled after the horizon (relay: `[Outcome] recall
> cosigned`), a claimed one refused (`recall refused …: send already
> claimed`); `e2e/devices` + smoke 6/6 (add a device as `home.<user>`, list,
> revoke → "revoked at #0"); `e2e/read-economy` + `storage-charge` +
> `recovery` 7/7; `e2e/custody` (T9) 4/4 (13.1 min). Not run: cross-relay
> recall race on the two boxes (needs B deployed), a real phone adding a
> device. `g1-resolve-smoke` gains `/outcome` and `/recall` checks that pass
> only once B is deployed.
>
> **2026-12-20, a sign-up retry reuses its account key (`901e852`;
> ARCHITECTURE §10.2 → *Face slots*):** unit tests for the attempt
> (`src/ui/signup-attempt.test.ts` 8/8), the relay attacks (`relay/attest.test.ts`
> 10/10: a full face retrying its bound key keeps its slots and one nullifier;
> a key bound to one face carries no slot to another) and a second open for one
> key (`identity-consensus.test.ts`); typecheck 0, build clean (dev strings
> absent); `e2e/signup-retry` 2/2 + smoke 5/5 (LOCAL_ONLY + TEST_FACE): a
> same-page retry after a cancelled PIN reuses key and attestations (one
> judged session; relay logs one `(new)`), a retry after a reload reuses the
> key and the relay logs `(retry)` on the same slot. **Deployed** to both
> relays and served apps 20:33 UTC, no wipe, after 14 min with no
> `[Judge]`/`[Recovery]` activity: `g1-resolve-smoke` and `backfill-smoke` all
> pass; restart counts steady 60 s after the probes (relay-2's extra restart is
> `backfill-smoke` stopping and starting it, by design). **Lucian, real
> camera:** cancel the PIN once, retry — the log should say "reusing 2
> attestation(s)", with no second camera session; or reload mid-flow and
> retry — the relays should log `(retry)`, not a new slot.
>
> **2026-12-20, face slots given back, the frame gate, S40 (c), one-line
> camera header (`424e36b`, `e530729`, `d50ba19`, `81a25e8`; ARCHITECTURE
> §10.2, §13 S40):** full `npm test` **2,410 pass + 1 expected-fail / 215
> files**, typecheck 0 (four configs), build clean (dev strings absent),
> `e2e/smoke` + `e2e/recovery` + `e2e/transfer` **10/10** and
> `e2e/camera-status` 3/3 (LOCAL_ONLY + TEST_FACE; the camera-status spec fails
> at 360/375/390 px with the old strings). **Deployed** `d50ba19` to both relays
> and served apps 19:53 UTC and `81a25e8` 20:19 UTC, no wipe: `g1-resolve-smoke`
> **81/81** (incl. a record published before its open is held back, then
> served; a bare keypair's record is never served), `backfill-smoke` all pass.
> Boot on both: 1 record served, 3 old probe records held pending (no open).
> **Lucian's stuck-attempt slot:** relay-2 released key `02148d2cdc0d…` at
> 20:12:08 UTC (`released face slot … no peer attested it (1 peer(s) signed),
> no open`); that face now holds 1 binding, `037768413022…` (complete, the
> 19:40 T1 that passed both relays).
>
> **2026-12-20, D19 — the yearly per-account checkpoint (`a3977b1`;
> ARCHITECTURE §4.6, §13 S34/S37):** unit suite **2,361 pass + 1
> expected-fail (S35) / 211 files** — S34's `it.fails` now passes; typecheck
> 0 (four configs), build clean (no test-face / dev-relay / dev-synthetic
> strings in `dist/`). Local-only stack (fast clock; local relay data wiped
> once at the start, identity kept — generation 19 → 20): `smoke` 5/5,
> `transfer` **2/2** with a new step — bob spends past his received 5 UNIT,
> his client writes `[Checkpoint] wrote #2 (backing)` cosigned by the local
> relay (`[Checkpoint] cosigned … through #1`), and alice's light claim
> settles with nothing pending. Its first run failed `no cosigner answered`:
> the dev server did not proxy `/checkpoint` (the same gap the
> `vite.config.ts` comment records for `/files` and `/head-proof`; Caddy on the
> boxes forwards every non-file path, so production was unaffected) — fixed
> before the commit, and the run before the fix is the step's falsifier.
> `read-economy` 1/1, `storage-charge` 3/3, `custody` (T9) **4/4** (14.4 min).
> **Deployed with a testnet wipe** (relay + served app, 14:30 UTC, 94 min after
> the last `[Recovery]` line, none from `[Judge]` but worker start-ups):
> accounts existed — relay-1 had loaded 14 account records, relay-2 16. Relay-1
> wiped by hand (SUPERNODE.md → *Resets*: stores moved to
> `~/relay-wipe-gen6-<ts>` on the box, face counts and bindings zeroed, 18 faces
> kept), generation 6 → **7**; relay-2 followed at 14:31:30 (`WIPED by peer
> relay … → generation 7`). pm2 online after 60 s, restart counts 14 / 15
> (+1 each, steady). `g1-resolve-smoke` **77/77** — both relays cosign the
> same statement for the probe chain's head and the pair satisfies the baked
> policy; each refuses a non-head index (409) — `backfill-smoke` ALL CHECKS
> PASSED.
>
> **2026-12-20, D11 large-file (throughput) half (`be87feb`; ARCHITECTURE
> §8.3, §13 S39 (d)/(e)):** **Measurement first** — how many bytes a sample
> needs. `scripts/throughput-curve.mts` (ranged GETs of the served app's 3.1 MB
> bundle from relay-1 over WAN HTTPS, 5 reps per size, medians,
> after-first-byte rate, MiB/s): cold connection 128 KiB 3.7 MB/s, 1 MiB 13.4, 2 MiB
> 22.2, 3 MiB 28.0 (still rising — slow start); warm (after one untimed
> fetch, as the walk is) ≤ 64 KiB **196–499 MiB/s** (the range arrived inside
> the open window — an artefact), 128 KiB 10.0, 1 MiB 20.9, 2 MiB 35.8, 3 MiB
> 28.8. `scripts/throughput-curve-rtc.mts` (WebRTC data channel, loopback,
> headless Chrome, warm): ≤ 64 KiB one message (no rate), 128 KiB 41.7, 1 MiB
> 31.6, 2–8 MiB 29.6–30.8 MiB/s. Hence the reader's floor 128 KiB and the
> sample 1 MiB (an under-estimate on fast links, which only plans more
> copies). Unit suite **2,330 pass + 2 expected-fail / 208 files**, typecheck
> 0 (four configs), build clean (no test-face / dev-relay / dev-synthetic
> strings in `dist/`); the dial test fails when the clock starts before the
> request (checked). Local-only stack (fast clock, relay data not wiped):
> `smoke` + `storage-ui` + `read-economy` **11/11** (2.6 min), `custody` (T9)
> **4/4** (13.9 min) — its uploads are 64 KiB, so no leg ran; its one walk
> degraded at rung 1 against a closed holder and the leg then waited out a
> timeout (fixed: no leg after a first rung that did not serve). **Live leg**
> (a one-off spec, not committed: alice + two providers, a 3 MiB upload):
> `throughput 5.74 MiB/s over 3 × 1048576 B … signed and posted` against a
> holder serving the block from its smoke FS (one frame) — smoke over loopback
> WebRTC, a fifth of the raw channel's 30 MiB/s. Deployed to both boxes (relay
> + served app, no wipe, ≥ 40 min after the last `[Judge]`/`[Recovery]`
> line): pm2 online at 60 s, restart counts steady (13 = 12 + this restart);
> `g1-resolve-smoke` ALL CHECKS PASSED, `backfill-smoke` 7/7.
>
> **2026-12-20, S40 presence gate + the listing-window measurement (`f4fae1c`;
> ARCHITECTURE §8.4, §13 S40):** `POST /presence` holds a beacon only for an
> account whose attested open is archived on that relay (404 `no-attested-open`
> otherwise; the client retries that relay at 15 s / 60 s / 5 min). Unit suite
> **2,300 pass + 2 expected-fail / 208 files**, typecheck 0 (four configs),
> build clean (no test-face / dev-relay / dev-synthetic strings in `dist/`).
> Local-only stack (fast clock, relay data not wiped, restarted before the
> E2E runs): `smoke` + `storage-ui` **9/9 + 1 skipped** ("a provider we hold no
> chain for" — fresh restart, nothing listed), `custody` (T9) **4/4** (13.5 min).
> The relay's new `[Presence]` line over these runs: `stored 40`, no
> `no-attested-open` (every open was archived before its first beacon).
> **Measurement** (`scripts/presence-gaps.mts 3 40`, fast clock, 3 fresh
> foreground providers, 40 min): 495 posts, all 200; **492 re-post gaps**,
> p50 = period + 9 ms, p90 + 16 ms, p99 + 24 ms, max + 47 ms (period 15 s);
> none > 1.5 periods. Loopback loses nothing, and Playwright keeps every page
> `visible` with unthrottled timers (headless, headed, minimised, behind a
> second page, and a plain Chrome over CDP all tried), so neither field loss
> nor background throttling is in it — `DISCOVERY_LISTED_MS` stays 90 min.
> Neither box had logged a single presence post (no relay line, no Caddy
> access log); the `[Presence]` line now does, per 10-min sweep. Deployed
> `22e227c` to both boxes (relay + served app, no wipe, after 78 min with no
> `[Judge]` line on either): pm2 online at 60 s, restart counts steady (12);
> `g1-resolve-smoke` ALL CHECKS PASSED (73; run twice by mistake),
> `backfill-smoke` 7/7.
>
> **2026-12-20, T9 flakiness — root causes (SCREENING.md §22, ARCHITECTURE
> §13 R13):** read off both ends of every dial with the new harness switches
> (`E2E_LOG_DIR`: each device's whole console on close; `E2E_RTC_TRACE=1`:
> `[rtc]` state lines). Six product defects and one harness race: (a) gossip reorders
> one sender's WebRTC signals — in one run, 11 candidates arrived before their
> description and were dropped ("remote description was null") against 14
> descriptions applied; a
> pair that lost both sides' candidates never started ICE (steps 3+4: Alice ↔
> Bob, both PCs stuck in `new`); (b) smoke keeps that dead
> `RTCPeerConnection`, so every later push, pull and probe between the pair
> timed out (`Connection to '…:5891' timed out` every round for minutes);
> (c) every push failed on its body type (`Unknown body type` → `A timeout
> occured reading the http response signal`); (d) once pushes worked, push and
> pull wrote one block together ("Key already exists"); (e) discovery replaced
> its providers with each 20-record salted page, and with > 20 registrations
> on the relay (29, later 50 — every spec run adds them) an admitted holder
> left the page, read as not live, and was dropped: the step 5+6 "Local only"
> rows, and a step 1 stuck at `1 live holder(s) of 2 confirmed`; (f) a read's
> mesh stage was abandoned at 1.5 s while a fresh dial took 1.9 s, with no
> custody peer to fall back to — read-economy's "Content not found". And one
> harness race: step 5 closed Bob on his own "Cached" line, before Alice's
> probe admitted him; it now waits for Alice's `of N confirmed`. Fixed in
> `smoke/hubs.ts` (sender sequence), `smoke/dial-health.ts` +
> `SmokeStore.peerFetch` (drop a connection with no channel after two dial
> windows), `pushBlock` (a `Uint8Array`), `smoke/path-writes.ts`,
> `ProviderLedger.setDiscovered`, `fetchInStages`. Environment: one machine,
> one relay, ~10 browsers per run; another project's `next dev` on :3000 was
> left alone — nothing pointed at load. Results on the local-only stack (fast
> clock, local relay data wiped once at the start, identity kept, NOT wiped
> between runs, so the provider count kept growing): before the fixes 2/4,
> steps 3–6 then lost to a mid-run reload; while they landed one at a time
> 3/4 (steps 5+6: the harness race), 4/4, 3/4 (an over-strict harness wait, since fixed),
> 3/4 (steps 5+6: (e)), step 1 failed on (e) (aborted), then 4/4, 4/4, 4/4;
> **final code: T9 4/4 (14.8 min) and 4/4 (16.7 min) back to back,
> `read-economy` 1/1 (its read took 2.7 s and succeeded — (f) would have
> failed it), `smoke` 5/5.** Unit suite **2,156 pass + 2 expected-fail** / 199
> files, typecheck 0 (four configs), build clean (no test-face / dev-relay
> strings in `dist/`). Client only; no relay change, no deploy, no wipe.
>
> **2026-12-20, D11 — shared calibration results (`fb6700b`, `2785208`,
> `90d100f`, `6d1afa9`):** local-only stack (fast clock, relay data NOT
> wiped; 50+ provider registrations accumulated). Run 1 (before the walk
> fixes): `custody` 4/4 + `smoke` 5/5 + `storage-ui` 5/5 — but the device
> logs held **no** `Calibrated` line in 16 min: spot-check samples reset the
> walk's due time, so no holder was ever walked (fixed, `90d100f`). Run 2
> (walks running): 12/14 — T9 steps 1 and 2 failed at upload on
> `selectProviders: … 0 remote candidates` (the new providers not yet in the
> salted discovery page — before any calibration ran, so not D11; class (e)
> above with > 50 registrations). The walks that ran judged nothing (rungs 1
> and 2 under 3 samples — fixed, `90d100f`). Run 3 (final client code
> except the warm-up fetch, `6d1afa9`): **`custody` 4/4 + `smoke` 5/5**;
> alice walked both holders and **signed and posted** each result (`degraded
> at 1 concurrent — capacity 0`, then `stopped at 16 … the prober's own
> ceiling`), and the local relay's `GET /calibration` served each back with
> the prober's open; with one prober each, both stayed at the smallest rung
> (correct: 3 are needed). The rung-1 degradation is what `6d1afa9`
> addresses (the dial inside rung 1). Unit suite **2,245 pass + 2
> expected-fail / 207 files**, typecheck 0 (four configs), build clean (no
> test-face / dev-relay strings in `dist/`). Relay deployed to both boxes
> (no wipe), pm2 online at 60 s; `g1-resolve-smoke` ALL CHECKS PASSED
> (incl. the 8 new `/calibration` checks), `backfill-smoke` 7/7.
>
> **2026-12-20, #69 exact, S39 (b), S38 (f) (`f795dff`, `187afc7`,
> `bab0f69`):** each fix has adversarial tests run once against the old code
> (they failed: a 4 MB block re-fetched 12× credited 8,386,560 B; fresh
> attacker results displaced all 8 honest probers, on the relay and in the
> client book; an unsigned ticket request returned 200). Unit suite **2,263
> pass + 2 expected-fail / 207 files**, typecheck 0 (four configs), build
> clean (no test-face / dev-relay / dev-synthetic strings in `dist/`).
> Playwright on the local-only stack (fast clock, relay data not wiped):
> `smoke` + `read-economy` + `transfer` **7/7** (2.7 min) — the two
> account-creating specs went through the signed ticket request and the dev
> synthetic route. Deployed to both boxes (no wipe; relay + served app
> together, after ≥ 10 min with no `[Judge]` line on either box): pm2 online
> at 60 s, restart counts steady; `g1-resolve-smoke` ALL CHECKS PASSED (73,
> incl. the 4 new ticket-request refusals), `backfill-smoke` 7/7.
>
> **2026-12-20, discovery lists the present (`ca4ae1c`; ARCHITECTURE §8.4,
> §13 R13/S40):** the relay's discovery ring held every browser that ever
> registered — on the local relay **89** registrations, **64** of them without
> an archived open (every registration before ~06:00 UTC that day; why those
> opens are absent was not investigated) — so a fresh provider missed most 20-slot pages (class (e),
> T9 steps 1–2 "0 remote candidates"). `/providers` now lists only providers
> with an archived open and a beacon heard within `DISCOVERY_LISTED_MS`
> (90 min). Local-only stack (fast clock), relay data **NOT wiped** first:
> right after the restart the page was empty (no beacons yet), and after T9's
> step 1 it carried 2. Runs: `custody` **4/4** (15.4 min), **3/4** (21.4 min —
> steps 3+4 timed out on `Handoff complete`: alice had 4 remote candidates,
> one already holding, and every push to the other three died on `no channel
> … opened in two dial windows`; the run had no device logs, so whether the
> second live holder was among them is unknown — the R13 dial residual's
> signature, not a discovery miss), then with `E2E_LOG_DIR` + `E2E_RTC_TRACE`
> **4/4** (13.7 min) and **4/4** (13.7 min) back to back — no device logged
> `0 remote candidates`; candidates ranged 2–6. `storage-ui` + `smoke`: the
> first try hit `Rate limit: max 40 judge tickets per address per 24h` at
> account creation (four T9 runs had spent the local relay's judge-ticket
> budget — it does not exempt loopback; a relay restart clears it), then 9/9
> with "a provider we hold no chain for" **skipped** (fresh restart, nothing
> listed — correct), then after one T9 step-1 run `storage-ui` **5/5**. Unit
> suite **2,258 pass + 2 expected-fail / 207 files**, typecheck 0 (four
> configs), build clean (no test-face / dev-relay strings in `dist/`). Relay
> deployed to both boxes (no wipe), pm2 online at 60 s (restart counts
> steady); `g1-resolve-smoke` ALL CHECKS PASSED (69), `backfill-smoke` 7/7;
> both boxes' `/providers` empty right after the restart, as designed.
>
> **2026-12-20, retention step 1 — binary block codec (`375d461`, `1329baf`,
> `8f6e0c8`, `2157494`):** unit suite **2,139 pass + 2 expected-fail** / 197
> files (`engine/core/block-codec.test.ts`: every block type round-trips with
> its hash unchanged, every decoder rejection, truncation / bit-flip / junk
> fuzz). Typecheck 0 on all four configs, build clean (no test-face /
> dev-relay strings in `dist/`). Local-only stack (`LOCAL_ONLY` + `TEST_FACE` +
> **fast** clock, local relay data wiped except identity keys,
> `E2E_RELAYS=http://localhost:9092`): `smoke` **5/5**, `transfer` **1/1**,
> `storage-charge` **3/3**, `file-index` (T10) **6/6**, `read-economy` 0/1 then
> **1/1** on a rerun (the first read found no reachable holder: "Content not
> found"). `custody` (T9) **2/4**: step 1 and steps 5+6 failed on
> browser-to-browser dials timing out (`Connection to '…:5891' timed out`, one
> `Unknown body type` on push) — the pre-existing class reproduced at
> `cfe1c1a`, not chased. Deployed to both relays and wiped (stored and wire
> format changed): generation 4 → **5** by hand on relay-1 (archive, account
> stores, keyblobs, usernames, recovery shares, operators and their `.bak`
> removed, face counts and bindings zeroed); relay-2 followed (`WIPED by peer
> relay … → generation 5`), its old `.relay-engine-blocks.json` removed. pm2
> steady after 80 s (no restarts). Probes: `g1-resolve-smoke` **57/57**,
> `backfill-smoke` **ALL CHECKS PASSED**; both relays write
> `.relay-engine-blocks.bin` (`NEBA` v1, identical 4,544 B after the probes);
> `/providers?salt=` 200 on both.
>
> **2026-12-20, D2 — storage is account state, charged on the storer's own
> chain, burned (`bc213c3`, `54777f5`, `3b92c6c`):** unit suite **2,090 pass +
> 2 expected-fail** / 196 files (`src/ledger/storage-charge.test.ts` holds the
> adversarial set; S37 pinned as a measured residual, not a failing test).
> Typecheck 0 on all four configs, build clean (no test-face / dev-relay
> strings in `dist/`). On the local-only stack (`LOCAL_ONLY` + `TEST_FACE` +
> **fast** clock, local relay data wiped, `E2E_RELAYS=http://localhost:9092`):
> `smoke` **5/5** + the new `storage-charge` spec **3/3**, run twice (8/8 after
> the help-text change): a 200,000 B publish lands a `storage-commit` and the
> *Your Storage* panel reads 200000 committed; a remove commits 0 B.
> `storage-ui` 4 passed + 1 skipped (no remote provider, as designed),
> `transfer` **1/1**, `read-economy` **1/1**. `custody` (T9): run 1 (relay up
> for hours of runs) 2/4, run 2 (fresh stack) 3/4, run 3 (steps 5+6 alone)
> 0/1 — every failure is browser-to-browser dials timing out (`Connection to
> '…:5891' timed out`, one smoke `Unknown body type` on push) or its result
> (row reads `Local only`: the owner never admitted the holder). **The same
> steps 5+6 fail identically at the parent commit `cfe1c1a`** (worktree, same
> machine), so this is pre-existing, not D2; every step passed in at least one
> run. Open: T9 dial flakiness on this machine. Deployed to both relays and
> wiped (consensus-visible: new block fields and rule): generation 3 → **4**
> by hand on relay-1 (account stores, operators and their `.bak` removed, face
> counts and bindings zeroed); relay-2 followed (`WIPED by peer relay … →
> generation 4`). pm2 steady after 90 s. Probes: `g1-resolve-smoke` **57/57**,
> `backfill-smoke` **ALL CHECKS PASSED**; `/providers?salt=` 200 on both.
>
> **2026-12-20, D10 — app reads reach the read economy (`4462c77`, `8b93f72`,
> `9ba2ec8`, `ba78459`):** unit suite **2,035 pass + 2 expected-fail** (S34;
> S35, the smoke-address claim found attacking D10) / 192 files. Typecheck 0 on
> all four configs, build clean (no test-face / dev-relay strings in `dist/`).
> On the local-only stack (`LOCAL_ONLY` + `TEST_FACE` + **fast** clock, local
> relay data wiped for the profile switch, `E2E_RELAYS=http://localhost:9092`):
> `smoke` **5/5**, the new `read-economy` spec **1/1** (Bob opening Alice's file
> credits her once — `read of <cid>… credited … (read 1 of this file this
> window…)` on Bob, `read receipt from` on Alice; a second open credits nothing;
> Alice opening her own file credits nothing), `storage-ui` **5/5**,
> `file-index` (T10) + `transfer` **7/7**, `custody` (T9) **4/4** (14.4 min).
> The mint needs three readers, so it is covered by `app-reads.test.ts` (one
> settle per period at exactly the receipts' bytes; a stranger agrees). Client
> only, nothing consensus-visible or relay-side changed (`createBlock` emits the
> same bytes): no deploy, no wipe of the cloud relays. Cross-relay rows unrun.
>
> **2026-12-20, D9/D15/D16 — timestamps, sender arithmetic, pending credit
> (`e1b41c9`, `0a35e53`, `e28c215`, `aebb444`):** unit suite **2,017 pass + 1
> expected-fail** (S34, the residual proposed as D19) / 191 files; the S29 and
> S30 known holes are plain tests now. Typecheck 0 on all four configs, build
> clean (no test-face / dev-relay strings in `dist/`). On the local-only stack
> (`LOCAL_ONLY` + `TEST_FACE`, normal clock, `E2E_RELAYS=http://localhost:9092`):
> `smoke` + `storage-ui` **10/10**; the new `transfer` spec (T3 step 2: two
> devices, 5 UNIT, recipient settles spendable with nothing pending) **1/1**.
> Deployed to both relays and wiped (consensus-visible: a receive without a
> source is refused, credit semantics changed, the head-proof packet carries the
> send's parent): generation 2 → **3** set by hand on relay-1 (account stores
> and their `.bak` removed, face counts and bindings zeroed); relay-2 followed
> within 60 s (`WIPED by peer relay … → generation 3`). pm2 steady after 60 s
> (no restarts beyond the deploy's). Probes: `g1-resolve-smoke` **57/57**
> (its `/head-proof` check verifies the new packet), `backfill-smoke` **ALL
> CHECKS PASSED**; `/providers?salt=` answers 200 on both. Cross-relay browser
> runs still unrun.
>
> **2026-12-20, D8 — ask, carry, tell only the parties (`3f867ab`…`347a391`):**
> on the local-only stack (`LOCAL_ONLY` + `TEST_FACE` + fast clock, `E2E_RELAYS=
> http://localhost:9092`): `smoke` + `storage-ui` + `file-index` (T10) **16/16**
> (run twice, before and after the last client change); `custody` (T9) **4/4**
> in 14.7 min on `1ac267b`. Before that commit T9 went 0/4, 1/4, 1/4: deleting
> `peer-addrs` took away the only path the smoke WebRTC signals had (relays now
> mirror `ws/{peerId}`, `0115feb`), signals through the relay arrived in bursts
> that lost every ICE candidate (`ff78a74`), and requests sent over a WebRTC dial
> stayed lost once a dial failed (`1ac267b` moves them onto the signalling
> channel). The unit suite caught none of the three. Unit suite 2,001 pass +
> 2 expected-fail (190 files), typecheck 0, build clean. Deployed to both
> relays (pm2 stable after 60 s); `/presence` answered on both over https
> (200 / 400 without `pub` / 403 forged / 204 preflight); probes `g1-resolve-smoke`
> **57/57**, `backfill-smoke` **ALL CHECKS PASSED**. Cross-relay browser runs
> still unrun.
>
> **2026-12-19, storage decisions D7, D6, D18 (`9af3492`, `7600428`, `84efac6`),
> client-only:** `storage-ui` **5/5** on the local-only stack (`LOCAL_ONLY` +
> `TEST_FACE`, normal clock). `custody` (T9) was edited for `RELEASE_AT` (step
> 3 now needs six accounts; the spec checks the publisher *keeps* its copy at
> two holders); run afterwards on `d77483e`, fast clock: **4/4** in 17.4 min.
> Unit suite 1,987 pass + 2 expected-fail (189 files), typecheck 0 on all four
> configs, build clean.
>
> **2026-12-19, TLS in front of both relays (`430ec24`, `a6771a4`):** Caddy
> 2.11 on 443 for `185-104-183-95.nip.io` / `185-104-183-196.nip.io`, Let's
> Encrypt certificates (valid to 2027-03-19, Caddy renews), security group +80
> +443. `curl https://<host>/relay-info` without `-k` → `ready:true`,
> `bootstrapAddr` = the wss address, generation 2 on both; a raw WebSocket
> upgrade on `/relay-ws` → 101; a Node libp2p dial of each baked
> `/dns4/…/wss/http-path/relay-ws` address → connected, ping ~20 ms; CORS
> preflight on `/face-verify/challenge` → 204 with `Allow-Origin: *`; a spoofed
> `X-Forwarded-For` reaches the upstream overwritten with the real peer.
> Boxes updated by re-running `setup-relay-box.sh` (idempotent on a live box;
> `TLS_HOST` reached the relay's env). Probes over https: `g1-resolve-smoke`
> **57/57** (run twice), `backfill-smoke` **ALL CHECKS PASSED**. Unit suite
> 1,944 pass + 2 expected-fail (187 files), typecheck 0, build clean. **No
> browser or phone has run against the TLS relays yet** (Playwright skipped).
>
> **2026-12-19, after the storage, p2p and ledger fixes (`f882b6a`…`9ef3074`):**
> on the local-only stack (`LOCAL_ONLY` + `TEST_FACE` + fast clock),
> `smoke` + `storage-ui` + `provider-lifecycle` **13/13**, then `custody` (T9)
> + `file-index` (T10) **10/10** in 18.5 min. Unit suite 1,860 pass + 9
> expected-fail known holes (182 files); typecheck 0 on all four configs.
> Both relays then updated to `cae5dbe` (with the review fixes): `g1-resolve-smoke`
> **57/57**, `backfill-smoke` **ALL CHECKS PASSED**.
> On `46d76d5` (review fixes + face-check changes), local-only: `smoke` +
> `storage-ui` + `provider-lifecycle` + `file-index` **19/19**; `custody` (T9)
> not re-run after the fixes.
> Relays then updated to `583dc88` (D1: R0, T1, T2): both reloaded all 33
> archived blocks with none refused, so no wipe was needed; `g1-resolve-smoke`
> **57/57**, `backfill-smoke` **ALL CHECKS PASSED**.
> Relays then updated to `d72b5df` (D0: attestation v2, one open rule): relay-1
> dropped the 9 v1-attested opens on reload; the testnet was wiped to generation
> 2 through the relays' own `performNetworkWipe` (generation bumped on one box,
> the other followed, then the reverse). Probes, now with real v2 attestations:
> `g1-resolve-smoke` **57/57**, `backfill-smoke` **ALL CHECKS PASSED**.
>
> **2026-12-19, the relays rebuilt as two boxes** (`neuron-relay-1`/`-2`,
> provisioned from `main` at `18c4803`; CLOUD.md → *Relay boxes*): only the
> live probes ran. `g1-resolve-smoke` **57/57** (20 per relay × 2 + 17
> network-wide) and `backfill-smoke` **ALL CHECKS PASSED**; on both boxes
> `/relay-info` answers `ready:true` at generation 0, a STUN Binding Request
> answers Binding Success, an unauthenticated TURN Allocate answers 401 realm
> `neuron`, and `/turn-credentials` answers 200. **No browser row has run
> against them yet.**
>
> **2026-12-15, after the cleanup and owner-signed key blobs (`a641b40`):**
> `smoke` + `storage-ui` + `provider-lifecycle` **13/13** on the local-only
> stack. Accounts created through the UI stored *signed* key blobs on the local
> relay; old unsigned rows were dropped on load. **T9 and T10 were not re-run**
> — the full 23-test suite last ran on 2026-10-17, below.
>
> **2026-10-17, the last full run: 23/23 passed in one run (18 min)** — the
> whole automated suite (T8, T9, T10, `storage-ui`, `smoke`) at `8420c18`, on
> the local-only stack (`LOCAL_ONLY=1`, `TEST_FACE=1`, `STORAGE_TIMING=fast`,
> `E2E_RELAYS=http://localhost:9092`). Two failures earlier that day were real
> and are fixed: the E2E helper reused one synthetic face per name (the 4th
> "alice" hit the 3-per-face cap), and an owner could never confirm its own
> withdrawal (its archive probe dropped tombstones). A late-run account-creation
> stall has been seen once (T9 steps 3+4 timed out in `beforeAll`, then passed
> alone with `-g "steps 3"`).
>
> **One relay, so every cross-relay sub-step is unrun:** cross-relay provider
> discovery, T10 steps 1 and 5 "on every relay", propagation between archives,
> and the browser rows T2/T3/T7 against the rebuilt boxes. T9 step 4 passes
> only vacuously (see the ⚠ under that step). That day the live probes ran
> against the three cloud relays, before they were deleted:
> `g1-resolve-smoke` 75/75 (its count then), `backfill-smoke` all pass. Their
> next run was 2026-12-19, above.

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
