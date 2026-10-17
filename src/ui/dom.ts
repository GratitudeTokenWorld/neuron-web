/**
 * DOM helpers and HTML-safe formatting shared by every view. No imports: safe to unit-test.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
export const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
export const $$ = <T extends HTMLElement>(sel: string) => document.querySelectorAll<T>(sel);

export function toast(msg: string, type: 'success' | 'error' | 'info' = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

export const fmtTime = (ts: number) => new Date(ts).toLocaleTimeString();
export const trunc = (s: string, n = 16) => s.length <= n ? s : s.slice(0, Math.ceil(n / 2)) + '…' + s.slice(-Math.floor(n / 2));

/** Escape HTML to prevent XSS when inserting user-supplied data into innerHTML */
export function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export const cpBtn = (text: string) => `<button class="btn-copy" onclick="navigator.clipboard.writeText('${escHtml(text)}')" title="Copy">&#x2398;</button>`;
export const copyBtn = (text: string, display?: string) => `${cpBtn(text)}<span class="hash truncate">${escHtml(display || trunc(text, 14))}</span>`;
