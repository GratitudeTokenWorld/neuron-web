/**
 * `neuron-web/connect`: how an app asks a person's signer. The app never has a key; the person sees each request in the signer's own window.
 *
 *   const signer = new NeuronConnect({ appName: 'My shop' });
 *   button.onclick = async () => {
 *     const me = await signer.connect(['account.read', 'payments.send']);
 *     const { hash } = await signer.request({ type: 'send', to: 'maria', amountMilli: '1500' });
 *   };
 *
 * Call it from a click: browsers open a window only then. Keep that window open while the app needs it. To read the network, for anything
 * that needs no key, use `neuron-web/api` beside it.
 */
import { NeuronError } from '../app/errors';
import { type Connected, type Intent, type IntentType, type LoginProof, type Outgoing, PROTOCOL, type Scope } from './protocol';

export { NeuronError, ERRORS, type ErrorCode } from '../app/errors';
export { SCOPES, verifyLogin, type Connected, type Intent, type LoginProof, type Scope } from './protocol';
/** The one amount an app shows and sends: 1 UNIT = 1,000 milli-UNIT. */
export { parseUNIT } from '../core/amount';

declare const __SIGNER_URLS__: string[] | undefined;
/** Signers the network's own relays serve. ⚠ A person has their account at ONE of them: let them choose, and keep the choice. */
export const SIGNERS: readonly string[] = typeof __SIGNER_URLS__ !== 'undefined' ? __SIGNER_URLS__ : [];

type FileInfo = { cid: string; size: number; visibility: 'private' | 'public'; sentTo: number; warning?: string };
/** What each request gives back. */
export interface Results {
  'account.get': { pub: string; username: string; balance?: number; pending?: number; frozen: boolean };
  login: LoginProof;
  send: { hash: string };
  'payment.recall': { hash: string };
  'nft.mint': { tokenId: string };
  'nft.transfer': { hash: string };
  'nft.burn': { hash: string };
  'nft.claim': { hash: string };
  'file.publish': FileInfo;
  'file.replace': FileInfo;
  'file.remove': Record<string, never>;
  'file.read': { data: Uint8Array; mimeType: string; name?: string; visibility: 'private' | 'public' };
  'file.list': { cid: string; owner: string; size: number; mimeType?: string; visibility?: 'private' | 'public'; publishedAt: number; copies?: number; byThisApp: boolean }[];
  'storage.serve': Record<string, never>;
  'storage.stop': Record<string, never>;
  'device.approve': { answer: string; username: string };
  'device.revoke': { cutAt: number };
  'relay.announce': Record<string, never>;
}

export interface ConnectOptions {
  /** What the person is shown beside your address. */
  appName: string;
  network?: 'testnet' | 'mainnet';
  /** The address of the person's signer; the first of {@link SIGNERS} unless given. */
  signer?: string;
}

interface Pending { message: { v: 1; id: string; method: string; params: unknown }; ok(x: unknown): void; no(e: NeuronError): void; doing: boolean }

/** A window that says nothing for this long after it opened was blocked, or is another page. */
const OPEN_WITHIN_MS = 30_000;

export class NeuronConnect {
  readonly signer: string;
  private readonly origin: string;
  private win: Window | null = null;
  private listening = false;
  private readonly pending = new Map<string, Pending>();
  private watch: ReturnType<typeof setInterval> | undefined;
  private openedAt = 0;

  constructor(private readonly o: ConnectOptions) {
    const url = o.signer ?? SIGNERS[0];
    if (!url) throw new NeuronError('INVALID_INPUT', 'Which signer? Give its address');
    this.signer = new URL(url).href;
    this.origin = new URL(url).origin;
  }

  /** Asks the person to connect an account. Without a question if they did so before. */
  connect(scopes: readonly Scope[]): Promise<Connected> {
    return this.ask('connect', { network: this.o.network ?? 'testnet', appName: this.o.appName, scopes: [...scopes] }) as Promise<Connected>;
  }

  /**
   * Asks for one thing. `id`: to ask again after UNCERTAIN or a reload without doing it twice, give the id of the first time (8 to 64
   * letters, digits, - and _); the signer then answers what became of it.
   */
  request<T extends IntentType>(intent: Extract<Intent, { type: T }>, id: string = crypto.randomUUID()): Promise<Results[T]> {
    return this.ask('request', intent, id) as Promise<Results[T]>;
  }

  /** Opens the page where the person changes their PIN or face themselves. `done`: whether they did. */
  open(what: 'pin' | 'face'): Promise<{ done: boolean }> { return this.ask('open', { what }) as Promise<{ done: boolean }>; }

  /** Closes the window. What was not begun counts as refused. */
  close(): void { this.win?.close(); this.lost(); }

  private ask(method: string, params: unknown, id: string = crypto.randomUUID()): Promise<unknown> {
    if (this.pending.has(id)) return Promise.reject(new NeuronError('INVALID_INPUT', 'This id is being asked already'));
    return new Promise((ok, no) => {
      const p: Pending = { message: { v: PROTOCOL, id, method, params }, ok, no, doing: false };
      this.pending.set(id, p);
      try { this.show(); } catch (e) { this.pending.delete(id); no(e as NeuronError); return; }
      if (this.listening) this.post(p);
    });
  }

  private show(): void {
    if (this.win && !this.win.closed) { this.win.focus(); return; }
    window.addEventListener('message', this.hear);
    this.listening = false;
    this.openedAt = Date.now();
    this.win = window.open(this.signer, `neuron-signer-${crypto.randomUUID()}`, 'popup,width=440,height=720');
    if (!this.win) throw new NeuronError('NOT_PERMITTED', 'The browser did not open the window: ask from a click');
    this.watch ??= setInterval(() => {
      if (this.win?.closed) this.lost();
      else if (!this.listening && Date.now() - this.openedAt > OPEN_WITHIN_MS) this.fail(new NeuronError('NOT_FOUND', 'The signer does not answer'));
    }, 500);
  }

  private post(p: Pending): void { this.win?.postMessage(p.message, this.origin); }

  private readonly hear = (e: MessageEvent): void => {
    if (e.source !== this.win || e.origin !== this.origin) return;
    const m = e.data as Outgoing;
    if (m?.v !== PROTOCOL) return;
    if ('event' in m) {
      if (m.event === 'ready') { this.listening = true; for (const p of this.pending.values()) this.post(p); }   // also after it was loaded again
      else { const p = this.pending.get(m.id); if (p) p.doing = m.event === 'doing'; }
      return;
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if ('error' in m) p.no(new NeuronError(m.error.code, m.error.message, m.error.retryAfterMs)); else p.ok(m.result);
  };

  /** The window is gone. What it had begun may be done all the same. */
  private lost(): void {
    clearInterval(this.watch);
    this.watch = undefined;
    this.win = null;
    this.listening = false;
    window.removeEventListener('message', this.hear);
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.no(p.doing ? new NeuronError('UNCERTAIN', `The window closed while it was being done. Ask again with the id ${id} to learn what became of it`) : new NeuronError('USER_REJECTED', 'The window was closed'));
    }
  }
  private fail(e: NeuronError): void { for (const [id, p] of this.pending) { this.pending.delete(id); p.no(e); } }
}
