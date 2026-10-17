/**
 * Pure HTML builders for the Storage tab: provider rows, the network stat bar,
 * this device's provider row and content-library rows. storage-tab.ts reads the
 * node and hands these plain values; nothing here touches the DOM or the node,
 * so the escaping and the "unmeasured is —" rules are unit-tested
 * (storage-view.test.ts).
 *
 * Every numeric field is COERCED (finiteNum) before it is formatted: a
 * DISCOVERED provider is built from an archive's copy of its register block,
 * which is signature-checked but never run through `validate()`, so its
 * `capacityGB` is whatever the signer wrote — and a string's `toLocaleString()`
 * is the string itself, i.e. raw markup into innerHTML.
 */
import type { ContentRecord } from './content-library';
import { copyBtn, escHtml, jsArg } from './dom';
import { finiteNum, fmtBytes, fmtGB } from './format';

/** The provider fields the Storage tab renders (a StorageProviderState, or a discovered stub). */
export interface ProviderView {
  pub: string;
  capacityGB: unknown;
  lastActualStoredBytes: unknown;
  avgLatencyMs: unknown;
  spotCheckPassRate: unknown;
  score: unknown;
  countryCode?: unknown;
  discovered?: boolean;
}

const dash = (why: string) => `<span style="color:var(--text-muted)" title="${why}">&mdash;</span>`;
const NO_CHAIN = dash('not measured — we hold none of this provider’s chain');
const NO_PROBE = dash('not measured — no content has been fetched from this provider yet');
const BAD_VALUE = dash('not a number — the provider published an unreadable value');

/** Capacity cell text: "N GB", or "—" when the declared value is not a number. */
function capacityText(capacityGB: unknown): string {
  const cap = finiteNum(capacityGB);
  return cap === undefined ? BAD_VALUE : `${cap.toLocaleString()} GB`;
}

const scoreColorOf = (score: number) => score >= 0.8 ? 'var(--success)' : score >= 0.4 ? 'var(--warning)' : 'var(--danger)';

/** One row of the network providers table. */
export function providerRowHtml(
  p: ProviderView,
  o: { isMine: boolean; live: boolean; measuredPerf: boolean },
): string {
  // DISCOVERED = known only from an archive: we hold none of its chain, so
  // score/earnings are unmeasured and rendered "—" (SCREENING.md §5).
  const unknown = p.discovered === true;
  // Whether it is serving now: the lease, from observed service. A held
  // chain (ours included) makes a lapse a known state, not an unknown.
  const status = o.live ? 'serving'
    : unknown ? NO_CHAIN
    : '<span style="color:var(--warning)" title="lease lapsed — no service observed within the lease window">lapsed</span>';
  // Bytes held and country come from the provider's own signed presence
  // beacon, so they are knowable (self-reported) about a stranger.
  const usedBytes = finiteNum(p.lastActualStoredBytes) ?? 0;
  const used = usedBytes > 0
    ? `<div style="font-size:10px;color:var(--text-muted)" title="self-reported in the provider's latest signed presence beacon">${
        fmtBytes(usedBytes)} used</div>`
    : '';
  // Latency/spot-check exist only once this node has fetched from the
  // provider; until then they are unmeasured, self included.
  const latencyMs = finiteNum(p.avgLatencyMs);
  const latency = o.measuredPerf && latencyMs !== undefined && latencyMs > 0 ? `${latencyMs.toFixed(0)}ms` : NO_PROBE;
  const passRate = finiteNum(p.spotCheckPassRate);
  const spotCheck = o.measuredPerf && passRate !== undefined ? `${Math.round(passRate * 100)}%` : NO_PROBE;
  const score = finiteNum(p.score);
  const scoreCell = unknown ? NO_CHAIN
    : score === undefined ? BAD_VALUE
    : `<strong style="color:${scoreColorOf(score)}">${score.toFixed(3)}</strong>`;
  const country = typeof p.countryCode === 'string' && p.countryCode ? p.countryCode : '';
  return `<tr${o.isMine ? ' style="background:rgba(34,211,238,0.04);"' : ''}>
        <td>${copyBtn(p.pub)}${o.isMine ? ' <span style="color:var(--accent);font-size:11px;">(you)</span>' : ''}${
          country ? ` <span style="color:var(--text-muted);font-size:11px;" title="self-reported in the provider's signed presence beacon">${escHtml(country)}</span>` : ''}${
          o.live ? '' : ' <span style="color:var(--warning);font-size:11px;" title="lease lapsed — not counted toward redundancy until it is observed serving again">(lapsed)</span>'}</td>
        <td>${capacityText(p.capacityGB)}${used}</td>
        <td>${status}</td>
        <td>${latency}</td>
        <td>${spotCheck}</td>
        <td>${scoreCell}</td>
      </tr>`;
}

/** This device's own provider row (the "my stats" table). */
export function myProviderStatsRowHtml(p: ProviderView): string {
  const latencyMs = finiteNum(p.avgLatencyMs);
  const latency = latencyMs !== undefined && latencyMs > 0 ? `${latencyMs.toFixed(0)}ms` : '-';
  const usedBytes = finiteNum(p.lastActualStoredBytes) ?? 0;
  const myUsed = usedBytes > 0
    ? `<div style="font-size:10px;color:var(--text-muted)">${fmtBytes(usedBytes)} used</div>`
    : '<div style="font-size:10px;color:var(--text-muted)">empty — declared capacity earns nothing</div>';
  const score = finiteNum(p.score);
  return `<tr>
        <td>${capacityText(p.capacityGB)}${myUsed}</td>
        <td>${latency}</td>
        <td><strong>${score === undefined ? '&mdash;' : score.toFixed(3)}</strong></td>
      </tr>`;
}

/** Network-wide figures for the stat bar. `undefined` = not measured (renders "—"). */
export interface StorageNetworkFigures {
  activeCount: number;
  providerCount: number;
  totalCapGB: number;
  freeGB: number;
  /** Largest single archive's file count; null until an archive answers. */
  fileCount: number | null;
  /** Mean score over providers whose chain this node holds, or undefined with 0 samples. */
  avgScore: number | undefined;
  /** How many providers that mean is over — travels with the figure. */
  sampleSize: number;
}

/**
 * The stat-bar figures. "Active" is the LEASE (observed service), the rule the
 * storage path counts by. Averages cover providers whose CHAIN THIS NODE HOLDS
 * (in practice its own accounts; ARCHITECTURE.md §11), never the network.
 */
export function storageNetworkFigures(
  providers: readonly ProviderView[],
  isLive: (pub: string) => boolean,
  fileCount: number | null,
): StorageNetworkFigures {
  const active = providers.filter(p => isLive(p.pub));
  const totalCapGB = providers.reduce((s, p) => s + (finiteNum(p.capacityGB) ?? 0), 0);
  const storedBytes = active.reduce((s, p) => s + (finiteNum(p.lastActualStoredBytes) ?? 0), 0);
  const freeGB = Math.max(0, totalCapGB - storedBytes / 1_073_741_824);
  const measured = active.filter(p => p.discovered !== true && finiteNum(p.score) !== undefined);
  const avgScore = measured.length
    ? measured.reduce((sum, p) => sum + (p.score as number), 0) / measured.length
    : undefined;
  return {
    activeCount: active.length, providerCount: providers.length,
    totalCapGB, freeGB, fileCount, avgScore, sampleSize: measured.length,
  };
}

/** The stat bar's HTML. `timing` is the storage clock profile (a ⚠ chip unless 'normal'). */
export function storageStatBarHtml(f: StorageNetworkFigures, timing: { name: string; tickMs: number }): string {
  const sampleNote = f.sampleSize === 0 ? 'none measured'
    : f.sampleSize === 1 ? '1 measured'
    : `${f.sampleSize} measured`;
  const band = (v: number | undefined) => v === undefined ? 'var(--text-muted)'
    : v >= 0.8 ? 'var(--success)' : v >= 0.4 ? 'var(--warning)' : 'var(--danger)';
  const chip = (label: string, value: string, color = 'var(--accent)') =>
    `<div style="background:var(--surface2);border-radius:8px;padding:8px 14px;min-width:110px;text-align:center;">
        <div style="font-size:10px;color:var(--text-muted);margin-bottom:2px;letter-spacing:.5px;text-transform:uppercase;">${label}</div>
        <div style="font-size:15px;font-weight:700;color:${color};">${value}</div>
      </div>`;
  // The timing profile is a CONSENSUS input undetectable from a block, so it is
  // shown and a two-device mismatch is read off the screen.
  const timingChip = timing.name === 'normal' ? '' : chip(
    '⚠ Timing',
    `${escHtml(timing.name)} (${Math.round(timing.tickMs / 60_000)}m tick)`,
    'var(--warning)',
  );
  return [
    chip('Providers', `${f.activeCount} / ${f.providerCount}`, f.activeCount > 0 ? 'var(--success)' : 'var(--danger)'),
    chip('Files (archived)', f.fileCount === null ? '—' : f.fileCount.toLocaleString(),
      f.fileCount ? 'var(--success)' : 'var(--text-muted)'),
    chip('Total Capacity', fmtGB(f.totalCapGB)),
    chip('Free Space', fmtGB(f.freeGB), f.freeGB > 1 ? 'var(--success)' : 'var(--warning)'),
    chip(`Score (${sampleNote})`,
      f.avgScore === undefined ? '—' : f.avgScore.toFixed(3), band(f.avgScore)),
    timingChip,
  ].join('');
}

const TYPE_ICONS: Record<string, string> = {
  image: '🖼️', video: '🎬', audio: '🎵', html: '🌐', css: '🎨',
  js: '⚙️', json: '📋', other: '📁',
};

/** Library size text (one decimal for MB, unlike fmtBytes); "—" for a non-number. */
export function librarySizeText(sizeBytes: unknown): string {
  const n = finiteNum(sizeBytes);
  if (n === undefined || n < 0) return '—';
  return n > 1024 * 1024
    ? `${(n / 1024 / 1024).toFixed(1)} MB`
    : n > 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

/**
 * The holders cell: LIVE holders, never "confirmed ever" (lapsed leases are not
 * replicas); the ever-count rides along so the figure can be judged.
 */
export function holdersCellHtml(holders: { live: number; ever: number }): string {
  return holders.ever === 0
    ? `<span style="color:var(--text-muted);font-size:11px;">Local only</span>`
    : holders.live > 0
      ? `<span style="color:var(--success);font-size:11px;font-weight:600;">${holders.live} live</span>`
        + (holders.ever > holders.live
          ? `<span style="color:var(--text-muted);font-size:10px;"> (${holders.ever} ever)</span>`
          : '')
      : `<span style="color:var(--danger);font-size:11px;font-weight:600;">0 live</span>`
        + `<span style="color:var(--text-muted);font-size:10px;"> (${holders.ever} ever)</span>`;
}

/** One content-library row. The CID goes into inline onclick handlers, so it is jsArg-escaped. */
export function libraryRowHtml(r: ContentRecord, holders: { live: number; ever: number }): string {
  const date = new Date(r.timestamp).toLocaleDateString();
  const icon = TYPE_ICONS[r.contentType] || '📄';
  const visCell = r.encrypted
    ? `<span style="color:var(--warning);font-size:11px;font-weight:600;">Private</span>`
    : `<span style="color:var(--accent);font-size:11px;font-weight:600;">Public</span>`;
  const cidArg = jsArg(String(r.cid));
  return `<tr>
        <td>${escHtml(String(r.name))}</td>
        <td>${icon} ${escHtml(String(r.contentType))}</td>
        <td>${visCell}</td>
        <td>${librarySizeText(r.sizeBytes)}</td>
        <td>${escHtml(date)}</td>
        <td>${copyBtn(String(r.cid))}</td>
        <td>${holdersCellHtml(holders)}</td>
        <td style="white-space:nowrap;">
          <button class="btn btn-outline" style="font-size:11px;padding:2px 8px;"
            onclick="fillRetrieveCid('${cidArg}')">Use CID</button>
          <button class="btn btn-outline" style="font-size:11px;padding:2px 8px;"
            onclick="distributeFromLibrary('${cidArg}')">Distribute</button>
          <button class="btn btn-outline" style="font-size:11px;padding:2px 8px;color:var(--accent);border-color:var(--accent);"
            onclick="openReplaceModal('${cidArg}')">Replace</button>
          <button class="btn btn-outline" style="font-size:11px;padding:2px 8px;color:var(--danger);border-color:var(--danger);"
            onclick="removeFromLibraryAndRefresh('${cidArg}')">Remove</button>
        </td>
      </tr>`;
}
