import { describe, expect, it, vi } from 'vitest';

vi.mock('./state', () => ({ appState: {}, wallet: {}, api: {} }));
import { defaultFilter, type Count } from '../engine/core/label';
import { filterHtml, frameHtml, hiddenHtml, mineHtml, refusedHtml, saysHtml, wanted } from './labels';
import { HOSTILE, hasInjectedMarkup } from './test-html';

const c = (label: Count['label'], people: number, lately = 0, self = false): Count => ({ label, people, lately, self }), me = { pub: 'me', username: 'me' };

describe('what people say', () => {
  it('is a number of people who call it something, never that it is so', () => {
    const html = saysHtml([c('scam', 12, 1), c('fake', 1, 1), c('spam', 30, 9), c('violence', 7)], true);
    for (const t of ['12 people call this a scam (fewer than 5 of them in the last 7 days)', 'Fewer than 5 people call this fake<', '30 people call this spam (9 of them', '7 people say this shows graphic violence<', 'not a fact', 'No label does not mean safe']) expect(html).toContain(t);
    expect(html).not.toContain('1 people');
  });
  it('tells its own word, no labels, and not knowing apart, and never says that it is safe', () => {
    const [self, none, unknown] = [saysHtml([c('pornography', 0, 0, true)], false), saysHtml([], true), saysHtml(null, true)];
    expect(self).toContain('Who published it says so itself: pornography');
    expect(none).toContain('Nobody else has put a label');
    expect(unknown).toContain('not known');
    expect(unknown).not.toContain('Nobody');
    for (const h of [self, none, unknown]) expect(h).toContain('No label does not mean safe');
  });
});

describe('what is covered', () => {
  it('nothing by any number of strangers, unless the reader asked for it', () => {
    const f = defaultFilter(), many = [c('scam', 1_000_000), c('pornography', 1_000_000)];
    expect(wanted(f, many)).toEqual({ action: 'show', why: '' });
    expect(wanted(f, null)).toEqual({ action: 'show', why: '' });
    expect(wanted(f, [c('pornography', 0, 0, true)])).toMatchObject({ action: 'blur', why: expect.stringContaining('pornography') as string });
    f.labels.scam = { action: 'hide', from: 50 };
    expect([wanted(f, many).action, wanted(f, [c('scam', 49)]).action]).toEqual(['hide', 'show']);
    expect(wanted(f, null)).toMatchObject({ action: 'blur', why: expect.stringContaining('too few relays') as string });
  });
  it('an account the reader hid, whatever the relays say', () => {
    const f = { ...defaultFilter(), accounts: [`02${'ab'.repeat(32)}`] };
    for (const counts of [[], null]) expect(wanted(f, counts, f.accounts[0])).toEqual({ action: 'hide', why: 'You hid this account on this device.' });
  });
});

it('who says something is told that relay operators can see it', () => {
  expect(frameHtml([me], 'other')).toMatch(/whoever runs a relay can see it[\s\S]*Hide this account/);
  expect(frameHtml([me], 'me')).not.toContain('Hide this account');
  expect(frameHtml([me])).not.toContain('Hide this account');
  expect(frameHtml([], 'other')).not.toContain('Say what you saw');
  expect([frameHtml([me]), frameHtml([me], undefined, false, false), frameHtml([me], undefined, false, true)].map(h => /label-refuse"[^>]*>([^<]*)/.exec(h)?.[1]))
    .toEqual([undefined, 'Do not keep this file for others on this device', 'Let this device keep this file for others']);
});

it('names and addresses are shown as text, wherever they stand', () => {
  for (const x of Object.values(HOSTILE)) {
    for (const html of [frameHtml([{ pub: x, username: x }, me], x), hiddenHtml([{ pub: x, name: x }]), mineHtml([{ account: x, label: 'scam', endsAt: 0 }, { file: x, label: 'fake', endsAt: 0 }], () => x)]) expect(hasInjectedMarkup(html)).toBe(false);
  }
});

it('the filter shows what is set, and offers no number below five', () => {
  const f = defaultFilter();
  f.labels.fake = { action: 'hide', from: 33 };
  const html = filterHtml(f);
  expect(html).toMatch(/data-filter="fake"[^>]*>.*value="hide" selected/);
  expect(html).toMatch(/data-from="fake" min="5" step="1" value="33"/);
  expect(html.match(/ selected/g)).toHaveLength(6);
});
