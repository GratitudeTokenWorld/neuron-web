/**
 * Chain tab render.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { VERIFICATION_MINT_AMOUNT, formatUNIT } from '../core/dag-block';
import { type AnyBlock, type ExplorerBlock, blockAccount, blockAmount, storageCapacityText } from './blocks';
import { $, copyBtn, escHtml } from './dom';
import { resolveName } from './names';
import { node } from './state';

export function refreshChain() {
  const s = node.ledger.getStats();
  const ns = node.getStats();
  const chainBytes = node.ledger.estimateBlockchainSizeBytes();
  const chainSize = chainBytes >= 1_073_741_824
    ? `${(chainBytes / 1_073_741_824).toFixed(2)} GB`
    : `${(chainBytes / 1_048_576).toFixed(2)} MB`;
  $('#chainStats').innerHTML = `
    <div class="stat-item"><div class="stat-label">Network</div><div class="stat-value">${s.network}</div></div>
    <div class="stat-item"><div class="stat-label">Peers</div><div class="stat-value">${ns.peerCount}</div></div>
    <div class="stat-item"><div class="stat-label">Chain Size</div><div class="stat-value">${chainSize}</div></div>
    <div class="stat-item"><div class="stat-label">Accounts</div><div class="stat-value">${s.totalAccounts}</div></div>
    <div class="stat-item"><div class="stat-label">Total Blocks</div><div class="stat-value">${s.totalBlocks}</div></div>
    <div class="stat-item" title="Blocks in chains this node holds that a committee quorum finalized"><div class="stat-label">Final</div><div class="stat-value">${s.finalBlocks}</div></div>
    <div class="stat-item" title="Held blocks past the challenge window with no fraud proof seen"><div class="stat-label">Confirmed</div><div class="stat-value">${s.confirmedBlocks}</div></div>
    <div class="stat-item" title="Held blocks still inside the challenge window"><div class="stat-label">Pending</div><div class="stat-value">${s.pendingBlocks}</div></div>
    <div class="stat-item"><div class="stat-label">Currency</div><div class="stat-value small">UNIT</div></div>
    <div class="stat-item"><div class="stat-label">Type</div><div class="stat-value small">Block-Lattice DAG</div></div>
  `;

  const blocks = node.ledger.getAllBlocks().slice(0, 15);
  $('#recentBlocks').innerHTML = blocks.length === 0
    ? '<tr><td colspan="5" style="text-align:center;color:var(--text-muted)">No blocks yet</td></tr>'
    : blocks.map((b: ExplorerBlock) => {
        const status = node.ledger.getBlockStatus(b.hash);
        const statusColor = (status === 'final' || status === 'confirmed') ? 'var(--success)' : status === 'rejected' ? 'var(--danger)' : (status as string) === 'conflict' ? 'var(--danger)' : 'var(--warning)';
        return `<tr>
          <td>${copyBtn(b.hash)}</td>
          <td><span class="badge badge-${b.type === 'send' ? 'transfer' : b.type === 'receive' ? 'create' : (b.type as string) === 'deploy' ? 'deploy' : (b.type as string) === 'call' ? 'call' : 'verify'}">${escHtml(b.type)}</span></td>
          <td>${resolveName(blockAccount(b as unknown as AnyBlock))}</td>
          <td>${
            b.type === 'send' ? '-' + formatUNIT(blockAmount(b as unknown as AnyBlock)) :
            b.type === 'receive' ? '+' + formatUNIT(blockAmount(b as unknown as AnyBlock)) :
            b.type === 'open' ? '+' + formatUNIT(VERIFICATION_MINT_AMOUNT) :
            b.type === 'storage-register' || b.type === 'storage-deregister' ? (storageCapacityText(b) ?? '-') :
            '-'
          }</td>
          <td style="color:${statusColor}">${status}</td>
        </tr>`;
      }).join('');
}
