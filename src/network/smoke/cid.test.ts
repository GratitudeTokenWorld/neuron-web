import { describe, it, expect } from 'vitest';
import { computeCID, verifyCID, concatBytes, smokeErrStr } from './cid';

describe('content addressing', () => {
  it('is deterministic and CIDv1 raw', async () => {
    const a = await computeCID(new Uint8Array([1, 2, 3]));
    expect(a).toBe(await computeCID(new Uint8Array([1, 2, 3])));
    expect(a.startsWith('bafkrei')).toBe(true);
    expect(a).not.toBe(await computeCID(new Uint8Array([1, 2, 4])));
  });

  it('verifyCID accepts the bytes and rejects any tamper, truncation or extension', async () => {
    const data = new Uint8Array(4096).map((_, i) => i & 0xff);
    const cid = await computeCID(data);
    expect(await verifyCID(cid, data)).toBe(true);
    const flipped = data.slice(); flipped[4095] ^= 0x80;
    expect(await verifyCID(cid, flipped)).toBe(false);
    expect(await verifyCID(cid, data.subarray(0, 4095))).toBe(false);
    expect(await verifyCID(cid, concatBytes([data, new Uint8Array(1)]))).toBe(false);
    expect(await verifyCID('not-a-cid', data)).toBe(false);
  });
});

describe('smokeErrStr', () => {
  it('flattens what smoke throws', () => {
    expect(smokeErrStr(new AggregateError([new Error('a'), 'b'], 'x'))).toBe('[a; b]');
    expect(smokeErrStr(new Error('boom'))).toBe('boom');
    expect(smokeErrStr('s')).toBe('s');
    expect(smokeErrStr({ code: 1 })).toBe('{"code":1}');
    expect(smokeErrStr({})).toBe('[object Object]');
  });
});
