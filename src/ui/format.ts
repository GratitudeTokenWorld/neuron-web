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

export function fmtBytes(n: number): string {
  return n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} MB`
       : n > 1024        ? `${(n / 1024).toFixed(1)} KB`
                         : `${n} B`;
}
