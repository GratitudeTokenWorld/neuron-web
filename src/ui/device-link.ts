/**
 * Adding another phone or computer (app/device-link.ts), on both sides: the code and the approval on the device that has the account, the name, the PIN and the code to
 * compare on the new one, which comes here by `#link=` in the address. What either screen says of the other device is shown as text only.
 */
import qrcode from 'qrcode-generator';
import type { DeviceCode, DeviceRequest } from '../api/wallet-api';
import { refreshAccount } from './account-tab';
import { refreshDevices } from './devices';
import { knowDevice } from './known-devices';
import { $, cpBtn, escHtml, toast } from './dom';
import { personAt } from './person';
import { requirePin } from './pin';
import { appState, isRunning, wallet } from './state';

const HASH = '#link=';
/** Dark on white with its margin in both themes: cameras want it so. */
export function qrSvg(text: string): string {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  const n = qr.getModuleCount(), margin = 4, size = n + 2 * margin;
  let path = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) path += `M${x + margin} ${y + margin}h1v1h-1z`;
  return `<svg class="link-qr" viewBox="0 0 ${size} ${size}" role="img" aria-label="Code for the other device" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

const buttons = (...b: Array<[id: string, text: string, main?: boolean]>): string => `<div class="btn-group">${b.map(([id, text, main]) => `<button class="btn ${main ? 'btn-primary' : 'btn-outline'}" id="${id}">${text}</button>`).join('')}</div>`;
const local = (host: string): boolean => /^(localhost|127(\.\d+){3}|\[::1\])(:|$)/.test(host);
export const codeHtml = (link: string, until: number, host: string): string => `
  <div class="card-title">Add a phone or another computer</div>
  <p class="vote-text">Scan this with the camera of the other device, and open what it shows.</p>
  ${qrSvg(link)}
  <p class="vote-text">Or open this link there: ${cpBtn(link)} <span class="hash" id="linkText">${escHtml(link)}</span></p>
  ${local(host) ? '<p class="vote-text" style="color:var(--danger)">This page is only on this computer, so another device cannot open the link. Open the app at its public address first.</p>' : ''}
  <p class="vote-text">Good until ${new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Show it to nobody else: who has it can ask to be added.</p>
  ${buttons(['linkCancel', 'Cancel'])}`;
export const approveHtml = (r: DeviceRequest, account: string): string => `
  <div class="card-title">Add <strong>${escHtml(r.name)}</strong> to ${escHtml(account)}?</div>
  <p class="vote-text">Look at the other device. Does it show this code?</p>
  <p class="link-code" id="linkCode">${escHtml(r.code)}</p>
  <p class="vote-text">If it shows another code, or none, somebody else is asking: say No.</p>
  ${buttons(['linkYes', 'Yes, add it', true], ['linkNo', 'No'])}`;
/** `own`: the person's own account here, if there is one. */
export const joinHtml = (account: string, name: string, own?: string): string => `
  <div class="card-title">Add this device to <strong>${escHtml(account)}</strong>?</div>
  <p class="vote-text">Only if you showed the code yourself. This device gets a balance of its own. What it earns by storing files goes to <strong>${escHtml(account)}</strong>, who can also cut it off, and then gets what it holds. Private files you store here open only here: if you lose this device, they are lost too.</p>
  ${own ? `<p class="vote-text">Your own account <strong>${escHtml(own)}</strong> stays here, apart from it.</p>` : ''}
  <div class="form-group"><label class="form-label" for="linkName">Name of this device</label><input type="text" class="form-input" id="linkName" maxlength="32" autocapitalize="none" autocomplete="off" value="${escHtml(name)}" /></div>
  <p class="vote-text" id="linkStatus" role="alert"></p>
  ${buttons(['linkJoin', 'Go on', true], ['linkCancel', 'Cancel'])}`;
export const waitHtml = (code: string): string => `
  <div class="card-title">Approve it on your other device</div>
  <p class="vote-text">It shows this code too:</p>
  <p class="link-code" id="linkCode">${escHtml(code)}</p>
  <p class="vote-text"><span class="spinner"></span> Waiting for your answer there…</p>
  ${buttons(['linkCancel', 'Cancel'])}`;

/** phone, phone-2, … */
export function freeName(name: string, taken: readonly string[]): string {
  let n = 1, free = name;
  while (taken.includes(free)) free = `${name}-${++n}`;
  return free;
}

/** Ends what the window is waiting for; one thing at a time. */
let going: AbortController | undefined;
function show(html: string): void { $('#linkBody').innerHTML = html; $('#linkModal').classList.add('active'); }
function close(): void { going?.abort(); going = undefined; $('#linkModal').classList.remove('active'); $('#linkBody').innerHTML = ''; }
/** The window's next answer: the id of the button pressed. */
const pressed = (signal: AbortSignal): Promise<string> => new Promise(done => {
  $('#linkBody').addEventListener('click', e => { const b = (e.target as HTMLElement).closest('button[id]'); if (b) done(b.id); }, { signal });
  signal.addEventListener('abort', () => done('linkCancel'));
});

async function addOther(pub: string, account: string): Promise<void> {
  close();
  const mine = going = new AbortController(), { signal } = mine;
  try {
    const c: DeviceCode = await wallet.newDeviceCode(pub);
    show(codeHtml(`${location.origin}${location.pathname}${HASH}${c.code}`, c.until, location.host));
    void pressed(signal).then(id => { if (id === 'linkCancel' && going === mine) close(); });
    const r = await wallet.awaitDevice(c, signal);
    show(approveHtml(r, account));
    if (await pressed(signal) !== 'linkYes') { if (!signal.aborted) void wallet.refuseDevice(c).catch(() => {}); toast('Not added', 'info'); return; }
    $('#linkModal').classList.remove('active');   // the PIN dialog may be needed again
    if (!await requirePin({ pub })) { void wallet.refuseDevice(c).catch(() => {}); return; }
    if (signal.aborted) return;
    const added = await wallet.approveDevice(c, r);
    knowDevice(added.pub);
    toast(`${added.username} can go on now`, 'success');
  } catch (e) { if (!signal.aborted) toast(`Device not added: ${(e as Error).message}`, 'error'); }
  finally { if (going === mine) close(); refreshDevices(); }
}

async function joinHere(code: string): Promise<void> {
  close();
  const mine = going = new AbortController(), { signal } = mine;
  for (const end = Date.now() + 30_000; !isRunning() && Date.now() < end;) await new Promise(ok => setTimeout(ok, 200));
  try {
    const { pub, username, taken } = await wallet.whoseCode(code), own = appState.localAccounts.find(a => !a.isDevice)?.username;
    if (signal.aborted) return;
    let name = freeName(/Mobi|Android|iPhone|iPad/.test(navigator.userAgent) ? 'phone' : 'computer', taken), why = '';
    for (;;) {
      show(joinHtml(username ?? `${pub.slice(0, 12)}…`, name, own));
      $('#linkStatus').textContent = why;
      if (await pressed(signal) !== 'linkJoin') return;
      name = $<HTMLInputElement>('#linkName').value;
      try {
        const done = await wallet.joinAccount({ code, name, person: personAt($('#linkStatus')), signal, onCode: c => { if (signal.aborted) return; show(waitHtml(c)); void pressed(signal).then(() => mine.abort()); } });
        toast(`This device is ${done.username}`, 'success');
        refreshAccount();
        return;
      } catch (e) {
        if (signal.aborted) return;
        why = (e as Error).message;
        if ((e as { code?: string }).code !== 'INVALID_INPUT' && (e as { code?: string }).code !== 'NOT_ENOUGH_RELAYS') throw e;   // the same code, with another name or a little later
      }
    }
  } catch (e) { if (!signal.aborted) toast(`Device not added: ${(e as Error).message}`, 'error'); }
  finally { if (going === mine) close(); }
}

/** The code is in the address, where the browser would keep it in its history. */
function fromAddress(): void {
  if (!location.hash.startsWith(HASH)) return;
  const code = location.hash.slice(HASH.length);
  history.replaceState(null, '', location.pathname + location.search);
  void joinHere(code);
}

export function wireDeviceLink(): void {
  $('#btnLinkDevice').addEventListener('click', async () => {
    const main = appState.localAccounts.find(a => !a.isDevice && a.pub === $<HTMLSelectElement>('#deviceMain').value);
    if (!main) { toast('Choose a main account', 'error'); return; }
    if (await requirePin(main)) await addOther(main.pub, main.username);
  });
  window.addEventListener('hashchange', fromAddress);
  fromAddress();
}
