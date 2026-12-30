/**
 * What each app may do, and what it did (docs/UI-ACTIONS-AND-API.md C8). Kept where the keys are, so no app can change it. Everything is
 * written down BEFORE it is done: after a crash a payment counts against the limit and its id is taken, rather than the reverse.
 */
import type { KV } from '../app/device-seal';
import type { Intent, IntentType, Reply, Scope } from './protocol';

export interface Limits {
  /** Milli-UNIT without a question: in one payment, and in 24 hours, storage fees included. */
  perPayment: number;
  perDay: number;
  /** Bytes published in 24 hours without a question. */
  bytesPerDay: number;
  /** Public ones too, in the person's name: only if they said so at a public file. */
  publicFiles: boolean;
}
export const ASK_ALWAYS: Limits = { perPayment: 0, perDay: 0, bytesPerDay: 0, publicFiles: false };
export interface Cost { milli: number; bytes: number; public?: boolean }

type Answer = { result: unknown } | { error: Extract<Reply, { error: unknown }>['error'] };
interface Seen { id: string; digest: string; /** Absent: it was begun and nobody knows how it ended. */ answer?: Answer }

export interface Grant {
  origin: string;
  network: string;
  /** The one account this app sees. */
  pub: string;
  /** The app's own word. */
  appName: string;
  scopes: Scope[];
  limits: Limits;
  grantedAt: number;
  lastUsed: number;
  /** What it spent and published, with a question or without, summed for each ten minutes; `at`: their end. */
  used: { at: number; milli: number; bytes: number }[];
  /** Files it published itself: it may handle these. */
  files: string[];
  seen: Seen[];
}

const KEY = 'neuronchain_app_grants', DAY_MS = 24 * 60 * 60_000, SUM_MS = 10 * 60_000;
/** An app that sends one request twice does so soon. */
const SEEN_MAX = 64;
const FILES_MAX = 500;

/** Whatever the limits: these destroy, give away or open something that no later "no" brings back. */
const ALWAYS_ASK: ReadonlySet<IntentType> = new Set<IntentType>([
  'payment.recall', 'nft.mint', 'nft.transfer', 'nft.burn', 'storage.serve', 'storage.stop', 'device.approve', 'device.revoke', 'relay.announce',
]);

/** May it be done without asking the person? `milli`: what it costs or pays. */
export function mayDoAlone(g: Grant, i: Intent, cost: Cost, now: number): boolean {
  if (ALWAYS_ASK.has(i.type)) return false;
  switch (i.type) {
    case 'account.get': case 'login': case 'file.list': case 'nft.claim': return true;
    case 'file.read': case 'file.remove': return g.files.includes(i.cid);
    case 'file.replace': if (!g.files.includes(i.cid)) return false; break;
    case 'send': case 'file.publish': break;
    default: return false;
  }
  // A clock set back leaves entries of the future: they count, or setting it back would clear the limit.
  const today = g.used.filter(u => u.at > now - DAY_MS), sum = (f: 'milli' | 'bytes') => today.reduce((n, u) => n + u[f], 0);
  if (cost.milli > 0 && (cost.milli > g.limits.perPayment || sum('milli') + cost.milli > g.limits.perDay)) return false;
  if (cost.public && !g.limits.publicFiles) return false;
  return i.type === 'send' || (g.limits.bytesPerDay > 0 && sum('bytes') + cost.bytes <= g.limits.bytesPerDay);
}

export class Grants {
  constructor(private readonly store: KV, private readonly network: string, private readonly now: () => number = Date.now) {}

  /** Read each time: another window may have changed it. */
  private all(): Grant[] {
    try { const list = JSON.parse(this.store.getItem(KEY) ?? '[]') as Grant[]; return Array.isArray(list) ? list : []; } catch { return []; }   // unreadable: every app asks again
  }
  private write(list: Grant[]): void { this.store.setItem(KEY, JSON.stringify(list)); }

  list(): Grant[] { return this.all().filter(g => g.network === this.network).sort((a, b) => b.lastUsed - a.lastUsed); }
  get(origin: string): Grant | undefined { return this.list().find(g => g.origin === origin); }

  /** A new one for this app; what it did is kept as long as it is for the same account. */
  allow(o: Pick<Grant, 'origin' | 'pub' | 'appName' | 'scopes'>): Grant {
    const old = this.get(o.origin), now = this.now();
    const g: Grant = old?.pub === o.pub ? { ...old, ...o, scopes: [...new Set([...old.scopes, ...o.scopes])].sort(), lastUsed: now }
      : { ...o, network: this.network, limits: ASK_ALWAYS, grantedAt: now, lastUsed: now, used: [], files: [], seen: [] };
    this.put(g);
    return g;
  }

  setLimits(origin: string, limits: Partial<Limits>): void { this.change(origin, g => { g.limits = { ...g.limits, ...limits }; }); }
  remove(origin: string): void { this.write(this.all().filter(g => g.origin !== origin || g.network !== this.network)); }

  seen(origin: string, id: string): Seen | undefined { return this.get(origin)?.seen.find(s => s.id === id); }

  /** From here on it may have been done. */
  begin(origin: string, id: string, digest: string, { milli, bytes }: Cost): void {
    this.change(origin, g => {
      const now = this.now(), at = (Math.floor(now / SUM_MS) + 1) * SUM_MS;
      g.lastUsed = now;
      g.seen = [...g.seen, { id, digest }].slice(-SEEN_MAX);
      g.used = g.used.filter(u => u.at > now - DAY_MS);
      const sum = g.used.find(u => u.at === at);
      if (sum) { sum.milli += milli; sum.bytes += bytes; } else if (milli || bytes) g.used.push({ at, milli, bytes });
    });
  }
  /** `refund`: it is certain that nothing was done. */
  end(origin: string, id: string, answer: Answer, o: { refund?: Cost; published?: string; removed?: string } = {}): void {
    this.change(origin, g => {
      const s = g.seen.find(x => x.id === id);
      if (s) s.answer = answer;
      const { refund } = o, sum = refund && g.used.filter(u => u.milli >= refund.milli && u.bytes >= refund.bytes).at(-1);
      if (refund && sum) { sum.milli -= refund.milli; sum.bytes -= refund.bytes; }
      if (o.removed) g.files = g.files.filter(c => c !== o.removed);
      if (o.published) g.files = [...g.files.filter(c => c !== o.published), o.published].slice(-FILES_MAX);
    });
  }

  private change(origin: string, f: (g: Grant) => void): void { const g = this.get(origin); if (g) { f(g); this.put(g); } }
  private put(g: Grant): void { this.write([...this.all().filter(x => x.origin !== g.origin || x.network !== g.network), g]); }
}
