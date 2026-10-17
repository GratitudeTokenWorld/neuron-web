/**
 * Pure formatting helpers for content: MIME → extension/icon, byte sizes.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
export function mimeToExt(mime: string): string {
  const map: Record<string, string> = {
    // Video
    'video/mp4': '.mp4', 'video/webm': '.webm', 'video/ogg': '.ogv',
    'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/av1': '.av1',
    // Audio
    'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/ogg': '.ogg',
    'audio/opus': '.opus', 'audio/flac': '.flac', 'audio/wav': '.wav',
    'audio/webm': '.weba', 'audio/aac': '.aac', 'audio/x-flac': '.flac',
    // Image
    'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif',
    'image/webp': '.webp', 'image/avif': '.avif', 'image/jxl': '.jxl',
    'image/svg+xml': '.svg', 'image/heic': '.heic', 'image/heif': '.heif',
    // Text / code
    'text/html': '.html', 'text/css': '.css', 'text/plain': '.txt',
    'application/javascript': '.js', 'application/json': '.json',
  };
  return map[mime] ?? (mime.startsWith('video/') ? '.mp4' : mime.startsWith('audio/') ? '.mp3' : '');
}

export function mimeTypeIcon(mime: string): string {
  if (mime.startsWith('video/')) return '🎬';
  if (mime.startsWith('audio/')) return '🎵';
  if (mime.startsWith('image/')) return '🖼️';
  if (mime.startsWith('text/html')) return '🌐';
  if (mime.includes('json')) return '📋';
  if (mime.includes('javascript')) return '⚙️';
  if (mime.startsWith('text/')) return '📄';
  return '📁';
}

/**
 * A byte count as text. Not-a-number, infinite or negative input renders "—":
 * sizes reach here from network manifests and presence beacons, and a string
 * fell straight through every comparison into `${n} B` — raw innerHTML.
 */
export function fmtBytes(n: number): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '—';
  return n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} MB`
       : n > 1024        ? `${(n / 1024).toFixed(1)} KB`
                         : `${n} B`;
}

/** A peer- or manifest-supplied number, if it is one: never a string, NaN or ±Infinity. */
export function finiteNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Gigabytes as GB/TB text (the storage stat bar); "—" for a non-finite input. */
export function fmtGB(gb: number): string {
  if (!Number.isFinite(gb)) return '—';
  return gb >= 1024 ? `${(gb / 1024).toFixed(2)} TB` : `${gb.toFixed(1)} GB`;
}

/**
 * Elapsed time as "Ns/Nm/Nh ago". A future timestamp (clock moved back, or a
 * persisted value from another clock) is not "0s ago" — it is unknown: "—".
 */
export function fmtAgo(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return '—';
  const ago = Math.floor(elapsedMs / 1000);
  return ago < 60 ? `${ago}s ago` : ago < 3600 ? `${Math.floor(ago / 60)}m ago` : `${Math.floor(ago / 3600)}h ago`;
}

/** Node uptime; '-' while stopped (uptime 0) or unknown. */
export function fmtUptime(uptimeMs: number): string {
  if (!Number.isFinite(uptimeMs) || uptimeMs <= 0) return '-';
  const uptimeSec = Math.floor(uptimeMs / 1000);
  return uptimeSec < 60 ? `${uptimeSec}s`
    : uptimeSec < 3600 ? `${Math.floor(uptimeSec / 60)}m ${uptimeSec % 60}s`
    : `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m`;
}

/** A PIN lockout's remaining time, rounded UP to the second ("1m 5s", "59s"); never negative. */
export function fmtLockRemaining(remainingMs: number): string {
  const remaining = Number.isFinite(remainingMs) ? Math.max(0, Math.ceil(remainingMs / 1000)) : 0;
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}
