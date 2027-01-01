/**
 * Transfer tab render: account selector, NFT list, NFT mint.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { formatUNIT } from '../api/neuronchain-api';
import { $, escHtml, toast, trunc } from './dom';
import { resolveNamePlain } from './names';
import { requirePin } from './pin';
import { api, appState } from './state';

export function refreshTransfer() {
  const select = $<HTMLSelectElement>('#txFrom');
  const currentValue = select.value;
  const newOptions = appState.localAccounts.map((a) =>
    `<option value="${escHtml(a.pub)}">${escHtml(a.username)} (${formatUNIT(api.getAccount(a.pub).balance ?? 0)} UNIT)</option>`
  ).join('');
  if (select.innerHTML !== newOptions) {
    select.innerHTML = newOptions;
    if (currentValue && appState.localAccounts.some((a) => a.pub === currentValue)) {
      select.value = currentValue;
    }
  }

  refreshNFTTransferList();
  refreshPendingSends();
  // The payments a relay has a receipt for leave the list as it answers; asked once a minute at most, whatever calls this.
  for (const a of appState.localAccounts) {
    const before = api.listWaitingSends(a.pub).length;
    if (before > 0) void api.checkWaitingSends(a.pub).then(l => { if (l.length !== before) refreshPendingSends(); }).catch(() => {});
  }

  const el = $('#unclaimedReceives');
  el.innerHTML = '';
}

const DAY_MS = 24 * 3600_000;

/** D21: our own sends nobody has claimed, with when each becomes recallable. */
export function refreshPendingSends(now = Date.now()): void {
  const rows: string[] = [];
  for (const acc of appState.localAccounts) {
    for (const s of api.listWaitingSends(acc.pub)) {
      const ready = now >= s.recallableAt;
      rows.push(`<tr>
        <td>${escHtml(resolveNamePlain(s.to))}</td>
        <td>${formatUNIT(s.amount)} UNIT</td>
        <td>${escHtml(new Date(s.sentAt).toLocaleDateString())}</td>
        <td>${escHtml(new Date(s.recallableAt).toLocaleString())}</td>
        <td><button class="btn btn-outline btn-recall" data-send="${escHtml(s.sendHash)}" data-from="${escHtml(acc.pub)}"${ready ? '' : ' disabled title="Not yet: the recipient has until then to claim"'}>Recall</button></td>
      </tr>`);
    }
  }
  const card = $('#pendingSendsCard') as HTMLElement;
  card.style.display = rows.length ? '' : 'none';
  ($('#recallDays') as HTMLElement).textContent = String(Math.round(api.recallAfterMs / DAY_MS * 1000) / 1000);
  const tbody = $('#pendingSendList');
  const html = rows.join('');
  if (tbody.innerHTML !== html) tbody.innerHTML = html;
}

function refreshNFTTransferList() {
  const rows: string[] = [];
  for (const acc of appState.localAccounts) {
    for (const nft of api.listNfts(acc.pub)) {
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
    for (const p of api.listPendingNfts(acc.pub)) {
      rows.push(`<tr>
        <td><span class="hash truncate" title="${escHtml(p.tokenId)}">${escHtml(trunc(p.tokenId, 12))}</span></td>
        <td>${escHtml(p.meta?.name ?? '—')}</td>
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
    for (const u of api.listIncoming(acc.pub).nfts) {
      rows.push(`<tr>
        <td><span class="hash truncate" title="${escHtml(u.tokenId)}">${escHtml(trunc(u.tokenId, 12))}</span></td>
        <td style="color:var(--warning);">Incoming — unclaimed</td>
        <td style="color:var(--text-dim);">from ${escHtml(resolveNamePlain(u.from))}</td>
        <td>-</td>
        <td>${escHtml(acc.username)}</td>
        <td><button class="btn btn-outline btn-nft-claim" data-token="${escHtml(u.tokenId)}" data-to="${escHtml(acc.pub)}">Claim</button></td>
      </tr>`);
    }
  }

  const tbody = $('#nftTransferList');
  tbody.innerHTML = rows.length > 0
    ? rows.join('')
    : `<tr><td colspan="6" style="color:var(--text-dim);text-align:center;padding:16px;">No NFTs yet — mint one above.</td></tr>`;

  tbody.querySelectorAll('.btn-nft-claim').forEach(btn => {
    btn.addEventListener('click', async () => {
      const toPub = btn.getAttribute('data-to')!;
      const acc = appState.localAccounts.find(a => a.pub === toPub);
      if (!acc) return;
      await run(btn, 'NFT claimed', () => api.claimNft({ owner: toPub, tokenId: btn.getAttribute('data-token')! }));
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
      if (!await requirePin(acc)) return;
      await run(btn, 'NFT transferred', () => api.transferNft({ from: fromPub, tokenId, to }));
    });
  });
  tbody.querySelectorAll('.btn-nft-burn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const tokenId = btn.getAttribute('data-token')!;
      const fromPub = btn.getAttribute('data-from')!;
      const acc = appState.localAccounts.find(a => a.pub === fromPub);
      if (!acc) return;
      if (!confirm('Permanently burn this NFT? This cannot be undone.')) return;
      if (!await requirePin(acc)) return;
      await run(btn, 'NFT burned', () => api.burnNft({ owner: fromPub, tokenId }));
    });
  });
}

/** One action behind a button, which stays off while it runs (the relays may be asked first), then says how it ended. */
async function run(btn: Element, done: string, action: () => Promise<unknown>): Promise<void> {
  (btn as HTMLButtonElement).disabled = true;
  try { await action(); toast(done, 'success'); refreshTransfer(); }
  catch (e) { toast((e as Error).message, 'error'); }
  finally { (btn as HTMLButtonElement).disabled = false; }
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
    await run($('#btnMintNft'), `Minted NFT "${name}"`, () => api.mintNft({ owner: acc.pub, contentRef, meta: { name } }));
  });
}
