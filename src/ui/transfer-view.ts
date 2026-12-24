/**
 * Transfer tab render: account/asset selectors, NFT list, NFT mint, auto-claim.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { formatUNIT } from '../core/dag-block';
import { $, escHtml, toast, trunc } from './dom';
import { addLog } from './log';
import { resolveNamePlain } from './names';
import { appState, node } from './state';
import { engineSigner } from './wallet';

export function refreshTransfer() {
  const select = $<HTMLSelectElement>('#txFrom');
  const currentValue = select.value;
  const newOptions = appState.localAccounts.map((a) =>
    `<option value="${escHtml(a.pub)}">${escHtml(a.username)} (${formatUNIT(node.ledger.getAccountBalance(a.pub))} UNIT)</option>`
  ).join('');
  if (select.innerHTML !== newOptions) {
    select.innerHTML = newOptions;
    if (currentValue && appState.localAccounts.some((a) => a.pub === currentValue)) {
      select.value = currentValue;
    }
  }

  refreshTxAssets();

  // Auto-claim any unclaimed receives
  autoClaimPending();

  const el = $('#unclaimedReceives');
  el.innerHTML = '';
}

export function refreshTxAssets() {
  const fromPub = $<HTMLSelectElement>('#txFrom').value;
  const fromUsername = appState.localAccounts.find(a => a.pub === fromPub)?.username ?? '';
  const assetSelect = $<HTMLSelectElement>('#txAsset');
  const prevAsset = assetSelect.value;

  const options: string[] = [
    `<option value="__unit__">UNIT - ${formatUNIT(node.ledger.getAccountBalance(fromPub))} available</option>`,
  ];

  for (const [contractId, contract] of node.ledger.contracts) {
    const state = contract.state as Record<string, unknown>;
    if (state.balances && typeof state.balances === 'object' && state.symbol) {
      const balances = state.balances as Record<string, number>;
      // Check by pub key (correct) or username (legacy - pre-fix transfers)
      const bal = (balances[fromPub] ?? 0) + (fromUsername ? (balances[fromUsername] ?? 0) : 0);
      if (bal <= 0) continue;
      const sym = escHtml(String(state.symbol));
      options.push(`<option value="${escHtml(contractId)}">${escHtml(contract.name)} (${sym}) - ${bal.toLocaleString()} available</option>`);
    }
  }

  assetSelect.innerHTML = options.join('');
  if (prevAsset && Array.from(assetSelect.options).some(o => o.value === prevAsset)) {
    assetSelect.value = prevAsset;
  }

  // Update amount label/placeholder
  const isUnit = assetSelect.value === '__unit__';
  ($('#txAmountLabel') as HTMLElement).textContent = isUnit ? 'Amount (UNIT)' : 'Amount (tokens)';
  $<HTMLInputElement>('#txAmount').placeholder = isUnit ? '0.001' : '1';

  // NFT table
  refreshNFTTransferList();
  refreshPendingSends();
}

const DAY_MS = 24 * 3600_000;

/** D21: our own sends nobody has claimed here, with when each becomes recallable. */
export function refreshPendingSends(now = Date.now()): void {
  const policy = node.ledger.checkpointPolicy;
  const rows: string[] = [];
  for (const acc of appState.localAccounts) {
    for (const s of node.ledger.ownUnclaimedSends(acc.pub)) {
      const at = s.timestamp + policy.recallAfterMs;
      const ready = now >= at;
      rows.push(`<tr>
        <td>${escHtml(resolveNamePlain(s.recipient ?? ''))}</td>
        <td>${formatUNIT(Number(s.amount ?? 0n))} UNIT</td>
        <td>${escHtml(new Date(s.timestamp).toLocaleDateString())}</td>
        <td>${escHtml(new Date(at).toLocaleString())}</td>
        <td><button class="btn btn-outline btn-recall" data-send="${escHtml(s.hash)}" data-from="${escHtml(acc.pub)}"${ready ? '' : ' disabled title="Not yet: the recipient has until then to claim"'}>Recall</button></td>
      </tr>`);
    }
  }
  const card = $('#pendingSendsCard') as HTMLElement;
  card.style.display = rows.length ? '' : 'none';
  ($('#recallDays') as HTMLElement).textContent = String(Math.round(policy.recallAfterMs / DAY_MS * 1000) / 1000);
  const tbody = $('#pendingSendList');
  const html = rows.join('');
  if (tbody.innerHTML !== html) tbody.innerHTML = html;
}

function refreshNFTTransferList() {
  const rows: string[] = [];
  for (const acc of appState.localAccounts) {
    for (const nft of node.ledger.getNftsOwnedBy(acc.pub)) {
      const name = nft.meta.name ?? '(unnamed)';
      const metaStr = Object.entries(nft.meta).filter(([k]) => k !== 'name').map(([k, v]) => `${k}=${v}`).join(', ') || '-';
      rows.push(`<tr>
        <td><span class="hash truncate" title="${escHtml(nft.tokenId)}">${escHtml(trunc(nft.tokenId, 12))}</span></td>
        <td>${escHtml(name)}</td>
        <td style="max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escHtml(metaStr)}">${escHtml(metaStr)}</td>
        <td><span class="hash truncate" title="${escHtml(nft.contentRef)}">${escHtml(trunc(nft.contentRef, 16))}</span></td>
        <td>${escHtml(acc.username)}</td>
        <td>
          <button class="btn btn-outline btn-nft-xfer" data-token="${escHtml(nft.tokenId)}" data-from="${escHtml(acc.pub)}">Transfer</button>
          <button class="btn btn-outline btn-nft-burn" data-token="${escHtml(nft.tokenId)}" data-from="${escHtml(acc.pub)}">Burn</button>
        </td>
      </tr>`);
    }
  }

  // Received, but the sender's transfer is not shown here yet (D24): not owned, so no actions.
  for (const acc of appState.localAccounts) {
    for (const p of node.ledger.getPendingNftsForAccount(acc.pub)) {
      const info = node.ledger.getNftInfo(p.tokenId);
      rows.push(`<tr>
        <td><span class="hash truncate" title="${escHtml(p.tokenId)}">${escHtml(trunc(p.tokenId, 12))}</span></td>
        <td>${escHtml(info?.meta.name ?? '—')}</td>
        <td style="color:var(--warning);" colspan="2">Received — waiting for proof of the sender's transfer</td>
        <td>${escHtml(acc.username)}</td>
        <td>-</td>
      </tr>`);
    }
  }

  // Unclaimed inbound NFTs: between send and receive the token is owned by
  // NOBODY and looks vanished. Auto-claim usually closes the gap; this shows it
  // and lets the user claim by hand when it did not.
  for (const acc of appState.localAccounts) {
    for (const u of node.ledger.getUnclaimedNftsForAccount(acc.pub)) {
      rows.push(`<tr>
        <td><span class="hash truncate" title="${escHtml(u.tokenId)}">${escHtml(trunc(u.tokenId, 12))}</span></td>
        <td style="color:var(--warning);">Incoming — unclaimed</td>
        <td style="color:var(--text-dim);">from ${escHtml(resolveNamePlain(u.fromPub))}</td>
        <td>-</td>
        <td>${escHtml(acc.username)}</td>
        <td><button class="btn btn-outline btn-nft-claim" data-send="${escHtml(u.nftSendHash)}" data-token="${escHtml(u.tokenId)}" data-to="${escHtml(acc.pub)}">Claim</button></td>
      </tr>`);
    }
  }

  const tbody = $('#nftTransferList');
  tbody.innerHTML = rows.length > 0
    ? rows.join('')
    : `<tr><td colspan="6" style="color:var(--text-dim);text-align:center;padding:16px;">No NFTs yet — mint one above.</td></tr>`;

  tbody.querySelectorAll('.btn-nft-claim').forEach(btn => {
    btn.addEventListener('click', async () => {
      const nftSendHash = btn.getAttribute('data-send')!;
      const toPub = btn.getAttribute('data-to')!;
      const acc = appState.localAccounts.find(a => a.pub === toPub);
      if (!acc) return;
      const result = await node.ledger.createReceiveNft(toPub, nftSendHash, engineSigner(acc), btn.getAttribute('data-token')!);
      if (!result.block) { toast(`Error: ${result.error}`, 'error'); return; }
      const submit = await node.submitBlock(result.block);
      if (submit.success) { toast('NFT claimed', 'success'); refreshTransfer(); }
      else { toast(`Error: ${submit.error}`, 'error'); }
    });
  });

  tbody.querySelectorAll('.btn-nft-xfer').forEach(btn => {
    btn.addEventListener('click', async () => {
      const tokenId = btn.getAttribute('data-token')!;
      const fromPub = btn.getAttribute('data-from')!;
      const acc = appState.localAccounts.find(a => a.pub === fromPub);
      if (!acc) return;
      const to = prompt('Transfer NFT — recipient username or public key:');
      if (!to) return;
      // G1: fetch + verify the recipient's record on demand if unknown locally.
      if (!(await node.resolveAccount(to.toLowerCase()))) { toast('Recipient not found', 'error'); return; }
      (btn as HTMLButtonElement).disabled = true;   // the cosigners may be asked first (D24)
      const wait = await node.checkpointBeforeNftSend(fromPub, engineSigner(acc), tokenId).finally(() => { (btn as HTMLButtonElement).disabled = false; });
      if (wait) { toast(wait, 'error'); return; }
      const result = await node.ledger.createTransferNft(fromPub, tokenId, to.toLowerCase(), engineSigner(acc));
      if (!result.block) { toast(`Error: ${result.error}`, 'error'); return; }
      const submit = await node.submitBlock(result.block);
      if (submit.success) { toast('NFT transferred', 'success'); refreshTransfer(); }
      else { toast(`Error: ${submit.error}`, 'error'); }
    });
  });
  tbody.querySelectorAll('.btn-nft-burn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const tokenId = btn.getAttribute('data-token')!;
      const fromPub = btn.getAttribute('data-from')!;
      const acc = appState.localAccounts.find(a => a.pub === fromPub);
      if (!acc) return;
      if (!confirm('Permanently burn this NFT? This cannot be undone.')) return;
      const result = await node.ledger.createBurnNft(fromPub, tokenId, engineSigner(acc));
      if (!result.block) { toast(`Error: ${result.error}`, 'error'); return; }
      const submit = await node.submitBlock(result.block);
      if (submit.success) { toast('NFT burned', 'success'); refreshTransfer(); }
      else { toast(`Error: ${submit.error}`, 'error'); }
    });
  });
}

export function wireMintNft(): void {
  // Mint a native NFT (content/page as an ownership key). Minimal prompt-based flow;
  // a richer upload→CID mint UX can layer on later.
  $('#btnMintNft')?.addEventListener('click', async () => {
    if (appState.localAccounts.length === 0) { toast('Create an account first', 'error'); return; }
    let acc = appState.localAccounts[0]!;
    if (appState.localAccounts.length > 1) {
      const which = prompt(`Mint from which account?\n${appState.localAccounts.map((a, i) => `${i + 1} = ${a.username}`).join('\n')}`, '1');
      if (!which) return;
      const idx = parseInt(which, 10) - 1;
      if (idx < 0 || idx >= appState.localAccounts.length) return;
      acc = appState.localAccounts[idx]!;
    }
    const name = prompt('NFT name:');
    if (!name) return;
    const contentRef = prompt('Content reference (a SmokeStore CID, URL, or any text the token points at):');
    if (!contentRef) return;
    const result = await node.ledger.createMintNft(acc.pub, contentRef, { name }, engineSigner(acc));
    if (!result.block) { toast(`Error: ${result.error}`, 'error'); return; }
    const submit = await node.submitBlock(result.block);
    if (submit.success) { toast(`Minted NFT "${name}"`, 'success'); refreshTransfer(); }
    else { toast(`Error: ${submit.error}`, 'error'); }
  });
}

let autoClaimRunning = false;
async function autoClaimPending(): Promise<void> {
  if (autoClaimRunning) return;
  autoClaimRunning = true;
  try {
    for (const acc of appState.localAccounts) {
      // Payments
      for (const u of node.ledger.getUnclaimedForAccount(acc.pub)) {
        const result = await node.ledger.createReceive(acc.pub, u.sendBlockHash, engineSigner(acc));
        if (result.block) {
          await node.submitBlock(result.block);
          addLog(`Auto-claimed ${formatUNIT(u.amount)} UNIT from ${resolveNamePlain(u.fromPub)}`, 'success');
        }
      }
      // NFTs (claim-on-receive, same as payments — needed for same-browser transfers
      // where there's no inbound gossip to trigger the node's auto-receive).
      for (const u of node.ledger.getUnclaimedNftsForAccount(acc.pub)) {
        const result = await node.ledger.createReceiveNft(acc.pub, u.nftSendHash, engineSigner(acc), u.tokenId);
        if (result.block) {
          await node.submitBlock(result.block);
          addLog(`Auto-claimed NFT from ${resolveNamePlain(u.fromPub)}`, 'success');
        }
      }
    }
  } finally {
    autoClaimRunning = false;
  }
}
