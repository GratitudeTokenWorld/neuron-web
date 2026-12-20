/**
 * Transfer tab actions: asset selector and send.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { formatUNIT } from '../core/dag-block';
import { parseUnitAmount } from './amount';
import { $, toast } from './dom';
import { addLog } from './log';
import { requirePin } from './pin';
import { appState, node } from './state';
import { refreshTab } from './tabs';
import { refreshPendingSends, refreshTxAssets } from './transfer-view';
import { engineSigner } from './wallet';

export function wireTransfer(): void {
  $<HTMLSelectElement>('#txFrom').addEventListener('change', refreshTxAssets);
  $<HTMLSelectElement>('#txAsset').addEventListener('change', () => {
    const isUnit = $<HTMLSelectElement>('#txAsset').value === '__unit__';
    ($('#txAmountLabel') as HTMLElement).textContent = isUnit ? 'Amount (UNIT)' : 'Amount (tokens)';
    $<HTMLInputElement>('#txAmount').placeholder = isUnit ? '0.001' : '1';
  });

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
    const r = await node.recallSend(sender.pub, btn.dataset.send, engineSigner(sender));
    if (r.block) {
      toast(`Recalled ${formatUNIT(Number(r.block.amount ?? 0n))} UNIT`, 'success');
      addLog(`Recall: ${formatUNIT(Number(r.block.amount ?? 0n))} UNIT back to ${sender.username}`, 'success');
      refreshTab();
    } else {
      const when = r.eligibleAt ? ` — a referee allows it from ${new Date(r.eligibleAt).toLocaleString()}` : '';
      toast(`Recall refused: ${r.error}${when}`, 'error');
      addLog(`Recall refused: ${r.error}${when}`, 'error');
      btn.disabled = false;
      refreshPendingSends();
    }
  });

  $('#btnSendTx').addEventListener('click', async () => {
    const fromPub = $<HTMLSelectElement>('#txFrom').value;
    const assetId = $<HTMLSelectElement>('#txAsset').value;
    const to = $<HTMLInputElement>('#txTo').value.trim();
    const amountInput = $<HTMLInputElement>('#txAmount').value;
    if (!fromPub || !to || !amountInput) { toast('Fill all fields', 'error'); return; }

    const sender = appState.localAccounts.find((a) => a.pub === fromPub);
    if (!sender) { toast('Sender not found', 'error'); return; }

    // PIN required for all transfers
    if (!await requirePin(sender)) return;

    // G1: the recipient's record is no longer gossiped to everyone — resolve it
    // on demand (local ledger/cache hit first, then relay /resolve + verify).
    if (!(await node.resolveAccount(to.toLowerCase()))) { toast('Recipient not found', 'error'); return; }

    if (assetId === '__unit__') {
      const amount = parseUnitAmount(amountInput);
      if (amount === undefined) { toast('Invalid amount', 'error'); return; }
      await node.checkpointBeforeSend(sender.pub, engineSigner(sender), amount);   // D19: best effort
      const result = await node.ledger.createSend(sender.pub, to.toLowerCase(), amount, engineSigner(sender));
      if (result.error) { toast(result.error, 'error'); return; }
      const sub = await node.submitBlock(result.block!);
      if (sub.success) {
        toast(`Sent ${formatUNIT(amount)} UNIT to ${to}`, 'success');
        addLog(`Send: ${formatUNIT(amount)} UNIT to ${to}`, 'success');
        $<HTMLInputElement>('#txAmount').value = '';
        $<HTMLInputElement>('#txTo').value = '';
        refreshTab();
      } else { toast(`Failed: ${sub.error}`, 'error'); }
    } else {
      // Token transfer via contract call
      const amount = parseInt(amountInput, 10);
      if (!amount || amount <= 0) { toast('Invalid amount', 'error'); return; }
      const contract = node.ledger.contracts.get(assetId);
      if (!contract) { toast('Contract not found', 'error'); return; }
      const sym = String((contract.state as Record<string, unknown>).symbol ?? '');
      // Always pass pub key so balances are keyed consistently (resolved above)
      const toPub = node.ledger.resolveToPublicKey(to.toLowerCase()) ?? to;
      const result = await node.ledger.createCall(sender.pub, assetId, 'transfer', [toPub, amount], sender.keys);
      if (!result.block) { toast(`Error: ${result.error}`, 'error'); return; }
      const sub = await node.submitBlock(result.block);
      if (sub.success) {
        toast(`Sent ${amount} ${sym} to ${to}`, 'success');
        addLog(`Token transfer: ${amount} ${sym} to ${to}`, 'success');
        $<HTMLInputElement>('#txAmount').value = '';
        $<HTMLInputElement>('#txTo').value = '';
        refreshTab();
      } else { toast(`Failed: ${sub.error}`, 'error'); }
    }
  });
}
