import { describe, it, expect } from 'vitest';
import {
  FILE_QUERY_LIMIT_MAX,
  fileAnnouncePayload,
  fileRemovePayload,
  payloadFor,
  isWellFormedFileRecord,
  selectFileRecords,
  foldFileRecords,
  countLiveFiles,
  verifiedWithdrawals,
  newestVerifiedFor,
  tombstoneExpired,
  tombstoneRetainMs,
  type FileRecord,
  isNewer,
} from './file-index';
import { MAX_OFFLINE_MS, STORAGE_EPOCH_MS, applyStorageTiming } from './provider-ledger.js';

/**
 * A stand-in signer: the "signature" is the payload the signer actually signed,
 * prefixed by who signed it. That makes the interesting failure directly
 * expressible — a record whose FIELDS say one thing while the signature covers
 * another — which is the case a verifier that trusted the envelope would pass.
 */
const sign = (pub: string, payload: string) => `${pub}|${payload}`;
const verify = (payload: string, pub: string, signature: string) => signature === sign(pub, payload);
const foldWithdrawn = (rs: FileRecord[]) => verifiedWithdrawals(rs, verify);

function rec(over: Partial<FileRecord> = {}): FileRecord {
  const base = {
    cid: 'cid1', sizeBytes: 1024, mimeType: 'image/png',
    timestamp: 1_000, uploaderPub: 'alice',
  };
  const merged = { ...base, ...over };
  const payload = merged.removed
    ? fileRemovePayload(merged.cid, merged.uploaderPub, merged.timestamp)
    : fileAnnouncePayload(merged);
  return { ...merged, signature: sign(merged.uploaderPub, payload), ...over.signature ? { signature: over.signature } : {} };
}

describe('payloads', () => {
  it('announce and remove are distinct strings for the same file', () => {
    const r = rec();
    expect(fileAnnouncePayload(r)).not.toBe(fileRemovePayload(r.cid, r.uploaderPub, r.timestamp));
  });

  it('payloadFor picks the one the record actually claims', () => {
    expect(payloadFor(rec())).toBe(fileAnnouncePayload(rec()));
    const tomb = rec({ removed: true });
    expect(payloadFor(tomb)).toBe(fileRemovePayload(tomb.cid, tomb.uploaderPub, tomb.timestamp));
  });

  it('the payload binds size and uploader, not just the CID', () => {
    const a = fileAnnouncePayload({ cid: 'c', sizeBytes: 1, uploaderPub: 'alice', timestamp: 5 });
    expect(a).not.toBe(fileAnnouncePayload({ cid: 'c', sizeBytes: 999, uploaderPub: 'alice', timestamp: 5 }));
    expect(a).not.toBe(fileAnnouncePayload({ cid: 'c', sizeBytes: 1, uploaderPub: 'mallory', timestamp: 5 }));
  });
});

describe('isWellFormedFileRecord', () => {
  it('accepts a good record', () => {
    expect(isWellFormedFileRecord(rec())).toBe(true);
  });

  it.each([
    ['no cid', { cid: '' }],
    ['no uploader', { uploaderPub: '' }],
    ['no signature', { signature: '' }],
    ['negative size', { sizeBytes: -1 }],
    ['NaN size', { sizeBytes: NaN }],
    ['zero timestamp', { timestamp: 0 }],
  ])('rejects: %s', (_label, over) => {
    expect(isWellFormedFileRecord({ ...rec(), ...over })).toBe(false);
  });

  it('how it is kept and since when come together, and not on a withdrawal', () => {
    expect([isWellFormedFileRecord(rec({ slices: true, formAt: 5 })), isWellFormedFileRecord(rec({ slices: false, formAt: 5 }))]).toEqual([true, true]);
    for (const bad of [{ slices: true }, { formAt: 5 }, { slices: 1, formAt: 5 }, { slices: true, formAt: 0 }, { slices: true, formAt: 1.5 }, { slices: true, formAt: '5' }, { slices: true, formAt: 5, removed: true }]) {
      expect(isWellFormedFileRecord({ ...rec(), ...bad }), JSON.stringify(bad)).toBe(false);
    }
  });

  it('rejects an absurdly long CID rather than storing it', () => {
    expect(isWellFormedFileRecord({ ...rec(), cid: 'x'.repeat(300) })).toBe(false);
  });

  it('rejects non-objects', () => {
    for (const v of [null, undefined, 42, 'cid', []]) expect(isWellFormedFileRecord(v)).toBe(false);
  });
});

describe('selectFileRecords', () => {
  it('filters by cid', () => {
    const out = selectFileRecords([rec({ cid: 'a' }), rec({ cid: 'b' })], { cid: 'b' });
    expect(out.map(r => r.cid)).toEqual(['b']);
  });

  it('filters by owner', () => {
    const out = selectFileRecords(
      [rec({ cid: 'a', uploaderPub: 'alice' }), rec({ cid: 'b', uploaderPub: 'bob' })],
      { owner: 'bob' },
    );
    expect(out.map(r => r.cid)).toEqual(['b']);
  });

  it('keeps only the newest record per CID', () => {
    const out = selectFileRecords([
      rec({ cid: 'a', timestamp: 1 }),
      rec({ cid: 'a', timestamp: 9 }),
      rec({ cid: 'a', timestamp: 5 }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.timestamp).toBe(9);
  });

  it('a withdrawal supersedes the announcement it withdraws', () => {
    // Not both rows with the client left to pick: newest per CID wins, and the
    // withdrawal is newest. Whether it is then SERVED depends on the query —
    // see the browse-vs-lookup rule below.
    const rows = [rec({ cid: 'a', timestamp: 1 }), rec({ cid: 'a', timestamp: 2, removed: true })];
    expect(selectFileRecords(rows)).toHaveLength(0);              // browse: hidden
    expect(selectFileRecords(rows, { cid: 'a' })[0]!.removed).toBe(true);   // lookup: told
  });

  it('bounds the answer — an unbounded one is the firehose over HTTP', () => {
    const many = Array.from({ length: 500 }, (_, i) => rec({ cid: `c${i}`, timestamp: i + 1 }));
    expect(selectFileRecords(many, { limit: 10 })).toHaveLength(10);
    expect(selectFileRecords(many)).toHaveLength(50);                       // default
    expect(selectFileRecords(many, { limit: 10_000 })).toHaveLength(FILE_QUERY_LIMIT_MAX);
    expect(selectFileRecords(many, { limit: 0 })).toHaveLength(1);          // never zero-length by accident
  });

  it('returns the newest page, so a bounded answer is the useful half', () => {
    const many = Array.from({ length: 100 }, (_, i) => rec({ cid: `c${i}`, timestamp: i + 1 }));
    const page = selectFileRecords(many, { limit: 3 });
    expect(page.map(r => r.timestamp)).toEqual([100, 99, 98]);
  });

  it('drops malformed rows instead of serving them', () => {
    const out = selectFileRecords([rec(), { cid: '', sizeBytes: 1 } as unknown as FileRecord]);
    expect(out).toHaveLength(1);
  });
});

describe('foldFileRecords', () => {
  it('accepts records the uploader actually signed', async () => {
    const idx = await foldFileRecords([rec({ cid: 'a' }), rec({ cid: 'b' })], verify);
    expect([...idx.keys()].sort()).toEqual(['a', 'b']);
  });

  it('drops a record signed by someone else', async () => {
    const forged = { ...rec({ cid: 'a', uploaderPub: 'alice' }), signature: sign('mallory', fileAnnouncePayload(rec())) };
    const idx = await foldFileRecords([forged], verify);
    expect(idx.size).toBe(0);
  });

  it('rebuilds the payload from the FIELDS, so an inflated size cannot ride a valid signature', async () => {
    // The signature covers the honest 1024-byte announcement; the record claims
    // a gigabyte. A verifier that checked the signed envelope's own string would
    // pass this — the payload must be reconstructed from what the record says.
    const honest = rec({ cid: 'a', sizeBytes: 1024 });
    const inflated: FileRecord = { ...honest, sizeBytes: 1_073_741_824 };
    const idx = await foldFileRecords([inflated], verify);
    expect(idx.size).toBe(0);
  });

  it('a tombstone removes the file rather than inserting a row', async () => {
    const idx = await foldFileRecords([
      rec({ cid: 'a', timestamp: 1 }),
      rec({ cid: 'a', timestamp: 2, removed: true }),
    ], verify);
    expect(idx.has('a')).toBe(false);
  });

  it('an archive holding a stale announcement cannot revive a withdrawn file', async () => {
    // Order reversed: the withdrawal arrives first, the old announcement after.
    const idx = await foldFileRecords([
      rec({ cid: 'a', timestamp: 9, removed: true }),
      rec({ cid: 'a', timestamp: 1 }),
    ], verify);
    expect(idx.has('a')).toBe(false);
  });

  it('a NEWER announcement after a withdrawal re-publishes the file', async () => {
    const idx = await foldFileRecords([
      rec({ cid: 'a', timestamp: 5, removed: true }),
      rec({ cid: 'a', timestamp: 6 }),
    ], verify);
    expect(idx.has('a')).toBe(true);
  });

  it('one broken row does not deny service for the good ones', async () => {
    const idx = await foldFileRecords([
      { garbage: true } as unknown as FileRecord,
      { ...rec({ cid: 'b' }), signature: 'nope' },
      rec({ cid: 'c' }),
    ], verify);
    expect([...idx.keys()]).toEqual(['c']);
  });

  it('works with an async verifier (WebCrypto is async)', async () => {
    const idx = await foldFileRecords([rec({ cid: 'a' })], async (p, k, s) => verify(p, k, s));
    expect(idx.size).toBe(1);
  });
});

// ── Tombstones are not files ─────────────────────────────────────────────────

describe('countLiveFiles', () => {
  it('does not count withdrawals', () => {
    // The bug: the Storage tab reported "4 files archived" on a network with
    // none — all four rows were withdrawals left by the smoke probe.
    const withdrawn = [
      rec({ cid: 'a', timestamp: 1 }), rec({ cid: 'a', timestamp: 2, removed: true }),
      rec({ cid: 'b', timestamp: 1 }), rec({ cid: 'b', timestamp: 2, removed: true }),
    ];
    expect(withdrawn).toHaveLength(4);
    expect(countLiveFiles(withdrawn)).toBe(0);
  });

  it('counts a file once however many times it was re-announced', () => {
    expect(countLiveFiles([
      rec({ cid: 'a', timestamp: 1 }), rec({ cid: 'a', timestamp: 5 }), rec({ cid: 'a', timestamp: 9 }),
    ])).toBe(1);
  });

  it('counts a file that was withdrawn and then re-published', () => {
    expect(countLiveFiles([
      rec({ cid: 'a', timestamp: 1 }),
      rec({ cid: 'a', timestamp: 2, removed: true }),
      rec({ cid: 'a', timestamp: 3 }),
    ])).toBe(1);
  });

  it('ignores malformed rows', () => {
    expect(countLiveFiles([rec({ cid: 'a' }), { cid: '' } as unknown as FileRecord])).toBe(1);
  });
});

describe('tombstone retention follows the live storage clock', () => {
  it('is two years of epochs under either profile — never frozen at import', () => {
    try {
      applyStorageTiming('fast');
      expect(tombstoneRetainMs()).toBe(730 * STORAGE_EPOCH_MS);
      expect(tombstoneRetainMs()).toBe(730 * 12 * 60 * 1000);
    } finally {
      applyStorageTiming('normal');
    }
    expect(tombstoneRetainMs()).toBe(730 * 24 * 60 * 60 * 1000);
  });
});

describe('tombstone retention', () => {
  it('outlives the custody lease, so a returning holder can still be told', () => {
    // A node absent longer than MAX_OFFLINE discards everything on rejoin, so it
    // never needs to hear about individual deletions — the window only has to
    // cover holders whose lease is still alive.
    expect(tombstoneRetainMs()).toBeGreaterThan(MAX_OFFLINE_MS);
  });

  it('expires a withdrawal only after the window', () => {
    const t = rec({ cid: 'a', timestamp: 1_000, removed: true });
    expect(tombstoneExpired(t, 1_000 + tombstoneRetainMs())).toBe(false);
    expect(tombstoneExpired(t, 1_000 + tombstoneRetainMs() + 1)).toBe(true);
  });

  it('never expires a live announcement — this prunes deletions only', () => {
    const live = rec({ cid: 'a', timestamp: 1_000 });
    expect(tombstoneExpired(live, 1_000 + tombstoneRetainMs() * 100)).toBe(false);
  });
});

describe('selectFileRecords — tombstones in a browse vs a lookup', () => {
  const mixed = [
    rec({ cid: 'live', timestamp: 1 }),
    rec({ cid: 'gone', timestamp: 9, removed: true }),
  ];

  it('hides withdrawals from a browse', () => {
    // The page is newest-first and deletions are by definition the newest thing
    // that happened, so on a busy network every page would be tombstones and no
    // live file would ever appear.
    expect(selectFileRecords(mixed).map(r => r.cid)).toEqual(['live']);
  });

  it('still serves one when it is asked for BY CID', () => {
    const out = selectFileRecords(mixed, { cid: 'gone' });
    expect(out).toHaveLength(1);
    expect(out[0]!.removed).toBe(true);
  });

  it('a browse by owner also hides withdrawals', () => {
    expect(selectFileRecords(mixed, { owner: 'alice' }).map(r => r.cid)).toEqual(['live']);
  });
});

// ── Withdrawal sweep: how a holder learns content was deleted ────────────────

describe('withdrawn queries', () => {
  const mixed = [
    rec({ cid: 'live1', timestamp: 1 }),
    rec({ cid: 'live2', timestamp: 2 }),
    rec({ cid: 'gone1', timestamp: 3, removed: true }),
    rec({ cid: 'gone2', timestamp: 4, removed: true }),
  ];

  it('returns only tombstones', () => {
    expect(selectFileRecords(mixed, { withdrawn: true }).map(r => r.cid).sort())
      .toEqual(['gone1', 'gone2']);
  });

  it('is the exact complement of a browse', () => {
    const browse = selectFileRecords(mixed).map(r => r.cid).sort();
    const gone = selectFileRecords(mixed, { withdrawn: true }).map(r => r.cid).sort();
    expect(browse).toEqual(['live1', 'live2']);
    expect(browse.filter(c => gone.includes(c))).toEqual([]);
  });

  it('a file re-published after withdrawal is not withdrawn', () => {
    expect(selectFileRecords([
      rec({ cid: 'a', timestamp: 1, removed: true }),
      rec({ cid: 'a', timestamp: 2 }),
    ], { withdrawn: true })).toHaveLength(0);
  });

  it('is still bounded', () => {
    const many = Array.from({ length: 500 }, (_, i) => rec({ cid: `c${i}`, timestamp: i + 1, removed: true }));
    expect(selectFileRecords(many, { withdrawn: true, limit: 10 })).toHaveLength(10);
  });
});

describe('foldFileRecords across uploaders', () => {
  it('how a file is kept is signed: nobody else can say it, or leave it out', async () => {
    const good = rec({ slices: true, formAt: 2_000 }), { slices: _, formAt: __, ...without } = good;
    expect((await foldFileRecords([good], verify)).get('cid1')).toMatchObject({ slices: true });
    for (const r of [without, { ...good, slices: false }, { ...good, formAt: 3_000 }, { ...rec(), slices: true, formAt: 2_000 }]) expect((await foldFileRecords([r as FileRecord], verify)).size).toBe(0);
  });
  it('of one announcement the later word on how it is kept counts, and a withdrawal or a newer announcement before any', async () => {
    const plain = rec(), sliced = rec({ slices: true, formAt: 2_000 }), back = rec({ slices: false, formAt: 3_000 });
    for (const order of [[plain, sliced, back], [back, sliced, plain]]) expect((await foldFileRecords(order, verify)).get('cid1')).toMatchObject({ slices: false, formAt: 3_000 });
    expect((await foldFileRecords([rec({ slices: true, formAt: 9_000 }), rec({ removed: true, timestamp: 1_001 })], verify)).size).toBe(0);
    for (const [a, b, newer] of [[rec({ removed: true }), rec({ slices: true, formAt: 9_000 }), true], [rec({ slices: true, formAt: 9_000 }), rec({ removed: true }), false]] as const) expect(isNewer(a, b)).toBe(newer);
    expect((await foldFileRecords([rec({ slices: true, formAt: 9_000 }), rec({ timestamp: 1_001 })], verify)).get('cid1')!.slices).toBeUndefined();
  });
  it('another uploader’s withdrawal does not hide the owner’s file', async () => {
    const out = await foldFileRecords([
      rec({ cid: 'victim', timestamp: 1, uploaderPub: 'alice' }),
      rec({ cid: 'victim', timestamp: 1e15, removed: true, uploaderPub: 'mallory' }),
    ], verify);
    expect(out.get('victim')?.uploaderPub).toBe('alice');
  });

  it('the owner’s own withdrawal still hides it', async () => {
    const out = await foldFileRecords([
      rec({ cid: 'mine', timestamp: 1, uploaderPub: 'alice' }),
      rec({ cid: 'mine', timestamp: 2, removed: true, uploaderPub: 'alice' }),
    ], verify);
    expect(out.has('mine')).toBe(false);
  });
});

describe('serving across uploaders', () => {
  // Until 2026-10-17 the archive served the newest record per CID across ALL
  // signers, though storage and the holder folds were already per uploader.
  const owner = rec({ cid: 'x', uploaderPub: 'alice', timestamp: 1 });
  const forgedTombstone = rec({ cid: 'x', uploaderPub: 'mallory', timestamp: 9e15, removed: true });

  it("another key's future tombstone does not hide the owner's file", () => {
    expect(selectFileRecords([owner, forgedTombstone]).map(r => r.uploaderPub)).toEqual(['alice']);
    expect(countLiveFiles([owner, forgedTombstone])).toBe(1);
  });

  it("another key's later announcement does not hide the owner's withdrawal", () => {
    const withdrawal = rec({ cid: 'x', uploaderPub: 'alice', timestamp: 2, removed: true });
    const later = rec({ cid: 'x', uploaderPub: 'mallory', timestamp: 9e15 });
    const gone = selectFileRecords([owner, withdrawal, later], { withdrawn: true });
    expect(gone.map(r => r.uploaderPub)).toEqual(['alice']);
    expect(selectFileRecords([owner, withdrawal, later], { cid: 'x' }).map(r => r.uploaderPub).sort())
      .toEqual(['alice', 'mallory']);
  });

  it('counts a CID announced by two uploaders as one file', () => {
    expect(countLiveFiles([owner, rec({ cid: 'x', uploaderPub: 'bob', timestamp: 5 })])).toBe(1);
  });
});

describe('verifiedWithdrawals', () => {
  it('names the CIDs a holder must drop', async () => {
    const out = await foldWithdrawn([
      rec({ cid: 'live', timestamp: 1 }),
      rec({ cid: 'gone', timestamp: 2, removed: true }),
    ]);
    expect([...out.keys()]).toEqual(['gone']);
    expect(out.get('gone')?.has('alice')).toBe(true);
  });

  it('a withdrawal by ANOTHER uploader never names the owner, however far in the future', async () => {
    // Mallory signs a tombstone for Alice's CID with her OWN key and dates it
    // a year ahead. It verifies (it is Mallory's signature over Mallory's
    // record) — until 2026-09-26 it also won, and every holder deleted Alice's
    // file. A timestamp only orders its own signer's records.
    const out = await foldWithdrawn([
      rec({ cid: 'victim', timestamp: 1, uploaderPub: 'alice' }),
      rec({ cid: 'victim', timestamp: 1e15, removed: true, uploaderPub: 'mallory' }),
    ]);
    expect(out.get('victim')?.has('alice')).toBe(false);
    expect(out.get('victim')?.has('mallory')).toBe(true);
  });

  it('REFUSES an unverified tombstone — this drives deletion on a holder', async () => {
    // Without verification, anyone able to reach a relay could make every
    // provider destroy content it is paid to keep.
    const forged = { ...rec({ cid: 'victim', timestamp: 9, removed: true }), signature: 'not-a-signature' };
    expect((await foldWithdrawn([forged])).size).toBe(0);
  });

  it('refuses a tombstone signed by someone other than the uploader', async () => {
    const t = rec({ cid: 'victim', timestamp: 9, removed: true, uploaderPub: 'alice' });
    const forged = { ...t, signature: sign('mallory', payloadFor(t)) };
    expect((await foldWithdrawn([forged])).size).toBe(0);
  });

  it('a newer verified re-publish cancels an older withdrawal', async () => {
    const out = await foldWithdrawn([
      rec({ cid: 'a', timestamp: 5, removed: true }),
      rec({ cid: 'a', timestamp: 6 }),
    ]);
    expect(out.size).toBe(0);
  });

  it('arrival order does not decide it — chain of timestamps does', async () => {
    const out = await foldWithdrawn([
      rec({ cid: 'a', timestamp: 6 }),
      rec({ cid: 'a', timestamp: 5, removed: true }),
    ]);
    expect(out.size).toBe(0);
  });
});

describe('newestVerifiedFor — what an owner checks to confirm its own record', () => {
  it("returns the owner's tombstone (foldFileRecords would drop it), ignoring other uploaders and forgeries", async () => {
    const live = rec({ cid: 'x', uploaderPub: 'alice', timestamp: 1 });
    const gone = rec({ cid: 'x', uploaderPub: 'alice', timestamp: 2, removed: true });
    const stranger = rec({ cid: 'x', uploaderPub: 'mallory', timestamp: 9 });
    const forged = { ...rec({ cid: 'x', uploaderPub: 'alice', timestamp: 99 }), signature: 'bad' };
    const got = await newestVerifiedFor([live, gone, stranger, forged], 'x', 'alice', verify);
    expect(got?.removed).toBe(true);
    expect(got?.timestamp).toBe(2);
    expect(await newestVerifiedFor([stranger], 'x', 'alice', verify)).toBeUndefined();
  });
});
