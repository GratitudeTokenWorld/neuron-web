/**
 * Account tab render: local accounts and the security card.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { AccountWithKeys } from '../core/account';
import { formatUNIT } from '../core/dag-block';
import { refreshContracts } from './contracts';
import { $, escHtml, jsArg, toast, trunc } from './dom';
import { clearPinCache } from './pin';
import { appState, node } from './state';
import { refreshTransfer } from './transfer-view';
import { saveWallet } from './wallet';

export function refreshAccount() {
  const tbody = $('#myAccounts');
  tbody.innerHTML = appState.localAccounts.length === 0
    ? '<tr><td colspan="4" style="text-align:center;color:var(--text-muted)">No accounts yet. Create one with FaceID above.</td></tr>'
    : appState.localAccounts.map((acc) => {
        const bal = node.ledger.getAccountBalance(acc.pub);
        // Received credit whose source is not yet shown (D16): not spendable, so not in the balance.
        const pending = node.ledger.getPendingCredit(acc.pub);
        const pendingHtml = pending > 0
          ? ` <span class="pending-credit" style="color:var(--text-muted)" title="Received, but the sending block is not yet verified here">(+${formatUNIT(pending)} pending)</span>`
          : '';
        return `<tr>
          <td>${escHtml(acc.username)}</td>
          <td><span class="hash truncate">${escHtml(trunc(acc.pub, 20))}</span></td>
          <td>${formatUNIT(bal)} UNIT${pendingHtml}</td>
          <td style="white-space:nowrap;">
            <button class="btn btn-outline" onclick="navigator.clipboard.writeText('${jsArg(acc.username)}')">Copy</button>
            <button class="btn btn-delete-account" data-pub="${escHtml(acc.pub)}" style="background:var(--danger);color:#fff;margin-left:6px;">Delete</button>
          </td>
        </tr>`;
      }).join('');

  tbody.querySelectorAll('.btn-delete-account').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pub = btn.getAttribute('data-pub')!;
      const acc = appState.localAccounts.find((a) => a.pub === pub);
      if (!acc) return;
      if (!confirm(`Delete account "${acc.username}"? This removes it from your local wallet. You can recover it later with FaceID or key pair.`)) return;
      appState.localAccounts = appState.localAccounts.filter((a) => a.pub !== pub);
      node.localKeys.delete(pub);
      clearPinCache(pub);
      saveWallet();
      refreshAccount();
      refreshTransfer();
      refreshContracts();
      toast(`Account "${acc.username}" removed`, 'info');
    });
  });

  // Show/populate the Update PIN/Face card if any local account has a PIN set
  const secCard = $('#updateSecurityCard');
  const pinAccounts = appState.localAccounts.filter(a => (a as AccountWithKeys & { pinSalt?: string }).pinSalt);
  if (pinAccounts.length > 0) {
    secCard.style.display = '';
    const sel = $<HTMLSelectElement>('#updateSecurityAccount');
    sel.innerHTML = pinAccounts.map(a => `<option value="${escHtml(a.pub)}">${escHtml(a.username)}</option>`).join('');
  } else {
    secCard.style.display = 'none';
  }
}
