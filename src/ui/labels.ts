/**
 * What people say of an account or a public file, the same words wherever it is shown, and this reader's own filter (DECISIONS 2027-01-01). A number of people, never a name
 * and never a verdict: "scam" and "fake" are accusations, and no label does not mean safe. Strangers' numbers cover nothing until the reader asks for it here.
 */
import type { LabelCount, LabelSubject } from '../api/neuronchain-api';
import { type Label, type LabelAction, type LabelFilter, LABELS, LABELS_FEW, labelAction, MAX_HIDDEN, type OwnAccount, type OwnLabel } from '../api/wallet-api';
import { $, escHtml, toast, trunc } from './dom';
import { resolveNamePlain } from './names';
import { api, appState, wallet } from './state';

const NAME: Record<Label, string> = { pornography: 'Pornography', violence: 'Graphic violence', spam: 'Spam', scam: 'Scam', fake: 'Fake' };
const SAY: Record<Label, string> = { pornography: 'say this shows pornography', violence: 'say this shows graphic violence', spam: 'call this spam', scam: 'call this a scam', fake: 'call this fake' };
const NOT_SAFE = 'No label does not mean safe.';
const names = (of: readonly Label[]): string => of.map(l => NAME[l].toLowerCase()).join(', ');
const some = (n: number): string => (n < LABELS_FEW ? `fewer than ${LABELS_FEW}` : String(n));
const day = (ms: number): string => new Date(ms).toLocaleDateString();

/** Null: too few relays answered. */
export function saysHtml(counts: readonly LabelCount[] | null, account: boolean): string {
  if (!counts) return `<p class="vote-text">It is not known now what people say about this: too few relays answered. ${NOT_SAFE}</p>`;
  const self = counts.filter(c => c.self).map(c => c.label), lines = counts.filter(c => c.people > 0).map(c =>
    `<li>${c.people < LABELS_FEW ? `Fewer than ${LABELS_FEW}` : c.people} people ${SAY[c.label]}${c.people >= LABELS_FEW && c.lately > 0 ? ` (${some(c.lately)} of them in the last 7 days)` : ''}</li>`);
  return `${self.length > 0 ? `<p class="vote-text"><strong>${account ? 'The account' : 'Who published it'} says so itself: ${names(self)}.</strong></p>` : ''}
    ${lines.length > 0 ? `<ul class="label-says">${lines.join('')}</ul>` : ''}
    <p class="vote-text">${lines.length > 0 ? 'This is what people say, not a fact.' : 'Nobody else has put a label on this.'} ${NOT_SAFE}</p>`;
}

/** What this reader wants done. Without an answer a filter they chose cannot be applied, so what it would be for is covered too. */
export function wanted(filter: LabelFilter, counts: readonly LabelCount[] | null, account?: string): { action: LabelAction; why: string } {
  const { action, because } = labelAction(filter, counts ?? [], account);
  if (action !== 'show') return { action, why: because.length > 0 ? `Covered by your own filter: ${names(because)}.` : 'You hid this account on this device.' };
  return counts || LABELS.every(l => filter.labels[l].action === 'show') ? { action, why: '' } : { action: 'blur', why: 'Covered: your own filter could not be asked, for too few relays answered.' };
}

const accountOptions = (of: readonly Pick<OwnAccount, 'pub' | 'username'>[]): string => of.map(a => `<option value="${escHtml(a.pub)}">${escHtml(a.username)}</option>`).join('');
const labelOptions = LABELS.map(l => `<option value="${l}">${NAME[l]}</option>`).join('');
/** @param account the account this is about, or undefined for a file. @param refused is the file refused on this device; undefined: it is one's own, or no file. */
export const frameHtml = (people: readonly Pick<OwnAccount, 'pub' | 'username'>[], account?: string, hidden = false, refused?: boolean): string => `
  <div class="card label-card">
    <div class="card-title">What people say</div>
    <div class="label-counts"><p class="vote-text">Asking…</p></div>
    ${people.length > 0 ? `<details><summary>Say what you saw</summary>
      <p class="vote-text">Your name is not shown to others, but whoever runs a relay can see it. Say only what you saw yourself. The numbers change once a day, and what you said ends after 180 days unless you say it again. About your own account or file it is a warning to others.</p>
      <div class="form-group"><label class="form-label">This is <select class="form-select label-which">${labelOptions}</select></label></div>
      <div class="form-group"${people.length > 1 ? '' : ' style="display:none;"'}><label class="form-label">Said by <select class="form-select label-who">${accountOptions(people)}</select></label></div>
      <button class="btn btn-outline label-say">Say it</button></details>` : ''}
    ${account && !people.some(p => p.pub === account) ? `<button class="btn btn-outline label-mute" style="margin-top:8px;">${hidden ? 'Stop hiding this account' : 'Hide this account on this device'}</button>` : ''}
    ${refused === undefined ? '' : `<button class="btn btn-outline label-refuse" style="margin-top:8px;">${refuseText(refused)}</button>`}
  </div>
  <div class="label-cover" role="status" hidden><p class="vote-text"></p><button class="btn btn-outline">Show it anyway</button></div>
  <div class="label-body"></div>`;

const refuseText = (refused: boolean): string => (refused ? 'Let this device keep this file for others' : 'Do not keep this file for others on this device');
async function refuse(cid: string, on: boolean): Promise<boolean> {
  try {
    await wallet.refuseFile(cid, on);
    toast(on ? 'This device does not keep it for others any more' : 'It may be kept here again', 'success');
    return true;
  } catch (e) { toast((e as Error).message, 'error'); return false; } finally { drawRefused(); }
}

const without = (f: LabelFilter, pub: string): string[] => f.accounts.filter(a => a !== pub);

/**
 * Draws the frame in `root`. What it is about goes into `body`; `ready` ends once it may: never, while the reader has it hidden and does not ask for it.
 * @param own the reader's own account or file: it is never covered.
 */
export function labelFrame(root: HTMLElement, subject: LabelSubject, own: boolean): { body: HTMLElement; ready: Promise<void> } {
  const account = 'account' in subject ? subject.account : undefined, hidden = (): boolean => !!account && wallet.labelFilter().accounts.includes(account);
  const cid = 'file' in subject && !own ? subject.file : undefined, isRefused = (): boolean => wallet.refusedFiles().includes(cid!);
  root.innerHTML = frameHtml(appState.localAccounts, account, hidden(), cid ? isRefused() : undefined);
  const at = <T extends HTMLElement>(s: string): T | null => root.querySelector<T>(s);
  const body = at('.label-body')!, cover = at('.label-cover')!, says = at('.label-counts')!, mute = at<HTMLButtonElement>('.label-mute');
  let opened = own, done!: () => void;
  const ready = new Promise<void>(ok => { done = ok; });
  const put = (counts: readonly LabelCount[] | null): void => {
    const { action, why } = opened ? { action: 'show' as const, why: '' } : wanted(wallet.labelFilter(), counts, account);
    cover.hidden = action === 'show';
    cover.querySelector('p')!.textContent = why;
    body.hidden = action === 'hide';
    body.classList.toggle('label-blur', action === 'blur');
    body.toggleAttribute('inert', action !== 'show');
    if (action !== 'hide') done();
  };
  let counts: readonly LabelCount[] | null = null;
  // Until the relays have answered, what a chosen filter might cover is covered.
  if (hidden()) put([]);
  else if (!own && wanted(wallet.labelFilter(), null, account).action !== 'show') { body.classList.add('label-blur'); body.toggleAttribute('inert', true); }
  void api.getLabels([subject]).then(r => r[0] ?? null, () => null).then(c => { counts = c; says.innerHTML = saysHtml(c, !!account); put(c); });
  cover.querySelector('button')!.addEventListener('click', () => { opened = true; put(counts); });
  mute?.addEventListener('click', () => {
    const f = wallet.labelFilter(), off = f.accounts.includes(account!);
    if (!off && f.accounts.length >= MAX_HIDDEN) { toast(`At most ${MAX_HIDDEN} accounts can be hidden`, 'error'); return; }
    wallet.setLabelFilter({ ...f, accounts: off ? without(f, account!) : [...f.accounts, account!] });
    mute.textContent = off ? 'Hide this account on this device' : 'Stop hiding this account';
    opened = false; put(counts); drawFilter();
  });
  at<HTMLButtonElement>('.label-refuse')?.addEventListener('click', async e => {
    const b = e.currentTarget as HTMLButtonElement;
    b.disabled = true;
    await refuse(cid!, !isRefused());
    b.textContent = refuseText(isRefused()); b.disabled = false;
  });
  at<HTMLButtonElement>('.label-say')?.addEventListener('click', e => {
    const b = e.currentTarget as HTMLButtonElement;
    b.disabled = true;
    wallet.label(at<HTMLSelectElement>('.label-who')!.value, subject, at<HTMLSelectElement>('.label-which')!.value as Label)
      .then(() => toast('Sent. It counts from the next day; you can take it back under Accounts.', 'success'), (err: Error) => toast(err.message, 'error')).finally(() => { b.disabled = false; });
  });
  return { body, ready };
}

// ── Under Accounts ────────────────────────────────────────────────────────────

const actions = (now: LabelAction): string => ([['show', 'Show'], ['blur', 'Blur'], ['hide', 'Hide']] as const).map(([v, t]) => `<option value="${v}"${v === now ? ' selected' : ''}>${t}</option>`).join('');
export const filterHtml = (f: LabelFilter): string => `
  ${LABELS.map(l => `<div class="label-row"><span>${NAME[l]}</span>
    <select class="form-select" data-filter="${l}" aria-label="${NAME[l]}: what to do">${actions(f.labels[l].action)}</select>
    <label>from <input type="number" class="form-input" data-from="${l}" min="${LABELS_FEW}" step="1" value="${f.labels[l].from}" aria-label="${NAME[l]}: from how many people" /> people</label></div>`).join('')}
  <div class="label-row"><span>What an account or publisher says of itself</span><select class="form-select" data-filter="self" aria-label="Said by itself: what to do">${actions(f.self)}</select></div>`;
export const hiddenHtml = (of: readonly { pub: string; name: string }[]): string => of.map(a =>
  `<div class="label-row"><span class="hash">${escHtml(a.name)}</span><button class="btn btn-outline" data-unhide="${escHtml(a.pub)}">Stop hiding</button></div>`).join('') || '<p class="vote-text">You have hidden no account.</p>';
export const refusedHtml = (of: readonly string[]): string => of.map(c =>
  `<div class="label-row"><span class="hash">${escHtml(trunc(c))}</span><button class="btn btn-outline" data-allow="${escHtml(c)}">Keep it again</button></div>`).join('') || '<p class="vote-text">You refuse no file.</p>';
export const mineHtml = (of: readonly OwnLabel[], nameOf: (pub: string) => string): string => of.map(l =>
  `<div class="label-row"><span>${'account' in l ? `Account ${escHtml(nameOf(l.account))}` : `File <span class="hash">${escHtml(trunc(l.file))}</span>`}: ${NAME[l.label]}, until ${day(l.endsAt)}</span>
    <span class="btn-group">${([['true', 'Say it again'], ['false', 'Take it back']] as const).map(([on, t]) =>
      `<button class="btn btn-outline" data-on="${on}" data-label="${l.label}" data-kind="${'account' in l ? 'account' : 'file'}" data-of="${escHtml('account' in l ? l.account : l.file)}">${t}</button>`).join('')}</span></div>`).join('')
  || '<p class="vote-text">You have put a label on nothing.</p>';

function drawFilter(): void {
  const f = wallet.labelFilter();
  $('#labelFilter').innerHTML = filterHtml(f);
  $('#labelHidden').innerHTML = hiddenHtml(f.accounts.map(pub => ({ pub, name: resolveNamePlain(pub) })));
}

function drawRefused(): void { $('#labelRefused').innerHTML = refusedHtml(wallet.refusedFiles()); }

async function drawMine(): Promise<void> {
  const el = $('#labelMine'), pub = $<HTMLSelectElement>('#labelAccount').value;
  el.innerHTML = '<p class="vote-text">Asking…</p>';
  const html = pub ? await wallet.myLabels(pub).then(l => mineHtml(l, resolveNamePlain), (e: Error) => `<p class="vote-text">${escHtml(e.message)}</p>`) : mineHtml([], String);
  if ($<HTMLSelectElement>('#labelAccount').value === pub) el.innerHTML = html;
}

/** An account came or went. */
export function refreshLabels(): void {
  const sel = $<HTMLSelectElement>('#labelAccount'), had = sel.value, html = accountOptions(appState.localAccounts);
  if (sel.dataset.html === html) return;
  sel.dataset.html = html; sel.innerHTML = html;
  if (appState.localAccounts.some(a => a.pub === had)) sel.value = had;
  if ($<HTMLDetailsElement>('#labelMineBox').open) void drawMine();
}

export function wireLabels(): void {
  drawFilter();
  drawRefused();
  $('#btnRefuse').addEventListener('click', () => {
    const input = $<HTMLInputElement>('#refuseCid');
    void refuse(input.value.trim(), true).then(ok => { if (ok) input.value = ''; });
  });
  $('#labelRefused').addEventListener('click', e => {
    const cid = (e.target as HTMLElement).closest<HTMLElement>('[data-allow]')?.dataset.allow;
    if (cid) void refuse(cid, false);
  });
  $('#labelFilter').addEventListener('change', e => {
    const t = e.target as HTMLSelectElement | HTMLInputElement, f = wallet.labelFilter(), { filter, from } = t.dataset;
    if (filter === 'self') f.self = t.value as LabelAction;
    else if (filter) f.labels[filter as Label].action = t.value as LabelAction;
    else if (from) f.labels[from as Label].from = Math.max(LABELS_FEW, Math.floor(Number(t.value)) || 0);
    wallet.setLabelFilter(f);
    if (from) t.value = String(wallet.labelFilter().labels[from as Label].from);
  });
  $('#labelHidden').addEventListener('click', e => {
    const pub = (e.target as HTMLElement).closest<HTMLElement>('[data-unhide]')?.dataset.unhide, f = wallet.labelFilter();
    if (pub) { wallet.setLabelFilter({ ...f, accounts: without(f, pub) }); drawFilter(); }
  });
  $('#labelMineBox').addEventListener('toggle', () => { if ($<HTMLDetailsElement>('#labelMineBox').open) void drawMine(); });
  $('#labelAccount').addEventListener('change', () => void drawMine());
  $('#labelMine').addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-on]');
    if (!b) return;
    const { on, label, kind, of } = b.dataset;
    b.disabled = true;
    wallet.label($<HTMLSelectElement>('#labelAccount').value, kind === 'account' ? { account: of! } : { file: of! }, label as Label, on === 'true')
      .then(() => { toast(on === 'true' ? 'Said again, for 180 days from now' : 'Taken back. The numbers follow the next day.', 'success'); return drawMine(); }, (err: Error) => { toast(err.message, 'error'); b.disabled = false; });
  });
}
