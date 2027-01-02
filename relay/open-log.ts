/**
 * The log of the accounts this relay judged, signed once a day (engine/core/open-log.ts; D29): the relays' logs added up are the number of attested people, and no relay has to
 * hold everybody's chain for it. Today each still does, so once a day the sum is compared with its own archive, and a few entries of every other log are looked up in it. Nothing
 * rests on the count yet; the vote of D30 will.
 *
 * One entry for each person this relay enrolled, for good: it is the relay's share of the work, and a wipe is what empties it. The order is the order of arrival here and is
 * never changed: a log written anew in another order would sign a second root for a size it has signed already.
 */
import type { IncomingMessage, ServerResponse } from 'http';
import { dayOf } from '../src/engine/content/checker-draw.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import type { QuorumPolicy } from '../src/engine/core/attestation.js';
import type { Block } from '../src/engine/core/block.js';
import { bytesToHex, hexToBytes, type Hex } from '../src/engine/core/hash.js';
import { countFromHeads, headValid, inLog, judgeOf, signHead, type LogHead } from '../src/engine/core/open-log.js';
import { LogTree } from '../src/engine/core/accumulator.js';
import { OPEN_LOG_FILE } from './config.js';
import { networkParam } from './http-util.js';
import { forgetNetwork } from './network-keys.js';
import { durableSaver, readStored } from './persist.js';
import { checkAndRecordIp, getClientIp, ipOpenLogLog, OPEN_LOG_IP_MAX, PRESENCE_IP_WINDOW_MS } from './rate-limit.js';

/** Days whose head is still shown: a vote is open for 30. */
const HEAD_DAYS = 60;
/** Entries of each other relay's log looked up in a day. 20 catch one invented in ten with 88 %, and in a month one in a hundred with 99 %. */
const LOOKED_UP = 20;
/** The others have had a new day by then; and after so long a count that is not whole is given up for the day. */
const ASK_AFTER_MS = STORAGE_EPOCH_MS / 288, GIVE_UP_MS = STORAGE_EPOCH_MS / 24;

interface Day { size: number; /** Attested accounts in this relay's archive then. */ archived: number; done?: true }
interface Net { opens: Hex[]; at: Map<Hex, number>; tree: LogTree; days: Map<number, Day> }
const nets = new Map<string, Net>(), busy = new Set<string>();
const netOf = (network: string): Net => { let n = nets.get(network); if (!n) nets.set(network, n = { opens: [], at: new Map(), tree: new LogTree(), days: new Map() }); return n; };
const saver = durableSaver(OPEN_LOG_FILE, () => JSON.stringify([...nets].map(([k, n]) => [k, [...n.at.keys()].map((a, i) => [a, n.opens[i]]), [...n.days]])));
/** Days begun in memory and not on disk: shown to nobody. */
const unsaved = new WeakSet<Day>();
let me: { pub: Hex; priv: Hex } | undefined;
/** Before the archive is loaded, which fills a log that is not there yet. */
export function setLogKey(key: { pub: Hex; priv: Hex }): void { me = key; }

function append(n: Net, account: Hex, open: Hex): void { n.at.set(account, n.opens.length); n.opens.push(open); n.tree.append(hexToBytes(open)); }

/** An admitted, archived block. An account is one entry, whatever it signs later. */
export function noteJudgedOpen(network: string, block: Block, policy: QuorumPolicy): void {
  if (!me || block.type !== 'open' || !block.attestations?.some(a => a.attesterPub === me!.pub)) return;   // before any signature is checked
  if (netOf(network).at.has(block.accountId) || judgeOf(block, policy) !== me.pub) return;
  append(netOf(network), block.accountId, block.hash);
  saver.mark();
}

export interface OpenLogDeps {
  referees: readonly Hex[];
  /** Attested accounts in this relay's archive. */
  archived: () => number;
  /** Who judged the open with this hash, if the archive has it. */
  judgedBy: (open: Hex) => Hex | undefined;
  /** Every other relay's answer to this path. */
  ask: (path: string) => Promise<unknown[]>;
  random?: () => number;
}

/** Every minute: note how long the log is when a day begins, and once a day add up everybody's. Returns what the log says. */
export async function openLogTick(network: string, t: OpenLogDeps, now = Date.now()): Promise<string | undefined> {
  const day = dayOf(now), n = netOf(network);
  if (!me || !t.referees.includes(me.pub) || busy.has(network)) return undefined;
  busy.add(network);
  try {
    if (!n.days.has(day)) {
      const begun: Day = { size: n.opens.length, archived: t.archived() };
      n.days.set(day, begun);
      unsaved.add(begun);
      for (const d of n.days.keys()) if (d <= day - HEAD_DAYS) n.days.delete(d);
      saver.mark();
    }
    await saver.save();
    const d = n.days.get(day), since = now - day * STORAGE_EPOCH_MS;
    if (d) unsaved.delete(d);
    if (!d || d.done || since < ASK_AFTER_MS) return undefined;
    const said = await compare(network, n, day, d, t, since >= GIVE_UP_MS);
    if (said === undefined || nets.get(network) !== n) return undefined;
    d.done = true;
    saver.mark();
    await saver.save();
    return `[Humans] ${network} ${day}: ${said}`;
  } finally { busy.delete(network); }
}

async function compare(network: string, n: Net, day: number, d: Day, t: OpenLogDeps, late: boolean): Promise<string | undefined> {
  const trusted = new Set(t.referees), heads = new Map<Hex, LogHead>([[me!.pub, headOn(network, n, day)!]]);
  for (const raw of await t.ask(`/open-log?network=${network}&day=${day}`)) {
    const h = (raw as { head?: LogHead } | null)?.head;
    if (h && h.period === day && !heads.has(h.attester) && headValid(h, network, trusted)) heads.set(h.attester, h);
  }
  const sum = countFromHeads([...heads.values()], network, trusted, day);
  if (sum === undefined) return late ? `${heads.size} of ${trusted.size} relays have shown how many people they judged, so there is no count today` : undefined;
  let good = 0, unknown = 0, wrong = 0;
  for (const h of heads.values()) if (h.attester !== me!.pub) for (let i = 0; i < Math.min(LOOKED_UP, h.size); i++) {
    const index = Math.floor((t.random ?? Math.random)() * h.size);
    const answers = await t.ask(`/open-log?network=${network}&day=${day}&by=${h.attester}&leaf=${index}`);
    const open = answers.map(a => shownBy(h, index, a)).find(x => x !== undefined), judge = open && t.judgedBy(open);
    if (!open || (judge && judge !== h.attester)) wrong++; else if (judge) good++; else unknown++;
  }
  return `${sum} attested ${sum === 1 ? 'person' : 'people'} by all relays' signed logs, ${d.archived} in this relay's archive when the day began`
    + `${sum === d.archived ? '' : ' (an account opened around midnight, or not here yet, makes a difference)'}; of the others' entries ${good} looked up and right, ${unknown} not in this archive, ${wrong} wrong or not shown`;
}
/** The open that this answer proves to be entry `index` of the log under `h`. */
function shownBy(h: LogHead, index: number, raw: unknown): Hex | undefined {
  const a = raw as { open?: unknown; proof?: unknown } | null;
  if (!a || typeof a.open !== 'string' || !/^[0-9a-f]{64}$/.test(a.open) || !Array.isArray(a.proof) || a.proof.length > 64 || !a.proof.every(p => typeof p === 'string' && /^[0-9a-f]{64}$/.test(p))) return undefined;
  return inLog(h, hexToBytes(a.open), index, a.proof.map(p => hexToBytes(p as string))) ? a.open : undefined;
}

const headOn = (network: string, n: Net, day: number): LogHead | undefined => { const d = n.days.get(day); return d && me && signHead(network, day, d.size, n.tree.root(d.size), me); };

/**
 * GET /open-log?network=&day=[&leaf=|&pub=][&by=]: this relay's signed head of that day, and with `leaf` or `pub` one entry with its path: for an auditor, and for a person to
 * show that they are counted. An open is public already (`GET /resolve`). `by`: answer only if that is you.
 * `fromRelay`: another relay asks (attendance.ts → isPeerRelay), whose looking up is not counted against its address.
 */
export function handleOpenLog(req: IncomingMessage, res: ServerResponse, fromRelay: boolean): void {
  const send = (status: number, body: unknown): void => { res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(body)); };
  if (!fromRelay && !checkAndRecordIp(ipOpenLogLog, getClientIp(req), OPEN_LOG_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) { send(429, { error: `Rate limit: max ${OPEN_LOG_IP_MAX} per IP per minute` }); return; }
  const q = new URL(req.url!, 'http://localhost').searchParams, network = networkParam(q), n = nets.get(network), day = Number(q.get('day')), by = q.get('by'), d = n?.days.get(day);
  // A day not on disk yet is not shown: after a crash its size could be another.
  if (!n || !d || !me || (by !== null && by !== me.pub) || unsaved.has(d)) { send(404, { error: 'no log of that day here' }); return; }
  const head = headOn(network, n, day)!, leaf = q.get('leaf'), pub = q.get('pub');
  if (leaf === null && pub === null) { send(200, { head }); return; }
  const index = pub === null ? Number(leaf) : n.at.get(pub) ?? -1;
  if (!Number.isSafeInteger(index) || index < 0 || index >= d.size) { send(404, { error: 'no such entry in the log of that day' }); return; }
  send(200, { head, index, open: n.opens[index], proof: n.tree.prove(index, d.size).map(bytesToHex) });
}

export async function loadOpenLog(): Promise<void> {
  for (const [k, entries, days] of (await readStored(OPEN_LOG_FILE) as Array<[string, Array<[Hex, Hex]>, Array<[number, Day]>]> | null) ?? []) {
    const n = netOf(k);
    for (const [account, open] of entries) if (!n.at.has(account)) append(n, account, open);
    n.days = new Map(days);
  }
}
export const saveOpenLog = (): Promise<void> => saver.save();
/** Wipe, and tests. */
export function clearOpenLog(network?: string): void { forgetNetwork(network, nets); saver.mark(); }
