/**
 * Devices = sub-accounts (engine/core/sub-accounts.ts; Lucian 2026-12-20):
 * each device its own key and chain, named `label.main`, all one human. The
 * main key creates and revokes them; revoking cuts the device's chain at the
 * head this node holds, cosigned by the referees (D25), and sweeps its balance to the main, which then collects its NFTs (node/claims.ts). Minimal: create on
 * THIS device, approve a server's pasted request (engine/core/join-request.ts), list, revoke. Linking another physical device (QR) is not built.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { buildAccount } from '../core/account';
import { formatUNIT } from '../core/dag-block';
import { generateKeyPair } from '../core/crypto';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { isValidLabel, subAccountName } from '../engine/core/sub-accounts';
import { joinFingerprint, parseJoinRequest } from '../engine/core/join-request';
import { $, cpBtn, escHtml, toast } from './dom';
import { addLog } from './log';
import { requirePin } from './pin';
import { appState, node } from './state';
import { engineSigner, saveWallet } from './wallet';

const mains = () => appState.localAccounts.filter(a => !node.ledger.isSubAccount(a.pub));

export function refreshDevices(): void {
  const card = $('#devicesCard') as HTMLElement;
  const ms = mains();
  card.style.display = ms.length ? '' : 'none';
  if (!ms.length) return;
  const sel = $<HTMLSelectElement>('#deviceMain');
  const opts = ms.map(a => `<option value="${escHtml(a.pub)}">${escHtml(a.username)}</option>`).join('');
  if (sel.innerHTML !== opts) { const v = sel.value; sel.innerHTML = opts; if (ms.some(a => a.pub === v)) sel.value = v; }
  const rows: string[] = [];
  for (const m of ms) {
    for (const s of node.ledger.subAccountsOf(m.pub)) {
      const name = subAccountName(m.username, s.label) ?? s.label;
      const revoked = s.cutIndex !== undefined;
      rows.push(`<tr>
        <td>${escHtml(name)}</td>
        <td>${formatUNIT(s.balance)} UNIT</td>
        <td>${revoked ? `<span style="color:var(--text-dim)">revoked at #${s.cutIndex}</span>` : 'active'}</td>
        <td>${revoked ? '' : `<button class="btn btn-outline btn-revoke-device" data-main="${escHtml(m.pub)}" data-sub="${escHtml(s.pub)}">Revoke</button>`}</td>
      </tr>`);
    }
  }
  const html = rows.join('') || '<tr><td colspan="4" style="color:var(--text-dim);text-align:center;">No devices yet.</td></tr>';
  const tbody = $('#deviceList');
  if (tbody.innerHTML !== html) tbody.innerHTML = html;
}

/** The pasted request without the line breaks a terminal's copy adds; the format itself stays strict. */
const pastedRequest = () => $<HTMLTextAreaElement>('#joinRequest').value.replace(/[\r\n]+/g, '').trim();

/** What the owner is about to approve: checked before the PIN, and nothing is signed here. */
function showJoinRequest(): void {
  const text = pastedRequest();
  const { request, error } = parseJoinRequest(text);
  const wrongNet = request && request.network !== node.ledger.network ? `This server is on ${request.network}; you are on ${node.ledger.network}.` : undefined;
  $('#joinCheck').innerHTML = !text ? ''
    : !request ? `<span style="color:var(--danger)">This is not a server request (${escHtml(error ?? '')}). Copy the whole line the server printed.</span>`
    : wrongNet ? `<span style="color:var(--danger)">${escHtml(wrongNet)}</span>`
    : `Name: <strong>${escHtml(request.label)}</strong><br>Code: <strong class="mono" id="joinCode">${escHtml(joinFingerprint(request.child))}</strong><br><span style="color:var(--text-dim)">Approve only if the server shows the same code.</span>`;
  $<HTMLButtonElement>('#btnAnswerJoin').disabled = !request || wrongNet !== undefined;
  $('#joinAnswer').innerHTML = '';
}

export function wireDevices(): void {
  $('#joinRequest').addEventListener('input', showJoinRequest);
  $('#btnAnswerJoin').addEventListener('click', async () => {
    const main = mains().find(a => a.pub === $<HTMLSelectElement>('#deviceMain').value);
    if (!main) { toast('Choose a main account', 'error'); return; }
    const text = pastedRequest();   // what was on screen when approved, not what is there after the PIN
    if (!await requirePin(main)) return;
    const r = node.ledger.answerJoinRequest(main.pub, engineSigner(main), text);
    if (!r.answer || !r.request) { toast(`Not approved: ${r.error}`, 'error'); return; }
    const name = subAccountName(main.username, r.request.label) ?? r.request.label;
    $('#joinAnswer').innerHTML = `<label class="form-label" for="joinAnswerText">Answer for ${escHtml(name)}: paste it on the server</label>
      <textarea class="form-input" id="joinAnswerText" rows="4" readonly>${escHtml(r.answer)}</textarea>${cpBtn(r.answer)}`;
    toast(`Server ${name} approved`, 'success');
    addLog(`Server ${name} approved; it joins once it has the answer`, 'success');
  });

  $('#btnAddDevice').addEventListener('click', async () => {
    const main = mains().find(a => a.pub === $<HTMLSelectElement>('#deviceMain').value);
    const label = $<HTMLInputElement>('#deviceLabel').value.trim().toLowerCase();
    if (!main) { toast('Choose a main account', 'error'); return; }
    if (!isValidLabel(label)) { toast('Device name: lowercase letters, digits and hyphens', 'error'); return; }
    if (!await requirePin(main)) return;
    const keys = await generateKeyPair();
    const child = engineKeysFromAppPrivate(keys.priv);
    const r = node.ledger.createSubAccount(main.pub, engineSigner(main), child, label);
    if (!r.block) { toast(`Device not added: ${r.error}`, 'error'); return; }
    const name = subAccountName(main.username, label)!;
    // Into the wallet BEFORE publishing: a published genesis whose key this device lost is a device nobody holds.
    // The device answers to its human's PIN: the main's salt and verifier (no key blob of its own).
    const pin = main as typeof main & { pinSalt?: string; pinVerifier?: string };
    appState.localAccounts.push({
      ...buildAccount(name, child.pub, main.faceMapHash, { pinSalt: pin.pinSalt, pinVerifier: pin.pinVerifier }), keys, balance: 0,
    });
    node.addLocalKey(child.pub, keys);
    await saveWallet();
    await node.submitBlock(r.block);
    toast(`Device ${name} added`, 'success');
    addLog(`Device sub-account ${name} created`, 'success');
    $<HTMLInputElement>('#deviceLabel').value = '';
    refreshDevices();
  });

  $('#deviceList').addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('.btn-revoke-device') as HTMLButtonElement | null;
    if (!btn) return;
    const main = mains().find(a => a.pub === btn.dataset.main);
    if (!main || !btn.dataset.sub) return;
    if (!await requirePin(main)) return;
    btn.disabled = true;   // the referees are asked first (D25)
    const r = await node.revokeSub(main.pub, btn.dataset.sub, engineSigner(main)).finally(() => { btn.disabled = false; });
    if (!r.block) { toast(`Not revoked: ${r.error}`, 'error'); return; }
    toast('Device revoked; its balance and NFTs move to the main account', 'success');
    addLog(`Device revoked at #${r.block.cutIndex}`, 'success');
    refreshDevices();
  });
}
