import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Every route the relay answers is in the table of docs/SUPERNODE.md, and nothing there is made up. */
describe('the relay API and its table', () => {
  const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
  const code = ['./http.ts', './judge/service.ts', './server.ts', './smoke-hub.ts'].map(read).join('\n');
  const answered = new Set([...code.matchAll(/(?:url|pathname)(?:\?\.|\.)?(?:startsWith\(| === )'(\/[a-z/-]+)/g)].map(m => m[1]!.replace(/[/-]$/, '')));
  const written = new Set([...read('../docs/SUPERNODE.md').matchAll(/`(?:GET|POST|WS) (\/[a-z/-]+)/g)].map(m => m[1]!.replace(/[/-]$/, '')));

  it('finds the routes at all', () => { for (const r of ['/resolve', '/judge/ticket', '/checkpoint', '/own']) expect(answered).toContain(r); expect(answered.size).toBeGreaterThan(35); });
  it('writes down each one', () => expect([...answered].filter(r => r !== '/judge' && !written.has(r))).toEqual([]));
  it('writes down no other', () => expect([...written].filter(r => !answered.has(r))).toEqual([]));
});
