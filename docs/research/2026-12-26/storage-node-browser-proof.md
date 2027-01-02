# Storage node, step 1: can a browser read from a Node server?

Date 2026-12-26. Step 1 of [storage-node.md](storage-node.md) §6. Everything ran on one laptop, against a local relay;
no cloud relay was contacted. Labels: MEASURED, DERIVED (from code or computed), ASSUMED.

## Answer

**Yes, on x64 Linux.** Chromium 151 and Firefox 153 (Playwright, Windows) read and pushed hash-checked blocks from
`node-datachannel` 0.32.3 on Linux, with the app's own page, reader (`SmokeStore`), block handler and gossip signalling.

| Falsifier: under 95 % of ≥ 40 fresh dials, or median over 4 s | Chromium | Firefox |
|---|---|---|
| New connection from a running page | 100/100, median 1.7 s | 99/100, median 1.7 s |
| First dial of a reloaded page, once its gossip is ready | 40/40, 1.4 s | 40/40, 1.4 s |
| First dial of a reloaded page, **the instant it has a relay connection** | **30/50 (60 %)** | 48/50 (96 %); 50/53 (94.3 %) with the first dial of each fresh browser start |
| Same server, signalling over the relay's WebSocket instead of gossip | 440/440, 0.07-0.15 s | 440/440, 0.09-0.14 s |

All MEASURED. A dial fails at smoke's own 4 s limit, so a successful one cannot exceed it.

**The third row misses the threshold in Chromium.** On its own terms the falsifier is met there, and the row must not be
averaged away. The evidence puts the fault in the page's signalling, before the server takes part: in the run of 40, 16 dials
failed and the server logged 16 times that the page's first signal (the offer) never arrived while later ones did. Waiting until
gossip knows the relay forwards the server's topic (0-52 ms) gave 40/40. DERIVED: the offer is published to nobody. That path does
not involve the server's library, so a browser holder should suffer the same; that was not measured.

**Fixed 2026-12-27** (`GossipSubHub`, `smoke/hubs.ts`): signals to a topic nobody is known to forward wait for a subscriber, 1 s at
most (ASSUMED), 1 MiB in total; storage messages wait the same way. Same harness, before and after on the same evening (MEASURED):
Chromium 27/40 → 40/40, repeated twice; Firefox 38/40 → 40/40. The falsifier is no longer met. 64 first messages from throwaway keys
can fill the hold; the next one then goes out at once, as before the fix.

## Speed

Linux server, about 0 ms round trip, MB/s = 10⁶ bytes, medians, whole request including the app's hash check. No failures except as noted.

| | Dial | 16 KB probe | 256 KB | 1 MB | 8 MB | Push 256 KB | Push 1 MB |
|---|---|---|---|---|---|---|---|
| Chromium | 1.7 s | 212 ms (37/40)* | 1.2 | 4.2 | 12.5 | 5.0 | 6.3 |
| Firefox | 1.7 s | 65 ms (40/40) | 3.4 | 10.6 | 11.2 | 3.5 | 5.7 |
| Chromium, +50 ms round trip | 2.4 s† | 215 ms | 0.23 | 0.61 | 2.3 | 1.1 | 1.7 |
| Firefox, +50 ms round trip | 2.5 s† | 317 ms | 0.55 | 1.1 | 1.8 | 1.1 | 2.0 |

All MEASURED, before the fixes of 2026-12-27 (see *Where the time goes*). Attempts per cell: 40 probes, 20/20/8 reads, 10 pushes. A push of 1 MB + 1 byte is refused (413), as designed.
\* The three failures follow a reload whose offer was lost: the page reuses the dead connection until `DialHealth` drops it.
† One dial each, probe included; a second Firefox session's first dial at this setting failed.

**A Windows server is much slower**: 8 MB at 0.8 MB/s (Chromium) and 1.1 (Firefox). MEASURED. One `setInterval` tick is 15.6 ms
on Windows, 1.1 ms on Linux, and smoke waits for one before every message.

## Where the time goes

| Cost | Evidence | What a fix gives |
|---|---|---|
| **Gossip adds about 1 s each way to a dial.** Client and server mark the relay a *direct peer*; gossipsub ignores mesh requests from direct peers, so messages wait for the 1 s heartbeat | arrivals sit on a 1 s tick (MEASURED); gossipsub code read | MEASURED: server alone without it, dial 1.7 → 0.7 s (10/10). Both ends (DERIVED): near the 0.1 s of the WebSocket. This is the app's setting too, and its comment says messages may not flow without it, so it needs its own test |
| **Chromium waits about 200 ms after the last byte, on most requests.** The app reads until the channel closes, not until the known length | 256 KB: last byte 19 ms, end 213-221 ms; Firefox 27 and 76 ms | MEASURED gap, so 256 KB would go from 1.2 to about 13 MB/s (DERIVED). **Fixed 2026-12-27** (`smoke/read-body.ts`; whole-block reads ask a range to the end, so every server states the length). MEASURED, Chromium: 16 KB probe 212 → 8 ms, 1 MB 274 → 51 ms |
| **A timer wait before every message**, also when nothing is queued, plus one per frame. 64 KB pieces make 4 waits for 2 useful messages | 8 MB = 256 full messages + 128 of 8 bytes, 640 ms | MEASURED: block handed over in one piece, 640 → 350 ms (about 13 → 24 MB/s). **Fixed 2026-12-27** in the patched library: a message goes out at once while the queue has room (figures below) |
| smoke's 64 KB queue | raw channel, same connection: 32 KB to 4 MB queues all 29-32 MB/s (Chromium), 23-26 (Firefox) | **nothing**: the design's suspicion about the queue is wrong; the timer is the cost |

**After the fix, on a Windows server** (MEASURED on one PC, no network between):

| | 16 KB | 1 MB | 8 MB |
|---|---|---|---|
| Chromium | 61 → 2.8 ms | 152 → 26 ms | 7,629 → 175 ms |
| Firefox | not compared | 576 → 41 ms | 7,794 → 278 ms |

A push of 1 MB: about 200 → 35 ms. Eight 1 MB reads at once by the Node library: 3,236 → 240 ms. All of these were taken before
the end of an answer changed (SCREENING.md §36). That change was then stress-tested with 300 KB reads by the Node library: none lost of 2,796 on
Linux and 1,634 on Windows, about 9 ms each one at a time; browsers were not measured again.

**With 50 ms of distance none of this is the limit.** A raw channel without smoke then gives 3-6 MB/s in Chromium and 1.6-2.0 in Firefox,
against 2.3 and 1.8 through smoke. A larger first window and send buffer (`setSctpSettings`) did not help. Cause not isolated: it may be the
library's congestion control, or packets lost in my forwarder, which does not count them. So 2 MB/s per reader is the number to plan with
for now, and HTTPS (step 11) stays worth having.

## Leaks

| | Result (MEASURED) |
|---|---|
| 200 visitors, each a new address that dials, probes and hangs up | 0 connections left after 5 s; threads and file descriptors back to the start; memory 112 → 127-130 MB |
| 20 visitors whose browser is killed | 0 left after 5 s |
| The same **without** the adapter's rule for ended connections | 100 of 100, then 120 of 120 kept for good, since smoke forgets a peer only on ICE `disconnected` |
| Peer whose offer was lost, before the adapter had a time limit | 2 still there after 45 s. With the 30 s limit: 0 after 80 reloads |
| 2,000 requests on **one** connection | **about 3.3 KB kept per request** (heap 22.3 → 28.4 MB), freed when the connection ends |
| JS heap after 200 visitors | +2 to +4 MB; 1.0-1.3 MB of it in the second hundred. Not shown to level off |

Likely cause of the 3.3 KB (DERIVED): the library's polyfill never removes incoming channels from its set. A peer that keeps one connection
open and asks forever grows the server without limit. Step 4 needs a cap on requests or age per connection. Nothing limits
how many connections strangers may open either.

## The adapter

`src/storage-node/rtc-adapter.ts` (11 tests, no network; the library is passed in, `package.json` is untouched). Beyond the design's two facts:

1. smoke reads `navigator` while it loads, so in Node 20 it cannot even be imported. The adapter sets it; it must run first.
2. An ended connection must report `disconnected`, and one not open within 30 s must be given up (table above).
3. libp2p 3 calls `Promise.withResolvers`, which Node 20 lacks. The harness fills it in; **a real program should require Node 22**.

| Also tried | Result (MEASURED) |
|---|---|
| Server dials the browser and reads 64 KB | 20/20 in each browser, about 2.0 s |
| Both dial at the same moment | 40/40 in each browser |
| Server restarted with the same key, page kept open | reads again after 7 s (Chromium), 11 s (Firefox), clean stop or kill alike; 1-2 failed tries first. 1.5 s of it is our hub waiting for signals the new server never saw |

## How it was set up, and what that hides

- Server: WSL "Ubuntu", x64, Node 20.20.1, ext4. Page: Vite dev server from a copy of commit 098c36e, `LOCAL_ONLY=1`.
- WSL here shares Windows' address, and the two reach each other's UDP only on 127.0.0.1. Firefox does not dial that, and refused answers saying
  it was seen there. So `forward.mts` relays UDP on both sides, and browsers see an ordinary address, as behind address translation.
  Chromium also ran without it (10/10 dials, 8 MB at 10.0 MB/s). Against a server on Windows, with no forwarder, both browsers dialled 40/40.
- The 200-visitor runs use the app's other signalling path, the relay's WebSocket, because one page can then be many addresses.
- The added 50 ms is the forwarder's delay, without loss or a bandwidth limit.
- Other programs were running: raw 8 MB speeds varied between 21 and 45 MB/s across sessions. Compare within one run only.

## Open

- **Not shown here:** ARM boards; a server behind a cloud provider's address translation; Safari; phones; a real long-distance link; TURN.
- Firefox's page crashed once ("Target crashed"), while pushing to the Windows server; that server's Firefox push is unmeasured. Not investigated.
- The one Firefox failure among 100 dials from a running page was not traced.
- No hostile client was tried.
- The direct-peer setting was removed on 2026-12-31, on both ends and with a change at the relay (ARCHITECTURE §13 S90). The two fixes of 2026-12-27 were measured on one PC with no added delay, not over a real distance.
- A read accepts any number of bytes until its time runs out; no size cap exists.

## Repeat it

`run.mts` and the server beside it went 2027-01-02 with the relay's `/smoke-hub`, which they used; they are in git at `7704e32`.

```sh
# Linux side, once
mkdir ~/neuron-browser-proof && cd ~/neuron-browser-proof && npm init -y && npm i node-datachannel@0.32.3
# local stack (PowerShell): $env:LOCAL_ONLY='1'; $env:JUDGE='0'; npm run dev      browsers: npx playwright install chromium firefox
npx tsx scripts/storage-node-proof/run.mts                              # both browsers, all phases, about 20 min
RELOADS=40 npx tsx scripts/storage-node-proof/run.mts chromium reload   # first dial after a page load
RTT_MS=50 npx tsx scripts/storage-node-proof/run.mts firefox read,raw   # with distance
SERVER_ENV=ONE_CHUNK=1 npx tsx scripts/storage-node-proof/run.mts chromium read      # also NO_DIRECT=1, KEEP_ENDED=1
```

Editing anything under `src/` reloads the page mid-run; use a separate copy of the tree if someone else is working in it.

## The whole program with real browsers (2026-12-27)

`scripts/storage-node-proof/program-browser.mts`, on one Windows PC against a local relay, run twice by different agents. All MEASURED.
- A browser approved the server through Account → Devices, stored a 40 KB and a 20 MB file, and closed. The server's disk held
  all 6 blocks 4 to 8 s after the second upload.
- Fresh browsers then read both files with matching hashes, also after the server was restarted: 5 to 6 s and 16 s from click
  to saved file. Every block came from the server. With the server stopped too, the file was not found, so nothing else had it.
- Four readers with accounts gave the server one settlement of 78 milli-UNIT, 70 minutes after it started (normal clock; one run).
- **Found:** a reader that closed mid-download stopped the server, every time (ARCHITECTURE §13 S70, fixed the same day); a record
  could fail to save on Windows while it was being read (fixed); `init` mixed log lines into the request (fixed).
- Both faults this run left open are fixed since (same day): receipts not settled yet survive a restart, and a file that loses
  one block keeps the others as spares. The run itself was not repeated on the fixed code.
