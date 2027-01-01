/**
 * Storage tab render: provider stats, network stat bar, providers table, content library.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import type { StorageOffer } from '../api/neuronchain-api';
import { loadContentLibrary } from './content-library';
import { $, escHtml } from './dom';
import { deviceSpaceText, filledText, growthText, leavingText, libraryRowHtml, myProviderStatsRowHtml, myStorageHtml, payHtml, providerRowHtml, storageNetworkFigures, spaceNoticeText, storageStatBarHtml } from './storage-view';
import { api, appState } from './state';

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
    const n = await api.countFiles();
    if (n === null) return;   // keep "—" rather than claim zero
    archiveFileCount = n;
    refreshStorage();
  } catch { /* offline — leave the last measurement, or "—" */ }
}

/** What each account here earned, asked of the relays by tabs.ts → `askForStorage` alone. */
export async function refreshStoragePay(): Promise<void> {
  const el = document.getElementById('storagePay');
  if (!el) return;
  const rows = await Promise.all(appState.localAccounts.map(async a => payHtml(a.username, await api.getStoragePay(a.pub).catch(() => null))));
  el.innerHTML = rows.join('') || '<span style="color:var(--text-muted)">No account opened on this device</span>';
}

/** The account here that offers storage, if one does. */
export const servingOffer = (): StorageOffer | undefined => appState.localAccounts.map(a => api.getStorageOffer(a.pub)).find(o => o !== null) ?? undefined;

/** Whether files still count on this device, asked when the Storage tab opens and when the person says it will stop. */
let counted: { people: number; bytes: number } | null | undefined;
export async function refreshLeaving(): Promise<void> {
  const offer = servingOffer();
  if (!offer?.leaving) { counted = undefined; return; }
  counted = await api.getStorageCounted(offer.pub).catch(() => null);
  refreshStorage();
}

/** What the browser says of this device's space: asked when the tab opens, after an offer, and when a write found no room. */
export async function refreshDeviceSpace(): Promise<void> {
  const space = await api.getDeviceSpace().catch(() => null), box = document.getElementById('deviceSpaceNotice');
  if (!space || !box) return;
  const { text, ask } = deviceSpaceText(space, !!servingOffer()?.onThisDevice);
  box.style.display = text ? 'block' : 'none';
  $('#deviceSpaceText').textContent = text;
  $('#btnKeepStorage').style.display = ask ? '' : 'none';
  const field = $<HTMLInputElement>('#storageCapacityGB');
  if (!field.value && document.activeElement !== field && space.suggestedGB > 0) field.value = String(space.suggestedGB);
}

const copiesOf = (cid: string) => { const f = api.getMyFile(cid); return { live: f?.copies ?? 0, ever: f?.copiesEver ?? 0 }; };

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
  const offer = servingOffer();
  const serveForm = $('#serveStorageForm');
  const statsDiv = $('#myStorageStats');
  const stopArea = $('#stopServingArea');

  // Custody is per-DEVICE: on another browser the registration is inert (no
  // announce, earnings or cache requests), so say so rather than show a serving row.
  if (offer && !offer.onThisDevice) {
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
  } else if (offer) {
    document.querySelector('[data-other-device]')?.remove();
    serveForm.style.display = 'none';
    statsDiv.style.display = 'block';
    stopArea.style.display = 'block';
    $('#myProviderStatsRow').innerHTML = myProviderStatsRowHtml(offer);
    $('#btnLeaveStorage').textContent = offer.leaving ? 'Keep Serving' : 'Prepare to Stop';
    $('#leaveStorageStatus').textContent = leavingText(offer.leaving, counted);
    $('#growStorageStatus').textContent = growthText(offer.growToGB);
    $('#filledStorageStatus').textContent = filledText(offer.filledGB);
    // Filled in when it changed, or what a person types would be taken away at the next drawing.
    const grows = $<HTMLInputElement>('#adjustGrowToGB'), limit = String(offer.growToGB ?? '');
    if (grows.dataset.shown !== limit) { grows.dataset.shown = limit; grows.value = limit; }
  } else {
    serveForm.style.display = 'block';
    statsDiv.style.display = 'none';
    stopArea.style.display = 'none';
  }

  // Render storage network stat bar
  const statBar = $('#storageNetworkStatBar') as HTMLElement | null;
  const providers = api.listStorageProviders({ limit: 1000 });
  if (statBar) {
    // What the archives report (see archiveFileCount); "—" until one answers, never 0.
    const figures = storageNetworkFigures(providers, archiveFileCount);
    statBar.innerHTML = storageStatBarHtml(figures, api.storageClock);
    const space = api.getStorageSpace(), notice = document.getElementById('storageSpaceNotice');
    if (notice) { notice.style.display = space.state === 'short' || space.state === 'full' ? 'block' : 'none'; notice.textContent = spaceNoticeText(space.state); }
  }

  // Render storage network table
  const providersList = $('#storageProvidersList');
  if (providers.length === 0) {
    providersList.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-muted)">No storage providers registered yet</td></tr>';
  } else {
    const myPubs = new Set(appState.localAccounts.map(a => a.pub));
    providersList.innerHTML = providers.map(p => providerRowHtml(p, {
      isMine: myPubs.has(p.pub),
      live: p.live,
      measuredPerf: p.measured,
    })).join('');
  }

  // Your storage (D2): the account chosen to store content with, from its own chain.
  const panel = document.getElementById('myStoragePanel');
  if (panel) {
    const pub = $<HTMLSelectElement>('#storageContentFrom').value || appState.localAccounts[0]?.pub;
    const acc = appState.localAccounts.find(a => a.pub === pub);
    const mine = acc ? api.getStorageAccount(acc.pub) : null;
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
    libraryList.innerHTML = records.map(r => libraryRowHtml(r, copiesOf(r.cid))).join('');
  }
}
