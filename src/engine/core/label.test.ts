import { describe, expect, it } from 'vitest';
import { generateKeyPair } from './keys.js';
import { actionFor, defaultFilter, FEW, FROM_DEFAULT, isSubject, LABELS, laterLabel, middleOf, readFilter, readLabel, readLabelsAnswer, rounded, signLabel, SOME, type Count, type Label } from './label.js';

const N = 'testnet', me = generateKeyPair(), other = generateKeyPair(), subject = `a:${other.pub}`, FILE = `f:bafkrei${'a'.repeat(52)}`;
const make = (on = true, at = 1000) => signLabel(N, { subject, label: 'scam', on, at }, me);
const c = (label: Label, people: number, self = false, lately = 0): Count => ({ label, people, lately, self });

describe('a signed label', () => {
  it('is read as it was signed, and not with anything changed or on another network', () => {
    const l = make();
    expect(readLabel({ ...l, extra: 1 }, N)).toEqual(l);
    expect(readLabel(l, 'mainnet')).toBeUndefined();
    for (const bad of [{ subject: `a:${me.pub}` }, { subject: FILE }, { label: 'fake' }, { on: false }, { at: 1001 }, { by: other.pub }]) expect(readLabel({ ...l, ...bad }, N), JSON.stringify(bad)).toBeUndefined();
  });

  it('is about one of five things and about an account or a file, never free text', () => {
    for (const bad of [null, 5, {}, { ...make(), label: 'criminal' }, { ...make(), at: -1 }, { ...make(), at: 1.5 }, { ...make(), on: 1 }, { ...make(), sig: 'x' }]) expect(readLabel(bad, N)).toBeUndefined();
    expect(LABELS).toEqual(['pornography', 'violence', 'spam', 'scam', 'fake']);
    expect([subject, FILE].map(isSubject)).toEqual([true, true]);
    for (const s of ['a:', 'a:luci', 'f:', 'f:<img src=x>aaaaaaaaaaaaaaaaaaaa', `x:${me.pub}`, me.pub, 5, `a:${me.pub}|scam`]) expect(isSubject(s), String(s)).toBe(false);
  });

  it('the later one stands in whatever order they come; of two with one time, the one taken back', () => {
    const on = make(true, 5), off = make(false, 5), later = make(true, 6);
    for (const [a, b] of [[on, off], [off, on]] as const) expect(laterLabel(a, b)).toBe(off);
    for (const [a, b] of [[off, later], [later, off]] as const) expect(laterLabel(a, b)).toBe(later);
  });
});

describe('what several relays say', () => {
  it('is the middle number, of two the lower, and of one nothing', () => {
    const say = (...n: number[]) => middleOf(n.map(k => [c('scam', k)]))?.[0]?.people;
    expect([say(10, 900, 11), say(0, 12, 11), say(900, 7), say(0, 9)]).toEqual([11, 11, 7, undefined]);
    expect([middleOf([[c('scam', 9)]]), middleOf([]), middleOf([], 1)]).toEqual([undefined, undefined, undefined]);
    expect(middleOf([[c('scam', 9)]], 1)).toEqual([c('scam', 9)]);
    expect(middleOf([[], []])).toEqual([]);
  });
  it('one relay alone makes nobody say something of themselves, and never more of them lately than there are', () => {
    expect(middleOf([[c('pornography', 0, true)], [], []])).toEqual([]);
    expect(middleOf([[c('pornography', 0, true)], [c('pornography', 0, true)], []])).toEqual([c('pornography', 0, true)]);
    expect(middleOf([[c('spam', 9, false, 9)], [c('spam', 6, false, 9)]])).toEqual([c('spam', 6, false, 6)]);
  });
  it('an answer that is not one is none', () => {
    const good = { day: 1, of: [[FILE, [c('scam', 7)]]] };
    expect(readLabelsAnswer(good)).toEqual(good);
    for (const bad of [null, [], {}, { ...good, day: 'x' }, { day: 1, of: [['x', []]] }, { day: 1, of: [[FILE, [{ ...c('scam', 7), people: -1 }]]] }, { day: 1, of: [[FILE, [{ ...c('scam', 7), label: '<b>' }]]] }, { day: 1, of: [[FILE, [null]]] },
      { day: 1, of: Array(51).fill([FILE, []]) }]) expect(readLabelsAnswer(bad)).toBeUndefined();
  });
  it('says only "some" below five', () => expect([0, 1, 4, FEW, 6].map(rounded)).toEqual([0, SOME, SOME, 5, 6]));
});

describe('the reader\'s filter', () => {
  it('does nothing for strangers, however many, until the reader says so; the publisher\'s own word blurs', () => {
    const f = defaultFilter();
    for (const label of LABELS) expect(actionFor(f, [c(label, 1_000_000, false, 1_000_000)])).toEqual({ action: 'show', because: [] });
    expect(actionFor(f, [c('pornography', 0, true), c('scam', 9000)])).toEqual({ action: 'blur', because: ['pornography'] });
  });
  it('does what was chosen from that many people on, and the strongest of several', () => {
    const f = defaultFilter();
    f.labels.scam = { action: 'hide', from: 50 }; f.labels.spam = { action: 'blur', from: 5 };
    expect([49, 50].map(n => actionFor(f, [c('scam', n)]).action)).toEqual(['show', 'hide']);
    expect(actionFor(f, [c('spam', SOME)]).action).toBe('show');
    expect(actionFor(f, [c('spam', 5), c('scam', 50)])).toEqual({ action: 'hide', because: ['spam', 'scam'] });
    expect(actionFor(f, [c('scam', 0, true)]).action).toBe('hide');                       // it says so itself
    expect(actionFor({ ...f, self: 'show' }, [c('fake', 0, true)]).action).toBe('show');
    expect(actionFor({ ...f, accounts: [me.pub] }, [], me.pub).action).toBe('hide');
    expect(actionFor({ ...f, accounts: [me.pub] }, [], other.pub).action).toBe('show');
  });
  it('is read field by field; what is broken is as for everybody', () => {
    for (const bad of [null, 5, {}, { labels: 5 }, { self: 'delete', labels: { scam: { action: 'x', from: 1 } }, accounts: 'x' }]) expect(readFilter(bad)).toEqual(defaultFilter());
    expect(readFilter({ self: 'hide', labels: { scam: { action: 'hide', from: 1 } }, accounts: [me.pub, me.pub, '<b>'] })).toMatchObject({ self: 'hide', labels: { scam: { action: 'hide', from: FROM_DEFAULT }, spam: { action: 'show' } }, accounts: [me.pub] });
  });
});
