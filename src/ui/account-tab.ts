/**
 * Account tab render: local accounts and the security card.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { formatUNIT } from '../api/neuronchain-api';
import { $, escHtml, jsArg, toast, trunc } from './dom';
import { api, appState, wallet } from './state';
import { refreshTransfer } from './transfer-view';
import { refreshLabels } from './labels';
import { refreshVotes } from './votes';

export function refreshAccount() {
  const tbody = $('#myAccounts');
  tbody.innerHTML = appState.localAccounts.length === 0
    ? '<tr><td colspan="4" style="text-align:center;color:var(--text-muted)">No accounts yet. Create one with FaceID above.</td></tr>'
    : appState.localAccounts.map((acc) => {
        // `pending`: received, but its source is not shown yet (D16): not spendable, so not in the balance.
        const { balance: bal = 0, pending = 0 } = api.getAccount(acc.pub);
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
      void wallet.removeAccount(pub).then(() => {
        refreshAccount();
        refreshTransfer();
        toast(`Account "${acc.username}" removed`, 'info');
      }, (e: Error) => toast(e.message, 'error'));
    });
  });

  const secCard = $('#updateSecurityCard');
  const pinAccounts = appState.localAccounts.filter(a => !a.isDevice);   // a device answers to its main account's PIN
  if (pinAccounts.length > 0) {
    secCard.style.display = '';
    const sel = $<HTMLSelectElement>('#updateSecurityAccount');
    sel.innerHTML = pinAccounts.map(a => `<option value="${escHtml(a.pub)}">${escHtml(a.username)}</option>`).join('');
  } else {
    secCard.style.display = 'none';
  }
  refreshVotes();
  refreshLabels();
}
