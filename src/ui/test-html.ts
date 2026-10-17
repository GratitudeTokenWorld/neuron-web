/**
 * Test-only helpers for asserting what a browser would make of a builder's
 * HTML, without a DOM. Imported only by *.test.ts files.
 *
 * The point of `handlersOf` + `runHandler`: an inline handler's source is the
 * attribute value AFTER entity decoding, so a test that only checks the HTML
 * string for `&#39;` proves nothing — the parser turns it back into `'` before
 * the JS is compiled. These decode the way the parser does and then actually
 * run the handler against stub globals.
 */

/** Hostile strings every builder must neutralise. */
export const HOSTILE = {
  tag: '<img src=x onerror=alert(1)>',
  attrBreak: '" onmouseover="alert(1)',
  jsBreak: "x');alert(1);('",
  jsBreakDouble: 'x");alert(1);("',
  backslash: "x\\');alert(1);//",
  scriptClose: '</script><script>alert(1)</script>',
  jsUrl: 'javascript:alert(1)',
} as const;

/** Decode the character references escHtml produces (and numeric ones). */
export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Every inline `onclick="…"` handler in the HTML, decoded as the parser would. */
export function handlersOf(html: string): string[] {
  return [...html.matchAll(/onclick="([^"]*)"/g)].map(m => decodeEntities(m[1]!));
}

/**
 * Run a handler's source with the given globals in scope. Any reference to
 * `alert` — the payload every hostile string tries to reach — throws.
 */
export function runHandler(src: string, globals: Record<string, unknown>): void {
  const scope = { ...globals, alert: () => { throw new Error('INJECTED: alert() ran'); } };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function(...Object.keys(scope), src)(...Object.values(scope));
}

/** Record every call made to the named stub functions while a handler runs. */
export function callRecorder(...names: string[]): { calls: Array<{ fn: string; args: unknown[] }>; globals: Record<string, unknown> } {
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  const globals: Record<string, unknown> = {};
  for (const fn of names) globals[fn] = (...args: unknown[]) => { calls.push({ fn, args }); };
  return { calls, globals };
}

/** True if the HTML contains an element/attribute the hostile set tries to inject. */
export function hasInjectedMarkup(html: string): boolean {
  // Escaped text may still READ "onerror=" — only a live tag or an attribute
  // that escaped its quotes is an injection.
  return /<img\b|<script\b|"\s*onmouseover=/i.test(html);
}
