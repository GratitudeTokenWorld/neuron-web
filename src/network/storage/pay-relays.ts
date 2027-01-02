/**
 * The referees of the daily pay (engine/content/day-pay.ts), reached over the relays this device knows. A day pays by what ALL of them have, so what counts
 * is each referee's own signed answer, never how many addresses answered: anybody may run a relay, and one that keeps silent or lies would else stop all pay.
 */

import { hashHex, utf8ToBytes } from '../../engine/core/hash';
import { myPayAnswerPayload, myPayPayload, parseMyPay, type LinesPost, type MyPay, type ShelfPost } from '../../engine/content/day-pay';
import { LOCK_AHEAD_DAYS } from '../../engine/content/gives';
import { FREE_TIER_BYTES } from '../../engine/content/storage-price';
import { kv } from '../kv';
import { dayOf } from '../../engine/content/checker-draw';
import { verify } from '../../engine/core/keys';

/** Account → `free [from less]`, as the relays last said. Kept: a start before they answer would else take back what is locked for more than is free. */
const FREE_KEY = 'neuronchain_free:';
const AS_SAID = /^(\d+)(?: (\d+) (\d+))?$/;

/** One relay, by its address. Each resolves with what it said, or undefined. */
export interface OwnCheckTransport {
  relays(pub: string): Promise<readonly string[]>;
  /** The referee that answers there. */
  keyAt(relay: string): string | undefined;
  ask(relay: string, q: { holder: string; ts: number; sig: string; free?: true }): Promise<unknown>;
  answer(relay: string, a: { holder: string; hash: string; sig: string; free?: true }): Promise<unknown>;
  prove(relay: string, holder: string, token: string, proof: Uint8Array): Promise<unknown>;
}

export interface PayRelaysDeps {
  /** Those the app was built with first: a referee's answer proves who gave it, not who passed it on. */
  bases: () => readonly string[];
  network: () => string;
  referees: () => ReadonlySet<string>;
  sign: (payload: string, pub: string) => string;
  fetch?: typeof fetch;
}

export class PayRelays implements OwnCheckTransport {
  /** Referee → the address it last answered at. */
  private readonly at = new Map<string, string>();
  /** Referee → since when it has kept lines, as it last said. */
  private readonly kept = new Map<string, number | undefined>();
  /** Account → of how many bytes it may have copies listed, while the relays take no more: the least any of them last said. */
  private readonly may = new Map<string, number>();
  constructor(private readonly deps: PayRelaysDeps) {}

  /** Undefined: no more than its lock says, as far as is known. */
  mayKeep(pub: string): number | undefined { return this.may.get(pub); }

  /** Account → what {@link FREE_KEY} holds. */
  private readonly said = new Map<string, string>();
  /** What is free for an account of its person, and from when on less. All referees must have said so; before they have said anything, all of it. */
  freeOf(pub: string): { bytes: number; less?: { from: number; free: number } } {
    let s = this.said.get(pub);
    if (s === undefined) { try { s = kv().get(FREE_KEY + this.deps.network() + ':' + pub) ?? ''; } catch { s = ''; } this.said.set(pub, s); }
    const m = AS_SAID.exec(s);
    return m ? { bytes: Number(m[1]), ...(m[2] === undefined ? {} : { less: { from: Number(m[2]), free: Number(m[3]) } }) } : { bytes: FREE_TIER_BYTES };
  }
  /** The same, as far as it must be paid for by now. */
  freeSoon(pub: string, now = Date.now()): number { const { bytes, less } = this.freeOf(pub); return less && dayOf(now) >= less.from - LOCK_AHEAD_DAYS ? Math.min(bytes, less.free) : bytes; }
  /** The most any of them says: a relay that says less could make people pay for what is free, and its refusal of a line it can have anyway. */
  private noteFree(pub: string, said: readonly MyPay[]): void {
    const free = said.flatMap(a => a.free ?? []), less = said.flatMap(a => a.less ?? []);
    if (free.length < said.length) return;
    const is = `${Math.max(...free)}${less.length < said.length ? '' : ` ${Math.max(...less.map(l => l.from))} ${Math.max(...less.map(l => l.free))}`}`;
    if (this.said.get(pub) === is) return;
    this.said.set(pub, is);
    try { kv().set(FREE_KEY + this.deps.network() + ':' + pub, is); } catch { /* no storage: known for this run */ }
  }

  private free?: { pub: string; day: number; is: boolean };
  /** Is today the day of this holder's free files? Asked once; undefined: a relay did not answer, or does not know it yet. */
  async freeDay(pub: string): Promise<boolean | undefined> {
    const known = () => (this.free?.pub === pub && this.free.day === dayOf(Date.now()) ? this.free.is : undefined);
    return known() ?? (await this.mine(pub), known());
  }

  /** Since when all of them have; undefined: one has not said. */
  linesSince(): number | undefined {
    const all = [...this.deps.referees()].map(r => this.kept.get(r));
    return all.length > 0 && all.every((s): s is number => s !== undefined) ? Math.max(...all) : undefined;
  }

  private fetch(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    return (this.deps.fetch ?? ((...a) => fetch(...a)))(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  }

  /** The addresses of the referees, found by a question `pub` signs; none while one of them has not shown itself. */
  async relays(pub: string): Promise<readonly string[]> {
    const known = () => [...this.deps.referees()].map(r => this.at.get(r));
    if (known().some(b => b === undefined)) await this.mine(pub);
    const all = known();
    return all.every((b): b is string => b !== undefined) ? [...new Set(all)] : [];
  }

  keyAt(relay: string): string | undefined { return [...this.at].find(([, b]) => b === relay)?.[0]; }

  /** What each referee has of this account; without `held`, the lines it was given are left out. Undefined: one of them did not answer. */
  async mine(pub: string, held = true): Promise<MyPay[] | undefined> {
    const { deps } = this, network = deps.network(), referees = deps.referees(), ts = Date.now(), sig = deps.sign(myPayPayload(network, pub, ts), pub);
    const q = new URLSearchParams({ network, pub, ts: String(ts), sig, ...(held ? {} : { held: '0' }) }), got = new Map<string, { answer: MyPay; i: number }>();
    await Promise.all(deps.bases().map(async (base, i) => {
      try {
        const r = await this.fetch(`${base}/my-pay?${q}`, {}, 8_000);
        if (!r.ok) return;
        const text = await r.text(), by = r.headers.get('x-referee') ?? '', under = r.headers.get('x-referee-sig') ?? '';
        if (!referees.has(by) || !verify(under, myPayAnswerPayload(sig, hashHex(utf8ToBytes(text))), by)) return;
        const answer = parseMyPay(JSON.parse(text));
        if (!answer || (got.get(by)?.i ?? Infinity) < i) return;
        got.set(by, { answer, i });
        this.at.set(by, base);
        this.kept.set(by, answer.since);
      } catch { /* not there now */ }
    }));
    if (referees.size === 0 || ![...referees].every(r => got.has(r))) return undefined;
    const said = [...got.values()].map(g => g.answer), may = said.flatMap(a => a.may ?? []);
    this.noteFree(pub, said);
    if (may.length > 0) this.may.set(pub, Math.min(...may)); else this.may.delete(pub);   // only accounts whose keys are here
    if (held && said.every(a => a.freeDay !== undefined)) this.free = { pub, day: dayOf(ts), is: said.every(a => a.freeDay) };
    return said;
  }

  /** What it said, also to refuse. Undefined: nothing, or that it cannot say now. */
  private async tell(base: string, path: string, body: unknown, timeoutMs = 8_000): Promise<Record<string, unknown> | undefined> {
    try {
      const r = await this.fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': this.deps.network() }, body: JSON.stringify(body) }, timeoutMs);
      if (r.status === 429 || r.status >= 500 || r.status === 404) return undefined;
      const said = await r.json() as unknown;
      return said && typeof said === 'object' ? said as Record<string, unknown> : undefined;
    } catch {
      for (const [r, b] of this.at) if (b === base) this.at.delete(r);   // looked for anew the next time
      return undefined;
    }
  }
  private readonly result = (said: Record<string, unknown> | undefined): string | undefined => (typeof said?.result === 'string' ? said.result.slice(0, 40) : undefined);

  async lines(post: LinesPost): Promise<Array<string | undefined>> { return Promise.all((await this.relays(post.owner)).map(b => this.tell(b, '/lines', post).then(this.result))); }
  async shelf(post: ShelfPost): Promise<Array<[string, string | undefined]>> {
    return Promise.all((await this.relays(post.shelf.holder)).map(async (b): Promise<[string, string | undefined]> => [b, this.result(await this.tell(b, '/shelf', post, 20_000))]));
  }

  ask(relay: string, q: { holder: string; ts: number; sig: string; free?: true }): Promise<unknown> { return this.tell(relay, '/own-check', q); }
  answer(relay: string, a: { holder: string; hash: string; sig: string; free?: true }): Promise<unknown> { return this.tell(relay, '/own-answer', a); }
  async prove(relay: string, holder: string, token: string, proof: Uint8Array): Promise<unknown> {
    try {
      const r = await this.fetch(`${relay}/own-proof?${new URLSearchParams({ holder, token })}`, { method: 'POST', headers: { 'x-network': this.deps.network() }, body: proof as Uint8Array<ArrayBuffer> }, 50_000);
      return await r.json() as unknown;
    } catch { return undefined; }
  }
}
