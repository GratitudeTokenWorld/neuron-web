/**
 * Explorer: block list, sync indicator, account/contract detail, search.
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

/** The account detail card's HTML: identity, balance (or "—" when we hold none of the chain), tokens, NFTs, storage, history. */
export function accountDetailHtml(pub: string): string {
  const acc = node.ledger.getAccountByPub ? node.ledger.getAccountByPub(pub) : undefined;
  const username = acc?.username ?? trunc(pub);
  // "0 UNIT" and "we hold none of this chain" differ, and the second is normal
  // for a stranger (SCREENING.md §5).
  const balanceKnown = node.ledger.knowsAccountBalance(pub);
  const balance = node.ledger.getAccountBalance(pub);
  const chain = node.ledger.getAccountChain(pub);
  const provider = node.ledger.storageProviders.get(pub);

  // Token balances
  const tokenRows: string[] = [];
  for (const [contractId, contract] of node.ledger.contracts) {
    const state = contract.state as Record<string, unknown>;
    if (state.balances && typeof state.balances === 'object' && state.symbol) {
      const balances = state.balances as Record<string, number>;
      const bal = (balances[pub] ?? 0) + (username ? (balances[username] ?? 0) : 0);
      if (bal <= 0) continue;
      tokenRows.push(`<tr><td><a class="explorer-contract-link" style="cursor:pointer;color:var(--primary);text-decoration:underline;" data-contract-id="${escHtml(contractId)}">${escHtml(contract.name)}</a></td><td>${escHtml(String(state.symbol))}</td><td>${bal.toLocaleString()}</td></tr>`);
    }
  }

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

  // Contracts deployed
  const contractRows: string[] = [];
  for (const [contractId, contract] of node.ledger.contracts) {
    if (contract.owner !== pub) continue;
    contractRows.push(`<tr><td><a class="explorer-contract-link" style="cursor:pointer;color:var(--primary);text-decoration:underline;" data-contract-id="${escHtml(contractId)}">${escHtml(contract.name)}</a></td><td><span class="hash truncate">${escHtml(trunc(contractId, 16))}</span></td><td>${fmtTime(contract.deployedAt)}</td></tr>`);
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
    const typeClass = b.type === 'send' ? 'badge-transfer' : b.type === 'receive' ? 'badge-create' : (b.type as string) === 'deploy' ? 'badge-deploy' : 'badge-call';
    let detail2 = '-';
    const eb = b as unknown as AnyBlock;
    if (b.type === 'send') detail2 = `→ ${resolveName(String(eb.recipient ?? ''))} ${formatUNIT(blockAmount(eb))} UNIT`;
    else if (b.type === 'receive') detail2 = `← ${senderDisplay(eb)} +${formatUNIT(blockAmount(eb))} UNIT`;
    else if (b.type === 'open') detail2 = `+${formatUNIT(VERIFICATION_MINT_AMOUNT)} UNIT (genesis)`;
    else if ((b.type as string) === 'deploy' && b.contractData) { try { const d = JSON.parse(b.contractData) as { name?: string }; detail2 = escHtml(d.name || 'contract'); } catch { /**/ } }
    else if ((b.type as string) === 'call' && b.contractData) { try { const d = JSON.parse(b.contractData) as { contractId: string; method: string }; const c = node.ledger.contracts.get(d.contractId); detail2 = `${escHtml(c?.name ?? trunc(d.contractId))}.${escHtml(d.method)}()`; } catch { /**/ } }
    else if ((b.type as string) === 'storage-settle') detail2 = `+${formatUNIT(blockAmount(eb))} UNIT (storage settlement)`;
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

    ${tokenRows.length > 0 ? `<div class="card" style="margin-top:0;">
      <div class="card-title">Token Balances</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Contract</th><th>Symbol</th><th>Balance</th></tr></thead>
        <tbody>${tokenRows.join('')}</tbody>
      </table></div>
    </div>` : ''}

    ${nftRows.length > 0 ? `<div class="card" style="margin-top:0;">
      <div class="card-title">NFTs</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Token</th><th>Name</th><th>Metadata</th><th>Content</th></tr></thead>
        <tbody>${nftRows.join('')}</tbody>
      </table></div>
    </div>` : ''}

    ${contractRows.length > 0 ? `<div class="card" style="margin-top:0;">
      <div class="card-title">Contracts Deployed</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Name</th><th>ID</th><th>Deployed</th></tr></thead>
        <tbody>${contractRows.join('')}</tbody>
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
  const typeClass = b.type === 'send' ? 'badge-transfer' : b.type === 'receive' ? 'badge-create' : (b.type as string) === 'deploy' ? 'badge-deploy' : 'badge-call';

  let counterparty = '-';
  let name = '-';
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
  } else if ((b.type as string) === 'deploy' && b.contractData) {
    try {
      const d = JSON.parse(b.contractData) as { name?: string };
      const cname = escHtml(d.name || 'Unnamed');
      name = `<a class="explorer-contract-link" style="cursor:pointer;color:var(--primary);text-decoration:underline;" data-contract-id="${escHtml(b.hash)}">${cname}</a>`;
    } catch { /* skip */ }
  } else if ((b.type as string) === 'call' && b.contractData) {
    try {
      const d = JSON.parse(b.contractData) as { contractId: string; method: string; args: unknown[] };
      const contract = node.ledger.contracts.get(d.contractId);
      counterparty = `<a class="hash truncate explorer-contract-link" style="cursor:pointer;color:var(--primary);text-decoration:underline;" title="${escHtml(d.contractId)}" data-contract-id="${escHtml(d.contractId)}">${escHtml(trunc(d.contractId, 14))}</a>`;
      name = contract ? `${escHtml(contract.name)}.${escHtml(d.method)}()` : escHtml(d.method + '()');
      // For transfer calls show amount from args: transfer(to, amount) or transfer(tokenId, to)
      if (d.method === 'transfer' && Array.isArray(d.args)) {
        const hasSymbol = contract && (contract.state as Record<string, unknown>).symbol;
        if (hasSymbol) {
          // Token: transfer(to, amount)
          const sym = String((contract!.state as Record<string, unknown>).symbol ?? '');
          amount = `${escHtml(String(d.args[1]))} ${escHtml(sym)}`;
        } else if (contract && (contract.state as Record<string, unknown>).tokens) {
          // NFT: transfer(tokenId, to)
          amount = `NFT #${escHtml(String(d.args[0]))}`;
        }
      } else if (d.method === 'mint' && Array.isArray(d.args)) {
        amount = `NFT mint`;
      } else if (d.method === 'init') {
        amount = `init`;
      }
    } catch { /* skip */ }
  } else if ((b.type as string) === 'storage-settle') {
    amount = formatUNIT(blockAmount(eb));
    name = 'storage settlement';
  } else if (b.type === 'storage-register' || b.type === 'storage-deregister') {
    amount = storageCapacityText(b) ?? '-';
  }

  return `<tr>
    <td>${copyBtn(b.hash)}</td>
    <td><span class="badge ${typeClass}">${escHtml(b.type)}</span></td>
    <td>${cpBtn(blockAccount(eb))}${resolveName(blockAccount(eb))}</td>
    <td>${counterparty}</td>
    <td>${name}</td>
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
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--text-muted)">No blocks yet.</td></tr>';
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

function showContractDetail(contractId: string) {
  const contract = node.ledger.contracts.get(contractId);
  const detail = $('#explorerDetail');
  if (!contract) {
    detail.innerHTML = '<div class="card" style="color:var(--text-muted);text-align:center;">Contract not found.</div>';
    detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  const state = JSON.stringify(contract.state, null, 2);
  detail.innerHTML = `<div class="card">
    <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;">
      <span>${escHtml(contract.name)}</span>
      <span class="badge badge-deploy">contract</span>
    </div>
    <div class="stats-grid" style="margin-bottom:16px;">
      <div class="stat-item"><div class="stat-label">Contract ID</div><div class="stat-value small">${cpBtn(contractId)}${escHtml(trunc(contractId, 28))}</div></div>
      <div class="stat-item"><div class="stat-label">Owner</div><div class="stat-value small">${resolveName(contract.owner)}</div></div>
      <div class="stat-item"><div class="stat-label">Deployed</div><div class="stat-value small">${fmtTime(contract.deployedAt)}</div></div>
    </div>
    <div style="margin-bottom:12px;">
      <div class="stat-label" style="margin-bottom:6px;">State</div>
      <pre style="background:var(--surface2);padding:12px;border-radius:var(--radius);font-family:var(--mono);font-size:12px;overflow-x:auto;max-height:200px;overflow-y:auto;">${escHtml(state)}</pre>
    </div>
    <div>
      <div class="stat-label" style="margin-bottom:6px;">Contract Code</div>
      <pre style="background:var(--surface2);padding:12px;border-radius:var(--radius);font-family:var(--mono);font-size:12px;overflow-x:auto;max-height:360px;overflow-y:auto;">${escHtml(contract.code)}</pre>
    </div>
  </div>`;
  detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

export function wireExplorer(): void {
  $('#explorerLoadMore').addEventListener('click', () => {
    explorerDisplayCount += EXPLORER_PAGE_SIZE;
    refreshExplorer();
  });

  // Global click delegation for account and contract links (rendered anywhere via innerHTML)
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const contractLink = target.closest('.explorer-contract-link') as HTMLElement | null;
    if (contractLink) { showContractDetail(contractLink.dataset.contractId!); return; }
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

    if (node.ledger.contracts.has(query)) { showContractDetail(query); return; }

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
