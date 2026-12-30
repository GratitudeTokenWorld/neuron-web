/**
 * One page of this origin holds the node and the keys at a time (core/tab-lock.ts): the app, or a signing window. The windows of apps
 * talk to that page over a BroadcastChannel, which no other origin can hear. A window that finds nobody becomes that page itself, and when
 * that page goes, a window that still waits takes over: what was asked is then sent again, and an id that was begun is not done twice.
 */
import type { Decision, Question, Signer, Ui } from './signer';
import type { Outgoing } from './protocol';

export interface Channel { postMessage(m: unknown): void; onmessage: ((e: MessageEvent) => void) | null; close(): void }
export const SIGNER_CHANNEL = 'neuron-signer';

type ToHost =
  | { to: 'host'; win: string; k: 'ping' } | { to: 'host'; win: string; k: 'bye' }
  | { to: 'host'; win: string; k: 'request'; origin: string; raw: unknown }
  | { to: 'host'; win: string; k: 'answer'; n: number; answer: unknown };
type ToWindow =
  | { to: 'window'; win: string; k: 'pong'; accounts: number } | { to: 'window'; win: string; k: 'say'; message: Outgoing }
  | { to: 'window'; win: string; k: 'question'; n: number; ask: Question } | { to: 'window'; win: string; k: 'pin'; n: number; username: string; wrong?: string }
  | { to: 'window'; win: '*'; k: 'gone' } | { to: 'window'; win: '*'; k: 'here' };

/** On the page with the node. Returns what ends it. */
export function hostSigner(signer: Signer, accounts: () => number, channel: Channel): () => void {
  const waiting = new Map<string, Map<number, (a: unknown) => void>>(), windows = new Map<string, Ui & { gone: boolean }>();
  let n = 0;
  const post = (m: ToWindow) => channel.postMessage(m);
  const uiOf = (win: string) => {
    const ask = <T,>(m: { k: 'question'; ask: Question } | { k: 'pin'; username: string; wrong?: string }): Promise<T> => new Promise(ok => {
      const mine = waiting.get(win) ?? new Map<number, (a: unknown) => void>();
      waiting.set(win, mine.set(++n, a => ok(a as T)));
      post({ to: 'window', win, n, ...m });
    });
    const ui = windows.get(win) ?? { gone: false, closed() { return this.gone; }, ask: (q: Question) => ask<Decision>({ k: 'question', ask: q }), pin: (username: string, wrong?: string) => ask<string | null>({ k: 'pin', username, wrong }) };
    windows.set(win, ui);
    return ui;
  };
  channel.onmessage = ({ data }: MessageEvent) => {
    const m = data as ToHost;
    if (m?.to !== 'host') return;
    if (m.k === 'ping') post({ to: 'window', win: m.win, k: 'pong', accounts: accounts() });
    else if (m.k === 'request') void signer.handle(m.origin, m.raw, uiOf(m.win), message => post({ to: 'window', win: m.win, k: 'say', message }));
    else if (m.k === 'answer') { const f = waiting.get(m.win)?.get(m.n); waiting.get(m.win)?.delete(m.n); f?.(m.answer); }
    else {
      // Its window closed: every open question of it is a no, and so is what had not begun.
      const ui = windows.get(m.win);
      if (ui) ui.gone = true;
      for (const f of waiting.get(m.win)?.values() ?? []) f(null);
      waiting.delete(m.win); windows.delete(m.win);
    }
  };
  post({ to: 'window', win: '*', k: 'here' });
  return () => { post({ to: 'window', win: '*', k: 'gone' }); channel.close(); };
}

/** In the window of an app. */
export class SignerLink {
  readonly win = crypto.randomUUID();
  private pong: ((accounts: number) => void) | undefined;

  constructor(private readonly channel: Channel, private readonly ui: Ui, private readonly on: { say(m: Outgoing): void; gone(): void; here(): void }) {
    channel.onmessage = ({ data }: MessageEvent) => {
      const m = data as ToWindow;
      if (m?.to !== 'window' || (m.win !== '*' && m.win !== this.win)) return;
      switch (m.k) {
        case 'pong': this.pong?.(m.accounts); break;
        case 'say': this.on.say(m.message); break;
        case 'question': void this.ui.ask(m.ask).then(answer => this.post({ k: 'answer', n: m.n, answer })); break;
        case 'pin': void this.ui.pin(m.username, m.wrong).then(answer => this.post({ k: 'answer', n: m.n, answer })); break;
        case 'gone': this.on.gone(); break;
        case 'here': this.on.here(); break;
      }
    };
  }

  /** How many accounts the page with the node has; null: nobody answered in time. */
  find(waitMs: number): Promise<number | null> {
    return new Promise(ok => {
      const t = setTimeout(() => { this.pong = undefined; ok(null); }, waitMs);
      this.pong = accounts => { clearTimeout(t); this.pong = undefined; ok(accounts); };
      this.post({ k: 'ping' });
    });
  }
  request(origin: string, raw: unknown): void { this.post({ k: 'request', origin, raw }); }
  bye(): void { this.post({ k: 'bye' }); }

  private post(m: { k: 'ping' } | { k: 'bye' } | { k: 'request'; origin: string; raw: unknown } | { k: 'answer'; n: number; answer: unknown }): void {
    this.channel.postMessage({ to: 'host', win: this.win, ...m } satisfies ToHost);
  }
}
