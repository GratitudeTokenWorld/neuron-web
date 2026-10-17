import { describe, it, expect } from 'vitest';
import { cpBtn, copyBtn, escHtml, jsArg } from './dom.js';
import { HOSTILE, decodeEntities, handlersOf, runHandler } from './test-html.js';

/** Run a cpBtn's onclick against a fake clipboard; return what it copied. */
function copied(html: string): unknown[] {
  const written: unknown[] = [];
  const navigator = { clipboard: { writeText: (t: unknown) => { written.push(t); } } };
  const [h] = handlersOf(html);
  expect(h).toBeDefined();
  runHandler(h!, { navigator });
  return written;
}

describe('jsArg — a JS string literal inside an inline handler', () => {
  it('is the identity on hex, base64 and base64url, so ordinary rows render byte-identical', () => {
    for (const s of ['0123abcdef', 'bafyREIabc_-', 'AbC+/=', 'a.b:c,d;e']) expect(jsArg(s)).toBe(s);
  });

  it('escHtml ALONE is broken there: the parser decodes &#39; back and the payload runs', () => {
    // The pre-fix cpBtn shape, kept as the control for the fix below.
    const legacy = `<button onclick="navigator.clipboard.writeText('${escHtml(HOSTILE.jsBreak)}')">`;
    expect(legacy).toContain('&#39;');   // what the old test checked…
    expect(() => copied(legacy)).toThrow(/INJECTED/);   // …and what a browser does
  });

  for (const [name, payload] of Object.entries(HOSTILE)) {
    it(`round-trips the ${name} payload as DATA: the handler copies exactly the input and nothing runs`, () => {
      expect(copied(cpBtn(payload))).toEqual([payload]);
    });
  }

  it('survives line terminators and non-ASCII (they would end or corrupt the literal)', () => {
    for (const s of ['a\nb', 'a\rb', 'a b', 'a b', 'ünï😀']) expect(copied(cpBtn(s))).toEqual([s]);
  });

  it('never leaves a raw quote of either kind in the decoded handler argument', () => {
    const decoded = decodeEntities(jsArg(`'"`));
    expect(decoded).not.toMatch(/['"]/);
  });
});

describe('copyBtn', () => {
  it('escapes the visible text and copies the full value', () => {
    const html = copyBtn(HOSTILE.tag);
    expect(html).not.toContain('<img');
    expect(copied(html)).toEqual([HOSTILE.tag]);
  });
});
