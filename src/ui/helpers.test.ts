import { describe, it, expect } from 'vitest';
import { escHtml, trunc, cpBtn, copyBtn } from './dom.js';
import { blockAccount, blockAmount, storageCapacityText, type ExplorerBlock } from './blocks.js';
import { mimeToExt, mimeTypeIcon, fmtBytes } from './format.js';

describe('escHtml', () => {
  it('escapes all five HTML-significant characters', () => {
    expect(escHtml(`<a href="x" onclick='y'>&</a>`))
      .toBe('&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });
  it('escapes & first, so an existing entity is not double-decoded into markup', () => {
    expect(escHtml('&lt;')).toBe('&amp;lt;');
  });
});

describe('trunc', () => {
  it('leaves short strings alone', () => {
    expect(trunc('abc')).toBe('abc');
    expect(trunc('x'.repeat(16))).toBe('x'.repeat(16));
  });
  it('keeps both ends around an ellipsis', () => {
    expect(trunc('0123456789abcdefXYZ')).toBe('01234567…bcdefXYZ');
    expect(trunc('0123456789', 5)).toBe('012…89');
  });
});

describe('copy buttons', () => {
  it('cannot be broken out of by a quote in the copied text', () => {
    const html = cpBtn(`a'); alert(1); ('`);
    expect(html).not.toContain(`'); alert`);
    // Not `&#39;`: the parser decodes that back to a quote before the handler
    // runs (dom.test.ts runs the handler and proves it). The quote is a JS escape.
    expect(html).toContain('\\u0027');
  });
  it('copyBtn shows the truncated text unless a display string is given', () => {
    expect(copyBtn('0123456789abcdefghij')).toContain('>0123456…defghij<');
    expect(copyBtn('abc', '<b>')).toContain('&lt;b&gt;');
  });
});

describe('block field normalization', () => {
  it('reads the engine field, falling back to the legacy one', () => {
    expect(blockAccount({ accountId: 'eng', accountPub: 'legacy' })).toBe('eng');
    expect(blockAccount({ accountPub: 'legacy' })).toBe('legacy');
    expect(blockAccount({})).toBe('');
  });
  it('converts a bigint engine amount to a number and accepts legacy receiveAmount', () => {
    expect(blockAmount({ amount: 1_000_000n })).toBe(1_000_000);
    expect(blockAmount({ receiveAmount: 42 })).toBe(42);
    expect(blockAmount({})).toBe(0);
  });
});

describe('storageCapacityText', () => {
  const blk = (type: string, capacityGB: unknown) => ({ type, storage: { capacityGB } }) as unknown as ExplorerBlock;
  it('signs a deregister negative', () => {
    expect(storageCapacityText(blk('storage-register', 5))).toBe('5 GB');
    expect(storageCapacityText(blk('storage-deregister', 5))).toBe('-5 GB');
  });
  it('refuses a non-numeric capacity — these rows are raw innerHTML', () => {
    expect(storageCapacityText(blk('storage-deregister', '<img src=x onerror=alert(1)>'))).toBeUndefined();
    expect(storageCapacityText(blk('storage-register', Infinity))).toBeUndefined();
    expect(storageCapacityText({ type: 'send' } as unknown as ExplorerBlock)).toBeUndefined();
  });
});

describe('content formatting', () => {
  it('maps known MIME types and falls back by family', () => {
    expect(mimeToExt('image/jpeg')).toBe('.jpg');
    expect(mimeToExt('application/json')).toBe('.json');
    expect(mimeToExt('video/x-unknown')).toBe('.mp4');
    expect(mimeToExt('audio/x-unknown')).toBe('.mp3');
    expect(mimeToExt('application/zip')).toBe('');
  });
  it('picks an icon by family', () => {
    expect(mimeTypeIcon('video/webm')).toBe('🎬');
    expect(mimeTypeIcon('text/html; charset=utf-8')).toBe('🌐');
    expect(mimeTypeIcon('text/plain')).toBe('📄');
    expect(mimeTypeIcon('application/zip')).toBe('📁');
  });
  it('formats byte counts with strict thresholds', () => {
    expect(fmtBytes(500)).toBe('500 B');
    expect(fmtBytes(1024)).toBe('1024 B');
    expect(fmtBytes(2048)).toBe('2.0 KB');
    expect(fmtBytes(1024 * 1024)).toBe('1024.0 KB');
    expect(fmtBytes(1024 * 1024 + 1)).toBe('1.00 MB');
    expect(fmtBytes(3 * 1024 * 1024)).toBe('3.00 MB');
  });
});
