/** Account recovery by face and PIN, or by backup key. What happens is app/recovery.ts; this shows it. */
import { writeReloadLog } from '../core/reload-monitor';
import { refreshAccount } from './account-tab';
import { $, escHtml, toast } from './dom';
import { addLog } from './log';
import { personAt, showRefusal } from './person';
import { api, appState, wallet } from './state';
import { refreshTransfer } from './transfer-view';
import { didFor } from './visit-bar';

function finishRecovery(): void {
  appState.isRecovering = false;
  if (appState.pendingGenerationReset) {
    appState.pendingGenerationReset = false;
    toast('Network reset received - reloading...', 'info');
    writeReloadLog('generation:reset after face recovery');
    setTimeout(() => location.reload(), 800);
  }
}

const recovered = (username: string): void => {
  $('#recoverStatus').innerHTML = `<div style="margin-top:8px;"><span style="color:var(--success);font-weight:600;">Account recovered: ${escHtml(username)}</span></div>`;
  toast(`Recovered: ${username}`, 'success');
  didFor('account');
  refreshAccount(); refreshTransfer();
};
const refused = (e: unknown): void => {
  addLog(`Not recovered: ${(e as Error).message}`, 'warn');
  showRefusal($('#recoverStatus'), e, api.network);
};
const typedName = (): string => $<HTMLInputElement>('#recoverUsername').value.trim().toLowerCase();

export function wireRecovery(): void {
  $('#btnRecoverFace').addEventListener('click', async () => {
    const btn = $<HTMLButtonElement>('#btnRecoverFace'), name = typedName();
    if (!name) { toast('Enter your username', 'error'); return; }
    appState.isRecovering = true;
    btn.disabled = true;
    try { await wallet.recover(name, personAt($('#recoverStatus'))); recovered(name); }
    catch (e) { refused(e); }
    finally { finishRecovery(); btn.disabled = false; }
  });

  $('#btnToggleKeyRecover').addEventListener('click', () => {
    const section = $('#keyRecoverSection');
    section.style.display = section.style.display === 'none' ? 'block' : 'none';
  });
  $('#btnRecoverKeys').addEventListener('click', async () => {
    const name = typedName();
    try { await wallet.importBackupKey(name, $<HTMLTextAreaElement>('#recoverKeyPair').value); recovered(name); }
    catch (e) { refused(e); }
  });
}
