import { TEST_DATA_DIR } from './test-data-dir.js';
import { join } from 'path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBlock } from '../src/engine/core/block.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { createSubOpenBlock } from '../src/engine/core/sub-accounts.js';
import { holderListPayload } from '../src/engine/content/holder-list.js';
import { payloadFor, type FileRecord } from '../src/engine/content/file-index.js';
import { generateKeyPair, sign, verify, type KeyPair } from '../src/engine/core/keys.js';
import { LABEL_DAYS, labelsPayload, MAX_LIVE, MAX_NEW_A_DAY, minePayload, signLabel, SOME, type Count, type Label, type LabelsAnswer, type SignedLabel } from '../src/engine/core/label.js';
import { DAY_MS } from '../src/engine/core/vote.js';
import type { LabelDeps } from './labels.js';

const N = 'testnet', DAY = DAY_MS, D = 20_006, keys = [generateKeyPair(), generateKeyPair(), generateKeyPair()], CID = `bafkrei${'a'.repeat(52)}`, SECRET = `bafkrei${'b'.repeat(52)}`;
type Twist = (relay: number, body: { of: unknown[] }) => unknown;
/** Device → its person; who publishes what, and whether it is public. */
let devices: Map<string, string>, published: Map<string, { by: string[]; open: boolean }>, down: Set<number>, twist: Twist, missing: string[], asked: string[];

/** A relay is a module with its own tables, so three of them are three copies of it. */
interface Relay { m: typeof import('./labels.js'); logs: Array<{ clear(): void }>; deps: LabelDeps }
const relays: Relay[] = [];
beforeAll(async () => {
  for (const [i, me] of keys.entries()) {
    vi.resetModules();
    process.env.LABELS_FILE = join(TEST_DATA_DIR, `labels-${i}.json`);
    const m = await import('./labels.js'), limits = await import('./rate-limit.js');
    relays.push({ m, logs: [limits.ipLabelLog, limits.ipLabelsLog], deps: {
      me, referees: keys.map(k => k.pub), personOf: d => devices.get(d), isPerson: p => devices.get(p) === p, isPublic: c => !!published.get(c)?.open, publishersOf: c => published.get(c)?.by ?? [], missing: s => { missing.push(s); }, peers: 2,
      ask: async (path, k) => { const j = [0, 1, 2].filter(x => x !== i)[k]!; asked.push(`${i}>${j} ${path}`); return down.has(j) ? undefined : twist(j, get(j, path, true).body); },
    } });
  }
});
beforeEach(() => { devices = new Map(); published = new Map(); down = new Set(); missing = []; asked = []; twist = (_r, b) => b; for (const r of relays) { r.m.clearLabels(); r.logs.forEach(l => l.clear()); } });

function get(i: number, url: string, fromRelay = false, now = D * DAY): { status: number; headers: Record<string, string>; text: string; body: never } {
  let status = 0, text = '', headers = {};
  const req = { url, headers: {}, socket: { remoteAddress: '203.0.113.5' } } as never, res = { writeHead: (s: number, h: object) => { status = s; headers = h; }, end: (b: string) => { text = b; } } as never, { m, deps, logs } = relays[i]!;
  logs.forEach(l => l.clear());
  if (url.startsWith('/label-sync')) m.handleLabelSync(req, res, fromRelay); else if (url.startsWith('/my-labels')) m.handleMyLabels(req, res, () => deps, now); else m.handleLabels(req, res, () => deps, now);
  return { status, headers, text, body: JSON.parse(text) as never };
}
async function post(i: number, label: unknown, day = D): Promise<string> {
  let text = '';
  const r = relays[i]!, listeners: Record<string, (x?: unknown) => void> = {};
  r.logs.forEach(l => l.clear());
  const done = r.m.handleLabel({ url: '/label', headers: {}, socket: { remoteAddress: '203.0.113.5' }, on: (e: string, f: (x?: unknown) => void) => { listeners[e] = f; } } as never, { writeHead: () => {}, end: (b: string) => { text = b; } } as never, () => r.deps, day * DAY);
  listeners.data!(Buffer.from(JSON.stringify({ network: N, label })));
  listeners.end!();
  await done;
  return (JSON.parse(text) as { error?: string }).error ?? 'ok';
}
const person = (): KeyPair => { const k = generateKeyPair(); devices.set(k.pub, k.pub); return k; };
const people = (n: number): KeyPair[] => Array.from({ length: n }, person);
const say = (k: KeyPair, subject: string, label: Label = 'scam', day = D, on = true): SignedLabel => signLabel(N, { subject, label, on, at: Math.round(day * DAY) }, k);
/** The minute after the relays have had a new day. */
const tick = async (day: number, order = [0, 1, 2]): Promise<void> => { for (const i of order) if (!down.has(i)) await relays[i]!.m.labelsTick(N, relays[i]!.deps, (day + 0.01) * DAY); };
const ask = (i: number, ...of: string[]): LabelsAnswer => get(i, `/labels?network=${N}&ts=7&${of.map(s => `of=${s}`).join('&')}`).body;
const counts = (i: number, s: string): Count[] | undefined => ask(i, s).of[0]?.[1];
const mine = (i: number, k: KeyPair, by = k, ts = D * DAY, now = D * DAY) => get(i, `/my-labels?network=${N}&pub=${k.pub}&ts=${ts}&sig=${sign(minePayload(N, k.pub, ts), by.priv)}`, false, now);
const held = (i: number): SignedLabel[] => (get(i, `/label-sync?network=${N}&after=0`, true).body as { of: Array<[SignedLabel, number]> }).of.map(r => r[0]);

describe('labels over three relays', () => {
  it('each person once, whichever relay and device they used; every relay gives the same number, from the next day on', async () => {
    const target = person(), all = people(6), s = `a:${target.pub}`, phone = generateKeyPair();
    devices.set(phone.pub, all[0]!.pub);
    await tick(D);
    for (const [k, p] of all.entries()) expect(await post(k % 3, say(p, s))).toBe('ok');
    expect(await post(1, say(phone, s))).toBe('ok');                                                     // the same person's other device
    expect([0, 1, 2].map(i => counts(i, s))).toEqual([[], [], []]);                                       // nobody sees whose came when
    await tick(D + 1);
    for (const i of [0, 1, 2]) expect(counts(i, s)).toEqual([{ label: 'scam', people: 6, lately: 6, self: false }]);
    const tablet = generateKeyPair();
    devices.set(tablet.pub, target.pub);
    expect(counts(0, `a:${tablet.pub}`)).toEqual(counts(0, s));                                          // a device stands for its account
  });

  it('below five only that there are some, and the older ones are not "lately"', async () => {
    const target = person(), all = people(6), s = `a:${target.pub}`;
    for (const p of all.slice(0, 4)) await post(0, say(p, s));
    await tick(D + 1);
    expect(counts(0, s)).toEqual([{ label: 'scam', people: SOME, lately: SOME, self: false }]);
    for (const p of all.slice(4)) await post(0, say(p, s, 'scam', D + 9), D + 9);
    for (const p of all.slice(0, 4)) expect(await post(0, say(p, s, 'scam', D + 9), D + 9)).toBe('ok');    // said again is not new
    await tick(D + 10);
    expect(counts(0, s)).toEqual([{ label: 'scam', people: 6, lately: SOME, self: false }]);
  });

  it('a label taken back stays so, however it is sent again or by whom; of one time, the one taken back', async () => {
    const target = person(), [a] = people(1) as [KeyPair], s = `a:${target.pub}`, on = say(a, s), off = say(a, s, 'scam', D, false);
    await post(0, on);
    down.add(2); await tick(D); down.clear();
    expect(await post(2, off)).toBe('ok');                                                               // it never had the first
    for (const i of [0, 1, 2]) await post(i, on);
    await tick(D + 1); await tick(D + 1, [0, 1, 2]);
    for (const i of [0, 1, 2]) { expect(counts(i, s)).toEqual([]); expect(held(i)).toEqual([off]); }
    expect(await post(0, on)).toBe('this account has said something newer about it');
  });

  it('what the publisher says of itself stands apart, and is not one of the people', async () => {
    const owner = person(), [a, b] = people(2) as [KeyPair, KeyPair], f = `f:${CID}`;
    published.set(CID, { by: [owner.pub], open: true });
    await post(0, say(owner, f, 'pornography')); await post(0, say(owner, `a:${owner.pub}`, 'pornography')); await post(0, say(a, f, 'pornography'));
    await tick(D + 1);
    expect([counts(0, f), counts(0, `a:${owner.pub}`)]).toEqual([[{ label: 'pornography', people: SOME, lately: SOME, self: true }], [{ label: 'pornography', people: 0, lately: 0, self: true }]]);
    // Anybody can announce a file of somebody else's: that gives them no word on what it is.
    published.set(CID, { by: [owner.pub, b.pub], open: true });
    await post(0, say(owner, f, 'pornography', D + 1, false), D + 1); await post(0, say(b, f, 'pornography', D + 1), D + 1);
    await tick(D + 2);
    expect(counts(0, f)).toEqual([{ label: 'pornography', people: SOME, lately: SOME, self: false }]);
  });
});

describe('what is refused', () => {
  it('a stranger, another\'s signature, another network, and a date far off', async () => {
    const target = person(), a = person(), s = `a:${target.pub}`, stranger = generateKeyPair(), l = say(a, s);
    expect(await post(0, say(stranger, s))).toBe('only an account of a person may label');
    for (const bad of [{ ...l, label: 'fake' }, { ...l, subject: `a:${a.pub}` }, { ...l, by: target.pub }, signLabel('mainnet', { subject: s, label: 'scam', on: true, at: D * DAY }, a), { ...l, label: '<b>' }]) expect(await post(0, bad)).toBe('not a signed label');
    for (const bad of [null, 5, 'x', { by: { toString: 1 } }]) expect(await post(0, bad)).toBe('only an account of a person may label');
    for (const day of [D + 2.1, D - 2.1]) expect(await post(0, say(a, s, 'scam', day))).toBe('the clock of this device is wrong');
    expect(held(0)).toEqual([]);
  });

  it('a date far off also when another relay tells it, and a day further back than the label can be', async () => {
    const target = person(), a = person(), b = person(), s = `a:${target.pub}`, far = say(a, s, 'scam', D + 30), good = say(b, s);
    twist = (_j, x) => ({ ...x, epoch: 'x', next: 2, more: false, of: [[far, D], [good, -5]] });
    await tick(D, [0]);
    expect(held(0)).toEqual([good]);
    expect((get(0, `/label-sync?network=${N}&after=0`, true).body as { of: unknown[][] }).of[0]![1]).toBe(D - LABEL_DAYS);
  });

  it('an account nobody knows, and a file that is not known to be public: its address is not kept, and the answer leaves it out', async () => {
    const a = person(), nobody = generateKeyPair();
    published.set(SECRET, { by: [a.pub], open: false });
    expect(await post(0, say(a, `a:${nobody.pub}`))).toBe('no such account is known here');
    for (const c of [SECRET, CID]) expect(await post(0, say(a, `f:${c}`))).toBe('no public file with this address is known here');
    expect(missing).toEqual([`a:${nobody.pub}`, `f:${SECRET}`, `f:${CID}`]);
    await tick(D);
    expect(ask(0, `f:${SECRET}`, `a:${nobody.pub}`, `a:${a.pub}`).of).toEqual([[`a:${a.pub}`, []]]);
    expect(JSON.stringify(held(0))).not.toContain(SECRET);
  });

  it('more than a person\'s share: new ones of a day, and all together', async () => {
    const a = person(), b = person(), targets = people(MAX_LIVE + MAX_NEW_A_DAY);
    let day = D;
    for (const [k, x] of targets.slice(0, MAX_LIVE).entries()) { day = D + Math.floor(k / MAX_NEW_A_DAY); expect(await post(0, say(a, `a:${x.pub}`, 'spam', day), day)).toBe('ok'); }
    expect(await post(0, say(a, `a:${targets[MAX_LIVE]!.pub}`, 'spam', day), day)).toContain('new labels a day');
    expect(await post(0, say(a, `a:${targets[0]!.pub}`, 'spam', day, false), day)).toBe('ok');              // taking back always goes
    expect(await post(0, say(a, `a:${targets[0]!.pub}`, 'spam', day + 0.1), day)).toContain('new labels a day');   // on and off is no way around
    expect(await post(0, say(b, `a:${targets[0]!.pub}`, 'spam', day), day)).toBe('ok');                     // it costs nobody else
    await post(0, say(a, `a:${targets[MAX_LIVE + 1]!.pub}`, 'spam', day + 1), day + 1);
    expect(await post(0, say(a, `a:${targets[MAX_LIVE]!.pub}`, 'spam', day + 1), day + 1)).toContain('take one back first');
  });

  it('who gives each relay other labels has in the end the newest hundred at all of them, the same', async () => {
    const a = person(), targets = people(300);
    const given = targets.map((x, k) => say(a, `a:${x.pub}`, 'spam', D + k / 1000));
    twist = (j, x) => ({ ...x, epoch: `e${j}`, next: 1, more: false, of: given.filter((_, k) => k % 2 === (j === 2 ? 0 : 1)).map(l => [l, D]) });
    await tick(D + 1, [0]); await tick(D + 1, [1]);
    for (const i of [0, 1]) expect(held(i).map(l => l.at).sort()).toEqual(given.slice(200).map(l => l.at).sort());
  });
});

describe('what ends', () => {
  it('a label after 180 days, unless it was said again', async () => {
    const target = person(), [a, b] = people(2) as [KeyPair, KeyPair], s = `a:${target.pub}`;
    await post(0, say(a, s)); await post(0, say(b, s, 'fake'));
    expect(await post(0, say(b, s, 'fake', D + 100), D + 100)).toBe('ok');
    await tick(D + LABEL_DAYS - 1);
    expect(counts(0, s)!.map(c => c.label)).toEqual(['scam', 'fake']);
    await tick(D + LABEL_DAYS);
    expect(counts(0, s)!.map(c => c.label)).toEqual(['fake']);
    expect(held(0)).toHaveLength(1);
    await tick(D + 100 + LABEL_DAYS);
    for (const i of [0, 1, 2]) expect(held(i)).toEqual([]);
  });
  it('labels of a device that was taken off', async () => {
    const target = person(), b = person(), phone = generateKeyPair();
    devices.set(phone.pub, b.pub);
    await post(0, say(phone, `a:${target.pub}`));
    await tick(D + 1);
    expect(held(1)).toHaveLength(1);
    devices.delete(phone.pub);
    await tick(D + 2); await tick(D + 2);
    for (const i of [0, 1, 2]) expect(held(i)).toEqual([]);
  });
  it('not by its publisher: a file withdrawn over the count and announced again has its labels still', async () => {
    const owner = person(), all = people(6), s = `f:${CID}`, file = { by: [owner.pub], open: true };
    published.set(CID, file);
    for (const p of all) await post(0, say(p, s));
    await tick(D + 1);
    published.delete(CID); await tick(D + 2);
    expect(counts(0, s)).toBeUndefined();
    published.set(CID, file); await tick(D + 3);
    for (const i of [0, 1, 2]) expect(counts(i, s)).toEqual([{ label: 'scam', people: 6, lately: 6, self: false }]);
  });
  it('by who gave it, also when the device it was about is gone', async () => {
    const target = person(), a = person(), phone = generateKeyPair();
    devices.set(phone.pub, target.pub);
    expect(await post(0, say(a, `a:${phone.pub}`))).toBe('ok');
    devices.delete(phone.pub);
    expect(await post(0, say(person(), `a:${phone.pub}`, 'scam', D, false))).toMatch(/no such account/);
    expect(await post(0, say(a, `a:${phone.pub}`, 'scam', D + 0.1, false), D + 0.1)).toBe('ok');
    await tick(D + 1, [0]);
    expect(counts(0, `a:${target.pub}`)).toEqual([]);
  });
  it('everything with a wipe of the network, and nothing with a restart', async () => {
    const target = person(), all = people(5), s = `a:${target.pub}`, { m } = relays[0]!;
    for (const p of all) await post(0, say(p, s));
    await tick(D + 1, [0]);
    const before = [held(0), counts(0, s)];
    await post(0, say(all[0]!, s, 'fake', D + 1), D + 1);
    await m.saveLabels(); m.clearLabels(); await m.loadLabels();
    expect([held(0).slice(0, 5), counts(0, s)]).toEqual(before);                                          // the day's numbers too, or a restart would show what is new
    m.clearLabels('mainnet'); expect(held(0)).toHaveLength(6);
    m.clearLabels('testnet'); expect(held(0)).toEqual([]);
  });
});

describe('between relays', () => {
  it('one that sends a label that is none stops no count', async () => {
    const target = person(), a = person(), s = `a:${target.pub}`, warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await post(0, say(a, s));
    for (const [k, bad] of [{ subject: s, by: a.pub, label: { toString: 1 } }, { subject: s, by: a.pub, get label(): never { throw new Error('unreadable'); } }].entries()) {
      twist = () => ({ epoch: 'e', next: 1, more: false, of: [[bad, D]] });
      await tick(D + 1 + k, [0]);
      expect(counts(0, s)).toEqual([{ label: 'scam', people: SOME, lately: SOME, self: false }]);
      expect(ask(0, s).day).toBe(D + 1 + k);
    }
    warn.mockRestore();
  });
  it('one that counts later in the day than the others does not show who came in between', async () => {
    const target = person(), s = `a:${target.pub}`;
    for (const p of people(5)) await post(0, say(p, s));
    await tick(D + 1);
    await post(0, say(person(), s, 'scam', D + 2), D + 2);
    await tick(D + 2);
    expect(counts(0, s)![0]!.people).toBe(5);
    await tick(D + 3);
    expect(counts(0, s)![0]!.people).toBe(6);
  });
  it('only relays are told who said what; a later question brings only what is new', async () => {
    const target = person(), [a, b] = people(2) as [KeyPair, KeyPair], s = `a:${target.pub}`;
    expect(get(0, `/label-sync?network=${N}`).status).toBe(403);
    await tick(D); await post(0, say(a, s));
    await tick(D + 0.1, [1]); await post(0, say(b, s, 'fake'));
    asked = [];
    await tick(D + 0.2, [1]);
    expect(held(1)).toHaveLength(2);
    expect(asked[0]).toContain('after=1');
  });
  it('one that forges, answers nonsense or started anew does no harm', async () => {
    const target = person(), [a, b] = people(2) as [KeyPair, KeyPair], s = `a:${target.pub}`, forged = { ...say(a, s), by: b.pub };
    await post(1, say(b, s));
    for (const bad of [{ of: [[forged, D]], epoch: 'x', next: 1, more: true }, null, { of: 5 }, { of: [null, [null], 7], epoch: 'x', next: 9 }]) { twist = (j, x) => (j === 2 ? bad : x); await tick(D, [0]); }
    expect(held(0)).toEqual([say(b, s)].map(l => ({ ...l, sig: held(1)[0]!.sig })));
    twist = (_j, x) => x;
    relays[1]!.m.clearLabels(); await post(1, say(a, s, 'fake'));                                          // its numbers begin again at 1
    await tick(D + 0.1, [0]);
    expect(held(0)).toHaveLength(2);
  });
  it('what was refused because its file had not come yet is taken the next day', async () => {
    const owner = person(), a = person();
    published.set(CID, { by: [owner.pub], open: true }); await post(1, say(a, `f:${CID}`));
    published.delete(CID); await tick(D, [0]);
    expect(held(0)).toEqual([]);
    published.set(CID, { by: [owner.pub], open: true });
    await tick(D + 1, [0]);
    expect(held(0)).toHaveLength(1);
  });
});

describe('answers', () => {
  it('are signed for the asker\'s own time, name nobody, and are of a day', async () => {
    const target = person(), all = people(5), s = `a:${target.pub}`;
    expect(get(0, `/labels?network=${N}&ts=7&of=${s}`).status).toBe(503);                                  // not "nobody"
    for (const p of all) await post(0, say(p, s));
    await tick(D + 1);
    const r = get(0, `/labels?network=${N}&ts=7&of=${s}`);
    expect(r.headers['x-referee']).toBe(keys[0]!.pub);
    expect([7, 8].map(ts => verify(r.headers['x-referee-sig']!, labelsPayload(N, ts, r.text), keys[0]!.pub))).toEqual([true, false]);
    expect((r.body as LabelsAnswer).day).toBe(D + 1);
    for (const p of all) expect(r.text).not.toContain(p.pub);
  });
  it('are bounded, and refuse what is no subject', () => {
    const s = `a:${person().pub}`;
    for (const q of ['', `&of=${s}`, `&ts=1`, `&ts=1&of=luci`, `&ts=1&of=${s}&of=x`, `&ts=1${people(51).map(p => `&of=a:${p.pub}`).join('')}`]) expect(get(0, `/labels?network=${N}${q}`).status, q.slice(0, 40)).toBe(400);
  });
  it('a person, and nobody else, is told what they said, from any of their devices', async () => {
    const target = person(), [a, b] = people(2) as [KeyPair, KeyPair], phone = generateKeyPair(), s = `a:${target.pub}`, l = say(a, s);
    devices.set(phone.pub, a.pub);
    await post(0, l); await post(0, say(b, s));
    expect([mine(0, a).body, mine(0, phone).body]).toEqual([{ of: [l] }, { of: [l] }]);
    expect([mine(0, a, b).status, mine(0, a, a, D * DAY, (D + 1) * DAY).status, mine(0, generateKeyPair()).status]).toEqual([403, 403, 403]);
  });
});

describe('what it is wired to', () => {
  it('the archive says who is a person, and which file is public: a private one is announced too, and has no list', async () => {
    const [{ labelDepsOf }, blocks, files, lists, { TestChain }] = await Promise.all([import('./label-archive.js'), import('./engine-blocks.js'), import('./files.js'), import('./holder-lists.js'), import('./test-chains.js')]);
    const now = Date.now(), c = new TestChain(), kid = generateKeyPair(), t = labelDepsOf(keys[0]!)(N);
    const announce = (cid: string, k: KeyPair, at: number, removed?: true): Promise<boolean> => { const r: FileRecord = { cid, sizeBytes: 1, timestamp: at, uploaderPub: k.pub, signature: '', ...(removed && { removed }) }; return files.archiveFileRecord({ ...r, signature: sign(payloadFor(r), k.priv) }, N, now); };
    const list = (cid: string) => { const l = { cid, owner: c.pub, timestamp: now, holders: [kid.pub], standIns: [], parts: 'ab'.repeat(32) }; return lists.acceptHolderList({ ...l, signature: sign(holderListPayload(l, N), c.kp.priv) }, N, now); };
    expect([t.personOf(c.pub), t.isPerson(c.pub)]).toEqual([undefined, false]);
    blocks.archiveEngineBlock(encodeBlock(c.blocks[0]!), N);
    blocks.archiveEngineBlock(encodeBlock(createSubOpenBlock({ network: N, parent: c.kp, child: kid, label: 'phone', timestamp: 2_000 }, new AccountAccumulator())), N);
    expect([t.personOf(c.pub), t.isPerson(c.pub)]).toEqual([c.pub, true]);
    await announce(CID, c.kp, now - 5); await announce(SECRET, c.kp, now - 5); await announce(CID, generateKeyPair(), now - 5);
    expect(list(CID)).toBe('stored');
    expect([t.isPublic(CID), t.isPublic(SECRET), t.publishersOf(CID)]).toEqual([true, false, [c.pub]]);     // a key without an account publishes for nobody
    await announce(CID, c.kp, now - 1, true);
    expect([t.isPublic(CID), t.publishersOf(CID)]).toEqual([false, []]);
  });
});
