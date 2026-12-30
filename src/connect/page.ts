/**
 * connect.html: the window an app opens to ask a person something. It never runs in a frame, takes messages from the page that opened it
 * and from no other, and shows everything as text. Opened by hand it lists the apps that are connected.
 */
import { WalletAPI } from '../api/wallet-api';
import type { NetworkType } from '../api/neuronchain-api';
import { parseUNIT } from '../core/amount';
import { formatUNIT } from '../core/dag-block';
import { acquireTabLock } from '../core/tab-lock';
import { promptPin } from '../ui/pin';
import { type Channel, hostSigner, SIGNER_CHANNEL, SignerLink } from './channel';
import { ASK_ALWAYS, type Grant, Grants } from './grants';
import { FILE_MAX, isAppOrigin, type Outgoing, parseRequest, READS, SCOPES } from './protocol';
import { type Decision, type Question, Signer, type Ui } from './signer';
import { backFrom, goTo } from './visit';

/** A second click of a double click must not say yes to a question that just came up. ASSUMED. */
const LOOK_FIRST_MS = 900;
const MOVES = ['focus', 'resize', 'scroll', 'hashchange'] as const;
/** Requests of the app that wait in this window. */
const OPEN_MAX = 10;
/** The page with the node answers at once, unless the browser has put it to sleep. */
const PING_MS = 500, PING_LONG_MS = 4_000;

type Child = Node | string | undefined | false;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children.filter((c): c is Node | string => !!c));
  return e;
}
const main = document.getElementById('main')!;
const show = (...c: Child[]) => main.replaceChildren(...c.filter((x): x is Node | string => !!x));
const button = (text: string, kind: 'primary' | 'plain', onclick: () => void) => el('button', { textContent: text, className: `btn ${kind}`, type: 'button', onclick });

/** An app's own words, as long as any that are signed, and without the signs that turn or hide text. */
export const quote = (s: string): string => {
  const clean = s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();
  return `“${clean.length > 1200 ? `${clean.slice(0, 1200)}…` : clean}”`;
};

// ── Questions ───────────────────────────────────────────────────────────────

/** What the app is told about the request the person is asked about: whether a window that closes now has said no. */
let tell: (event: 'asking' | 'doing', id: string) => void = () => {};
let current = '';

const ui: Ui = {
  ask: q => new Promise<Decision>(ok => {
    tell('asking', current = q.id);
    const pick = q.accounts && el('select', { className: 'field', ariaLabel: 'Account' }, ...q.accounts.map(a => el('option', { value: a.pub, textContent: a.username })));
    const limit = q.mayLimit && el('input', { className: 'field', type: 'text', inputMode: 'decimal', placeholder: q.mayLimit === 'milli' ? 'UNIT a day, for example 5' : 'MB a day, for example 100', ariaLabel: 'Without asking, each day' });
    const wrong = el('p', { className: 'warn' });
    const answer = (d: Decision) => { document.title = 'NeuronChain'; for (const e of MOVES) window.removeEventListener(e, hold); if (d?.yes) tell('doing', q.id); working(q); ok(d); };
    const yes = button(q.accounts ? 'Connect' : 'Allow', 'primary', () => {
      const typed = limit?.value.trim();
      let perDay: number | undefined;
      if (typed) {
        try { perDay = q.mayLimit === 'milli' ? Number(parseUNIT(typed)) : /^\d{1,6}$/.test(typed) ? Number(typed) * 1e6 : NaN; } catch { perDay = NaN; }
        if (!Number.isSafeInteger(perDay) || perDay! <= 0) { wrong.textContent = 'That is not a sum'; return; }
      }
      answer({ yes: true, pub: pick?.value, perDay });
    });
    // Again whenever what is seen moved: the app may bring this window under a click, change its size, or scroll it by its address (#…).
    let timer: ReturnType<typeof setTimeout>;
    const hold = () => {
      yes.disabled = true;
      clearTimeout(timer);
      if (location.hash) { history.replaceState(null, '', location.pathname); window.scrollTo(0, 0); }
      const small = innerHeight < 380 || innerWidth < 280;
      wrong.textContent = small ? 'Make this window larger first.' : '';
      if (!small) timer = setTimeout(() => { yes.disabled = false; }, LOOK_FIRST_MS);
    };
    hold();
    for (const e of MOVES) window.addEventListener(e, hold);
    document.title = '● A question for you';
    show(
      el('div', { className: 'head' }, origin(q.origin), el('h1', { textContent: q.title })),
      pick && el('label', {}, 'Which account?', pick),
      el('dl', {}, ...q.lines.flatMap(l => [el('dt', { textContent: l.label }), el('dd', { textContent: l.quoted ? quote(l.value) : l.value, className: l.quoted ? 'quoted' : '' })])),
      q.warning && el('p', { className: 'warn', textContent: q.warning }),
      limit && el('details', {}, el('summary', { textContent: 'Do not ask each time' }), el('p', { textContent: q.mayLimit === 'milli' ? 'Up to this sum a day, storage fees included, the app may pay without asking:' : `Up to this size a day, the app may publish without asking${q.public ? ', for everybody to read and in your name' : ', for you alone to read'}. What its first 30 days cost counts against the sum you allow for payments. A file goes on costing until it is deleted:` }), limit),
      el('div', { className: 'foot' }, wrong, el('div', { className: 'row' }, button(q.accounts ? 'Cancel' : 'No', 'plain', () => answer({ yes: false })), yes)),
      !q.accounts && el('button', { className: 'link', type: 'button', textContent: 'No, and disconnect this app', onclick: () => answer({ yes: false, disconnect: true }) }),
    );
  }),
  pin: async (username, wrong) => {
    tell('asking', current);
    const pin = await promptPin(wrong ?? 'Enter your PIN', username);
    if (pin !== null) tell('doing', current);
    return pin;
  },
};

const origin = (o: string) => el('p', { className: 'origin' }, 'Asked by ', el('strong', { textContent: o }), el('small', { textContent: network === 'mainnet' ? '' : `On ${network}` }));
const working = (q?: Question) => show(q && origin(q.origin), el('p', { className: 'wait', textContent: q ? 'One moment…' : 'Starting…' }));
const idle = (o: string) => show(origin(o), el('p', { textContent: 'Nothing to answer now. Keep this window open while you use the app: it asks here.' }), button('Close', 'plain', () => window.close()));

// ── The window of an app ────────────────────────────────────────────────────

const network = (localStorage.getItem('neuronchain_network') || 'testnet') as NetworkType;
let hosting = false;

/** Becomes the page with the node, if no other page of this origin is. */
async function tryHost(): Promise<boolean> {
  if (hosting) return true;
  if (!await acquireTabLock()) return false;
  hosting = true;
  const wallet = new WalletAPI(network), started = wallet.start();
  started.catch(() => {});
  await wallet.load();
  const end = hostSigner(new Signer(wallet, localStorage, () => started), () => wallet.listAccounts().length, new BroadcastChannel(SIGNER_CHANNEL) as unknown as Channel);
  wallet.api.on('generation:reset', () => { void wallet.wipe().finally(() => location.reload()); });
  window.addEventListener('pagehide', end);
  return true;
}

/** The bytes a message brings. */
const dataIn = (raw: unknown): number => { const d = (raw as { params?: { data?: unknown } } | null)?.params?.data; return d instanceof Uint8Array ? d.length : 0; };

function serve(app: Window): void {
  let from: string | undefined;
  const open = new Map<string, unknown>();
  /** Those the page with the node was given: only these go again to the next one. The others are still this window's own business. */
  const given = new Set<string>();
  /** The request this window itself has on show; nothing else may draw over it. */
  let own: string | undefined;
  const grant = () => new Grants(localStorage, network).get(from!);
  const say = (m: Outgoing) => {
    if (!from) return;
    if ('id' in m && !('event' in m)) { open.delete(m.id); given.delete(m.id); if (own === m.id) own = undefined; if (!open.size) idle(from); }
    app.postMessage(m, from);
  };
  const refuse = (id: string, code: 'USER_REJECTED' | 'NOT_PERMITTED' | 'LIMIT_REACHED' | 'BUSY', message: string) => say({ v: 1, id, error: { code, message } });
  /** To a request that was never taken in. */
  const answerOnly = (id: string, code: 'NOT_PERMITTED' | 'LIMIT_REACHED' | 'BUSY', message: string) => app.postMessage({ v: 1, id, error: { code, message } } satisfies Outgoing, from!);
  tell = (event, id) => say({ v: 1, event, id });
  const link = new SignerLink(new BroadcastChannel(SIGNER_CHANNEL) as unknown as Channel, ui, {
    say,
    gone: () => { working(); void find(); },
    here: () => { for (const id of given) link.request(from!, open.get(id)); },
  });
  let looking: Promise<number> | undefined;
  /** How many accounts there are, once somebody has the node. */
  const find = (): Promise<number> => looking ??= (async () => {
    for (let wait = PING_MS; ; wait = PING_LONG_MS) {
      const n = await link.find(wait);
      if (n !== null) return n;
      if (await tryHost() || wait === PING_MS) continue;
      show(el('h1', { textContent: 'NeuronChain is open in another tab and does not answer' }), el('p', { textContent: 'Go to that tab once, or close it. This window goes on by itself.' }));
    }
  })().finally(() => { looking = undefined; });

  /** The page with the node and the camera is another tab, and only one can be. */
  const elsewhere = (id: string, what: string, done: () => void) => show(origin(from!), el('h1', { textContent: 'NeuronChain is open in another tab' }), el('p', { textContent: `${what} Then come back here.` }),
    el('div', { className: 'row' }, button('Cancel', 'plain', () => refuse(id, 'USER_REJECTED', 'The person said no')), button('Done', 'primary', done)));

  async function take(raw: unknown): Promise<void> {
    const r = parseRequest(raw), id = r.id, again = !!id && open.has(id);
    if (id && !again) {
      if (open.size >= OPEN_MAX || dataIn(raw) + [...open.values()].reduce<number>((n, x) => n + dataIn(x), 0) > FILE_MAX) { answerOnly(id, 'LIMIT_REACHED', 'Too much waits in this window'); return; }
      if (own) { answerOnly(id, 'BUSY', 'The person is busy with another request of yours'); return; }
      if (dataIn(raw) && !grant()) { answerOnly(id, 'NOT_PERMITTED', 'Connect with files.publish first'); return; }
      open.set(id, raw);
    }
    if (!('wrong' in r) && r.method === 'open') {
      const done = backFrom(id!);
      if (done !== null) { say({ v: 1, id: id!, result: { done } }); return; }
      if (again) return;
      const g = grant();
      if (!g) { refuse(id!, 'NOT_PERMITTED', 'Connect first'); return; }
      if (open.size > 1) { refuse(id!, 'BUSY', 'The person is busy with another request of yours'); return; }
      own = id;
      await find();
      if (!hosting) { elsewhere(id!, r.what === 'pin' ? 'Change your PIN there, under Account.' : 'Update your face there, under Account.', () => say({ v: 1, id: id!, result: { done: true } })); return; }
      show(origin(from!), el('h1', { textContent: r.what === 'pin' ? 'Change your PIN?' : 'Update your face?' }), el('p', { textContent: 'You do it in NeuronChain itself. The app learns only whether you did.' }),
        el('div', { className: 'row' }, button('No', 'plain', () => refuse(id!, 'USER_REJECTED', 'The person said no')), button('Go on', 'primary', () => goTo(from!, id!, r.what, g.pub))));
      return;
    }
    if (again) return;
    if (!('wrong' in r) && r.method === 'connect' && await find() === 0) {
      backFrom(id!);
      own = id;
      if (!hosting) { elsewhere(id!, 'Create your account there, or bring yours to this device.', () => { own = undefined; open.delete(id!); void take(raw); }); return; }
      show(origin(from!), el('h1', { textContent: 'You need an account first' }), el('p', { textContent: 'Create one, or bring yours to this device. Then you come back here.' }),
        el('p', { className: 'warn', textContent: 'Look at the address above this page. Give your face and your PIN only to a signer you trust.' }),
        el('div', { className: 'row' }, button('Cancel', 'plain', () => refuse(id!, 'USER_REJECTED', 'No account')), button('Go on', 'primary', () => goTo(from!, id!, 'account'))));
      return;
    }
    await find();
    if (id && !open.has(id)) return;   // answered meanwhile
    if (id) given.add(id);
    // From here on another page has it: only its question, or its answer, says that it is not being done.
    if (id && !('wrong' in r) && r.method === 'request' && !READS.has(r.intent.type)) tell('doing', id);
    link.request(from!, raw);
  }

  window.addEventListener('message', e => {
    if (e.source !== app || !isAppOrigin(e.origin)) return;
    // The page that opened this window, as it was then: if it goes elsewhere, the new one is another app.
    if (from !== undefined && from !== e.origin) return;
    if (from === undefined) { from = e.origin; show(origin(from), el('p', { className: 'wait', textContent: 'One moment…' })); }
    void take(e.data);
  });
  window.addEventListener('pagehide', () => link.bye());
  working();
  // Says nothing about anybody: any page may hear it. Everything after goes to the app's own address alone.
  app.postMessage({ v: 1, event: 'ready' } satisfies Outgoing, '*');
  void find();
}

// ── The apps that are connected ─────────────────────────────────────────────

function list(): void {
  const grants = new Grants(localStorage, network), all = grants.list();
  const words = (g: Grant) => [
    g.limits.perDay ? `pays up to ${formatUNIT(g.limits.perDay)} UNIT a day without asking` : 'asks for each payment',
    g.limits.bytesPerDay ? `publishes up to ${g.limits.bytesPerDay / 1e6} MB a day without asking` : 'asks for each file',
  ].join('; ');
  show(
    el('h1', { textContent: 'Connected apps' }),
    !all.length && el('p', { textContent: 'None. An app that wants to connect opens this window itself.' }),
    ...all.map(g => el('section', {},
      el('strong', { textContent: g.origin }), el('p', { className: 'quoted', textContent: quote(g.appName) }),
      el('p', { textContent: `Connected ${new Date(g.grantedAt).toLocaleDateString()}, last used ${new Date(g.lastUsed).toLocaleString()}. It ${words(g)}.` }),
      el('ul', {}, ...g.scopes.map(s => el('li', { textContent: SCOPES[s] }))),
      el('div', { className: 'row' },
        g.limits !== ASK_ALWAYS && (g.limits.perDay > 0 || g.limits.bytesPerDay > 0) && button('Ask each time again', 'plain', () => { grants.setLimits(g.origin, ASK_ALWAYS); list(); }),
        button('Disconnect', 'plain', () => { grants.remove(g.origin); list(); })))),
    el('p', {}, el('a', { href: './', textContent: 'Back to NeuronChain' })),
  );
}

// ── Start ───────────────────────────────────────────────────────────────────

if (window.top !== window) show(el('p', { textContent: 'This page does not run inside another page.' }));
else if (window.opener) serve(window.opener as Window);
else list();
// Brought back by the browser's Back: its channel and its lock are gone.
window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
