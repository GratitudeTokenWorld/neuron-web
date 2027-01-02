import { describe, expect, it } from 'vitest';
import { Coming, COMING_MAX_MS, comingPayload, STALLED_MS, type ComingWord } from './coming';

const NOW = 1_800_000_000_000, MINUTE = 60_000;
function owner() {
  const awaited = new Set(['a', 'b']), asked = new Set(['a', 'b']), checked: string[] = [], files = new Map([['F', { owner: 'me', blocks: 5, asked: (p: string) => asked.has(p), awaits: (p: string) => awaited.has(p) }]]);
  const coming = new Coming({ network: () => 'testnet', file: c => files.get(c), verify: (sig, payload, pub) => { checked.push(pub); return sig === `${pub}:${payload}`; } });
  const say = (providerPub: string, have: number, now = NOW, over: Partial<ComingWord> = {}) => {
    const w = { cid: 'F', ownerPub: 'me', providerPub, have, timestamp: now, ...over };
    coming.heard({ ...w, signature: `${providerPub}:${comingPayload('testnet', w)}`, ...(over.signature !== undefined ? { signature: over.signature } : {}) }, now);
  };
  return { coming, say, awaited, asked, checked, files };
}

describe('who is still taking in an own file', () => {
  it('counts while the number of parts rises, and not for the same number said again', () => {
    const { coming, say } = owner();
    say('a', 0);
    expect(coming.of('F', NOW)).toEqual(['a']);
    say('a', 0, NOW + 14 * MINUTE);
    expect(coming.of('F', NOW + STALLED_MS)).toEqual([]);
    say('a', 1, NOW + STALLED_MS);
    expect(coming.of('F', NOW + 2 * STALLED_MS - 1)).toEqual(['a']);
  });

  it('says nothing about a stranger, a holder, another\'s file, another owner, a wrong signature or a wrong clock', () => {
    const { coming, say, awaited, checked } = owner();
    say('stranger', 1); say('a', 1, NOW, { cid: 'G' }); say('a', 1, NOW, { ownerPub: 'you' }); say('a', 1, NOW, { timestamp: NOW - 11 * MINUTE }); say('a', -1); say('a', 1.5);
    for (const raw of [null, 7, 'x', {}, { cid: 'F' }]) coming.heard(raw, NOW);
    expect(checked).toEqual([]);
    say('a', 1, NOW, { signature: 'forged' });
    expect(coming.of('F', NOW)).toEqual([]);
    say('a', 1);
    awaited.delete('a');
    expect(coming.of('F', NOW)).toEqual([]);
  });

  it('who always has one more to say is done with after the parts there are, and after a day in any case; stopping does not begin the day anew', () => {
    const { coming, say, files } = owner();
    for (let i = 0; i <= 9; i++) say('a', i, NOW + i * 10 * MINUTE);
    expect(coming.of('F', NOW + 5 * 10 * MINUTE + STALLED_MS)).toEqual([]);      // five blocks: more are not believed
    files.get('F')!.blocks = 10_000;
    for (let i = 0; i <= 200; i++) { say('b', i, NOW + i * 10 * MINUTE); coming.sweep(); }
    expect(coming.of('F', NOW + COMING_MAX_MS - MINUTE)).toEqual(['b']);
    expect(coming.of('F', NOW + 200 * 10 * MINUTE)).toEqual([]);
  });

  it('a day of silence, or having been a holder in between, does not begin the day anew', () => {
    const { coming, say, awaited, files } = owner(), DAY = COMING_MAX_MS;
    files.get('F')!.blocks = 10_000;
    say('a', 1);
    awaited.delete('a'); coming.sweep(); awaited.add('a');
    say('a', 2, NOW + DAY - MINUTE);
    expect(coming.of('F', NOW + DAY - MINUTE)).toEqual(['a']);
    for (let i = 0; i < 20; i++) { say('a', 3 + i, NOW + (2 + i) * DAY); expect(coming.of('F', NOW + (2 + i) * DAY)).toEqual([]); coming.sweep(); }
  });

  it('nothing is kept of a file that is gone, nor of who fell off the list', () => {
    const { coming, say, asked, files } = owner(), kept = () => (coming as unknown as { files: Map<string, Map<string, unknown>> }).files;
    say('a', 1); say('b', 1);
    asked.delete('b'); coming.sweep();
    expect([...kept().get('F')!.keys()]).toEqual(['a']);
    files.clear(); coming.sweep();
    expect(kept().size).toBe(0);
  });
});
