import './test-data-dir.js';
import { promises as fs } from 'fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { encodeBlock } from '../src/engine/core/block.js';
import { bytesToHex, hexToBytes } from '../src/engine/core/hash.js';
import { headValid, inLog, signHead } from '../src/engine/core/open-log.js';
import { LogTree } from '../src/engine/core/accumulator.js';
import { generateKeyPair } from '../src/engine/core/keys.js';
import { TEST_ATTESTERS, testIdentityPolicy } from '../src/engine/core/test-identity.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { OPEN_LOG_FILE } from './config.js';
import { archiveEngineBlock, clearEngineBlocks, judgedBy } from './engine-blocks.js';
import { clearOpenLog, handleOpenLog, loadOpenLog, noteJudgedOpen, openLogTick, setLogKey, type OpenLogDeps } from './open-log.js';
import { ipOpenLogLog, OPEN_LOG_IP_MAX } from './rate-limit.js';
import { TestChain } from './test-chains.js';

const N = 'testnet', D = 20_000, DAY = STORAGE_EPOCH_MS, policy = testIdentityPolicy(), [judge, checker] = TEST_ATTESTERS as [typeof TEST_ATTESTERS[0], typeof TEST_ATTESTERS[0]], trusted = new Set([judge.pub, checker.pub]);
/** A few minutes after midnight: everybody's heads are asked for. */
const early = D * DAY + DAY / 200;
/** People this relay judged, in order. */
const enrol = (n: number) => Array.from({ length: n }, () => { const c = new TestChain(); noteJudgedOpen(N, c.blocks[0]!, policy); return c; });
function get(query: string, fromRelay = true): { status: number; body: { head?: never; index?: number; open?: string; proof?: string[] } } {
  let status = 0, body = '';
  handleOpenLog({ url: `/open-log?network=${N}&${query}`, headers: {}, socket: { remoteAddress: '203.0.113.5' } } as never, { writeHead: (s: number) => { status = s; }, end: (b: string) => { body = b; } } as never, fromRelay);
  return { status, body: JSON.parse(body) };
}
/** The other relay: what it judged, and how it answers. */
function other(opens: string[], twist: (answer: Record<string, unknown>, q: URLSearchParams) => unknown = a => a) {
  const t = new LogTree();
  for (const o of opens) t.append(hexToBytes(o));
  return async (path: string): Promise<unknown[]> => {
    const q = new URL(path, 'http://x').searchParams, leaf = q.get('leaf'), head = signHead(N, Number(q.get('day')), opens.length, t.root(), checker);
    return [twist(leaf === null ? { head } : { head, index: Number(leaf), open: opens[Number(leaf)], proof: t.prove(Number(leaf)).map(bytesToHex) }, q)];
  };
}
const deps = (o: Partial<OpenLogDeps> = {}): OpenLogDeps => ({ referees: [...trusted], archived: () => 5, judgedBy: () => checker.pub, ask: async () => [], ...o });
beforeEach(() => { clearOpenLog(); clearEngineBlocks(); ipOpenLogLog.clear(); setLogKey(judge); });

describe('the log of the people this relay judged', () => {
  it('has each of them once, and nobody another relay judged', async () => {
    const [a] = enrol(3);
    noteJudgedOpen(N, a!.blocks[0]!, policy);
    noteJudgedOpen(N, a!.append('send', { recipient: a!.pub, amount: 1n }), policy);
    setLogKey(checker);
    noteJudgedOpen(N, new TestChain().blocks[0]!, policy);
    setLogKey(judge);
    await openLogTick(N, deps(), D * DAY);
    expect(get(`day=${D}`).body.head).toMatchObject({ attester: judge.pub, period: D, size: 3 });
  });

  it('is filled by the archive, which also knows who judged an open', async () => {
    const c = new TestChain(D * DAY);
    archiveEngineBlock(encodeBlock(c.blocks[0]!), N, D * DAY);
    await openLogTick(N, deps(), D * DAY);
    expect(get(`day=${D}&pub=${c.pub}`).body).toMatchObject({ index: 0, open: c.blocks[0]!.hash });
    expect([judgedBy(N, c.blocks[0]!.hash), judgedBy(N, '00'.repeat(32))]).toEqual([judge.pub, undefined]);
  });

  it('shows a person that they are counted, under the head of the day; who came later is not in it', async () => {
    const people = enrol(5);
    await openLogTick(N, deps(), D * DAY);
    const late = enrol(2);
    const { head, index, open, proof } = get(`day=${D}&pub=${people[3]!.pub}`).body;
    expect([headValid(head!, N, trusted), index, inLog(head!, hexToBytes(open!), 3, proof!.map(p => hexToBytes(p)))]).toEqual([true, 3, true]);
    expect([get(`day=${D}&pub=${late[0]!.pub}`), get(`day=${D}&leaf=5`), get(`day=${D}&leaf=-1`), get(`day=${D}&leaf=x`), get(`day=${D - 1}`), get(`day=${D}&by=${checker.pub}`)].map(r => r.status)).toEqual([404, 404, 404, 404, 404, 404]);
    await openLogTick(N, deps(), (D + 1) * DAY);
    expect(get(`day=${D + 1}&pub=${late[0]!.pub}`).status).toBe(200);
    expect(get(`day=${D}`).body.head).toEqual(head);                  // the day before is as it was
  });

  it('keeps its order and its days over a restart; a wipe takes all, and 60 days later a day is gone', async () => {
    enrol(4);
    await openLogTick(N, deps(), D * DAY);
    const { head } = get(`day=${D}`).body, file = await fs.readFile(OPEN_LOG_FILE, 'utf8');
    clearOpenLog();
    expect(get(`day=${D}`).status).toBe(404);
    await fs.writeFile(OPEN_LOG_FILE, file);
    await loadOpenLog();
    expect(get(`day=${D}`).body.head).toMatchObject({ size: 4, root: (head as unknown as { root: string }).root });
    await openLogTick(N, deps(), (D + 59) * DAY);
    expect(get(`day=${D}`).status).toBe(200);
    await openLogTick(N, deps(), (D + 60) * DAY);
    expect(get(`day=${D}`).status).toBe(404);
  });

  it('strangers may ask, but not for ever; the other relays may', async () => {
    enrol(1);
    await openLogTick(N, deps(), D * DAY);
    for (let i = 0; i < OPEN_LOG_IP_MAX; i++) expect(get(`day=${D}`, false).status).toBe(200);
    expect([get(`day=${D}`, false).status, get(`day=${D}`).status]).toEqual([429, 200]);
  });
});

describe('all logs added up', () => {
  const opens = ['aa', 'bb'].map(x => x.repeat(32));
  it('are said once a day, beside the relay\'s own archive, with entries of the others looked up', async () => {
    enrol(3);
    expect(await openLogTick(N, deps({ ask: other(opens) }), D * DAY)).toBeUndefined();        // the others may not have begun the day
    const said = await openLogTick(N, deps({ ask: other(opens), judgedBy: o => (o === opens[0] ? checker.pub : undefined), random: (() => { let i = 0; return () => (i++ % 2) / 2; })() }), early);
    expect(said).toBe(`[Humans] ${N} ${D}: 5 attested people by all relays' signed logs, 5 in this relay's archive when the day began; of the others' entries 1 looked up and right, 1 not in this archive, 0 wrong or not shown`);
    expect(await openLogTick(N, deps({ ask: other(opens) }), early + 60_000)).toBeUndefined();
  });

  it('are no number while one is missing, forged or of another day; and after an hour that is said', async () => {
    enrol(3);
    const bad: Array<OpenLogDeps['ask']> = [async () => [], async () => [null, 'x', { head: null }], other(opens, a => ({ head: { ...(a.head as object), size: 900 } })), other(opens, a => ({ head: { ...(a.head as object), period: D - 1 } }))];
    for (const ask of bad) expect(await openLogTick(N, deps({ ask }), early)).toBeUndefined();
    expect(await openLogTick(N, deps({ ask: bad[0]! }), D * DAY + DAY / 24)).toBe(`[Humans] ${N} ${D}: 1 of 2 relays have shown how many people they judged, so there is no count today`);
  });

  it('show a log with entries that are somebody else\'s, or not under its head', async () => {
    enrol(3);
    const said = async (o: Partial<OpenLogDeps>, day: number) => (await openLogTick(N, deps(o), (day - D) * DAY + early))?.split('; ').at(-1);
    expect(await said({ ask: other(opens), judgedBy: () => judge.pub }, D)).toContain('2 wrong');
    expect(await said({ ask: other(opens, (a, q) => (q.has('leaf') ? { ...a, open: 'cc'.repeat(32) } : a)) }, D + 1)).toContain('2 wrong');
    expect(await said({ ask: other(opens, (a, q) => (q.has('leaf') ? { proof: 7 } : a)) }, D + 2)).toContain('2 wrong');
  });
});
