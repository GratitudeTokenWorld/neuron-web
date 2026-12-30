/** `npm run api-docs`: writes the API reference into docs/API.md and the Docs tab (api-reference.ts). */
import { readFileSync, writeFileSync } from 'node:fs';
import { intoPage, readReference, toHtml, toMarkdown } from './api-reference';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const write = (p: string, s: string, like: string) => writeFileSync(new URL(`../${p}`, import.meta.url), like.includes('\r\n') ? s.replace(/\r?\n/g, '\r\n') : s);
const r = readReference({ api: read('src/api/neuronchain-api.ts'), files: read('src/app/files.ts'), events: read('src/api/events.ts'), errors: read('src/app/errors.ts'), examples: read('src/api/examples.ts'),
  wallet: read('src/api/wallet-api.ts'), person: read('src/app/person.ts'), pins: read('src/app/pins.ts'), signup: read('src/app/signup.ts') });
const page = read('index.html');
write('docs/API.md', toMarkdown(r), page);
write('index.html', intoPage(page, toHtml(r)), page);
console.log(`${r.sections.reduce((n, s) => n + s.entries.length, 0)} methods, ${r.events.length} events, ${r.errors.length} error codes, ${r.examples.length} examples`);
