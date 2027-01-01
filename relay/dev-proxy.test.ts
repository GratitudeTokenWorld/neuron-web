import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (p: string): string => readFileSync(new URL(p, import.meta.url), 'utf8');

/** Not asked of the app's own origin. */
const NOT_PASSED_ON: Record<string, string> = {
  '/log-reload': 'a middleware of the dev server', '/relay-info': 'asked at the addresses of relays only',
  '/day': 'between relays', '/day-pay': 'between relays', '/day-first': 'between relays', '/vote-sync': 'between relays', '/label-sync': 'between relays',
};

describe('the dev server', () => {
  // A path it does not know it answers itself, with the page and a 200: the app then takes the relay for one that said nothing.
  it('passes every question of the relay on', () => {
    const routes = new Set([...read('./http.ts').matchAll(/req\.url\??\.?(?:startsWith\(| === )'(\/[a-z][a-z-]*)/g)].map(m => m[1]!));
    const passed = [...read('../vite.config.ts').matchAll(/^ {6}'(\/[a-z-]+)': \{/gm)].map(m => m[1]!);
    expect(routes.size).toBeGreaterThan(25);
    expect(passed.length).toBeGreaterThan(20);
    expect([...routes].filter(r => !(r in NOT_PASSED_ON) && !passed.some(p => r === '/own-' ? p.startsWith(r) : r.startsWith(p)))).toEqual([]);
  });
});
