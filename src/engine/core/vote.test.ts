import { describe, expect, it } from 'vitest';
import { generateKeyPair } from './keys.js';
import { agreed, beginsAfter, CountedTree, counts, isOpen, laterBallot, nextVote, passes, readBacking, readBallot, readPick, readProposal, readTally, readUsed, readVotesAnswer, resultOf, signBacking, signBallot, signPick,
  signProposal, signTally, signUsed, sponsorsNeeded, USED_DAYS, VOTE_DAYS, voteId, waitDays, wasCounted, weekOf, type Counted } from './vote.js';

const N = 'testnet', me = generateKeyPair(), other = generateKeyPair(), relays = [generateKeyPair(), generateKeyPair(), generateKeyPair()], trusted = new Set(relays.map(r => r.pub));
const proposal = signProposal({ network: N, day: 20_000, kind: 'version', release: 'ab'.repeat(32), name: 'Version 2', text: 'Faster.' }, me), id = voteId(proposal);

describe('what is signed for a vote', () => {
  it('is read back as it was, and refused when anything in it, its signer or its network is another', () => {
    const ballot = signBallot(N, { vote: id, yes: true, at: 5 }, me), backing = signBacking(N, id, 5, me), used = signUsed(N, 20_000, me), pick = signPick(N, 20_000, id, relays[0]!), tally = signTally(N, id, new CountedTree([{ person: me.pub, answer: true }]), relays[0]!);
    const all: Array<[object, (x: unknown, network: string) => unknown, object[]]> = [
      [proposal, readProposal, [{ release: 'cd'.repeat(32) }, { name: 'Version 3' }, { text: 'Slower.' }, { kind: 'attesters' }, { kind: 'x' }, { day: 20_001 }, { by: other.pub }, { name: '' }, { name: 'x'.repeat(81) }, { text: 'a\u0000' }, { release: 'ab'.repeat(19) }]],
      [ballot, readBallot, [{ yes: false }, { yes: 1 }, { at: 6 }, { person: other.pub }, { vote: 'cd'.repeat(32) }, { at: -1 }]],
      [backing, readBacking, [{ vote: 'cd'.repeat(32) }, { person: other.pub }, { at: 6 }]],
      [used, readUsed, [{ day: 20_001 }, { device: other.pub }]],
      [pick, (x, n) => readPick(x, n, trusted), [{ vote: null }, { from: 20_007 }, { by: relays[1]!.pub }, { by: me.pub }]],
      [tally, (x, n) => readTally(x, n, trusted), [{ yes: 0 }, { no: 1 }, { group: 2 }, { root: 'cd'.repeat(32) }, { by: relays[1]!.pub }, { yes: 2 }, { group: 1.5 }]],
    ];
    for (const [x, read, changes] of all) {
      expect(read({ ...x, extra: 'not kept' }, N)).toEqual(x);
      for (const c of [...changes, { sig: '00'.repeat(64) }, { sig: undefined }]) expect(read({ ...x, ...c }, N)).toBeUndefined();
      expect([read(x, 'mainnet'), read(null, N), read('x', N), read([], N)]).toEqual([undefined, undefined, undefined, undefined]);
    }
  });

  it('a person may change their mind: the last ballot counts, in whatever order they arrive', () => {
    const [a, b, c] = [signBallot(N, { vote: id, yes: true, at: 1 }, me), signBallot(N, { vote: id, yes: false, at: 2 }, me), signBallot(N, { vote: id, yes: true, at: 2 }, me)];
    for (const order of [[a, b, c], [c, b, a], [b, c, a], [b, a, c]]) expect(order.reduce<typeof a | undefined>((x, y) => laterBallot(x, y!), undefined)).toEqual(b);
  });
});

describe('what a relay answers an app', () => {
  it('is taken whole or not at all', () => {
    const ok = { needed: 3, waiting: [{ proposal, backers: 1 }], open: [{ proposal, from: 7 }], ended: [{ proposal, from: 7, tallies: [], differs: [] }] };
    expect(readVotesAnswer(ok)).toBe(ok);
    for (const bad of [null, 'x', [], {}, { ...ok, needed: 'x' }, { ...ok, open: [null] }, { ...ok, open: [{}] }, { ...ok, open: [{ proposal: null, from: 7 }] }, { ...ok, open: [{ proposal, from: 'x' }] }, { ...ok, open: {} }, { ...ok, waiting: [{ proposal }] },
      { ...ok, ended: [{ proposal, from: 7, tallies: 5, differs: [] }] }, { ...ok, ended: [{ proposal, from: 7, tallies: [] }] }, { ...ok, open: Array(101).fill(ok.open[0]) }]) expect(readVotesAnswer(bad)).toBeUndefined();
  });
});

describe('the rules', () => {
  it('more than half of the group; two thirds for who judges faces', () => {
    expect([passes('version', 10, 5), passes('version', 10, 6), passes('version', 11, 6), passes('version', 0, 0), passes('version', 1, 1)]).toEqual([false, true, true, false, true]);
    expect([passes('attesters', 9, 5), passes('attesters', 9, 6), passes('attesters', 10, 6), passes('attesters', 10, 7), passes('attesters', 0, 0)]).toEqual([false, true, false, true, false]);
  });
  it('who was there on ten days counts, and who voted', () => { expect([counts(USED_DAYS, false), counts(USED_DAYS - 1, false), counts(0, true)]).toEqual([true, false, true]); });
  it('open for thirty days, from the first of a week', () => {
    expect([isOpen(7, 6), isOpen(7, 7), isOpen(7, 6 + VOTE_DAYS), isOpen(7, 7 + VOTE_DAYS)]).toEqual([false, true, true, false]);
    expect([weekOf(7), weekOf(13), weekOf(14), beginsAfter(7), beginsAfter(13)]).toEqual([7, 7, 14, 14, 14]);
  });
  it('a proposal needs people, and who backs failing ones waits twice as long each time', () => {
    expect([sponsorsNeeded(0), sponsorsNeeded(3_000), sponsorsNeeded(3_001), sponsorsNeeded(1e10)]).toEqual([3, 3, 4, 1e7]);
    expect([1, 2, 3, 99].map(waitDays)).toEqual([60, 120, 240, 30 * 1024]);
  });
  it('the one with most people is next, by one order for everybody', () => {
    expect(nextVote([{ id: 'b', backers: 4 }, { id: 'a', backers: 4 }, { id: 'c', backers: 2 }], 3)).toBe('a');
    expect(nextVote([{ id: 'c', backers: 2 }], 3)).toBeUndefined();
  });
  it('begins when more than half of the relays name the same', () => {
    const p = (...votes: Array<string | null>) => votes.map((v, i) => signPick(N, 7, v && v.repeat(64), relays[i]!));
    expect([agreed(p('b', 'a', 'c'), 3), agreed(p('b', 'a', null), 3), agreed(p('a', 'b'), 3)]).toEqual(['a'.repeat(64), 'a'.repeat(64), undefined]);   // all have said, and most of them something
    expect([agreed(p('a', 'a', 'b'), 3), agreed(p('a', null, null), 3), agreed(p('a'), 3), agreed(p('a', 'a'), 3), agreed(p('a'), 1), agreed(p(null), 1)]).toEqual(['a'.repeat(64), undefined, undefined, 'a'.repeat(64), 'a'.repeat(64), undefined]);
  });
});

describe('the count', () => {
  const people = (n: number, yes: number, no: number): Counted[] => Array.from({ length: n }, (_, i) => ({ person: generateKeyPair().pub, ...(i < yes ? { answer: true } : i < yes + no ? { answer: false } : {}) }));
  it('adds up what each relay counted, and is none while one is missing or counted twice', () => {
    const t = [[5, 3, 1], [4, 3, 0], [1, 0, 1]].map(([n, y, no], i) => signTally(N, id, new CountedTree(people(n!, y!, no!)), relays[i]!));
    expect(resultOf('version', id, t, trusted)).toEqual({ group: 10, yes: 6, no: 2, passed: true });
    expect([resultOf('version', id, t.slice(1), trusted), resultOf('version', id, [t[0]!, t[0]!, t[1]!], trusted), resultOf('version', 'cd'.repeat(32), t, trusted), resultOf('version', id, [], new Set())]).toEqual([undefined, undefined, undefined, undefined]);
  });
  it('shows each person how they were counted, and nobody else\'s answer fits', () => {
    const all = people(7, 3, 2), tree = new CountedTree(all), tally = signTally(N, id, tree, relays[0]!);
    for (const c of all) {
      const s = tree.show(c.person)!;
      expect([s.answer, wasCounted(tally, c.person, s), wasCounted(tally, c.person, { ...s, answer: s.answer === true ? false : true }), wasCounted(tally, me.pub, s)]).toEqual([c.answer, true, false, false]);
    }
    expect(tree.show(me.pub)).toBeUndefined();
    expect(new CountedTree([...all].reverse()).root).toBe(tree.root);
  });
});
