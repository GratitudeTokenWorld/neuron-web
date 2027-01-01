import { TEST_DATA_DIR } from './test-data-dir.js';
import { join } from 'path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPair, sign, verify, type KeyPair } from '../src/engine/core/keys.js';
import { countedPayload, CountedTree, DAY_MS, resultOf, signBacking, signBallot, signPick, signProposal, signTally, signUsed, USED_DAYS, VOTE_DAYS, voteId, votesPayload, wasCounted, weekOf, type Proposal, type Tally, type VotesAnswer } from '../src/engine/core/vote.js';
import type { VoteDeps } from './votes.js';

const N = 'testnet', DAY = DAY_MS, W = weekOf(20_006), keys = [generateKeyPair(), generateKeyPair(), generateKeyPair()], trusted = new Set(keys.map(k => k.pub));
interface Person { key: KeyPair; judge: number; opened: number }
/** What an account opened with, as relay `i` has it: its key and who judged it. */
const opensAt = (i: number, p: string): string[] => twoOpens[i]!.get(p) ?? (people.has(p) ? [`${p} ${people.get(p)!.judge}`] : []);
/** Another relay's answer to relay `asker`, as it arrives; 404 is none. */
const answer = (j: number, path: string, asker: number): unknown => { const a = get(j, path, true); return twist(j, path, a.status === 200 ? a.body : undefined, asker); };
let asked: number[], twoOpens: Map<string, string[]>[], people: Map<string, Person>, devices: Map<string, string>, down: Set<number>, twist: (relay: number, path: string, body: unknown, asker: number) => unknown, said: string[][];

/** A relay is a module with its own tables, so three of them are three copies of it. */
interface Relay { m: typeof import('./votes.js'); logs: Array<{ clear(): void }>; deps: VoteDeps }
const relays: Relay[] = [];
beforeAll(async () => {
  twoOpens = [new Map(), new Map(), new Map()];
  for (const [i, me] of keys.entries()) {
    vi.resetModules();
    process.env.VOTES_FILE = join(TEST_DATA_DIR, `votes-${i}.json`);
    const m = await import('./votes.js'), limits = await import('./rate-limit.js');
    relays.push({ m, logs: [limits.ipVoteLog, limits.ipVotesLog], deps: {
      me, referees: [...trusted], people: () => people.size, personOf: d => devices.get(d), judgeOf: p => (people.has(p) ? keys[opensAt(i, p).map(o => Number(o.split(' ')[1])).sort()[0]!]!.pub : undefined), openedOn: p => people.get(p)?.opened,
      opensOf: p => opensAt(i, p), takeOpen: o => { const p = o.split(' ')[0]!; twoOpens[i]!.set(p, [...new Set([...opensAt(i, p), o])]); }, peers: 2,
      ask: async (path, k) => { const j = [0, 1, 2].filter(x => x !== i)[k]!; asked[i]!++; return down.has(j) ? undefined : answer(j, path, i); },
    } });
  }
});
beforeEach(() => { asked = [0, 0, 0]; twoOpens.forEach(m => m.clear()); people = new Map(); devices = new Map(); down = new Set(); twist = (_r, _p, b) => b; said = [[], [], []]; for (const r of relays) { r.m.clearVotes(); r.logs.forEach(l => l.clear()); } });

function get(i: number, url: string, fromRelay = false, now = W * DAY): { status: number; headers: Record<string, string>; text: string; body: never } {
  let status = 0, text = '', headers = {};
  const req = { url, headers: {}, socket: { remoteAddress: '203.0.113.5' } } as never, res = { writeHead: (s: number, h: object) => { status = s; headers = h; }, end: (b: string) => { text = b; } } as never, { m, deps } = relays[i]!;
  if (url.startsWith('/vote-sync')) m.handleVoteSync(req, res, fromRelay, () => deps); else m.handleVotes(req, res, () => deps, now);
  return { status, headers, text, body: JSON.parse(text) as never };
}
async function post(i: number, body: object, day: number): Promise<string> {
  let text = '';
  const r = relays[i]!, listeners: Record<string, (x?: unknown) => void> = {};
  r.logs.forEach(l => l.clear());
  const done = r.m.handleVote({ url: '/vote', headers: {}, socket: { remoteAddress: '203.0.113.5' }, on: (e: string, f: (x?: unknown) => void) => { listeners[e] = f; } } as never, { writeHead: () => {}, end: (b: string) => { text = b; } } as never, () => r.deps, (day + 0.5) * DAY);
  listeners.data!(Buffer.from(JSON.stringify({ network: N, ...body })));
  listeners.end!();
  await done;
  return (JSON.parse(text) as { error?: string }).error ?? 'ok';
}
const person = (judge: number, opened = W - 100): Person => { const p = { key: generateKeyPair(), judge, opened }; people.set(p.key.pub, p); devices.set(p.key.pub, p.key.pub); return p; };
/** Two rounds, in the order of `order`: what one begins or counts, another has from it the second time. */
/** Two rounds a day; four once the vote is over: each shows whom it counts, then counts, then takes the others' counts. */
async function tick(day: number, order = [0, 1, 2], rounds = day >= END ? 4 : 2): Promise<void> {
  for (let k = 0; k < rounds; k++) for (const i of order) if (!down.has(i)) said[i]!.push(...await relays[i]!.m.votesTick(N, relays[i]!.deps, (day + 0.01 + 0.01 * k) * DAY));
}
const state = (i: number, day: number): VotesAnswer => get(i, `/votes?network=${N}&ts=1`, false, (day + 0.5) * DAY).body;
const make = (by: Person, o: Partial<Proposal> = {}): { p: Proposal; id: string } => { const p = signProposal({ network: N, day: W - 3, kind: 'version', release: 'ab'.repeat(32), name: 'Version 2', text: 'Faster.', ...o }, by.key); return { p, id: voteId(p) }; };
const back = (id: string, who: Person[], i: number, day: number, at = day) => Promise.all(who.map(w => post(i, { backing: signBacking(N, id, at, w.key) }, day)));
const ballot = (id: string, w: Person, yes: boolean, day: number, i: number) => post(i, { ballot: signBallot(N, { vote: id, yes, at: day * DAY }, w.key) }, day);
/** A vote that is open from W on, backed by three. */
async function opened(n = 9, o: Partial<Proposal> = {}): Promise<{ all: Person[]; id: string; p: Proposal }> {
  const all = Array.from({ length: n }, (_, k) => person(k % 3)), { p, id } = make(all[0]!, o);
  expect(await post(0, { proposal: p }, W - 3)).toBe('ok');
  expect(await back(id, all.slice(0, 3), 0, W - 3)).toEqual(['ok', 'ok', 'ok']);
  await tick(W - 1);
  await tick(W);
  expect([0, 1, 2].map(i => state(i, W).open.map(v => voteId(v.proposal)))).toEqual([[id], [id], [id]]);
  return { all, id, p };
}
const END = W + VOTE_DAYS;
const verdict = (i: number, id: string, kind: Proposal['kind'] = 'version') => { const e = state(i, END).ended.find(x => voteId(x.proposal) === id); return e && resultOf(kind, id, e.tallies, trusted); };

describe('a vote over three relays', () => {
  it('each person once, whichever relay they reached, and all relays say the same', async () => {
    const { all, id } = await opened();
    for (const [k, w] of all.entries()) expect(await ballot(id, w, k < 6, W + 1, (k + 1) % 3)).toBe('ok');     // never at their own judge
    expect(await ballot(id, all[0]!, false, W + 2, 2)).toBe('ok');                                               // changed their mind, elsewhere
    for (let d = W + 1; d <= END; d++) await tick(d);
    for (const i of [0, 1, 2]) expect(verdict(i, id)).toEqual({ group: 9, yes: 5, no: 4, passed: true });
    expect(said.map(s => s.length)).toEqual([2, 2, 2]);   // begun, passed: no difference between them
    expect(said[0]!.at(-1)).toContain('passed: 5 yes, 4 no, of 9 who count');
    const how = (i: number, asks = all[0]!, ts = END * DAY) => get(i, `/votes?network=${N}&ts=${ts}&vote=${id}&person=${all[0]!.key.pub}&sig=${sign(countedPayload(N, id, all[0]!.key.pub, ts), asks.key.priv)}`, false, END * DAY);
    const { tally, shown } = how(0).body as { tally: Tally; shown: never };
    expect([shown, wasCounted(tally, all[0]!.key.pub, shown)]).toMatchObject([{ answer: false }, true]);
    expect([how(0, all[1]!).status, how(0, all[0]!, (END - 1) * DAY).status, get(0, `/votes?network=${N}&ts=1&vote=${id}&person=${all[0]!.key.pub}`).status]).toEqual([403, 403, 403]);   // told to nobody else
    expect(how(1).status).toBe(404);                 // the first judged them, not the second
  });

  it('who was there on ten days and did not vote is a No; on nine, nobody; a device counts for its person', async () => {
    const { all, id } = await opened(), phone = generateKeyPair();
    for (const w of all.slice(0, 4)) await ballot(id, w, true, W, 0);
    devices.set(phone.pub, all[4]!.key.pub);
    for (let d = W; d < W + USED_DAYS; d++) {
      expect(await post(1, { used: signUsed(N, d, d % 2 ? phone : all[4]!.key) }, d)).toBe('ok');
      await post(1, { used: signUsed(N, d, phone) }, d);                                                         // twice a day is once
      await post(2, { used: signUsed(N, d, all[5]!.key) }, d);
      if (d > W) await post(0, { used: signUsed(N, d, all[6]!.key) }, d);
      await tick(d);
    }
    for (let d = W + USED_DAYS; d <= END; d++) await tick(d);
    for (const i of [0, 1, 2]) expect(verdict(i, id)).toEqual({ group: 6, yes: 4, no: 0, passed: true });
    expect(said.flat().filter(s => s.includes('by what this relay holds'))).toEqual([]);
  });

  it('a relay that is away for two days misses nothing; while its count is missing there is none, and after two weeks the vote has no result', async () => {
    const { all, id } = await opened();
    down.add(0);
    for (const w of all) await ballot(id, w, true, W + 1, 1);
    await tick(W + 1); await tick(W + 2);
    down.clear();
    for (let d = W + 3; d < END; d++) await tick(d);
    down.add(2);
    for (const d of [END, END + 3, END + 4]) await tick(d);
    expect([verdict(0, id), said[0]!.length]).toEqual([undefined, 1]);
    await tick(END + 14);
    expect(said[0]!.at(-1)).toContain('no result: 0 of 3');
    expect(await back(id, [all[0]!], 0, END + 14)).toEqual(['no such proposal is waiting']);
    expect(state(1, END + 14).ended[0]!.tallies).toEqual([]);              // its last day was missing, and with it perhaps somebody's only answer
    const again = make(all[5]!, { day: END + 14, release: 'cd'.repeat(32) });
    await post(0, { proposal: again.p }, END + 14);
    expect(await back(again.id, [all[0]!], 0, END + 14)).toEqual(['ok']);                                       // nobody waits for it
  });

  it('a relay that counts otherwise than its people signed is found out by the others', async () => {
    const { all, id } = await opened();
    for (const w of all) await ballot(id, w, false, W, 0);
    const lie = signTally(N, id, new CountedTree(all.filter(w => w.judge === 2).map(w => ({ person: w.key.pub, answer: true }))), keys[2]!);
    twist = (j, path, b) => (j === 2 && !path.includes('part=') ? { ...(b as object), tallies: [lie] } : b);
    for (let d = W + 1; d < END; d++) await tick(d);
    await tick(END);
    expect(said[0]!.join()).toContain('counted 3 yes, 0 no of 3; by what this relay holds it is 0, 3 of 3');
    expect([0, 1].map(i => state(i, END).ended[0]!.differs)).toEqual([[keys[2]!.pub], [keys[2]!.pub]]);
  });
});

describe('attacks that worked on the first version', () => {
  it('a relay that holds its pick back for weeks begins no vote with a day left', async () => {
    const all = Array.from({ length: 9 }, (_, k) => person(k % 3)), { p, id } = make(all[0]!);
    await post(0, { proposal: p }, W - 3);
    await back(id, all.slice(0, 3), 0, W - 3);
    await tick(W - 1);
    twist = (j, path, b) => (j === 0 && !path.includes('part=') ? { ...(b as object), picks: [], open: [] } : b);   // the first lies; the third is away
    down.add(2);
    await tick(W);
    down.clear();
    for (let d = W + 1; d < W + 6; d++) await tick(d);
    twist = (_j, _p, b) => b;
    for (let d = W + 6; d < W + 7; d++) { await tick(d); expect([1, 2].map(i => state(i, d).open.length)).toEqual([0, 0]); }
    await tick(W + 7);
    for (const i of [1, 2]) expect(state(i, W + 7).open.map(v => [voteId(v.proposal), v.from])).toEqual([[id, W + 7]]);
  });

  it('four who back another proposal at each relay with one time cannot keep votes from beginning', async () => {
    const all = Array.from({ length: 12 }, (_, k) => person(k % 3)), good = make(all[0]!), bad = [4, 5, 6].map((k, i) => make(all[k]!, { release: `${i}0`.repeat(32) }));
    for (const x of [good, ...bad]) await post(0, { proposal: x.p }, W - 3);
    await tick(W - 2);
    await back(good.id, all.slice(0, 3), 0, W - 2);
    for (const i of [0, 1, 2]) await back(bad[i]!.id, all.slice(4, 8), i, W - 2);
    await tick(W - 1);
    expect(new Set([0, 1, 2].map(i => JSON.stringify(state(i, W - 1).waiting.map(w => [voteId(w.proposal), w.backers]).sort()))).size).toBe(1);                   // all relays keep the same
    for (const i of [0, 1, 2]) await back(bad[i]!.id, all.slice(4, 8), i, W, W + 1 + i);                        // and again just after midnight
    await tick(W);
    const open = [0, 1, 2].map(i => state(i, W).open.map(v => voteId(v.proposal)));
    expect([open[0]!.length, new Set(open.flat()).size, open[1], open[2]]).toEqual([1, 1, open[0], open[0]]);
  });

  it('a proposal near its end begins also at a relay that was away; one posted with an old date is refused', async () => {
    const all = Array.from({ length: 9 }, (_, k) => person(k % 3)), { p, id } = make(all[0]!, { day: W - 60 });
    expect(await post(0, { proposal: p }, W - 1)).toBe('made on another day');
    await post(0, { proposal: p }, W - 60); await post(1, { proposal: p }, W - 60);
    await back(id, all.slice(0, 3), 0, W - 1);
    down.add(2);
    await tick(W);
    down.clear();
    await tick(W + 2);
    expect([0, 1, 2].map(i => state(i, W + 2).open.length)).toEqual([1, 1, 1]);
  });

  it('a relay that was away for ten days still counts who was there, by the word of both others and not of one', async () => {
    const { all, id } = await opened();
    await ballot(id, all[0]!, true, W, 0);
    await tick(W + 1);
    down.add(2);
    for (let d = W + 1; d < W + 12; d++) { await post(0, { used: signUsed(N, d, all[2]!.key) }, d); await tick(d); }
    down.clear();
    twist = (j, path, b) => (j === 0 && path.includes('part=seen') ? { of: [...(b as { of: string[] }).of, all[5]!.key.pub] } : b);   // one relay makes somebody up
    for (let d = W + 12; d <= END; d++) await tick(d);
    for (const i of [0, 1, 2]) expect(verdict(i, id)).toEqual({ group: 2, yes: 1, no: 0, passed: false });
    expect(said.flat().filter(s => s.includes('by what this relay holds'))).toEqual([]);
  });

  it('an account with two first blocks is one person, also where only one of them is known', async () => {
    const { all, id } = await opened(), two = all[2]!, [a, b] = [`${two.key.pub} 2`, `${two.key.pub} 1`];
    twoOpens[1]!.set(two.key.pub, [b]); twoOpens[2]!.set(two.key.pub, [a]); twoOpens[0]!.set(two.key.pub, [a]);   // nobody knows both
    await ballot(id, two, true, W, 0);
    for (let d = W + 1; d <= END; d++) await tick(d);
    for (const i of [0, 1, 2]) expect(verdict(i, id)).toMatchObject({ group: 1, yes: 1 });
  });

  it('a pick of one lying relay begins nothing that too few people back', async () => {
    const all = Array.from({ length: 9 }, (_, k) => person(k % 3)), q = make(all[0]!);
    let x = make(all[4]!), k = 0;
    while (x.id > q.id) x = make(all[4]!, { release: (k++).toString(16).padStart(64, '0') });                    // a lower number than the other's
    await post(0, { proposal: q.p }, W - 3); await post(0, { proposal: x.p }, W - 3);
    await tick(W - 1);
    await back(q.id, all.slice(0, 3), 2, W - 1);
    const pick = signPick(N, W, x.id, keys[0]!);
    twist = (j, path, b) => (j === 0 && !path.includes('part=') ? { ...(b as object), picks: [pick] } : j === 2 && path.includes('part=backing') ? { of: [] } : b);
    await tick(W, [1, 2]);
    expect([1, 2].map(i => state(i, W).open)).toEqual([[], []]);
  });

  it('a relay that calls one proposal after another open fills nobody', async () => {
    const maker = person(0), many = Array.from({ length: 40 }, (_, k) => make(maker, { release: k.toString(16).padStart(64, '0') }));
    twist = (j, path, b) => (j !== 0 ? b : path.includes('part=proposals') ? { of: many.map(m => m.p) } : path.includes('part=') ? b : { ...(b as object), open: many.map(m => [m.id, W]) });
    await tick(W + 1);
    expect(state(1, W + 1).waiting.length).toBe(1);
  });

  it('one that sends false signatures or never comes to an end is not listened to, and the others are', async () => {
    const all = Array.from({ length: 9 }, (_, k) => person(k % 3)), good = make(all[0]!), bad = { ...make(all[1]!).p, sig: '00'.repeat(64) };
    await post(2, { proposal: good.p }, W - 3);
    let n = 0;
    twist = (j, path, b) => (j === 0 && path.includes('part=') ? { of: [], more: (++n).toString(16).padStart(8, '0') } : b);
    await tick(W - 2, [1], 1);
    expect([state(1, W - 2).waiting.length, asked[1]! < 80]).toEqual([1, true]);
    relays[1]!.m.clearVotes(); asked = [0, 0, 0];
    twist = (j, path, b) => (j === 0 && path.includes('part=') ? { of: Array(4_000).fill(bad), more: (++n).toString(16).padStart(8, '0') } : b);
    await tick(W - 2, [1], 1);
    expect([state(1, W - 2).waiting.length, asked[1]! < 8]).toEqual([1, true]);
  });

  it('a vote that a relay hears of late has its first ballots there too', async () => {
    const first = await opened(), all = first.all, p2 = make(all[5]!, { day: W + 4, release: 'cd'.repeat(32) }), deaf = (j: number, path: string, b: unknown, asker: number): unknown => (asker === 1 && path.includes('part=proposals') ? undefined : b);
    twist = deaf;
    await post(0, { proposal: p2.p }, W + 4);
    await back(p2.id, all.slice(4, 8), 0, W + 4);
    await tick(W + 6); await tick(W + 7);
    expect([0, 1, 2].map(i => state(i, W + 7).open.length)).toEqual([2, 1, 2]);
    for (const i of [0, 2]) expect(await ballot(p2.id, all[1]!, true, W + 7, i)).toBe('ok');                    // the second judges this one
    await tick(W + 8);
    twist = (_j, _p, b) => b;
    for (let d = W + 9; d <= END + 7; d++) await tick(d);
    const e = state(1, END + 7).ended.find(x => voteId(x.proposal) === p2.id)!;
    expect(resultOf('version', p2.id, e.tallies, trusted)).toMatchObject({ group: 1, yes: 1 });
  });

  it('a person with many devices is one entry', async () => {
    const { all } = await opened(), more = Array.from({ length: 3 }, () => generateKeyPair());
    for (const m of more) devices.set(m.pub, all[0]!.key.pub);
    for (const k of [all[0]!.key, ...more]) expect(await post(0, { used: signUsed(N, W, k) }, W)).toBe('ok');
    expect((get(0, `/vote-sync?network=${N}&day=${W}&part=used`, true).body as { of: unknown[] }).of).toHaveLength(1);
  });

  it('who backs a proposal that a relay has named for the week cannot leave it', async () => {
    const all = Array.from({ length: 9 }, (_, k) => person(k % 3)), a = make(all[0]!, { day: W - 1 }), b = make(all[5]!, { day: W - 1, release: 'cd'.repeat(32) });
    for (const x of [a, b]) await post(0, { proposal: x.p }, W - 1);
    await back(a.id, all.slice(0, 3), 0, W - 1);
    down.add(1); down.add(2);
    await tick(W);
    expect([state(0, W).open.length, await back(b.id, [all[0]!], 0, W, W + 9)]).toEqual([0, ['what this account backed is being voted on']]);
  });

  it('more than one answer holds comes in pages, and the newest proposals are seen', async () => {
    const all = Array.from({ length: 450 }, (_, k) => person(k % 3)), ids = all.map((w, k) => make(w, { release: k.toString(16).padStart(64, '0'), day: W - 3 + (k === 449 ? 1 : 0) }));
    for (const x of ids) expect(await post(0, { proposal: x.p }, W - 3)).toBe('ok');
    await tick(W - 2);
    const at = (i: number, after = ''): { of: unknown[]; more?: string } => get(i, `/vote-sync?network=${N}&part=proposals&after=${after}`, true).body;
    const first = at(2), second = at(2, first.more), third = at(2, second.more);
    expect([first.of.length, second.of.length, third.of.length, third.more]).toEqual([200, 200, 50, undefined]);
    expect(voteId(state(2, W - 2).waiting[0]!.proposal)).toBe(ids[449]!.id);
  });
});

describe('what may be voted on', () => {
  it('needs three people; then the one with most, and no second one that week', async () => {
    const all = Array.from({ length: 9 }, (_, k) => person(k % 3)), [a, b, c] = [make(all[0]!), make(all[1]!, { release: 'cd'.repeat(32) }), make(all[2]!, { release: 'ef'.repeat(32) })];
    for (const x of [a, b, c]) await post(0, { proposal: x.p }, W - 3);
    await back(a.id, all.slice(0, 3), 1, W - 3);   // that relay has not heard of it yet
    await tick(W - 2);
    expect(state(1, W - 2).waiting.map(w => w.backers)).toEqual([0, 0, 0]);
    await back(a.id, all.slice(0, 3), 1, W - 2); await back(b.id, all.slice(3, 7), 2, W - 2); await back(c.id, all.slice(7), 0, W - 2);
    for (let d = W - 1; d < W + 7; d++) { await tick(d); expect(state(2, d).open.map(v => v.proposal.release)).toEqual(d < W ? [] : [b.p.release]); }
    await tick(W + 7);
    expect(state(2, W + 7).open.map(v => [v.proposal.release, v.from])).toEqual([[b.p.release, W], [a.p.release, W + 7]]);
  });

  it('neither who backs at one relay at midnight, nor who makes another proposal then, can stop or split it', async () => {
    const all = Array.from({ length: 9 }, (_, k) => person(k % 3)), a = make(all[0]!), b = make(all[5]!, { release: 'cd'.repeat(32) });
    for (const x of [a, b]) await post(0, { proposal: x.p }, W - 3);
    await tick(W - 2);
    await back(a.id, all.slice(0, 3), 0, W - 2); await back(b.id, all.slice(3, 5), 0, W - 2);
    await tick(W - 1);
    await relays[0]!.m.votesTick(N, relays[0]!.deps, (W + 0.01) * DAY);       // the first has picked `a`
    await back(b.id, all.slice(5, 8), 2, W);                                  // five for `b`, at the third only
    down.add(2);                                                              // and the second cannot hear of it
    await relays[1]!.m.votesTick(N, relays[1]!.deps, (W + 0.01) * DAY);
    await post(1, { proposal: make(all[0]!, { day: W, release: 'ef'.repeat(32) }).p }, W);   // its maker now wants another
    down.clear();
    await tick(W, [2, 0, 1]);
    expect([0, 1, 2].map(i => state(i, W).open.map(v => voteId(v.proposal)))).toEqual([[a.id], [a.id], [a.id]]);
  });

  it('who backed one that failed waits, and then twice as long; while it is open they can back no other', async () => {
    const { all, id } = await opened(), other = make(all[5]!, { day: W, release: 'cd'.repeat(32) });
    for (const w of all.slice(3)) await ballot(id, w, false, W, 0);
    await post(0, { proposal: other.p }, W);
    expect(await back(other.id, [all[0]!, all[4]!], 0, W)).toEqual(['what this account backed is being voted on', 'ok']);
    for (let d = W + 1; d <= END; d++) await tick(d);
    expect(verdict(0, id)?.passed).toBe(false);
    expect(await back(other.id, [all[0]!], 0, END)).toEqual(['a proposal this account backed has failed: it may back another in 60 days']);
    expect(await back(other.id, [all[3]!], 0, END)).toEqual(['ok']);
  });

  it('on who judges faces, accounts younger than the question have no vote', async () => {
    const { all, id } = await opened(9, { kind: 'attesters' }), fresh = person(0, W - 3);
    for (const w of [...all.slice(0, 6), fresh]) expect(await ballot(id, w, w !== fresh, W, 0)).toBe('ok');
    for (let d = W + 1; d <= END; d++) await tick(d);
    expect(verdict(1, id, 'attesters')).toEqual({ group: 6, yes: 6, no: 0, passed: true });
  });
});

describe('what is refused', () => {
  it('strangers, other days, closed votes, clocks far ahead', async () => {
    const { all, id, p } = await opened(), stranger: Person = { key: generateKeyPair(), judge: 0, opened: 0 };
    expect(await ballot(id, stranger, true, W, 0)).toContain('only an account');
    expect(await back(id, [stranger], 0, W)).toEqual(['only an account of a person may back a proposal']);
    expect(await post(0, { proposal: make(stranger).p }, W)).toContain('only an account');
    expect(await post(0, { used: signUsed(N, W, stranger.key) }, W)).toBe('no account of a person');
    expect(await post(0, { used: signUsed(N, W - 1, all[0]!.key) }, W)).toBe('another day');
    expect(await post(0, { ballot: signBallot(N, { vote: id, yes: true, at: (W + 3) * DAY }, all[0]!.key) }, W)).toContain('clock');
    expect(await ballot(id, all[0]!, true, END, 0)).toBe('that vote is not open');
    expect(await post(0, { ballot: { ...signBallot(N, { vote: id, yes: true, at: 1 }, all[0]!.key), yes: false } }, W)).toBe('not a signed ballot');
    expect(await post(0, { proposal: make(all[4]!, { day: W + 9 }).p }, W)).toBe('made on another day');
    expect([await post(0, { proposal: p }, W), state(0, W).waiting.length]).toEqual(['ok', 0]);                  // the same again is no second one
    expect(await post(0, {}, W)).toBe('ok');
  });

  it('days and ballots are shown to the other relays only, and an app is answered under the relay\'s name', async () => {
    await opened();
    expect([get(0, `/vote-sync?network=${N}`).status, get(0, `/vote-sync?network=${N}`, true).status, get(0, '/votes?network=testnet&ts=x').status]).toEqual([403, 200, 400]);
    const { text, headers } = get(0, `/votes?network=${N}&ts=77`);
    expect([headers['x-referee'], verify(headers['x-referee-sig']!, votesPayload(N, 77, text), keys[0]!.pub), verify(headers['x-referee-sig']!, votesPayload(N, 78, text), keys[0]!.pub)]).toEqual([keys[0]!.pub, true, false]);
    for (let i = 0; i < 70; i++) get(0, `/votes?network=${N}&ts=1`);
    expect(get(0, `/votes?network=${N}&ts=1`).status).toBe(429);
  });
});

describe('what stays', () => {
  it('everything over a restart; a wipe takes all', async () => {
    const { all, id } = await opened(), [r] = relays as [Relay];
    await ballot(id, all[0]!, true, W, 0);
    await post(0, { used: signUsed(N, W, all[1]!.key) }, W);
    await r.m.saveVotes();
    const before = [get(0, `/vote-sync?network=${N}`, true).text, get(0, `/vote-sync?network=${N}&day=${W}&part=used`, true).text, JSON.stringify(state(0, W))], file = await (await import('fs/promises')).readFile(join(TEST_DATA_DIR, 'votes-0.json'), 'utf8');
    r.m.clearVotes();
    expect(state(0, W)).toMatchObject({ waiting: [], open: [], ended: [] });
    await (await import('fs/promises')).writeFile(join(TEST_DATA_DIR, 'votes-0.json'), file);
    await r.m.loadVotes();
    expect([get(0, `/vote-sync?network=${N}`, true).text, get(0, `/vote-sync?network=${N}&day=${W}&part=used`, true).text, JSON.stringify(state(0, W))]).toEqual(before);
    expect(before[1]).toContain(all[1]!.key.pub);
  });

  it('after a vote, neither the ballots nor the days', async () => {
    const { all, id } = await opened();
    await ballot(id, all[0]!, true, W, 0);
    await post(0, { used: signUsed(N, W, all[1]!.key) }, W);
    for (let d = W + 1; d <= END + 1; d++) await tick(d);
    await relays[0]!.m.saveVotes();
    const [[, s]] = JSON.parse(await (await import('fs/promises')).readFile(join(TEST_DATA_DIR, 'votes-0.json'), 'utf8')) as [[string, Record<string, unknown[]>]];
    expect([s.votes, s.used, s.stamps, s.pulled, s.backing, s.proposals, s.ended!.length]).toEqual([[], [], [], [], [], [], 1]);
    await tick(END + 500);
    expect(state(0, END + 500).ended).toEqual([]);
  });
});
