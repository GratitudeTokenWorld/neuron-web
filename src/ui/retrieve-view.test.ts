import { describe, it, expect } from 'vitest';
import { cidSlug, downloadFilename, manifestView, streamCardHtml } from './retrieve-view.js';
import { HOSTILE, callRecorder, handlersOf, hasInjectedMarkup, runHandler } from './test-html.js';

const CID = 'bafkreiabcdef0123';

describe('manifestView — a manifest is publisher-chosen JSON', () => {
  it('coerces every field to its declared type', () => {
    const v = manifestView({ name: 7, mimeType: {}, size: '1);alert(1);//', streamChunks: 'abc', encrypted: 'yes' });
    expect(v).toEqual({ name: '', mime: 'application/octet-stream', size: undefined, chunks: 0, encrypted: true });
  });
  it('a negative or infinite size is unknown', () => {
    expect(manifestView({ size: -5 }).size).toBeUndefined();
    expect(manifestView({ size: Infinity }).size).toBeUndefined();
    expect(manifestView({ size: 0 }).size).toBe(0);
  });
  it('tolerates a missing manifest', () => {
    expect(manifestView(undefined).mime).toBe('application/octet-stream');
  });
});

describe('streamCardHtml — hostile manifest fields', () => {
  it('a string size can neither inject markup (fmtBytes) nor code (the numeric onclick argument)', () => {
    const card = streamCardHtml(CID, manifestView({ size: '<img src=x onerror=alert(1)>', streamChunks: [{}], mimeType: 'video/mp4' }), 'owner');
    expect(hasInjectedMarkup(card)).toBe(false);
    const { calls, globals } = callRecorder('ncPlayStream', 'ncDownloadStream');
    for (const h of handlersOf(card)) runHandler(h, globals);
    expect(calls.map(c => c.args[3 + (c.fn === 'ncDownloadStream' ? 1 : 0)])).toEqual([0, 0]);
    expect(card).toContain('—');   // size shown as unknown, not "0 B"
  });

  it('name and MIME reach Download/Play as exact data, never as code', () => {
    const meta = manifestView({ name: HOSTILE.jsBreak, mimeType: `video/mp4');alert(1);('`, size: 123, streamChunks: [{}, {}] });
    const card = streamCardHtml(CID, meta, HOSTILE.backslash);
    expect(hasInjectedMarkup(card)).toBe(false);
    const { calls, globals } = callRecorder('ncPlayStream', 'ncDownloadStream');
    for (const h of handlersOf(card)) runHandler(h, globals);
    const dl = calls.find(c => c.fn === 'ncDownloadStream')!;
    expect(dl.args).toEqual([CID, HOSTILE.backslash, meta.mime, downloadFilename(meta.name, CID, meta.mime), 123, `streamStatus_${cidSlug(CID)}`]);
    const play = calls.find(c => c.fn === 'ncPlayStream')!;
    expect(play.args.slice(0, 4)).toEqual([CID, HOSTILE.backslash, meta.mime, 123]);
  });

  it('escapes the display name and MIME in markup', () => {
    const card = streamCardHtml(CID, manifestView({ name: HOSTILE.tag, mimeType: HOSTILE.tag, size: 1 }), 'o');
    expect(hasInjectedMarkup(card)).toBe(false);
    expect(card).toContain('&lt;img');
  });

  it('a typed CID with quotes cannot break the generated element ids', () => {
    expect(cidSlug(`a"b'c<d>e`)).toBe('a_b_c_d_');
    expect(cidSlug('bafy1234xyz')).toBe('bafy1234');
    const card = streamCardHtml(`"><img src=x onerror=alert(1)>`, manifestView({ mimeType: 'audio/ogg', size: 1 }), 'o');
    expect(hasInjectedMarkup(card)).toBe(false);
  });

  it('shows Play only for audio/video, and the chunk count', () => {
    expect(streamCardHtml(CID, manifestView({ mimeType: 'application/zip', size: 1 }), 'o')).not.toContain('ncPlayStream');
    expect(streamCardHtml(CID, manifestView({ mimeType: 'audio/ogg', size: 1, streamChunks: [1, 2, 3] }), 'o')).toContain('3 chunks');
  });
});

describe('downloadFilename', () => {
  it('uses the name, else a CID prefix, plus the MIME extension', () => {
    expect(downloadFilename('clip', CID, 'video/mp4')).toBe('clip.mp4');
    expect(downloadFilename('', CID, 'application/x-neuron')).toBe(CID.slice(0, 12) + '.json');
    expect(downloadFilename('a', CID, 'application/zip')).toBe('a');
  });
});
