import { describe, it, expect } from 'vitest';
import api from './neuronchain-api.ts?raw';
import files from '../app/files.ts?raw';
import events from './events.ts?raw';
import errors from '../app/errors.ts?raw';
import examples from './examples.ts?raw';
import wallet from './wallet-api.ts?raw';
import person from '../app/person.ts?raw';
import pins from '../app/pins.ts?raw';
import signup from '../app/signup.ts?raw';
import page from '../../index.html?raw';
import doc from '../../docs/API.md?raw';
import { intoPage, readReference, toHtml, toMarkdown } from '../../scripts/api-reference';
import { API_EVENTS } from './events';
import { ERROR_CODES } from '../app/errors';
import { NeuronChainAPI } from './neuronchain-api';
import { WalletAPI } from './wallet-api';

const r = readReference({ api, files, events, errors, examples, wallet, person, pins, signup });
const lf = (s: string) => s.replace(/\r\n/g, '\n');

describe('the API reference', () => {
  it('docs/API.md and the Docs tab are what the code says now: if this fails, npm run api-docs', () => {
    expect(lf(doc)).toBe(toMarkdown(r));
    expect(lf(page)).toBe(intoPage(page, toHtml(r)));
  });

  it('every public method, event and error code is in it, each with a word on what it means', () => {
    const methods = r.sections.flatMap(s => s.entries);
    const hidden = ['constructor', 'readKeys', 'provider'];
    expect(methods.map(m => m.name).sort()).toEqual(Object.getOwnPropertyNames(NeuronChainAPI.prototype).filter(n => !hidden.includes(n)).sort());
    expect(r.events.map(e => e.name).sort()).toEqual([...API_EVENTS].sort());
    expect(r.errors.map(e => e.name)).toEqual([...ERROR_CODES]);
    expect([...methods, ...r.events, ...r.errors].filter(e => !e.doc).map(e => e.name)).toEqual([]);
    expect(r.examples.length).toBeGreaterThan(4);
    const own = r.wallet.sections.flatMap(s => s.entries);
    expect(own.map(m => m.name).sort()).toEqual(Object.getOwnPropertyNames(WalletAPI.prototype).filter(n => n !== 'constructor').sort());
    expect(own.filter(e => !e.doc).map(e => e.name)).toEqual([]);
    expect(r.wallet.types).toHaveLength(10);
  });
});
