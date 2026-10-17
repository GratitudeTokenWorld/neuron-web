/**
 * Node tab render: node stats and the known-relays table.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { $, escHtml, trunc } from './dom';
import { appState, node } from './state';

export function refreshNode() {
  const s = node.getStats();
  const uptimeSec = Math.floor(s.uptime / 1000);
  const uptime = s.uptime <= 0 ? '-'
    : uptimeSec < 60 ? `${uptimeSec}s`
    : uptimeSec < 3600 ? `${Math.floor(uptimeSec / 60)}m ${uptimeSec % 60}s`
    : `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m`;
  $('#nodeStats').innerHTML = `
    <div class="stat-item"><div class="stat-label">Status</div><div class="stat-value small" style="color:${s.status === 'stopped' ? 'var(--danger)' : s.status === 'validating' ? 'var(--success)' : 'var(--accent)'}">${s.status.toUpperCase()}</div></div>
    <div class="stat-item"><div class="stat-label">Uptime</div><div class="stat-value">${uptime}</div></div>
    <div class="stat-item"><div class="stat-label">Synapses</div><div class="stat-value">${s.synapses}</div></div>
    <div class="stat-item"><div class="stat-label">Peer ID</div><div class="stat-value small">${trunc(s.peerId, 16)}</div></div>
    <div class="stat-item"><div class="stat-label">Network</div><div class="stat-value small">${s.network}</div></div>
  `;
  refreshRelays();
}

export function refreshRelays() {
  const relays = node.getKnownRelays();
  const connected = new Set(
    (node.net.libp2p?.getConnections?.() ?? []).map((c: { remotePeer: { toString(): string } }) => c.remotePeer.toString())
  );
  const sel = document.getElementById('relayAccountSelect') as HTMLSelectElement | null;
  if (sel) {
    const prev = sel.value;
    sel.innerHTML = appState.localAccounts.length === 0
      ? '<option value="">No accounts</option>'
      : appState.localAccounts.map(a => `<option value="${escHtml(a.pub)}">${escHtml(a.username)}</option>`).join('');
    if (prev) sel.value = prev;
  }
  const list = document.getElementById('knownRelaysList');
  if (!list) return;
  if (relays.length === 0) {
    list.innerHTML = '<p style="font-size:12px;color:var(--text-dim);margin:0;">No community relays known yet.</p>';
    return;
  }
  // ONE ROW PER RELAY (peer), not per multiaddr: a relay has several addresses
  // and "Live" belongs to the peer, so per-address rows showed a phone a Live
  // "localhost" relay.
  const grouped = new Map<string, typeof relays>();
  for (const r of relays) {
    const list = grouped.get(r.peerId);
    if (list) list.push(r); else grouped.set(r.peerId, [r]);
  }
  const byPeer = [...grouped.entries()];
  const prevScroll = (list.querySelector('div') as HTMLDivElement | null)?.scrollLeft ?? 0;
  list.innerHTML = `<div style="overflow-x:auto;-webkit-overflow-scrolling:touch;"><table style="width:100%;min-width:480px;font-size:12px;border-collapse:collapse;">
    <thead><tr style="color:var(--text-dim);text-align:left;">
      <th style="padding:4px 8px;">Status</th>
      <th style="padding:4px 8px;">Address</th>
      <th style="padding:4px 8px;">Last seen</th>
      <th style="padding:4px 8px;">Failures</th>
      <th style="padding:4px 8px;"></th>
    </tr></thead>
    <tbody>${byPeer.map(([peerId, addrs]) => {
      const live = connected.has(peerId);
      const lastSeen = Math.max(...addrs.map(a => a.lastSeen));
      const ago = Math.floor((Date.now() - lastSeen) / 1000);
      const agoStr = ago < 60 ? `${ago}s ago` : ago < 3600 ? `${Math.floor(ago / 60)}m ago` : `${Math.floor(ago / 3600)}h ago`;
      const fails = Math.min(...addrs.map(a => a.failCount));
      return `<tr>
        <td style="padding:4px 8px;vertical-align:top;" title="${live
          ? 'direct libp2p connection open to this relay'
          : 'no direct libp2p connection. Over the HTTPS tunnel a phone CANNOT dial a raw-IP ws:// relay (mixed content), so only the same-origin dev relay is ever Live there — the others are still reached over HTTP and still carry your traffic via relay-to-relay federation.'}"><span style="color:${
          live ? 'var(--success)' : 'var(--warning)'}">&#9679;</span> ${live ? 'Live' : 'No P2P link'}</td>
        <td style="padding:4px 8px;font-family:monospace;color:var(--text-dim);">${addrs.map(a =>
          `<div title="${escHtml(a.addr)}">${escHtml(trunc(a.addr, 40))}</div>`).join('')}</td>
        <td style="padding:4px 8px;vertical-align:top;">${agoStr}</td>
        <td style="padding:4px 8px;vertical-align:top;">${fails}</td>
        <td style="padding:4px 8px;vertical-align:top;"><button class="btn btn-outline" style="padding:2px 8px;font-size:11px;" data-remove-relay="${escHtml(addrs.map(a => a.addr).join('|'))}">Remove</button></td>
      </tr>`;
    }).join('')}</tbody></table></div>`;
  const scroller = list.querySelector('div') as HTMLDivElement | null;
  if (scroller && prevScroll) scroller.scrollLeft = prevScroll;
  list.querySelectorAll('[data-remove-relay]').forEach(btn => {
    btn.addEventListener('click', async () => {
      // Remove drops the RELAY, so every address it is known by goes — leaving
      // one behind would resurrect the row on the next gossip.
      for (const addr of btn.getAttribute('data-remove-relay')!.split('|')) {
        for (let i = 0; i < 3; i++) await node.net.markRelayFailed(addr);
      }
      refreshRelays();
    });
  });
}
