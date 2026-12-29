/**
 * Storage tab render: provider stats, network stat bar, providers table, content library.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { storageTiming } from '../engine/content/provider-ledger';
import { loadContentLibrary } from './content-library';
import { $, escHtml } from './dom';
import { libraryRowHtml, myProviderStatsRowHtml, myStorageHtml, payHtml, providerRowHtml, storageNetworkFigures, storageStatBarHtml } from './storage-view';
import { appState, node } from './state';

export function setStorageTypeFields(type: string): void {
  document.querySelectorAll<HTMLElement>('.storage-type-fields').forEach(el => { el.style.display = 'none'; });
  const active = document.getElementById(`storageFields-${type}`);
  if (active) active.style.display = 'block';
}

/**
 * Files the ARCHIVES report holding — the largest single archive's count (they
 * overlap, so never a sum), not a network total. `null` = not measured yet.
 */
let archiveFileCount: number | null = null;

/** Refresh that figure from the relays — when the Storage tab opens, never on a timer. */
export async function refreshArchiveFileCount(): Promise<void> {
  try {
    const { archiveTotals } = await node.lookupFiles({ limit: 1 });
    if (archiveTotals.length === 0) return;   // keep "—" rather than claim zero
    archiveFileCount = Math.max(...archiveTotals);
    refreshStorage();
  } catch { /* offline — leave the last measurement, or "—" */ }
}

/** What each account here earned, asked of the relays when the Storage tab opens, never on a timer. */
export async function refreshStoragePay(): Promise<void> {
  const el = document.getElementById('storagePay');
  if (!el) return;
  const rows = await Promise.all(appState.localAccounts.map(async a => payHtml(a.username, await node.storage.payFigures(a.pub).catch(() => undefined) ?? null)));
  el.innerHTML = rows.join('') || '<span style="color:var(--text-muted)">No account opened on this device</span>';
}

export function refreshStorage() {
  const options = appState.localAccounts.map(a => `<option value="${escHtml(a.pub)}">${escHtml(a.username)}</option>`).join('');
  const noAcct = '<option value="">No accounts</option>';
  const newHtml = options || noAcct;

  // Populate account selectors - preserve selection and skip if unchanged (prevents mobile picker flicker)
  for (const id of ['#storageProviderAccount', '#storageContentFrom', '#retrieveContentFrom'] as const) {
    const sel = $<HTMLSelectElement>(id);
    if (sel.innerHTML !== newHtml) {
      const prev = sel.value;
      sel.innerHTML = newHtml;
      if (prev && Array.from(sel.options).some(o => o.value === prev)) sel.value = prev;
    }
  }

  // Determine if any local account is already a provider
  const servingAccount = appState.localAccounts.find(a => node.storage.isServing(a.pub));
  const serveForm = $('#serveStorageForm');
  const statsDiv = $('#myStorageStats');
  const stopArea = $('#stopServingArea');

  // Custody is per-DEVICE: on another browser the registration is inert (no
  // announce, earnings or cache requests), so say so rather than show a serving row.
  const otherDevice = servingAccount && node.storage.registeredOnAnotherDevice(servingAccount.pub);
  if (otherDevice) {
    serveForm.style.display = 'block';
    statsDiv.style.display = 'none';
    stopArea.style.display = 'none';
    const note = $('#serveStorageForm');
    if (note && !note.querySelector('[data-other-device]')) {
      const div = document.createElement('div');
      div.setAttribute('data-other-device', '1');
      div.style.cssText = 'background:rgba(245,158,11,.1);border:1px solid var(--warning);border-radius:8px;padding:10px 14px;margin-bottom:12px;font-size:13px;';
      div.innerHTML = '⚠ <strong>Not serving from this device.</strong> Storage custody is per-device, '
        + 'so this browser will not announce, earn or cache for this account — '
        + 'recovering an account does not make it serve here. '
        + '<strong>Stop serving on the other device first</strong>, then set a capacity and Serve '
        + 'to take over: two devices writing to one chain forks it, and a forked account is '
        + 'frozen permanently.';
      note.prepend(div);
    }
  } else if (servingAccount) {
    document.querySelector('[data-other-device]')?.remove();
    serveForm.style.display = 'none';
    statsDiv.style.display = 'block';
    stopArea.style.display = 'block';
    // Populate my stats row
    const p = node.ledger.storageProviders.get(servingAccount.pub);
    if (p) $('#myProviderStatsRow').innerHTML = myProviderStatsRowHtml(p);
  } else {
    serveForm.style.display = 'block';
    statsDiv.style.display = 'none';
    stopArea.style.display = 'none';
  }

  // Render storage network stat bar
  const statBar = $('#storageNetworkStatBar') as HTMLElement | null;
  const providers = node.ledger.getStorageProviders();
  if (statBar) {
    const now = Date.now();
    // What the archives report (see archiveFileCount); "—" until one answers, never 0.
    const figures = storageNetworkFigures(providers, pub => node.ledger.isProviderLive(pub, now), archiveFileCount);
    statBar.innerHTML = storageStatBarHtml(figures, storageTiming());
  }

  // Render storage network table
  const providersList = $('#storageProvidersList');
  if (providers.length === 0) {
    providersList.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-muted)">No storage providers registered yet</td></tr>';
  } else {
    const myPubs = new Set(appState.localAccounts.map(a => a.pub));
    providersList.innerHTML = providers.map(p => providerRowHtml(p, {
      isMine: myPubs.has(p.pub),
      live: node.ledger.isProviderLive(p.pub),
      measuredPerf: node.storage.getReceipts(p.pub).length > 0,
    })).join('');
  }

  // Your storage (D2): the account chosen to store content with, from its own chain.
  const panel = document.getElementById('myStoragePanel');
  if (panel) {
    const pub = $<HTMLSelectElement>('#storageContentFrom').value || appState.localAccounts[0]?.pub;
    const acc = appState.localAccounts.find(a => a.pub === pub);
    const mine = acc ? node.storage.storageAccount(acc.pub) : null;
    panel.innerHTML = acc && mine
      ? myStorageHtml({ ...mine, username: acc.username })
      : '<span style="color:var(--text-muted)">No account opened on this device</span>';
  }

  // Render content library
  const libraryList = $('#contentLibraryList');
  const records = loadContentLibrary();
  if (records.length === 0) {
    libraryList.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--text-muted)">No content stored yet</td></tr>';
  } else {
    libraryList.innerHTML = records.map(r => libraryRowHtml(r, node.storage.holderCounts(r.cid))).join('');
  }
}
