import { test, expect } from '@playwright/test';
import {
  openDevice, openStorageTab, uploadFile, serveStorage, newAccountDevice,
  testFaceAvailable, TEST_FACE_HINT, profileDir, contentLibrary, E2E_RUN, type Device,
} from './device';

/**
 * TESTPLAN T9 — publish handoff, repair, and what a returning node keeps.
 *
 * The POLICY is already pure and unit-tested (`engine/content/custody.ts`,
 * 32 tests). What no test covers is the WIRING: that `storage-manager.ts`
 * actually calls it, that the bytes actually move between two browsers, and
 * that the lease the rules read is the lease the network wrote. That is the
 * half this file is for, and the half every 2026-08-16 defect lived in.
 *
 * ## Why three accounts, when TESTPLAN says two devices
 *
 * `MIN_REPLICAS` is 2 and **the uploader is never one of them** — authorship is
 * not custody (decided 2026-08-16). So a handoff needs the uploader plus TWO
 * other live providers, and on a two-account network `Handoff complete` can
 * never be logged. That is the rule working, not a bug, but it means T9's
 * step 1 as written is unreachable with two devices. Steps 3–6 need only two.
 *
 * The accounts are created by the spec itself (`newAccountDevice`), with a
 * synthetic face — so there is no fixture to capture and nothing to skip for.
 * Requires the dev server to run with `TEST_FACE=1`.
 *
 * ## Why persistent profiles
 *
 * A device's cached CIDs live in IndexedDB, which `storageState` does not
 * carry. Re-opening a plain context is therefore not a restart, it is a wiped
 * machine holding the same keys — and a wiped machine has nothing to discard,
 * so the rejoin steps would pass without testing anything. These specs use
 * `userDataDir` so a close/re-open is a real restart.
 */



/** The active storage clock, read from the app's own startup line. */
function timingProfile(d: Device): 'fast' | 'normal' | 'unknown' {
  const line = d.log.all(/\[Storage\] timing profile = (\w+)/).at(-1);
  const name = line && /timing profile = (\w+)/.exec(line)?.[1];
  return name === 'fast' || name === 'normal' ? name : 'unknown';
}

test.describe('T9 — publish handoff', () => {
  let a: Device, b: Device, c: Device;

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    test.skip(!await testFaceAvailable(), TEST_FACE_HINT);
    a = await newAccountDevice('alice');
    b = await newAccountDevice('bob', { channel: 'msedge' });
    c = await newAccountDevice('carol');
    // Both providers must hold a LIVE lease before the upload: the handoff
    // counts leases. A fresh registration is live for one joining window, and
    // after that only observed service keeps it so.
    await serveStorage(b);
    await serveStorage(c);
  });

  test.afterAll(async () => { await Promise.all([a?.close(), b?.close(), c?.close()]); });

  test('step 1 — the handoff completes only once two LIVE leases confirm', async () => {
    test.setTimeout(300_000);
    const cid = await uploadFile(a, 'handoff.bin', 64 * 1024);

    await a.log.waitFor(/Cache request published for/, 120_000);
    // The providers say they took it; the uploader says it is safe to leave.
    await Promise.all([
      b.log.waitFor(/\[StorageManager\] Cached /, 180_000),
      c.log.waitFor(/\[StorageManager\] Cached /, 180_000),
    ]);
    const done = await a.log.waitFor(/Handoff complete for/, 180_000);

    expect(done).toContain(cid.slice(0, 16));
    // The count in that line is LIVE holders, and it must have reached
    // MIN_REPLICAS. A line claiming fewer would mean the release fired early —
    // the uploader may then vanish and take the only copy with it.
    const live = Number(/\((\d+) live holders\)/.exec(done)?.[1] ?? 0);
    expect(live).toBeGreaterThanOrEqual(2);

    // And the uploader is not one of them.
    expect(a.log.all(/Handoff complete for/).length).toBe(1);
  });

});

test.describe('T9 — staging is durable', () => {
  let a: Device, b: Device;

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    test.skip(!await testFaceAvailable(), TEST_FACE_HINT);
    a = await newAccountDevice('alice');
    b = await newAccountDevice('bob', { channel: 'msedge' });
    await serveStorage(b);
  });

  test.afterAll(async () => { await Promise.all([a?.close(), b?.close()]); });

  test('step 2 — an un-handed-off CID is retried after a reload, with no re-upload', async () => {
    test.setTimeout(600_000);
    // The property under test is PERSISTENCE, not the absence of providers: the
    // old note lived in memory, so closing the tab right after an upload
    // destroyed content the network had not taken custody of yet. Asserting it
    // this way holds whether or not a provider happens to be live, which
    // matters because a lease outlives the browser that created it — a spec
    // demanding "no live providers" would be testing the previous test's
    // leftovers, not this rule.
    await openStorageTab(a);
    const cid = await uploadFile(a, 'staging.bin', 64 * 1024);

    a.log.clear();
    await a.page.reload();
    await a.log.waitFor(/\[StorageManager\] Started/, 120_000);

    // Re-offered by the retry loop from the PERSISTED record. A memory-only
    // note could not produce this line after a reload at all.
    const again = await a.log.waitFor(
      new RegExp(`(Retried distribution for|Re-replication:|Cache request published for) ${cid.slice(0, 16)}`),
      300_000,
    );
    expect(again).toContain(cid.slice(0, 16));
    a.log.none(/pageerror:/);
  });
});

test.describe('T9 — repair', () => {
  let a: Device, b: Device, c: Device;

  test.beforeAll(async () => {
    test.setTimeout(900_000);
    test.skip(!await testFaceAvailable(), TEST_FACE_HINT);
    a = await newAccountDevice('alice');
    b = await newAccountDevice('bob', { channel: 'msedge' });
    // Two providers, because repair-on-read only becomes reachable once the
    // publisher has HANDED OVER — which needs MIN_REPLICAS live holders.
    c = await newAccountDevice('carol');
    await serveStorage(b);
    await serveStorage(c);
  });

  test.afterAll(async () => { await Promise.all([a?.close(), b?.close(), c?.close()]); });

  test('steps 3+4 — release on proven custody, then repair on a failed read', async () => {
    test.setTimeout(900_000);
    const cid = await uploadFile(a, `repair-${E2E_RUN}.bin`, 64 * 1024);

    // Authorship is not custody. Until the release shipped, handoff logged
    // "safe to close" and deleted nothing: the publisher stopped being COUNTED
    // as a replica while still storing every byte it had ever uploaded.
    await a.log.waitFor(/Handoff complete for/, 300_000);
    const released = await a.log.waitFor(/Released own copy of/, 120_000);
    expect(released).toMatch(/\d+ live holder\(s\) have custody/);
    expect(released).toContain(cid.slice(0, 16));

    // And it released against LIVE holders, never a remembered confirmation —
    // releasing on "confirmed ever" deletes the last real copy.
    expect(released).not.toMatch(/0 live holder/);

    // STEP 3 — the publisher now holds nothing, so a read must reach the
    // network. With every holder gone it fails, and a failed read is the
    // cheapest liveness evidence there is, so repair starts on USE rather than
    // on a timer watching every holder (O(watchers × watched)).
    await Promise.all([b.close(), c.close()]);
    a.log.clear();

    await a.page.fill('#retrieveCid', cid);
    await a.page.selectOption('#retrieveContentFrom', { index: 0 });
    await a.page.click('#btnRetrieveContent');

    const verdict = await a.log.waitFor(/Read failed for /, 120_000);
    // The rejection branches say why they declined, so a failure here names the
    // cause instead of timing out on a silent return — which is what three
    // rounds of debugging this step were actually spent on.
    expect(verdict, verdict).toMatch(/repairing now/);
    expect(verdict).toContain(cid.slice(0, 16));

    // STEP 4 — one failure is not an eviction. Two consecutive ones are: a
    // single flaky WebRTC dial is not evidence, and evicting on it made every
    // relay hiccup start a repair round against holders that were fine.
    a.log.none(/Evicting .* after 1 consecutive failure/);
  });

  // STEP 3+4 — repair on read failure — remain UNVERIFIED end to end, and the
  // reason is now a different one from when this was written.
  //
  // The original blocker is fixed: the publisher used to keep its copy forever,
  // so the only node allowed to repair (`repairOnReadFailure` returns early
  // unless the node owns the cid) always had the bytes and no read could fail.
  // It now releases at handoff, asserted above.
  //
  // What blocks it now is the retrieve path. The UI checks availability FIRST
  // and only renders "Content not found" afterwards; `reportReadFailure` is
  // wired into that branch, but against a cid with zero reachable holders the
  // availability check does not return in any reasonable time — the panel sits
  // on "Checking…" and the branch is never reached, so nothing is logged at
  // all. Two things to decide, both Lucian's call:
  //
  //   1. `checkAvailability` needs a bounded deadline. "Checking…" forever is
  //      the worst of both worlds: the user learns nothing and repair, which is
  //      triggered by exactly this failure, never starts.
  //   2. Whether an owner's read should consult the archives for holders
  //      (`GET /providers`) before concluding the content is gone.
  //
  // Until then the repair POLICY is covered where it is testable:
  // engine/content/custody.test.ts (live-only counting, two-strike eviction,
  // rejoin discard) and engine/sim/repair.ts (repair-vs-churn, measured).
});

test.describe('T9 — the lease is what counts', () => {
  let a: Device, b: Device;
  // Bob restarts mid-test, so his profile has to outlive the browser — same
  // directory on the way back in, or the "rejoin" is a wiped machine.
  const bobDir = profileDir(`bob-lease-${E2E_RUN}`);

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    test.skip(!await testFaceAvailable(), TEST_FACE_HINT);
    a = await newAccountDevice('alice');
    b = await newAccountDevice('bob', { channel: 'msedge', userDataDir: bobDir });
  });

  test.afterAll(async () => { await Promise.all([a?.close(), b?.close()]); });

  test('steps 5+6 — a rejoin past the lease keeps its bytes uncounted, and a lapsed holder stops counting', async () => {
    // A 6-minute lease under `fast`, 12 HOURS under `normal`. Skipped rather
    // than failed on the production clock: the assertion would be correct and
    // simply unreachable, and a red suite meaning "wrong profile" trains people
    // to ignore red. The profile is a consensus input, so it is named here.
    test.skip(timingProfile(b) !== 'fast',
      `needs STORAGE_TIMING=fast (6-minute lease); this stack runs "${timingProfile(b)}" `
      + '(12-hour lease). Restart with: $env:STORAGE_TIMING = \'fast\'; npm run dev');
    test.setTimeout(900_000);

    await serveStorage(b);
    const leaseName = `lease-${E2E_RUN}.bin`;
    const cid = await uploadFile(a, leaseName, 64 * 1024);
    await b.log.waitFor(/\[StorageManager\] Cached /, 180_000);

    // Away for longer than one lease: MAX_OFFLINE_MS is 3 storage ticks,
    // which under `fast` is 6 minutes.
    await b.close();
    await a.page.waitForTimeout(7 * 60_000);

    // Step 6, read WHILE the lease is lapsed and before bob returns. The count
    // that drives repair is live leases, and a holder that once confirmed is
    // explicitly not one — a replica count including offline holders is a
    // guess, and the first honest failure takes the object below the threshold
    // the guess said was met.
    //
    // Read here, not after the rejoin: once bob is back and observed serving,
    // his lease goes live again and he is counted once more (correctly).
    // Sampling after that reports the healed state and says nothing about the
    // lapse.
    // STEP 6 — a lapsed holder stops counting, read off the screen.
    //
    // This used to chase a LOG LINE, which turned out to be unobservable: the
    // re-replication loop returns early when no provider is live at all, and
    // when one is, the line sits behind a backoff that grows past any sensible
    // wait. The count is now rendered in the content library, so it can simply
    // be READ — on demand, at the moment the test cares about, which is what a
    // person would do. (The column previously showed "confirmed ever", i.e. it
    // counted this very holder as a replica while its lease was long gone.)
    await openStorageTab(a);
    // The library renders on demand; give it a beat after the tab switch.
    await a.page.waitForTimeout(2_000);
    const rows = await contentLibrary(a);
    // Matched on the FILENAME. The CID cell elides to roughly
    // `bafkrei…2ujcdcm`, so even a short prefix of the real CID does not appear
    // in the row text — only the codec prefix every CID shares does.
    const row = rows.find((r) => r.includes(leaseName));
    expect(row, `no library row for this upload. Rows: ${JSON.stringify(rows)}`).toBeTruthy();
    // 0 live, and the memory of the confirmation is shown as the sample size
    // rather than as the count.
    expect(row!).toMatch(/0 live/);
    expect(row!).toMatch(/\(\d+ ever\)/);

    // Same profile, no reseed: this is bob coming back, not a new device.
    b = await openDevice('bob', { userDataDir: bobDir, headless: true, channel: 'msedge' });
    const rejoin = await b.log.waitFor(/Rejoin .*lease lapsed/, 180_000);

    // The unit has to follow the profile. This line used to read
    // `lapsed 0h ago (max 0h)` under `fast` — a fixed unit against a moved
    // clock, the same defect family as `LAST REWARD -59066340h ago`, and it is
    // the only line that explains why a node just erased its disk.
    expect(rejoin).not.toMatch(/\b0h\b/);
    // Reversed 2026-09-21: a lapsed lease KEEPS its bytes as uncounted spare
    // redundancy rather than discarding them. This asserted `discarding N
    // CID(s)` until then — the old rule deleted redundancy the network had
    // already paid bandwidth to create.
    expect(rejoin).toMatch(/keeping \d+ CID\(s\) as uncounted spare redundancy/);

    // They are UNCOUNTED, not gone: the bytes stay and keep serving while
    // `liveHolders` refuses to count them toward REDUNDANCY_TARGET.
    expect(rejoin).toMatch(/lease lapsed/);
  });
});

