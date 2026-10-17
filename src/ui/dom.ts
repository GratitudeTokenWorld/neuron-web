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

/**
 * A value for a SINGLE-QUOTED JS string literal inside a DOUBLE-QUOTED inline
 * handler attribute (`onclick="f('${jsArg(x)}')"`). escHtml alone is NOT enough
 * there: the HTML parser decodes `&#39;` back to `'` before the handler is
 * compiled, so an escaped quote still closes the JS string. Backslash-escape
 * for JS first, then HTML-escape for the attribute. Identity on hex/base64url.
 */
export function jsArg(s: string): string {
  // Allow-list, not deny-list: every character outside it (quotes, backslash,
  // line terminators, < > &, non-ASCII) becomes a JS \uXXXX escape, so nothing
  // can end the literal or look like markup once the attribute is decoded.
  const js = String(s).replace(/[^A-Za-z0-9 _.,:;=+/-]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return escHtml(js);
}

export const cpBtn = (text: string) => `<button class="btn-copy" onclick="navigator.clipboard.writeText('${jsArg(text)}')" title="Copy">&#x2398;</button>`;
export const copyBtn = (text: string, display?: string) => `${cpBtn(text)}<span class="hash truncate">${escHtml(display || trunc(text, 14))}</span>`;
