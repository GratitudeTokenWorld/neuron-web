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
 * step 1 as written is unreachable with two devices. Steps 5–6 need only two.
 *
 * The publisher DELETES its copy only at `RELEASE_AT` = 5 proven failure
 * domains (DECISIONS.md D6, 2026-12-19) — six browsers. With three accounts
 * steps 3+4 assert the other half: the copy is kept, and says why.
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

    // At the upload, or in the next round when the two were not seen yet.
    await a.log.waitFor(new RegExp(`(Cache request sent for|Re-replication:|Retried distribution for) ${cid.slice(0, 16)}`), 120_000);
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
      new RegExp(`(Retried distribution for|Re-replication:|Cache request sent for) ${cid.slice(0, 16)}`),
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

  test('steps 3+4 — handed off at two holders, but the publisher keeps its copy below RELEASE_AT', async () => {
    test.setTimeout(900_000);
    const cid = await uploadFile(a, `repair-${E2E_RUN}.bin`, 64 * 1024);

    // Safe to close at MIN_REPLICAS (2) live holders…
    await a.log.waitFor(new RegExp(`Handoff complete for ${cid.slice(0, 16)}`), 300_000);
    // …but two domains are not RELEASE_AT (5): the copy stays, and the line
    // says how many there are and how many are needed.
    const kept = await a.log.waitFor(new RegExp(`Keeping own copy of ${cid.slice(0, 16)}`), 30_000);
    expect(kept).toMatch(/— 2 live failure domain\(s\); it is released at 5 proven/);
    a.log.none(/Released own copy of/);

    // STEP 3 (repair on a failed read once the publisher holds nothing) needs a
    // release, so six accounts — not run here; TESTPLAN T9 step 3.
    // STEP 4 in part: no healthy holder was evicted, for silence or for a refusal. Nothing here makes
    // one check fail and the next succeed. TESTPLAN T9 step 4.
    a.log.none(/Evicting /);
  });

  test('a copy gone from a holder that is there is noticed by the next shelf check, and made again', async () => {
    test.setTimeout(900_000);
    const cid = await uploadFile(a, `lost-${E2E_RUN}.bin`, 64 * 1024), short = cid.slice(0, 16);
    await a.log.waitFor(new RegExp(`Handoff complete for ${short}`), 300_000);

    // Out of carol's own storage, behind the app's back: her records still say she has it.
    const path = `/blocks/${cid}`;
    const inStore = (remove: boolean) => c.page.evaluate(async ({ path, remove }) => {
      const done = <T,>(r: IDBRequest<T>) => new Promise<T>((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
      const db = await done(indexedDB.open('neuronchain-smoke-blocks'));
      try {
        const files = db.transaction('file', 'readwrite').objectStore('file');
        const had = (await done(files.count(path))) > 0;
        if (remove) await done(files.delete(path));
        return had;
      } finally { db.close(); }
    }, { path, remove });
    expect(await inStore(true), 'the block was not where this test looks for it').toBe(true);
    expect(await inStore(false)).toBe(false);

    // Whichever check comes first: with two files the spot checks ask for all of them too.
    await a.log.waitFor(new RegExp(`(no longer counts for|Evicting .* from) ${short}.*does not have it`), 180_000);
    // She is asked again, being the only one left who can hold it: the bytes are back, and count.
    await expect.poll(() => inStore(false), { timeout: 180_000, intervals: [2_000] }).toBe(true);
    await expect.poll(async () => {
      await openStorageTab(a);
      return (await contentLibrary(a)).find((r) => r.includes(`lost-${E2E_RUN}`)) ?? '';
    }, { timeout: 180_000, intervals: [5_000] }).toMatch(/2 live/);
    // The question itself crossed between real browsers, and bob, who has the file, was not blamed.
    await a.log.waitFor(/Shelf check: 2 file\(s\) at 2 holder\(s\), 2 answered/, 120_000);
    expect(a.log.all(new RegExp(`(no longer counts for|Evicting .* from) `))).toHaveLength(1);
  });

  // What this test verified end to end before D6 (passed 2026-09-26, local-only,
  // when the release came at MIN_REPLICAS): the publisher released its own copy once LIVE holders had custody
  // (`Released own copy of … N live holder(s) have custody`, never 0), and with
  // both providers then closed a read by CID fails and logs `Read failed for
  // <cid>… — repairing now`, i.e. repair starts on USE. Two earlier blockers
  // are fixed: the publisher used to keep its copy forever (so the only node
  // allowed to repair always had the bytes), and the availability check
  // inherited a 10-minute deadline (the panel sat on "Checking…" and the
  // failure branch was never reached in any sensible wait).
  //
  // Not verified here: that the repair round actually restores the target (it
  // cannot, with every holder closed), and step 4 (see the ⚠ above). The repair
  // POLICY is covered where it is testable: engine/content/custody.test.ts
  // (live-only counting, rejoin keeps spares), custody-sampling.test.ts
  // (two-strike eviction) and engine/sim/repair.ts (repair-vs-churn, measured).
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
    test.setTimeout(1_200_000);

    await serveStorage(b);
    const leaseName = `lease-${E2E_RUN}.bin`;
    const cid = await uploadFile(a, leaseName, 64 * 1024);
    await b.log.waitFor(/\[StorageManager\] Cached /, 180_000);
    // Bob's "Cached" is his claim. Alice admits him only once her own probe
    // has fetched the bytes back (D7), a second or more after his receipt —
    // closing Bob on his own line raced it, so Alice never admitted him and
    // step 6 read "Local only" instead of a lapsed holder. Admitted = confirmed
    // (the live count in that line can still read 0 at that moment).
    await a.log.waitFor(new RegExp(`${cid.slice(0, 16)}\\S* now \\d+ live holder\\(s\\) of [1-9]\\d* confirmed`), 120_000);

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
    // Alice's own spot checks reach bob though she knows him from /providers
    // only, so after two failures he is evicted and the row says "Local only";
    // before that it reads "0 live (1 ever)". Never a live copy, either way.
    expect(row!).toMatch(/0 live \(\d+ ever\)|Local only/);
    expect(row!).not.toMatch(/[1-9]\d* live/);
    await a.log.waitFor(new RegExp(`Evicting .* from ${cid.slice(0, 16)}… after 2 checks in a row without an answer`), 5_000);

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

    // Evicted is not banned: repair asks him again, he still has the bytes, and
    // he counts once more.
    await expect.poll(async () => {
      await openStorageTab(a);
      return (await contentLibrary(a)).find((r) => r.includes(leaseName)) ?? '';
    }, { timeout: 330_000, intervals: [10_000] }).toMatch(/[1-9]\d* live/);
  });
});

