/**
 * Transfer tab actions: send and recall.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { formatUNIT, NeuronError, parseUnitAmount } from '../api/neuronchain-api';
import { $, toast } from './dom';
import { addLog } from './log';
import { requirePin } from './pin';
import { api, appState, node } from './state';
import { refreshTab } from './tabs';
import { refreshPendingSends } from './transfer-view';

export function wireTransfer(): void {
  // D21: a payment to an account this device never saw active may never be claimed — say so BEFORE sending.
  const warn = $('#txRecipientWarning') as HTMLElement;
  let warnSeq = 0;
  const checkRecipient = async () => {
    const to = $<HTMLInputElement>('#txTo').value.trim().toLowerCase();
    const seq = ++warnSeq;
    warn.style.display = 'none';
    if (!to) return;
    const rec = await node.resolveAccount(to).catch(() => null);
    if (seq !== warnSeq) return;
    const pub = node.ledger.resolveToPublicKey(to);
    if (!rec || !pub) return;
    if ((node.ledger.getAccountHead(pub)?.index ?? 0) > 0) return;   // seen active here
    const days = Math.round(node.ledger.checkpointPolicy.recallAfterMs / (24 * 3600_000) * 1000) / 1000;
    warn.textContent = `This device has never seen ${to} active. A payment waits until they claim it; if they never do, you can recall it only after ${days} days.`;
    warn.style.display = '';
  };
  $<HTMLInputElement>('#txTo').addEventListener('change', () => { void checkRecipient(); });

  $('#pendingSendList').addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('.btn-recall') as HTMLButtonElement | null;
    if (!btn || btn.disabled) return;
    const sender = appState.localAccounts.find((a) => a.pub === btn.dataset.from);
    if (!sender || !btn.dataset.send) return;
    if (!await requirePin(sender)) return;
    btn.disabled = true;
    try {
      const block = await api.recallPayment({ from: sender.pub, sendHash: btn.dataset.send });
      toast(`Recalled ${formatUNIT(Number(block.amount ?? 0n))} UNIT`, 'success');
      addLog(`Recall: ${formatUNIT(Number(block.amount ?? 0n))} UNIT back to ${sender.username}`, 'success');
      refreshTab();
    } catch (e) {
      const wait = e instanceof NeuronError ? e.retryAfterMs : undefined;
      const when = wait ? ` — a referee allows it from ${new Date(Date.now() + wait).toLocaleString()}` : '';
      toast(`Recall refused: ${(e as Error).message}${when}`, 'error');
      addLog(`Recall refused: ${(e as Error).message}${when}`, 'error');
      btn.disabled = false;
      refreshPendingSends();
    }
  });

  $('#btnSendTx').addEventListener('click', async () => {
    const fromPub = $<HTMLSelectElement>('#txFrom').value;
    const to = $<HTMLInputElement>('#txTo').value.trim();
    const amountInput = $<HTMLInputElement>('#txAmount').value;
    if (!fromPub || !to || !amountInput) { toast('Fill all fields', 'error'); return; }

    const sender = appState.localAccounts.find((a) => a.pub === fromPub);
    if (!sender) { toast('Sender not found', 'error'); return; }

    const amount = parseUnitAmount(amountInput);
    if (amount === undefined) { toast('Invalid amount', 'error'); return; }
    // PIN required for all transfers
    if (!await requirePin(sender)) return;

    const btn = $<HTMLButtonElement>('#btnSendTx');
    btn.disabled = true;   // the relays may be asked first: a second press would pay twice
    try {
      await api.send({ from: sender.pub, to, amount });
      toast(`Sent ${formatUNIT(amount)} UNIT to ${to}`, 'success');
      addLog(`Send: ${formatUNIT(amount)} UNIT to ${to}`, 'success');
      $<HTMLInputElement>('#txAmount').value = '';
      $<HTMLInputElement>('#txTo').value = '';
      refreshTab();
    } catch (e) { toast((e as Error).message, 'error'); } finally { btn.disabled = false; }
  });
}
