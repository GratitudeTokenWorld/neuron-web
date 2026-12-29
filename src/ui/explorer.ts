/**
 * Explorer: block list, sync indicator, account detail, search.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { checkpointFromHex } from '../engine/core/checkpoint';
import { VERIFICATION_MINT_AMOUNT, formatUNIT } from '../core/dag-block';
import { type AnyBlock, type ExplorerBlock, blockAccount, blockAmount, storageCapacityText } from './blocks';
import { $, copyBtn, cpBtn, escHtml, fmtTime, trunc } from './dom';
import { finiteNum } from './format';
import { resolveName, senderDisplay } from './names';
import { node } from './state';

/** The account detail card's HTML: identity, balance (or "—" when we hold none of the chain), NFTs, storage, history. */
export function accountDetailHtml(pub: string): string {
  const acc = node.ledger.getAccountByPub ? node.ledger.getAccountByPub(pub) : undefined;
  const username = acc?.username ?? trunc(pub);
  // "0 UNIT" and "we hold none of this chain" differ, and the second is normal
  // for a stranger (SCREENING.md §5).
  const balanceKnown = node.ledger.knowsAccountBalance(pub);
  const balance = node.ledger.getAccountBalance(pub);
  const chain = node.ledger.getAccountChain(pub);
  const provider = node.ledger.storageProviders.get(pub);

  // NFTs owned (native)
  const nftRows: string[] = [];
  for (const p of node.ledger.getPendingNftsForAccount(pub)) {
    nftRows.push(`<tr><td><span class="hash truncate" title="${escHtml(p.tokenId)}">${escHtml(trunc(p.tokenId, 12))}</span></td><td colspan="3" style="color:var(--warning);">received — the sender's transfer is not shown here yet, so not owned</td></tr>`);
  }
  for (const nft of node.ledger.getNftsOwnedBy(pub)) {
    const name = nft.meta.name ?? '(unnamed)';
    const metaStr = Object.entries(nft.meta).filter(([k]) => k !== 'name').map(([k, v]) => `${k}=${v}`).join(', ') || '-';
    nftRows.push(`<tr><td><span class="hash truncate" title="${escHtml(nft.tokenId)}">${escHtml(trunc(nft.tokenId, 12))}</span></td><td>${escHtml(name)}</td><td style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escHtml(metaStr)}">${escHtml(metaStr)}</td><td><span class="hash truncate" title="${escHtml(nft.contentRef)}">${escHtml(trunc(nft.contentRef, 16))}</span></td></tr>`);
  }

  // Storage. Coerced: a provider record may be a discovered stub built from an
  // unvalidated register block (storage-view.ts).
  const providerCap = finiteNum(provider?.capacityGB);
  const providerScore = finiteNum(provider?.score);
  const providerLatency = finiteNum(provider?.avgLatencyMs);
  const storageHtml = provider ? `
    <div class="card" style="margin-top:0;">
      <div class="card-title">Storage Provider</div>
      <div class="stats-grid">
        <div class="stat-item"><div class="stat-label">Capacity</div><div class="stat-value">${providerCap === undefined ? '&mdash;' : `${providerCap} GB`}</div></div>
        <div class="stat-item"><div class="stat-label">Score</div><div class="stat-value">${providerScore === undefined ? '&mdash;' : providerScore.toFixed(2)}</div></div>
        <div class="stat-item"><div class="stat-label">Avg Latency</div><div class="stat-value">${providerLatency !== undefined && providerLatency > 0 ? providerLatency + ' ms' : '-'}</div></div>
      </div>
    </div>` : '';

  // Block history
  const blockRows = chain.map((b: ExplorerBlock) => {
    const status = node.ledger.getBlockStatus(b.hash);
    const statusColor = (status === 'final' || status === 'confirmed') ? 'var(--success)' : status === 'rejected' ? 'var(--danger)' : 'var(--warning)';
    const typeClass = b.type === 'send' ? 'badge-transfer' : b.type === 'receive' ? 'badge-create' : 'badge-call';
    let detail2 = '-';
    const eb = b as unknown as AnyBlock;
    if (b.type === 'send') detail2 = `→ ${resolveName(String(eb.recipient ?? ''))} ${formatUNIT(blockAmount(eb))} UNIT`;
    else if (b.type === 'receive') detail2 = `← ${senderDisplay(eb)} +${formatUNIT(blockAmount(eb))} UNIT`;
    else if (b.type === 'open') detail2 = `+${formatUNIT(VERIFICATION_MINT_AMOUNT)} UNIT (genesis)`;
    else if (b.type === 'storage-register' || b.type === 'storage-deregister') detail2 = storageCapacityText(b) ?? '-';
    else if ((b.type as string) === 'checkpoint') detail2 = checkpointText(eb);
    return `<tr>
      <td>${copyBtn(b.hash)}</td>
      <td><span class="badge ${typeClass}">${escHtml(b.type)}</span></td>
      <td>${fmtTime(b.timestamp)}</td>
      <td>${detail2}</td>
      <td style="color:${statusColor}">${status}</td>
    </tr>`;
  }).join('');

  return `
    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;">
        <span>${escHtml(username)}</span>
        <span style="font-size:12px;color:var(--text-muted);">${escHtml(trunc(pub, 24))}</span>
      </div>
      <div class="stats-grid" style="margin-bottom:0;">
        <div class="stat-item"><div class="stat-label">Public Key</div><div class="stat-value small">${cpBtn(pub)}${escHtml(trunc(pub, 24))}</div></div>
        <div class="stat-item"><div class="stat-label">UNIT Balance</div><div class="stat-value">${
          balanceKnown
            ? `${formatUNIT(balance)} UNIT`
            : '<span style="color:var(--text-muted)" title="This node holds none of this account&apos;s chain, so its balance is unknown here — not zero.">&mdash;</span>'
        }</div></div>
        <div class="stat-item"><div class="stat-label">Blocks</div><div class="stat-value">${chain.length}</div></div>
        ${acc ? `<div class="stat-item"><div class="stat-label">Generation</div><div class="stat-value">${escHtml(String((acc as unknown as Record<string, unknown>).generation ?? 0))}</div></div>` : ''}
      </div>
    </div>

    ${nftRows.length > 0 ? `<div class="card" style="margin-top:0;">
      <div class="card-title">NFTs</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Token</th><th>Name</th><th>Metadata</th><th>Content</th></tr></thead>
        <tbody>${nftRows.join('')}</tbody>
      </table></div>
    </div>` : ''}

    ${storageHtml}

    <div class="card" style="margin-top:0;">
      <div class="card-title">Block History (${chain.length})</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Hash</th><th>Type</th><th>Time</th><th>Detail</th><th>Status</th></tr></thead>
        <tbody>${blockRows || '<tr><td colspan="5" style="text-align:center;color:var(--text-muted)">No blocks.</td></tr>'}</tbody>
      </table></div>
    </div>`;
}

function showAccountDetail(pub: string) {
  const detail = $('#explorerDetail');
  detail.innerHTML = accountDetailHtml(pub);

  // Switch to explorer tab and scroll to detail
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  $('#tab-explorer').classList.add('active');
  document.querySelector('.tab-btn[data-tab="explorer"]')?.classList.add('active');
  detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/**
 * A network-archive block's balance. It arrives as JSON (bigint as a string or
 * number), so a missing or garbled field must read "—", never "NaN UNIT".
 */
export function unitOrDash(v: unknown): string {
  const n = typeof v === 'bigint' ? Number(v) : typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? `${formatUNIT(n)} UNIT` : '&mdash;';
}

/** An archive block's integer field (index, shard), or "—" — never "NaN". */
export function numOrDash(v: unknown): string {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? String(n) : '&mdash;';
}

const EXPLORER_PAGE_SIZE = 20;
let explorerDisplayCount = EXPLORER_PAGE_SIZE;
let nodeStartedAt = 0;
let lastKnownBlockCount = 0;
let blockCountStableSince = 0;

/** Restart the "syncing…" indicator's clock — called by startNode once the node is up. */
export function resetExplorerSyncTracking(): void {
  nodeStartedAt = Date.now();
  lastKnownBlockCount = 0;
  blockCountStableSince = 0;
}

/** One explorer table row. Exported for explorer.test.ts. */
export function renderExplorerRow(b: ExplorerBlock): string {
  const status = node.ledger.getBlockStatus(b.hash);
  const statusColor = (status === 'final' || status === 'confirmed') ? 'var(--success)' : status === 'rejected' ? 'var(--danger)' : (status as string) === 'conflict' ? 'var(--danger)' : 'var(--warning)';
  const typeClass = b.type === 'send' ? 'badge-transfer' : b.type === 'receive' ? 'badge-create' : 'badge-call';

  let counterparty = '-';
  let amount = '-';
  const eb = b as unknown as AnyBlock;

  if (b.type === 'send') {
    counterparty = resolveName(String(eb.recipient ?? ''));
    amount = formatUNIT(blockAmount(eb));
  } else if (b.type === 'receive') {
    counterparty = senderDisplay(eb);
    amount = formatUNIT(blockAmount(eb));
  } else if (b.type === 'open') {
    amount = formatUNIT(VERIFICATION_MINT_AMOUNT);
  } else if (b.type === 'storage-register' || b.type === 'storage-deregister') {
    amount = storageCapacityText(b) ?? '-';
  }

  return `<tr>
    <td>${copyBtn(b.hash)}</td>
    <td><span class="badge ${typeClass}">${escHtml(b.type)}</span></td>
    <td>${cpBtn(blockAccount(eb))}${resolveName(blockAccount(eb))}</td>
    <td>${counterparty}</td>
    <td>${amount}</td>
    <td style="color:${statusColor}">${status}</td>
  </tr>`;
}

export function refreshExplorer() {
  const allBlocks = node.ledger.getRecentBlocks();
  const blocks = allBlocks.slice(0, explorerDisplayCount);
  const tbody = $('#explorerTxs');
  const loadMoreEl = $('#explorerLoadMore');
  const syncEl = $('#explorerSyncStatus');

  // Sync status indicator
  const stats = node.ledger.getStats();
  const nodeStats = node.getStats();
  const isRunning = nodeStats.status !== 'stopped';
  const total = stats.totalBlocks;
  const accounts = stats.totalAccounts;
  const pending = stats.pendingBlocks;

  // Track when block count stabilizes (no new blocks for 10s = synced)
  if (total !== lastKnownBlockCount) {
    lastKnownBlockCount = total;
    blockCountStableSince = Date.now();
  }
  const stableFor = Date.now() - blockCountStableSince;
  const recentlyStarted = Date.now() - nodeStartedAt < 15000;
  const isSyncing = recentlyStarted || stableFor < 10000;

  if (!isRunning) {
    syncEl.innerHTML = '<span style="color:var(--danger)">Node offline - start node to sync</span>';
  } else if (total === 0 && isSyncing) {
    syncEl.innerHTML = '<span class="spinner"></span> Connecting to relay and syncing...';
  } else if (isSyncing) {
    syncEl.innerHTML = `<span class="spinner"></span> Syncing - ${total} blocks &middot; ${accounts} accounts${pending > 0 ? ` &middot; ${pending} pending` : ''}`;
  } else {
    syncEl.innerHTML = `<span style="color:var(--success)">&#10003;</span> Synced - ${total} blocks &middot; ${accounts} accounts`;
  }

  if (blocks.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-muted)">No blocks yet.</td></tr>';
    loadMoreEl.style.display = 'none';
    return;
  }

  tbody.innerHTML = blocks.map(renderExplorerRow).join('');

  if (allBlocks.length > explorerDisplayCount) {
    loadMoreEl.style.display = 'block';
    loadMoreEl.textContent = `Load more (${explorerDisplayCount} of ${allBlocks.length})`;
  } else {
    loadMoreEl.style.display = 'none';
  }
}

export function wireExplorer(): void {
  $('#explorerLoadMore').addEventListener('click', () => {
    explorerDisplayCount += EXPLORER_PAGE_SIZE;
    refreshExplorer();
  });

  // Global click delegation for account links (rendered anywhere via innerHTML)
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const accountLink = target.closest('.account-link') as HTMLElement | null;
    if (accountLink) { showAccountDetail(accountLink.dataset.pub!); return; }
  });

  $('#btnExplorerSearch').addEventListener('click', async () => {
    const query = $<HTMLInputElement>('#explorerSearch').value.trim().toLowerCase();
    if (!query) return;
    const detail = $('#explorerDetail');

    const block = node.ledger.getBlock(query);
    if (block) {
      const status = node.ledger.getBlockStatus(block.hash);
      // Finality is what this node has seen a committee quorum for; "not seen" is not "not final".
      const finality = node.ledger.isFinal(block.hash) ? 'committee-final' : 'no committee quorum seen';
      detail.innerHTML = `<div class="card"><div class="card-title">Block Detail</div><div class="stats-grid">
      <div class="stat-item"><div class="stat-label">Hash</div><div class="stat-value small">${cpBtn(block.hash)}${escHtml(block.hash)}</div></div>
      <div class="stat-item"><div class="stat-label">Type</div><div class="stat-value small">${escHtml(block.type)}</div></div>
      <div class="stat-item"><div class="stat-label">Account</div><div class="stat-value small">${cpBtn(blockAccount(block as unknown as AnyBlock))}${resolveName(blockAccount(block as unknown as AnyBlock))}</div></div>
      <div class="stat-item"><div class="stat-label">Balance</div><div class="stat-value">${formatUNIT(block.balance)} UNIT</div></div>
      <div class="stat-item"><div class="stat-label">Status</div><div class="stat-value small">${status}</div></div>
      <div class="stat-item"><div class="stat-label">Finality</div><div class="stat-value small">${finality}</div></div>
      <div class="stat-item"><div class="stat-label">Time</div><div class="stat-value small">${fmtTime(block.timestamp)}</div></div>
    </div></div>`;
      return;
    }

    const acc = node.ledger.getAccountByUsername(query);
    if (acc) { showAccountDetail(acc.pub); return; }

    if (node.ledger.getAccountChain(query).length > 0) { showAccountDetail(query); return; }

    // Not known locally — ask the network. The local view is interest-scoped
    // (G1/G2), so misses here are normal, not exceptional.
    detail.innerHTML = '<div class="card" style="color:var(--text-muted);text-align:center;">Searching the network…</div>';

    // A 64-hex query is a block hash → the relays' archive holds every block.
    // The result is signature+hash verified client-side; display-only.
    if (/^[0-9a-f]{64}$/.test(query)) {
      const nb = await node.fetchNetworkBlock(query);
      if (nb) {
        const eb = nb as unknown as AnyBlock;
        detail.innerHTML = `<div class="card"><div class="card-title">Block Detail <span class="badge badge-verify">network archive</span></div><div class="stats-grid">
        <div class="stat-item"><div class="stat-label">Hash</div><div class="stat-value small">${cpBtn(String(nb.hash))}${escHtml(String(nb.hash))}</div></div>
        <div class="stat-item"><div class="stat-label">Type</div><div class="stat-value small">${escHtml(String(nb.type))}</div></div>
        <div class="stat-item"><div class="stat-label">Account</div><div class="stat-value small">${cpBtn(blockAccount(eb))}${resolveName(blockAccount(eb))}</div></div>
        <div class="stat-item"><div class="stat-label">Balance</div><div class="stat-value">${unitOrDash(nb.balance)}</div></div>
        <div class="stat-item"><div class="stat-label">Status</div><div class="stat-value small">archived</div></div>
        <div class="stat-item"><div class="stat-label">Index</div><div class="stat-value">${numOrDash(nb.index)}</div></div>
        <div class="stat-item"><div class="stat-label">Shard</div><div class="stat-value">${numOrDash(nb.shard)}</div></div>
        <div class="stat-item"><div class="stat-label">Time</div><div class="stat-value small">${fmtTime(nb.timestamp)}</div></div>
      </div></div>`;
        return;
      }
    }

    // G1: otherwise resolve as a username/accountId from the relay directory.
    // The record is signature-verified before use.
    const resolved = await node.resolveAccount(query);
    if (resolved) { showAccountDetail(resolved); return; }

    detail.innerHTML = '<div class="card" style="color:var(--text-muted);text-align:center;">No results found.</div>';
  });
}

/** A checkpoint row: its sequence and the credit its cosigners held pending (D19). */
function checkpointText(b: { checkpoint?: unknown }): string {
  try {
    const s = checkpointFromHex(b.checkpoint).statement;
    return `checkpoint #${s.seq}${s.pending > 0n ? ` (${formatUNIT(Number(s.pending))} UNIT pending)` : ''}`;
  } catch { return 'checkpoint'; }
}
