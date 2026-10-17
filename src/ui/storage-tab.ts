/**
 * Storage tab render: provider stats, network stat bar, providers table, content library.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { storageTiming } from '../engine/content/provider-ledger';
import { loadContentLibrary } from './content-library';
import { $, copyBtn, escHtml } from './dom';
import { fmtBytes } from './format';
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
    if (p) {
      const latency = p.avgLatencyMs > 0 ? `${p.avgLatencyMs.toFixed(0)}ms` : '-';
      const myUsed = p.lastActualStoredBytes > 0
        ? `<div style="font-size:10px;color:var(--text-muted)">${fmtBytes(p.lastActualStoredBytes)} used</div>`
        : '<div style="font-size:10px;color:var(--text-muted)">empty — declared capacity earns nothing</div>';
      $('#myProviderStatsRow').innerHTML = `<tr>
        <td>${p.capacityGB.toLocaleString()} GB${myUsed}</td>
        <td>${latency}</td>
        <td><strong>${p.score.toFixed(3)}</strong></td>
      </tr>`;
    }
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
    // "Active" is the LEASE (observed service), the rule the storage path counts by.
    const active = providers.filter(p => node.ledger.isProviderLive(p.pub, now));
    const totalCapGB = providers.reduce((s, p) => s + p.capacityGB, 0);
    const storedBytes = active.reduce((s, p) => s + p.lastActualStoredBytes, 0);
    const freeGB = Math.max(0, totalCapGB - storedBytes / 1_073_741_824);
    // What the archives report (see archiveFileCount); "—" until one answers, never 0.
    const fileCount = archiveFileCount;
    // Averages over providers whose CHAIN THIS NODE HOLDS (in practice its own
    // accounts; ARCHITECTURE.md §11), never the network. The sample size travels
    // with the figure; 0 samples reads "—".
    const measured = active.filter(p => p.discovered !== true);
    const avg = (pick: (p: typeof measured[number]) => number) =>
      measured.length ? measured.reduce((sum, p) => sum + pick(p), 0) / measured.length : undefined;
    const avgScore = avg(p => p.score);
    const sampleNote = measured.length === 0 ? 'none measured'
      : measured.length === 1 ? '1 measured'
      : `${measured.length} measured`;
    const band = (v: number | undefined) => v === undefined ? 'var(--text-muted)'
      : v >= 0.8 ? 'var(--success)' : v >= 0.4 ? 'var(--warning)' : 'var(--danger)';
    const fmtGB = (gb: number) => gb >= 1024 ? `${(gb / 1024).toFixed(2)} TB` : `${gb.toFixed(1)} GB`;
    const chip = (label: string, value: string, color = 'var(--accent)') =>
      `<div style="background:var(--surface2);border-radius:8px;padding:8px 14px;min-width:110px;text-align:center;">
        <div style="font-size:10px;color:var(--text-muted);margin-bottom:2px;letter-spacing:.5px;text-transform:uppercase;">${label}</div>
        <div style="font-size:15px;font-weight:700;color:${color};">${value}</div>
      </div>`;
    // The timing profile is a CONSENSUS input undetectable from a block, so it is
    // shown and a two-device mismatch is read off the screen.
    const timing = storageTiming();
    const timingChip = timing.name === 'normal' ? '' : chip(
      '⚠ Timing',
      `${timing.name} (${Math.round(timing.tickMs / 60_000)}m tick)`,
      'var(--warning)',
    );
    statBar.innerHTML = [
      chip('Providers', `${active.length} / ${providers.length}`, active.length > 0 ? 'var(--success)' : 'var(--danger)'),
      chip('Files (archived)', fileCount === null ? '—' : fileCount.toLocaleString(),
        fileCount ? 'var(--success)' : 'var(--text-muted)'),
      chip('Total Capacity', fmtGB(totalCapGB)),
      chip('Free Space', fmtGB(freeGB), freeGB > 1 ? 'var(--success)' : 'var(--warning)'),
      chip(`Score (${sampleNote})`,
        avgScore === undefined ? '—' : avgScore.toFixed(3), band(avgScore)),
      timingChip,
    ].join('');
  }

  // Render storage network table
  const providersList = $('#storageProvidersList');
  if (providers.length === 0) {
    providersList.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-muted)">No storage providers registered yet</td></tr>';
  } else {
    const myPubs = new Set(appState.localAccounts.map(a => a.pub));
    providersList.innerHTML = providers.map(p => {
      const isMine = myPubs.has(p.pub);
      // DISCOVERED = known only from an archive: we hold none of its chain, so
      // score/earnings are unmeasured and rendered "—" (SCREENING.md §5).
      const unknown = p.discovered === true;
      const dash = (why: string) => `<span style="color:var(--text-muted)" title="${why}">&mdash;</span>`;
      const noChain = dash('not measured — we hold none of this provider’s chain');
      // Latency/spot-check exist only once this node has fetched from the
      // provider; until then they are unmeasured, self included.
      const measuredPerf = node.storage.getReceipts(p.pub).length > 0;
      const noProbe = dash('not measured — no content has been fetched from this provider yet');
      // Whether it is serving now: the lease, from observed service. A held
      // chain (ours included) makes a lapse a known state, not an unknown.
      const status = node.ledger.isProviderLive(p.pub) ? 'serving'
        : unknown ? noChain
        : '<span style="color:var(--warning)" title="lease lapsed — no service observed within the lease window">lapsed</span>';
      // Bytes held and country come from the provider's own signed presence
      // beacon, so they are knowable (self-reported) about a stranger.
      const usedBytes = p.lastActualStoredBytes;
      const used = usedBytes > 0
        ? `<div style="font-size:10px;color:var(--text-muted)" title="self-reported in the provider's latest signed presence beacon">${
            fmtBytes(usedBytes)} used</div>`
        : '';
      const leaseLive = node.ledger.isProviderLive(p.pub);
      const latency = measuredPerf && p.avgLatencyMs > 0 ? `${p.avgLatencyMs.toFixed(0)}ms` : noProbe;
      const spotCheck = measuredPerf ? `${Math.round(p.spotCheckPassRate * 100)}%` : noProbe;
      const scoreColor = p.score >= 0.8 ? 'var(--success)' : p.score >= 0.4 ? 'var(--warning)' : 'var(--danger)';
      return `<tr${isMine ? ' style="background:rgba(34,211,238,0.04);"' : ''}>
        <td>${copyBtn(p.pub)}${isMine ? ' <span style="color:var(--accent);font-size:11px;">(you)</span>' : ''}${
          p.countryCode ? ` <span style="color:var(--text-muted);font-size:11px;" title="self-reported in the provider's signed presence beacon">${escHtml(p.countryCode)}</span>` : ''}${
          leaseLive ? '' : ' <span style="color:var(--warning);font-size:11px;" title="lease lapsed — not counted toward redundancy until it is observed serving again">(lapsed)</span>'}</td>
        <td>${p.capacityGB.toLocaleString()} GB${used}</td>
        <td>${status}</td>
        <td>${latency}</td>
        <td>${spotCheck}</td>
        <td>${unknown ? noChain : `<strong style="color:${scoreColor}">${p.score.toFixed(3)}</strong>`}</td>
      </tr>`;
    }).join('');
  }

  // Render content library
  const libraryList = $('#contentLibraryList');
  const records = loadContentLibrary();
  const trackedCids = node.storage.getTrackedCids();
  const typeIcons: Record<string, string> = {
    image: '🖼️', video: '🎬', audio: '🎵', html: '🌐', css: '🎨',
    js: '⚙️', json: '📋', other: '📁',
  };
  if (records.length === 0) {
    libraryList.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--text-muted)">No content stored yet</td></tr>';
  } else {
    libraryList.innerHTML = records.map(r => {
      const date = new Date(r.timestamp).toLocaleDateString();
      const sizeStr = r.sizeBytes > 1024 * 1024
        ? `${(r.sizeBytes / 1024 / 1024).toFixed(1)} MB`
        : r.sizeBytes > 1024 ? `${(r.sizeBytes / 1024).toFixed(1)} KB` : `${r.sizeBytes} B`;
      const icon = typeIcons[r.contentType] || '📄';
      const visCell = r.encrypted
        ? `<span style="color:var(--warning);font-size:11px;font-weight:600;">Private</span>`
        : `<span style="color:var(--accent);font-size:11px;font-weight:600;">Public</span>`;
      // LIVE holders, never "confirmed ever" (lapsed leases are not replicas);
      // the sample size rides along so the figure can be judged.
      const holders = node.storage.holderCounts(r.cid);
      const providerCell = holders.ever === 0
        ? `<span style="color:var(--text-muted);font-size:11px;">Local only</span>`
        : holders.live > 0
          ? `<span style="color:var(--success);font-size:11px;font-weight:600;">${holders.live} live</span>`
            + (holders.ever > holders.live
              ? `<span style="color:var(--text-muted);font-size:10px;"> (${holders.ever} ever)</span>`
              : '')
          : `<span style="color:var(--danger);font-size:11px;font-weight:600;">0 live</span>`
            + `<span style="color:var(--text-muted);font-size:10px;"> (${holders.ever} ever)</span>`;
      return `<tr>
        <td>${escHtml(r.name)}</td>
        <td>${icon} ${escHtml(r.contentType)}</td>
        <td>${visCell}</td>
        <td>${sizeStr}</td>
        <td>${date}</td>
        <td>${copyBtn(r.cid)}</td>
        <td>${providerCell}</td>
        <td style="white-space:nowrap;">
          <button class="btn btn-outline" style="font-size:11px;padding:2px 8px;"
            onclick="fillRetrieveCid('${escHtml(r.cid)}')">Use CID</button>
          <button class="btn btn-outline" style="font-size:11px;padding:2px 8px;"
            onclick="distributeFromLibrary('${escHtml(r.cid)}')">Distribute</button>
          <button class="btn btn-outline" style="font-size:11px;padding:2px 8px;color:var(--accent);border-color:var(--accent);"
            onclick="openReplaceModal('${escHtml(r.cid)}')">Replace</button>
          <button class="btn btn-outline" style="font-size:11px;padding:2px 8px;color:var(--danger);border-color:var(--danger);"
            onclick="removeFromLibraryAndRefresh('${escHtml(r.cid)}')">Remove</button>
        </td>
      </tr>`;
    }).join('');
  }
}
