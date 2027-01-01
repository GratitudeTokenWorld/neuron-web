/** Devices of a person's account: add one here, approve a server's pasted request, list, revoke. What happens is app/devices.ts; another phone or computer: ui/device-link.ts. */
import { formatUNIT } from '../api/neuronchain-api';
import { $, cpBtn, escHtml, toast } from './dom';
import { knowDevice, unknownDevices } from './known-devices';
import { addLog } from './log';
import { requirePin } from './pin';
import { api, appState, wallet } from './state';

const mains = () => appState.localAccounts.filter(a => !a.isDevice);
const chosenMain = () => mains().find(a => a.pub === $<HTMLSelectElement>('#deviceMain').value);

const unknownOf = (main: string) => unknownDevices(api.listDevices(main), p => appState.localAccounts.some(a => a.pub === p));
/** Asked about since the page opened. */
const told = new Set<string>();
/** Says once that a device was added elsewhere; the list goes on asking until it is answered. */
export function noticeDevices(): void {
  for (const m of mains()) for (const d of unknownOf(m.pub)) {
    if (told.has(d.pub)) continue;
    told.add(d.pub);
    const text = `${d.label}.${m.username} is a device of your account. Not yours? Revoke it in the Accounts tab.`;
    toast(text, 'info');
    addLog(text, 'warn');
  }
}

export function refreshDevices(): void {
  const card = $('#devicesCard') as HTMLElement;
  const ms = mains();
  card.style.display = ms.length ? '' : 'none';
  if (!ms.length) return;
  const sel = $<HTMLSelectElement>('#deviceMain');
  const opts = ms.map(a => `<option value="${escHtml(a.pub)}">${escHtml(a.username)}</option>`).join('');
  if (sel.innerHTML !== opts) { const v = sel.value; sel.innerHTML = opts; if (ms.some(a => a.pub === v)) sel.value = v; }
  const ask = new Set(ms.flatMap(m => unknownOf(m.pub)).map(d => d.pub));
  const rows = ms.flatMap(m => api.listDevices(m.pub).map(d => `<tr>
        <td>${escHtml(`${d.label}.${m.username}`)}${ask.has(d.pub) ? `<br><strong>Added somewhere else. Is it yours?</strong> <button class="btn btn-outline btn-my-device" data-sub="${escHtml(d.pub)}">Yes</button> If not, revoke it.` : ''}</td>
        <td>${formatUNIT(d.balance)} UNIT</td>
        <td>${d.cutAt !== undefined ? `<span style="color:var(--text-dim)">revoked at #${d.cutAt}</span>` : 'active'}</td>
        <td>${d.cutAt !== undefined ? '' : `<button class="btn btn-outline btn-revoke-device" data-main="${escHtml(m.pub)}" data-sub="${escHtml(d.pub)}">Revoke</button>`}</td>
      </tr>`));
  const html = rows.join('') || '<tr><td colspan="4" style="color:var(--text-dim);text-align:center;">No devices yet.</td></tr>';
  const tbody = $('#deviceList');
  if (tbody.innerHTML !== html) tbody.innerHTML = html;
}

/** The pasted request without the line breaks a terminal's copy adds; the format itself stays strict. */
const pastedRequest = () => $<HTMLTextAreaElement>('#joinRequest').value.replace(/[\r\n]+/g, '').trim();

/** What the owner is about to approve: checked before the PIN, and nothing is signed here. */
function showJoinRequest(): void {
  const text = pastedRequest(), check = $('#joinCheck'), btn = $<HTMLButtonElement>('#btnAnswerJoin');
  btn.disabled = true;
  $('#joinAnswer').innerHTML = check.innerHTML = '';
  if (!text) return;
  try {
    const r = wallet.readServerRequest(text);
    check.innerHTML = `Name: <strong>${escHtml(r.name)}</strong><br>Code: <strong class="mono" id="joinCode">${escHtml(r.code)}</strong><br><span style="color:var(--text-dim)">Approve only if the server shows the same code. If somebody sent you this request, or reads you its code, do not approve it.</span>`;
    btn.disabled = false;
  } catch (e) { check.innerHTML = `<span style="color:var(--danger)">${escHtml((e as Error).message)}</span>`; }
}

export function wireDevices(): void {
  $('#joinRequest').addEventListener('input', showJoinRequest);
  $('#btnAnswerJoin').addEventListener('click', async () => {
    const main = chosenMain();
    if (!main) { toast('Choose a main account', 'error'); return; }
    const text = pastedRequest();   // what was on screen when approved, not what is there after the PIN
    if (!await requirePin(main)) return;
    try {
      const { answer, username, pub } = await wallet.approveServer(main.pub, text);
      knowDevice(pub);
      $('#joinAnswer').innerHTML = `<label class="form-label" for="joinAnswerText">Answer for ${escHtml(username)}: paste it on the server</label>
      <textarea class="form-input" id="joinAnswerText" rows="4" readonly>${escHtml(answer)}</textarea>${cpBtn(answer)}`;
      toast(`Server ${username} approved`, 'success');
    } catch (e) { toast(`Not approved: ${(e as Error).message}`, 'error'); }
  });

  $('#btnAddDevice').addEventListener('click', async () => {
    const main = chosenMain(), label = $<HTMLInputElement>('#deviceLabel');
    if (!main) { toast('Choose a main account', 'error'); return; }
    if (!await requirePin(main)) return;
    try {
      const { username } = await wallet.addDevice(main.pub, label.value.trim().toLowerCase());
      toast(`Device ${username} added`, 'success');
      label.value = '';
      refreshDevices();
    } catch (e) { toast(`Device not added: ${(e as Error).message}`, 'error'); }
  });

  $('#deviceList').addEventListener('click', async (e) => {
    const mine = (e.target as HTMLElement).closest('.btn-my-device') as HTMLButtonElement | null;
    if (mine?.dataset.sub) { knowDevice(mine.dataset.sub); refreshDevices(); return; }
    const btn = (e.target as HTMLElement).closest('.btn-revoke-device') as HTMLButtonElement | null;
    const main = mains().find(a => a.pub === btn?.dataset.main);
    if (!btn || !main || !btn.dataset.sub || !await requirePin(main)) return;
    btn.disabled = true;   // the referees are asked first (D25)
    try {
      await wallet.revokeDevice(main.pub, btn.dataset.sub);
      toast('Device revoked; its balance and NFTs move to the main account', 'success');
      refreshDevices();
    } catch (err) { toast(`Not revoked: ${(err as Error).message}`, 'error'); btn.disabled = false; }
  });
}
