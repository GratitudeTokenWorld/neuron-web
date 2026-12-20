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
import { refreshTxAssets } from './transfer-view';
import { engineSigner } from './wallet';

export function wireTransfer(): void {
  $<HTMLSelectElement>('#txFrom').addEventListener('change', refreshTxAssets);
  $<HTMLSelectElement>('#txAsset').addEventListener('change', () => {
    const isUnit = $<HTMLSelectElement>('#txAsset').value === '__unit__';
    ($('#txAmountLabel') as HTMLElement).textContent = isUnit ? 'Amount (UNIT)' : 'Amount (tokens)';
    $<HTMLInputElement>('#txAmount').placeholder = isUnit ? '0.001' : '1';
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
