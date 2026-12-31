import { describe, it, expect } from 'vitest';
import { headCheck, type LocalChain, type RelayHead } from './head-check.js';

const chain = (hashes: string[], publishedBefore = hashes.length > 0): LocalChain =>
  ({ index: hashes.length - 1, hashAt: i => hashes[i], publishedBefore });
/** What an honest relay holding `hashes` answers to a node whose head is at `localIndex`. */
const relay = (hashes: string[], localIndex: number): RelayHead => {
  const headIndex = hashes.length - 1;
  const at = Math.min(localIndex, headIndex);
  return { reached: true, headIndex, at, hashes: at >= 0 ? [hashes[at]!] : [] };
};
const down: RelayHead = { reached: false };

describe('the first write after a start', () => {
  const disk = ['g', 'b1', 'b2'];

  it('writes when every relay outside one publish quorum holds exactly this head', () => {
    expect(headCheck(chain(disk), [relay(disk, 2), relay(disk, 2)], 1)).toEqual({ write: true });
    // Published to both: either one alone is in every block's publish set.
    expect(headCheck(chain(disk), [relay(disk, 2), down], 2)).toEqual({ write: true });
  });

  it('refuses a restored snapshot: a relay holds the chain further', () => {
    const snapshot = chain(disk.slice(0, 2));
    const r = headCheck(snapshot, [relay(disk, 1), relay(disk, 1)], 2);
    expect(r).toMatchObject({ write: false, reason: 'behind' });
    // One relay that saw the newer block is enough, whatever the others say.
    expect(headCheck(snapshot, [relay(disk.slice(0, 2), 1), relay(disk, 1), relay(disk.slice(0, 2), 1)], 1)).toMatchObject({ reason: 'behind' });
  });

  it('a stale relay cannot start a write while the relay holding the newer block is down', () => {
    const snapshot = chain(disk.slice(0, 2));
    const stale = relay(disk.slice(0, 2), 1);
    // b2 is on one relay of two (quorum 1): both must confirm, and the one holding b2 is down.
    expect(headCheck(snapshot, [down, stale], 1)).toMatchObject({ write: false, reason: 'unconfirmed' });
    // Three relays, b2 on two of them (quorum 2), one of those down: the other is in any two that confirm.
    expect(headCheck(snapshot, [down, relay(disk, 1), stale], 2)).toMatchObject({ reason: 'behind' });
    // b2 on one only (quorum 1), and that one down: two stale relays are not all three.
    expect(headCheck(snapshot, [down, stale, stale], 1)).toMatchObject({ reason: 'unconfirmed' });
  });

  it('a publish quorum outside 1..relays confirms nothing', () => {
    for (const q of [0, -1, 3, 1.5, Number.NaN]) {
      expect(headCheck(chain(disk), [relay(disk, 2), relay(disk, 2)], q), String(q)).toMatchObject({ write: false, reason: 'unconfirmed' });
    }
    expect(headCheck(chain(disk), [], 1)).toMatchObject({ reason: 'unconfirmed' });
  });

  it('refuses a disk whose twin wrote another block at the same index', () => {
    const twin = ['g', 'b1', 'x2'];
    expect(headCheck(chain(disk), [relay(disk, 2), relay(twin, 2)], 2)).toMatchObject({ write: false, reason: 'differs' });
    // Also when the relay is behind us and differs below our head.
    expect(headCheck(chain(disk), [relay(disk, 2), relay(['g', 'y1'], 2)], 2)).toMatchObject({ reason: 'differs' });
    // A relay that holds ours AND a sibling there is a fork too.
    expect(headCheck(chain(disk), [{ reached: true, headIndex: 2, at: 2, hashes: ['b2', 'x2'] }], 1)).toMatchObject({ reason: 'differs' });
  });

  it('cannot see a second copy of the disk while neither has written: both may write (storage-node/headless-twin.ts finds it)', () => {
    const answers = [relay(disk, 2), relay(disk, 2)];
    expect([headCheck(chain(disk), answers, 1), headCheck(chain(disk), answers, 1)]).toEqual([{ write: true }, { write: true }]);
  });

  it('refuses what cannot be confirmed: relays down, too few, or lagging behind our head', () => {
    expect(headCheck(chain(disk), [down, down], 1)).toMatchObject({ write: false, reason: 'unconfirmed' });
    expect(headCheck(chain(disk), [relay(disk, 2), down], 1)).toMatchObject({ reason: 'unconfirmed' });
    expect(headCheck(chain(disk), [relay(disk.slice(0, 2), 2), relay(disk.slice(0, 2), 2)], 2)).toMatchObject({ reason: 'unconfirmed' });
  });

  it('a lagging relay with our prefix neither confirms nor refuses', () => {
    expect(headCheck(chain(disk), [relay(disk.slice(0, 2), 2), relay(disk, 2)], 2)).toEqual({ write: true });
    expect(headCheck(chain(disk), [relay(disk.slice(0, 2), 2), relay(disk, 2)], 1)).toMatchObject({ reason: 'unconfirmed' });
  });

  it('a fresh key writes its genesis only when no relay holds a chain for it', () => {
    const empty = chain([]);
    expect(headCheck(empty, [relay([], -1), relay([], -1)], 1)).toEqual({ write: true });
    expect(headCheck(empty, [relay([], -1), relay(['g'], -1)], 2)).toMatchObject({ reason: 'behind' });
  });

  it('an empty disk for a key that has published is missing, whatever the relays say', () => {
    const unmounted = chain([], true);
    expect(headCheck(unmounted, [relay([], -1), relay([], -1)], 1)).toMatchObject({ write: false, reason: 'missing' });
    expect(headCheck(unmounted, [down, relay([], -1)], 2)).toMatchObject({ reason: 'missing' });
  });

  it('an answer to another question confirms nothing', () => {
    expect(headCheck(chain(disk), [{ reached: true, headIndex: 2, at: 1, hashes: ['b1'] }], 1)).toMatchObject({ reason: 'unconfirmed' });
    expect(headCheck(chain(disk), [{ reached: true, headIndex: Number.NaN, at: 2, hashes: ['b2'] }], 1)).toMatchObject({ reason: 'unconfirmed' });
  });
});
