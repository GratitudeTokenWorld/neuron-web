import { describe, it, expect } from 'vitest';
import { generateKeyPair } from '../engine/core/keys';
import {
  signTicket, verifyTicket, checkRecoveryTicketRequest, requestCommitOf, newRequestId, pickRoles, sameSet, signReceipt, verifyReceipt,
  receiptProblem, drawSpotCheck, MAX_SEGMENT_FRAMES, SPOT_REST_FRAMES, TICKET_TTL_MS,
  type JudgeTicket, type JudgeSegments, type TranscriptRules,
} from './judge-protocol';

const NET = 'testnet';
const ACCT = '02' + '1'.repeat(64);
const relays = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
const nonceHex = () => newRequestId();

function ticketsFor(requestId: string, keys = relays, account = ACCT): JudgeTicket[] {
  const now = Date.now();
  return keys.map(k => signTicket({
    attesterPub: k.pub, purpose: 'open', ephPub: '', network: NET, accountId: account, requestCommit: requestCommitOf(requestId),
    nonce: nonceHex(), issuedAt: now, expiresAt: now + TICKET_TTL_MS,
  }, k.priv));
}

describe('tickets', () => {
  it('verify only for the network, account and commit they were issued for', () => {
    const rid = newRequestId();
    const [t] = ticketsFor(rid);
    const c = requestCommitOf(rid);
    expect(verifyTicket(t, NET, ACCT, c)).toBe(true);
    expect(verifyTicket(t, 'mainnet', ACCT, c)).toBe(false);
    expect(verifyTicket(t, NET, '02' + '2'.repeat(64), c)).toBe(false);
    expect(verifyTicket(t, NET, ACCT, requestCommitOf(newRequestId()))).toBe(false);
    expect(verifyTicket({ ...t!, nonce: nonceHex() }, NET, ACCT, c)).toBe(false);
    expect(verifyTicket({ ...t!, expiresAt: t!.expiresAt + 1 }, NET, ACCT, c)).toBe(false);
    expect(verifyTicket(null, NET, ACCT, c)).toBe(false);
  });

  it('are bound to their purpose and, for recovery, to the client\'s ephemeral key', () => {
    const rid = newRequestId();
    const c = requestCommitOf(rid);
    const k = relays[0]!;
    const now = Date.now();
    const eph = '04' + 'ab'.repeat(64);
    const rec = signTicket({ attesterPub: k.pub, purpose: 'recovery', ephPub: eph, network: NET, accountId: ACCT, requestCommit: c,
      nonce: nonceHex(), issuedAt: now, expiresAt: now + TICKET_TTL_MS }, k.priv);
    expect(verifyTicket(rec, NET, ACCT, c, 'recovery')).toBe(true);
    // A recovery ticket is no open ticket, and the reverse; relabelling breaks the signature.
    expect(verifyTicket(rec, NET, ACCT, c)).toBe(false);
    expect(verifyTicket({ ...rec, purpose: 'open', ephPub: '' }, NET, ACCT, c)).toBe(false);
    const [open] = ticketsFor(rid);
    expect(verifyTicket(open, NET, ACCT, c, 'recovery')).toBe(false);
    // Swapping in another ephemeral key (to have the share wrapped to oneself) breaks it.
    expect(verifyTicket({ ...rec, ephPub: '04' + 'cd'.repeat(64) }, NET, ACCT, c, 'recovery')).toBe(false);
  });

  it('a recovery ticket request needs an account, a commit and an uncompressed P-256 key', () => {
    const ok = { purpose: 'recovery', accountId: ACCT, requestCommit: 'a'.repeat(64), ephPub: '04' + 'ab'.repeat(64) };
    expect(checkRecoveryTicketRequest(ok).ok).toBe(true);
    for (const bad of [{ ...ok, purpose: 'open' }, { ...ok, ephPub: '02' + 'ab'.repeat(32) }, { ...ok, accountId: 'x' }, { ...ok, requestCommit: 'z' }]) {
      expect(checkRecoveryTicketRequest(bad).ok).toBe(false);
    }
  });

  it('the commit hides the request id', () => {
    const rid = newRequestId();
    expect(requestCommitOf(rid)).not.toContain(rid);
    expect(requestCommitOf(rid)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('pickRoles', () => {
  it('is the same whatever order the tickets arrive in — client and both relays agree', () => {
    const rid = newRequestId();
    const ts = ticketsFor(rid);
    const a = pickRoles(NET, ACCT, rid, ts);
    const b = pickRoles(NET, ACCT, rid, [...ts].reverse());
    expect(b).toEqual(a);
    expect(a.checker).not.toBe(a.judge);
    expect(a.participants).toEqual([...relays.map(k => k.pub)].sort());
  });

  it('changes with any relay nonce — no single party fixes it', () => {
    const rid = newRequestId();
    const judges = new Set<string>();
    for (let i = 0; i < 40; i++) judges.add(pickRoles(NET, ACCT, rid, ticketsFor(rid)).judge);
    expect(judges.size).toBe(3);
  });

  it('spreads the judge roughly evenly (a client cannot steer it by request id)', () => {
    const count = new Map<string, number>();
    for (let i = 0; i < 600; i++) {
      const rid = newRequestId();
      const j = pickRoles(NET, ACCT, rid, ticketsFor(rid)).judge;
      count.set(j, (count.get(j) ?? 0) + 1);
    }
    for (const c of count.values()) expect(c).toBeGreaterThan(150);   // 200 expected; 150 is > 4 sd below
  });

  it('one relay alone: it judges and nobody checks', () => {
    const rid = newRequestId();
    const p = pickRoles(NET, ACCT, rid, ticketsFor(rid, relays.slice(0, 1)));
    expect(p.judge).toBe(relays[0]!.pub);
    expect(p.checker).toBeNull();
  });

  it('refuses two tickets from one relay and an empty set', () => {
    const rid = newRequestId();
    const [t] = ticketsFor(rid);
    expect(() => pickRoles(NET, ACCT, rid, [t!, { ...t! }])).toThrow();
    expect(() => pickRoles(NET, ACCT, rid, [])).toThrow();
    expect(() => pickRoles(NET, ACCT, 'zz', [t!])).toThrow();
  });

  it('the digest binds the exact ticket set', () => {
    const rid = newRequestId();
    const ts = ticketsFor(rid);
    const other = ticketsFor(rid);
    expect(pickRoles(NET, ACCT, rid, ts).ticketsDigest).not.toBe(pickRoles(NET, ACCT, rid, other).ticketsDigest);
  });
});

describe('sameSet', () => {
  it('only the exact set: no omission, no extra, no duplicate', () => {
    const set = relays.map(k => k.pub);
    expect(sameSet([...set].reverse(), set)).toBe(true);
    expect(sameSet(set.slice(1), set)).toBe(false);
    expect(sameSet([...set.slice(1), set[1]!], set)).toBe(false);
    expect(sameSet([...set, generateKeyPair().pub], set)).toBe(false);
  });
});

const RULES: TranscriptRules = { maxFrames: 2400, baselineFrames: 8, legs: 3, actions: 2, samples: 3 };

function segments(): JudgeSegments {
  return {
    legs: [0, 1, 2, 3], baseline: [4, 5, 6, 7, 8, 9, 10, 11],
    actions: [{ action: 'smile', from: 12, pass: 20 }, { action: 'look-left', from: 21, pass: 30 }],
    rests: [31, 32, 33, 34], samples: [35, 36, 37],
  };
}

function receipt() {
  const judge = relays[0]!;
  const frames = Array.from({ length: 38 }, (_, i) => ({ h: (i % 16).toString(16).repeat(64), t: i * 70, s: 320 }));
  return signReceipt({
    purpose: 'open', network: NET, accountId: ACCT, requestId: newRequestId(), ticketsDigest: 'a'.repeat(64), nullifier: 'ab-12#0',
    frames, segments: segments(), issuedAt: Date.now(), judgePub: judge.pub,
  }, judge.priv);
}

describe('receipts', () => {
  it('a well-formed receipt passes and verifies', () => {
    const r = receipt();
    expect(receiptProblem(r, RULES)).toBeUndefined();
    expect(verifyReceipt(r)).toBe(true);
  });

  it('every signed field is bound', () => {
    const r = receipt();
    for (const edit of [
      { accountId: '02' + '3'.repeat(64) }, { requestId: newRequestId() }, { ticketsDigest: 'b'.repeat(64) },
      { nullifier: 'ab-13#0' }, { purpose: 'recovery' as const }, { issuedAt: r.issuedAt + 1 }, { network: 'mainnet' }, { judgePub: relays[1]!.pub },
      { segments: { ...r.segments, rests: [31, 32, 33] } },
      { frames: r.frames.map((f, i) => (i === 5 ? { ...f, s: 224 } : f)) },
    ]) expect(verifyReceipt({ ...r, ...edit }), JSON.stringify(Object.keys(edit))).toBe(false);
  });

  it('shape is refused before any hashing', () => {
    const r = receipt();
    const bad: [string, unknown][] = [
      ['no frames', { ...r, frames: [] }],
      ['too many frames', { ...r, frames: Array.from({ length: 2401 }, () => r.frames[0]) }],
      ['time going backwards', { ...r, frames: r.frames.map((f, i) => (i === 3 ? { ...f, t: 0 } : f)) }],
      ['odd input size', { ...r, frames: r.frames.map((f, i) => (i === 3 ? { ...f, s: 999 } : f)) }],
      ['index out of range', { ...r, segments: { ...r.segments, samples: [35, 36, 38] } }],
      ['legs not increasing', { ...r, segments: { ...r.segments, legs: [0, 2, 1, 3] } }],
      ['missing action', { ...r, segments: { ...r.segments, actions: r.segments.actions.slice(1) } }],
      ['repeated action', { ...r, segments: { ...r.segments, actions: [r.segments.actions[0], r.segments.actions[0]] } }],
      ['pass before from', { ...r, segments: { ...r.segments, actions: [{ action: 'smile', from: 20, pass: 12 }, r.segments.actions[1]] } }],
      ['no rests', { ...r, segments: { ...r.segments, rests: [] } }],
      ['bad nullifier', { ...r, nullifier: 'x y' }],
      ['no purpose', { ...r, purpose: undefined }],
      ['unknown purpose', { ...r, purpose: 'rebind' }],
      // A recovery receipt names no nullifier: nothing was attested.
      ['recovery receipt with a nullifier', { ...r, purpose: 'recovery' }],
    ];
    for (const [why, x] of bad) expect(receiptProblem(x, RULES), why).toBeDefined();
    expect(receiptProblem({ ...r, purpose: 'recovery', nullifier: '' }, RULES)).toBeUndefined();
  });
});

describe('drawSpotCheck', () => {
  it('asks for one whole action, the deterministic stages and SPOT_REST_FRAMES rest frames', () => {
    const s = segments();
    const d = drawSpotCheck(s, (n) => n - 1)!;
    expect(d.action.action).toBe('look-left');
    expect(d.rests).toHaveLength(SPOT_REST_FRAMES);
    for (const i of [...s.legs, ...s.baseline, ...s.samples, ...d.rests]) expect(d.indices).toContain(i);
    for (let i = 21; i <= 30; i++) expect(d.indices).toContain(i);
    expect(d.indices).not.toContain(15);                 // the other action is not asked for
    expect(new Set(d.indices).size).toBe(d.indices.length);
    expect([...d.indices].sort((a, b) => a - b)).toEqual(d.indices);
  });

  it('never asks for a segment longer than MAX_SEGMENT_FRAMES — and has nothing to draw if all are', () => {
    const s = segments();
    s.actions = [{ action: 'smile', from: 0, pass: MAX_SEGMENT_FRAMES }, { action: 'look-left', from: 21, pass: 30 }];
    for (let i = 0; i < 2; i++) expect(drawSpotCheck(s, () => i % 1)!.action.action).toBe('look-left');
    s.actions = [{ action: 'smile', from: 0, pass: MAX_SEGMENT_FRAMES }];
    expect(drawSpotCheck(s, () => 0)).toBeUndefined();
  });
});
