import { describe, expect, it } from 'vitest';

/**
 * The screens use what other people's apps have (UI-ACTIONS-AND-API.md C3): what a screen can do and the API cannot, no other interface could
 * offer. Beside `../api/` only what is about this page or this camera, each named here.
 */
const ALLOWED: Record<string, readonly string[]> = {
  '../core/reload-monitor': ['events', 'node-control', 'recovery', 'reset'],
  '../core/keepalive': ['node-control'],
  '../core/test-face': ['capture', 'node-control'],
  '../core/dag-block': ['chain-tab', 'explorer', 'account-create', 'account-tab'],      // the gift at the start, a constant
  '../engine/core/checkpoint': ['explorer'],                          // what a block says, decoded for the eye
  '../connect/visit': ['visit-bar'],                                 // sent here from the window of an app, and back
  '../core/face-verify': ['capture', 'log', 'person', 'post-judge'],
  '../core/face/presence': ['capture'],
  '../core/face/cues': ['capture'],
  '../core/camera-status-text': ['capture', 'person'],
  '../network/judge-client': ['capture'],                             // the camera's own talk with the judging relay
};
const files = import.meta.glob('./*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const screens = Object.entries(files).filter(([f]) => !/\.test\.ts$|test-html/.test(f)).map(([f, text]) => [f.slice(2, -3), text] as const);

describe('the screens and the API', () => {
  it('no screen reaches past the API', () => {
    expect(screens.length).toBeGreaterThan(25);
    const found = screens.flatMap(([name, text]) => [...text.matchAll(/(?:from|import\()\s*'(\.\.\/[^']+)'/g)].map(m => [name, m[1]!] as const));
    expect(found.filter(([, from]) => from.startsWith('../api/')).length).toBeGreaterThan(10);   // the pattern does match
    expect(found.filter(([name, from]) => !from.startsWith('../api/') && !ALLOWED[from]?.includes(name)).map(x => x.join(' ← '))).toEqual([]);
  });

  it('nor asks for a key: an account here is a name and a public key', () => {
    expect(screens.filter(([, text]) => /\.keys\.(priv|epriv)|localKeys|\bkeys:\s*acc/.test(text)).map(([n]) => n)).toEqual([]);
  });
});
