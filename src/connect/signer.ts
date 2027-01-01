/**
 * The signer: it holds the wallet and does what an app asked for, if the person allows it (docs/UI-ACTIONS-AND-API.md C7, C8). It knows an
 * app by its origin, which the browser states (window.ts) and never the message. What the person is shown is made from the very values that
 * are then signed: names are looked up first, and the key found is what is paid. No DOM.
 */
import type { KV } from '../app/device-seal';
import { type ErrorCode, NeuronError } from '../app/errors';
import { formatUNIT } from '../core/dag-block';
import type { WalletAPI } from '../api/wallet-api';
import { type Cost, type Grant, Grants, type Limits, mayDoAlone } from './grants';
import {
  type Connected, digestOf, FILE_MAX, type Intent, isAppOrigin, type Outgoing, parseRequest, READS, type Reply, type ReplyError, type Request, type Scope, SCOPE_OF, SCOPES,
} from './protocol';

/** One line of a question. `quoted`: the app's own words, to be shown as such. */
export interface Line { label: string; value: string; quoted?: boolean }
export interface Question {
  /** Of the request it is about. */
  id: string;
  /** The app's address: the one thing here it cannot choose. */
  origin: string;
  title: string;
  lines: Line[];
  /** What cannot be taken back. */
  warning?: string;
  /** To connect: the accounts to pick from. */
  accounts?: { pub: string; username: string }[];
  /** A sum or a size may be allowed for each day from now on. */
  mayLimit?: 'milli' | 'bytes';
  /** The size would hold for public files too. */
  public?: boolean;
}
/** Null, as the window's end says it, is a no. */
export type Decision = null | { yes: false; disconnect?: boolean } | { yes: true; pub?: string; perDay?: number };

/** The person, at the window of one app. */
export interface Ui {
  ask(q: Question): Promise<Decision>;
  /** Null: they gave up. `wrong`: why the last one was not taken. */
  pin(username: string, wrong?: string): Promise<string | null>;
  /** The window is gone: what has not begun is not begun. */
  closed?(): boolean;
}

interface Prepared {
  title: string;
  lines: Line[];
  warning?: string;
  cost: Cost;
  /** What it costs by now: those before it in the queue may have used up the free space. */
  costNow?(): number;
  mayLimit?: 'milli' | 'bytes';
  run(): Promise<unknown>;
  /** The file it made, if the person did not have that very file before: then it stays theirs, not the app's. */
  made?: string;
}

const NOTHING = { milli: 0, bytes: 0 }, NEVER = async () => { throw new Error('unreachable'); };
const PER_MINUTE = 120, WAITING_MAX = 5;
/** Of one app, waiting to be done: they wait one after the other, and those of other apps with them. */
const QUEUED_MAX = 8;
/** What these say is certain: nothing was done, so nothing counts as spent. */
const NOT_DONE: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['NOT_STARTED', 'NOT_FOUND', 'UNKNOWN_ACCOUNT', 'INVALID_INPUT', 'INSUFFICIENT_BALANCE', 'NOT_ENOUGH_RELAYS', 'NO_PROVIDERS', 'NOT_PERMITTED', 'BUSY', 'ACCOUNT_FROZEN', 'PIN_REQUIRED']);

const no = (code: ErrorCode, message: string, retryAfterMs?: number) => new NeuronError(code, message, retryAfterMs);
const errorOf = (e: unknown): ReplyError => e instanceof NeuronError ? { code: e.code, message: e.message, ...(e.retryAfterMs ? { retryAfterMs: e.retryAfterMs } : {}) } : { code: 'INTERNAL', message: 'It did not work' };
const amount = (milli: number | bigint): string => `${formatUNIT(milli)} UNIT`;
const size = (n: number): string => n < 1e6 ? `${(n / 1e3).toFixed(1)} KB` : `${(n / 1e6).toFixed(1)} MB`;

export class Signer {
  readonly grants: Grants;
  /** Answers under way, by app and id: the same request again waits for the same answer. */
  private readonly open = new Map<string, { digest: string; answer: Promise<Reply> }>();
  private readonly recent = new Map<string, number[]>();
  private readonly asking = new Map<Ui, { last: Promise<unknown>; waiting: number }>();
  private readonly queued = new Map<string, number>();
  private working: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly wallet: WalletAPI,
    store: KV,
    private readonly ready: () => Promise<void> = async () => {},
    private readonly now: () => number = Date.now,
  ) { this.grants = new Grants(store, wallet.api.network, now); }

  /** One message of an app. Never throws; `say` takes the notice before something is done, and the answer. */
  async handle(origin: string, raw: unknown, ui: Ui, say: (m: Outgoing) => void): Promise<void> {
    if (!isAppOrigin(origin)) return;
    const r = parseRequest(raw);
    if ('wrong' in r) { if (r.id) say({ v: 1, id: r.id, error: { code: 'INVALID_INPUT', message: r.wrong } }); return; }
    if (r.method === 'open') return;   // the window's own business (page.ts)
    try {
      // Before anything that costs time: a file is hashed below, and any page on the web can send one.
      this.rate(origin);
      if (r.method === 'request' && 'data' in r.intent && !this.granted(origin)?.scopes.some(s => s.startsWith('files.'))) throw no('NOT_PERMITTED', 'Connect with files.publish first');
    } catch (e) { say({ v: 1, id: r.id, error: errorOf(e) }); return; }
    const key = `${origin}|${r.id}`, digest = r.method === 'request' ? digestOf(r.intent) : JSON.stringify(r);
    const same = this.open.get(key);
    if (same && same.digest !== digest) { say({ v: 1, id: r.id, error: { code: 'INVALID_INPUT', message: 'This id stands for another request' } }); return; }
    const answer = same?.answer ?? this.answer(origin, r, digest, ui, () => say({ v: 1, event: 'doing', id: r.id }));
    if (!same) { this.open.set(key, { digest, answer }); void answer.finally(() => this.open.delete(key)); }
    say(await answer);
  }

  private async answer(origin: string, r: Exclude<Request, { method: 'open' }>, digest: string, ui: Ui, doing: () => void): Promise<Reply> {
    try {
      return { v: 1, id: r.id, result: await (r.method === 'connect' ? this.connect(origin, r, ui) : this.request(origin, r.id, r.intent, digest, ui, doing)) };
    } catch (e) { return { v: 1, id: r.id, error: errorOf(e) }; }
  }

  private rate(origin: string): void {
    const now = this.now(), last = (this.recent.get(origin) ?? []).filter(t => t > now - 60_000);
    if (last.length >= PER_MINUTE) throw no('LIMIT_REACHED', 'Too many requests', 60_000);
    this.recent.set(origin, [...last, now]);
  }

  /** One question at a time in a window; a dead window holds up only itself. */
  private async ask<T>(ui: Ui, f: () => Promise<T>): Promise<T> {
    const q = this.asking.get(ui) ?? { last: Promise.resolve(), waiting: 0 };
    if (q.waiting >= WAITING_MAX) throw no('LIMIT_REACHED', 'Too many questions are waiting for an answer', 5_000);
    this.asking.set(ui, q);
    q.waiting++;
    const mine = q.last.then(f, f);
    q.last = mine.catch(() => {});
    try { return await mine; } finally { if (--q.waiting === 0) this.asking.delete(ui); }
  }

  private name(pub: string): string { return this.wallet.listAccounts().find(a => a.pub === pub)?.username ?? ''; }

  // ── Connecting ────────────────────────────────────────────────────────────

  private async connect(origin: string, r: Extract<Request, { method: 'connect' }>, ui: Ui): Promise<Connected> {
    await this.ready();
    if (r.network !== this.wallet.api.network) throw no('INVALID_INPUT', `This signer is on ${this.wallet.api.network}`);
    const have = this.granted(origin);
    if (have && r.scopes.every(s => have.scopes.includes(s))) return this.told(have);
    const accounts = this.wallet.listAccounts().map(({ pub, username }) => ({ pub, username }));
    if (!accounts.length) throw no('UNKNOWN_ACCOUNT', 'There is no account in this signer yet');
    const d = await this.ask(ui, () => ui.ask({
      id: r.id, origin, title: 'Connect this app to your account?', accounts,
      lines: [{ label: 'It calls itself', value: r.appName, quoted: true }, ...r.scopes.map(s => ({ label: 'It may', value: SCOPES[s] }))],
      warning: 'It never gets your keys, your PIN or your face. Payments and everything that cannot be undone are asked each time.',
    }));
    if (!d?.yes) throw no('USER_REJECTED', 'Not connected');
    if (!accounts.some(a => a.pub === d.pub)) throw no('INTERNAL', 'No account was picked');
    return this.told(this.grants.allow({ origin, pub: d.pub!, appName: r.appName, scopes: r.scopes }));
  }

  private told(g: Grant): Connected { return { pub: g.pub, username: this.name(g.pub), scopes: g.scopes }; }
  /** Of an account that is still here. */
  private granted(origin: string): Grant | undefined {
    const g = this.grants.get(origin);
    return g && this.wallet.listAccounts().some(a => a.pub === g.pub) ? g : undefined;
  }

  // ── A request ─────────────────────────────────────────────────────────────

  private async request(origin: string, id: string, i: Intent, digest: string, ui: Ui, doing: () => void): Promise<unknown> {
    const known = this.grants.seen(origin, id);
    if (known) {
      if (known.digest !== digest) throw no('INVALID_INPUT', 'This id stands for another request');
      if (!known.answer) throw no('UNCERTAIN', 'This was begun, and the window closed before it was known how it ended. Look before you ask again.');
      if ('error' in known.answer) throw no(known.answer.error.code, known.answer.error.message, known.answer.error.retryAfterMs);
      return known.answer.result;
    }
    const scope = SCOPE_OF[i.type];
    const grant = (): Grant => {
      const g = this.granted(origin);
      // Its own files an app may handle with either; those it did not publish only with files.manage (`file` below).
      if (!g || !(g.scopes.includes(scope) || (i.type.startsWith('file.') && i.type !== 'file.publish' && g.scopes.includes('files.manage')))) throw no('NOT_PERMITTED', `Connect with ${scope} first`);
      return g;
    };
    const before = grant();
    await this.ready();
    const p = await this.prepare(before, i);
    const alone = mayDoAlone(grant(), i, p.cost, this.now());
    if (!alone) {
      await this.ask(ui, async () => {
        const g = grant();
        const d = await ui.ask({ id, origin, title: p.title, lines: [{ label: 'From your account', value: this.name(g.pub) }, ...p.lines], warning: p.warning, mayLimit: p.mayLimit, public: p.cost.public });
        if (!d?.yes) {
          if (d?.disconnect) this.grants.remove(origin);
          throw no('USER_REJECTED', 'The person said no');
        }
        await this.unlocked(g.pub, ui);
        if (p.mayLimit && d.perDay !== undefined && Number.isSafeInteger(d.perDay) && d.perDay > 0) {
          this.grants.setLimits(origin, p.mayLimit === 'bytes' ? { bytesPerDay: d.perDay, ...(p.cost.public ? { publicFiles: true } : {}) } : { perDay: d.perDay, perPayment: d.perDay });
        }
      });
    }
    // The grant may have been taken back or given to another account while the question was open.
    const still = () => { const g = grant(); if (g.pub !== before.pub) throw no('NOT_PERMITTED', 'The account was changed meanwhile'); return g; };
    still();
    if (ui.closed?.()) throw no('USER_REJECTED', 'The window was closed');
    if (READS.has(i.type)) return p.run();
    const queued = this.queued.get(origin) ?? 0;
    if (queued >= QUEUED_MAX) throw no('BUSY', 'Too many things are being done for this app', 5_000);

    // Written down in one step with the check above: two requests at once cannot both be the last within the limit.
    this.grants.begin(origin, id, digest, p.cost);
    doing();
    this.queued.set(origin, queued + 1);
    // One after the other: two blocks for one place would freeze the account.
    const work = this.working.then(() => {
      const { limits } = still();   // disconnected or limited while it waited
      if (alone && (p.cost.milli > limits.perPayment || (p.cost.bytes > 0 && !limits.bytesPerDay))) throw no('NOT_PERMITTED', 'This has to be asked again');
      if (p.costNow && p.costNow() > p.cost.milli) throw no('BUSY', 'It costs more by now. Ask again');
      return p.run();
    });
    this.working = work.catch(() => {}).then(() => { const n = this.queued.get(origin)! - 1; if (n) this.queued.set(origin, n); else this.queued.delete(origin); });
    // A full disk must not turn what was done into an error; its id then stays "begun".
    const note: Grants['end'] = (...a) => { try { this.grants.end(...a); } catch { /* full */ } };
    try {
      const result = await work;
      note(origin, id, { result }, {
        ...(p.made ? { published: p.made } : {}),
        ...(i.type === 'file.remove' || i.type === 'file.replace' ? { removed: i.cid } : {}),
      });
      return result;
    } catch (e) {
      const error = errorOf(e);
      note(origin, id, { error }, NOT_DONE.has(error.code) ? { refund: p.cost } : {});
      throw e;
    }
  }

  private async unlocked(pub: string, ui: Ui): Promise<void> {
    for (let wrong: string | undefined; ;) {
      const s = await this.wallet.pinState(pub);
      if (s.is === 'locked') throw no('WRONG_PIN', 'The PIN is locked for a while', s.retryAfterMs);
      if (s.is !== 'needed') return;
      const pin = await ui.pin(this.name(pub), wrong);
      if (pin === null) throw no('USER_REJECTED', 'No PIN was entered');
      try { await this.wallet.unlock(pub, pin); } catch (e) { wrong = (e as Error).message; }
    }
  }

  /** Name and key of whoever gets something; the key is what is then used. */
  private async receiver(to: string): Promise<{ pub: string; lines: Line[] }> {
    const pub = await this.wallet.api.resolveAccount(to);
    if (!pub) throw no('NOT_FOUND', 'Recipient not found');
    const { username } = this.wallet.api.getAccount(pub);
    return { pub, lines: [{ label: 'To', value: username ?? 'an account without a known name' }, { label: 'Its key', value: pub }] };
  }

  private nft(tokenId: string): Line[] {
    const g = this.wallet.api.listNfts.bind(this.wallet.api);
    const n = this.wallet.listAccounts().flatMap(a => g(a.pub)).find(x => x.tokenId === tokenId);
    return [{ label: 'NFT', value: tokenId }, ...(n ? [{ label: 'It stands for', value: n.contentRef, quoted: true }, ...detail(n.meta)] : [])];
  }

  private async prepare(g: Grant, i: Intent): Promise<Prepared> {
    const { api } = this.wallet, { pub } = g, plain = (title: string, lines: Line[], run: () => Promise<unknown>, warning?: string): Prepared => ({ title, lines, run, warning, cost: NOTHING });
    const block = (made: Promise<{ hash: string }>) => made.then(b => ({ hash: b.hash }));
    const file = (cid: string, more: Line[] = []): Line[] => {
      const f = api.getMyFile(cid);
      if (!g.files.includes(cid) && !g.scopes.includes('files.manage')) throw no('NOT_PERMITTED', 'Connect with files.manage first');
      if (f?.owner !== pub) throw no('NOT_FOUND', 'This is not a file of this account');
      return [{ label: 'File', value: cid }, { label: 'Size', value: size(f.size) }, { label: 'Published', value: new Date(f.publishedAt).toLocaleString() }, ...more];
    };
    /** Whatever an app publishes that the person has already does not become a file it may read, replace or delete without asking. */
    const keepsOwn = (p: Prepared, put: () => Promise<Parameters<typeof published>[0] & { again: boolean }>): Prepared => {
      p.run = async () => { const f = await put(); if (!f.again || g.files.includes(f.cid)) p.made = f.cid; return published(f); };
      return p;
    };
    const costNow = () => { const e = api.estimatePublish((i as { data: Uint8Array }).data.length, pub); return Number(e.burnedNow + e.feePer30Days); };
    switch (i.type) {
      case 'account.get': return plain('', [], async () => { const { balance, pending, frozen } = api.getAccount(pub); return { pub, username: this.name(pub), balance, pending, frozen }; });
      case 'login': return plain('', [], async () => this.wallet.signIn(pub, { origin: g.origin, nonce: i.nonce }));
      case 'send': {
        const milli = Number(i.amountMilli), to = await this.receiver(i.to);
        return { title: `Pay ${amount(milli)}?`, lines: [{ label: 'Amount', value: amount(milli) }, ...to.lines], warning: 'A payment that was taken cannot be called back.', cost: { milli, bytes: 0 }, mayLimit: 'milli', run: () => block(api.send({ from: pub, to: to.pub, amount: milli })) };
      }
      case 'payment.recall': {
        const s = api.listWaitingSends(pub).find(w => w.sendHash === i.sendHash);
        if (!s) throw no('NOT_FOUND', 'No such payment waits');
        return plain(`Take back ${amount(s.amount)}?`, [{ label: 'Sent to', value: api.getAccount(s.to).username ?? s.to }, { label: 'On', value: new Date(s.sentAt).toLocaleString() }], () => block(api.recallPayment({ from: pub, sendHash: i.sendHash })));
      }
      case 'nft.mint': return plain('Make an NFT?', [{ label: 'It stands for', value: i.contentRef, quoted: true }, ...detail(i.meta)],
        () => api.mintNft({ owner: pub, contentRef: i.contentRef, meta: i.meta }), 'It carries your name for good.');
      case 'nft.transfer': {
        const to = await this.receiver(i.to);
        return plain('Give this NFT away?', [...this.nft(i.tokenId), ...to.lines], () => block(api.transferNft({ from: pub, tokenId: i.tokenId, to: to.pub })), 'It is then theirs. You cannot call it back.');
      }
      case 'nft.burn': return plain('Destroy this NFT?', this.nft(i.tokenId), () => block(api.burnNft({ owner: pub, tokenId: i.tokenId })), 'It is gone for good.');
      case 'nft.claim':
        // Looked up here first: it needs no question, and one that is not there would ask every relay in vain.
        if (!api.listIncoming(pub).nfts.some(n => n.tokenId === i.tokenId)) throw no('NOT_FOUND', 'No such NFT waits');
        return plain('', [], () => block(api.claimNft({ owner: pub, tokenId: i.tokenId })));
      case 'file.publish': {
        const e = api.estimatePublish(i.data.length, pub), milli = Number(e.burnedNow + e.feePer30Days);
        return keepsOwn({
          title: 'Publish this file?', cost: { milli, bytes: i.data.length, public: i.visibility === 'public' }, costNow, mayLimit: 'bytes',
          lines: [{ label: 'Name', value: i.name ?? '(none)', quoted: true }, { label: 'Type', value: i.mimeType, quoted: true }, { label: 'Size', value: size(i.data.length) },
            { label: 'Who can read it', value: i.visibility === 'public' ? 'Everybody' : 'Only you' }, { label: 'Cost', value: milli ? `${amount(e.burnedNow)} now, then ${amount(e.feePer30Days)} for each 30 days` : 'Nothing: it fits into your free space' }],
          warning: i.visibility === 'public' ? 'It is published in your name.' : undefined,
          run: NEVER,
        }, () => api.publishFile(i.data, { owner: pub, mimeType: i.mimeType, name: i.name, visibility: i.visibility }));
      }
      case 'file.replace': {
        const milli = costNow(), open = api.getMyFile(i.cid)?.visibility !== 'private';   // as if it were added: never less than the truth
        return keepsOwn({
          title: 'Replace this file by a new version?', cost: { milli, bytes: i.data.length, public: open }, costNow, mayLimit: g.files.includes(i.cid) ? 'bytes' : undefined,
          lines: file(i.cid, [...(i.name ? [{ label: 'New name', value: i.name, quoted: true }] : []), ...(i.mimeType ? [{ label: 'New type', value: i.mimeType, quoted: true }] : []),
            { label: 'New size', value: size(i.data.length) }, { label: 'Who can read it', value: open ? 'Everybody' : 'Only you' }, { label: 'Cost, at most', value: amount(milli) }]),
          warning: 'The old version is deleted.', run: NEVER,
        }, () => api.replaceFile(i.cid, i.data, { owner: pub, mimeType: i.mimeType, name: i.name }));
      }
      case 'file.remove': return plain('Delete this file?', file(i.cid), async () => { await api.removeFile(i.cid, pub); return {}; }, 'All its copies are deleted. This cannot be undone.');
      case 'file.read': return plain('Let the app read this file of yours?', file(i.cid), async () => {
        const f = await api.openFile(i.cid, { owner: pub });
        if (f.size > FILE_MAX) { await f.stream.cancel(); throw no('INVALID_INPUT', 'The file is too large to hand over'); }
        return { data: new Uint8Array(await new Response(f.stream as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer()), mimeType: f.mimeType, ...(f.name ? { name: f.name } : {}), visibility: f.visibility };
      }, 'The app can keep what it reads.');
      case 'file.list': return plain('', [], async () => {
        const all = g.scopes.includes('files.manage');
        const list = all ? api.listMyFiles(pub, { limit: i.limit, before: i.before })
          : g.files.map(c => api.getMyFile(c)).filter(f => f?.owner === pub && f.publishedAt < (i.before ?? Infinity)).sort((a, b) => b!.publishedAt - a!.publishedAt).slice(0, Math.min(i.limit ?? 100, 1000));
        return list.map(f => ({ ...f, byThisApp: g.files.includes(f!.cid) }));
      });
      case 'storage.serve': return plain(`Offer ${i.capacityGB} GB of this device to others?`, [{ label: 'Space', value: `${i.capacityGB} GB` }], async () => { await api.serveStorage({ account: pub, capacityGB: i.capacityGB }); return {}; }, 'Files of others are kept on this device while it is open.');
      case 'storage.stop': return plain('Stop offering space?', [], async () => { await api.stopServing(pub); return {}; }, 'You earn nothing for storage from then on.');
      case 'device.approve': {
        const d = this.wallet.readServerRequest(i.request);
        return plain('Add a device to your account?', [{ label: 'Its name', value: `${d.name}.${this.name(pub)}` }, { label: 'Code', value: d.code }], () => this.wallet.approveServer(pub, i.request),
          'It gets its own key and spends only what you send to it. It carries your name, and takes one of your places for devices for good. Its code must be the one the device or the app shows. If somebody sent you here, or reads you the code, say no.');
      }
      case 'device.revoke': {
        const d = api.listDevices(pub).find(x => x.pub === i.device);
        if (!d) throw no('NOT_FOUND', 'This is not a device of this account');
        return plain('Cut this device off?', [{ label: 'Device', value: d.label }, { label: 'It holds', value: amount(d.balance) }], () => this.wallet.revokeDevice(pub, i.device), 'For good. What it holds comes back to your account.');
      }
      case 'relay.announce': return plain('Tell the network of a relay, in your name?', [{ label: 'Address', value: i.address, quoted: true }], async () => { await api.announceRelay({ address: i.address, by: pub }); return {}; });
    }
  }
}

/** An NFT's details are its maker's words, the names of the details too. */
const detail = (meta: Record<string, string>): Line[] => Object.entries(meta).map(([k, v]) => ({ label: 'Detail', value: `${k}: ${v}`, quoted: true }));
const published = ({ cid, size: bytes, visibility, sentTo, warning }: { cid: string; size: number; visibility: string; sentTo: number; warning?: string }) => ({ cid, size: bytes, visibility, sentTo, ...(warning ? { warning } : {}) });

export type { Grant, Limits, Scope };
