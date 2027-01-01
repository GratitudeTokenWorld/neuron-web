/** Account creation (FaceID mandatory). What happens is app/signup.ts; this shows it. */
import { VERIFICATION_MINT_AMOUNT, formatUNIT } from '../core/dag-block';
import { refreshAccount } from './account-tab';
import { $, escHtml, toast } from './dom';
import { addLog } from './log';
import { personAt, showRefusal } from './person';
import { api, wallet } from './state';
import { offerAfterSignUp } from './storage-provider';
import { refreshTransfer } from './transfer-view';
import { didFor } from './visit-bar';

export function wireAccountCreate(): void {
  $('#btnCreateAccount').addEventListener('click', async () => {
    const statusEl = $('#createStatus'), btn = $<HTMLButtonElement>('#btnCreateAccount');
    btn.disabled = true;
    try {
      const made = await wallet.signUp($<HTMLInputElement>('#newUsername').value, personAt(statusEl));
      statusEl.innerHTML = `<div style="margin-top:12px;">
      <span style="color:var(--success);font-weight:600;">Account created! +${formatUNIT(VERIFICATION_MINT_AMOUNT)} UNIT minted.</span><br>
      <div class="stat-item" style="margin-top:8px;"><div class="stat-label">Username</div><div class="stat-value small" style="user-select:all;">${escHtml(made.username)}</div></div>
      <div class="stat-item" style="margin-top:4px;"><div class="stat-label">Public Key</div><input readonly class="form-input" style="font-size:11px;font-family:monospace;user-select:all;" value="${escHtml(made.pub)}" onclick="this.select()"/></div>
      <div class="stat-item" style="margin-top:4px;"><div class="stat-label">Face Map Hash</div><input readonly class="form-input" style="font-size:11px;font-family:monospace;user-select:all;" value="${escHtml(made.faceMapHash)}" onclick="this.select()"/></div>
      <div class="secret-box" style="margin-top:12px;">
        <div class="warn-text">&#9888; BACKUP KEY - save this secret key as a secondary recovery method.</div>
        <input readonly class="form-input secret-value" style="font-size:12px;font-family:monospace;user-select:all;letter-spacing:1px;cursor:pointer;" value="${escHtml(made.backupKey)}" onclick="this.select();ncCopyToClip(this.value,'Backup key copied')"/>
        <p style="color:var(--text-muted);font-size:11px;margin-top:6px;">Contains your two private keys encoded as Base58. Import via "Recover with Key Pair" on any device.</p>
      </div>
      <p style="font-size:12px;margin-top:10px;line-height:1.7;">Primary recovery: <span style="display:inline-flex;align-items:center;gap:4px;background:rgba(99,102,241,0.15);color:var(--primary-hover);border:1px solid rgba(99,102,241,0.3);border-radius:6px;padding:1px 8px;font-size:11px;font-weight:600;">&#x1F4F7; Face</span> + <span style="display:inline-flex;align-items:center;gap:4px;background:rgba(34,211,238,0.12);color:var(--accent);border:1px solid rgba(34,211,238,0.3);border-radius:6px;padding:1px 8px;font-size:11px;font-weight:600;">&#x1F511; PIN</span> on any device.</p>
      <p style="font-size:12px;margin-top:4px;line-height:1.7;">Backup: <span style="display:inline-flex;align-items:center;gap:4px;background:rgba(16,185,129,0.12);color:var(--success);border:1px solid rgba(16,185,129,0.3);border-radius:6px;padding:1px 8px;font-size:11px;font-weight:600;">&#x1F4CB; Secret Key</span> - paste in the recovery field.</p>
    </div>`;
      toast(`${made.username} created - ${formatUNIT(VERIFICATION_MINT_AMOUNT)} UNIT`, 'success');
      refreshAccount(); refreshTransfer();
      didFor('account');
      void offerAfterSignUp(statusEl, made.pub);
    } catch (e) {
      addLog(`Account not created: ${(e as Error).message}`, 'warn');
      showRefusal(statusEl, e, api.network);
    } finally { btn.disabled = false; }
  });
}
