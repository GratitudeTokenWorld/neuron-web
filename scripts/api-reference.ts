/**
 * The API reference, written from the code: methods and events with their comments, error codes, examples
 * (docs/UI-ACTIONS-AND-API.md C14). `npm run api-docs` puts it into docs/API.md and the Docs tab;
 * src/api/reference.test.ts fails when either is not what the code says. Pure: texts in, texts out.
 */
import ts from 'typescript';

/** File name → its text. */
export type Sources = Readonly<Record<'api' | 'files' | 'events' | 'errors' | 'examples' | 'wallet' | 'person' | 'pins' | 'signup', string>>;

interface Entry { name: string; signature: string; doc: string }
interface Section { title: string; entries: Entry[] }
interface Example { title: string; code: string }
export interface Reference { sections: Section[]; types: Entry[]; wallet: { sections: Section[]; types: Entry[] }; events: Entry[]; errors: Entry[]; examples: Example[] }

const parse = (name: string, text: string) => ts.createSourceFile(name, text.replace(/\r\n/g, '\n'), ts.ScriptTarget.ES2022, true);

/** A node's comment as one paragraph; `{@link x}` becomes `x`. */
function docOf(node: ts.Node): string {
  const last = (node as unknown as { jsDoc?: ts.JSDoc[] }).jsDoc?.at(-1);
  if (!last) return '';
  const text = last.getText().replace(/^\/\*\*|\*\/$/g, '').split('\n').map(l => l.replace(/^\s*\* ?/, '').trim()).join(' ');
  return text.replace(/\{@link ([^}]+)\}/g, (_, n: string) => `\`${n.replace(/^ApiEvents\.|^"|"$/g, '').replace(/"/g, '').replace(/^[A-Z]\w+\.(?=[a-z])/, '')}\``).replace(/\s+/g, ' ').trim();
}

const isPrivate = (m: ts.ClassElement) => ts.canHaveModifiers(m) && !!ts.getModifiers(m)?.some(x => x.kind === ts.SyntaxKind.PrivateKeyword);
const oneLine = (s: string) => s.replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();

/** A class's public methods and getters, under the headings its source has. */
function methodsOf(file: ts.SourceFile, className: string): Section[] {
  const text = file.getFullText();
  const cls = file.statements.find((s): s is ts.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === className);
  if (!cls) throw new Error(`class ${className} not found`);
  const headings = [...text.matchAll(/\/\/ ── (.+?) ─+/g)].map(m => ({ at: m.index, title: m[1]! }));
  const sections: Section[] = headings.map(h => ({ title: h.title, entries: [] }));
  for (const m of cls.members) {
    if (isPrivate(m) || (m.name && ts.isPrivateIdentifier(m.name)) || ts.isConstructorDeclaration(m)) continue;
    const name = m.name?.getText() ?? '', at = headings.filter(h => h.at < m.getStart()).length - 1;
    if (at < 0) continue;   // VERSION, told in the introduction
    if (ts.isMethodDeclaration(m)) {
      if (!m.type) throw new Error(`${name}: a public method must say what it returns`);
      const generics = m.typeParameters?.length ? `<${m.typeParameters.map(t => t.getText()).join(', ')}>` : '';
      sections[at]!.entries.push({ name, signature: oneLine(`${name}${generics}(${m.parameters.map(p => p.getText()).join(', ')}): ${m.type.getText()}`), doc: docOf(m) });
    } else if (ts.isGetAccessorDeclaration(m)) {
      sections[at]!.entries.push({ name, signature: `${name}: ${m.type?.getText() ?? ''}`, doc: docOf(m) });
    }
  }
  return sections;
}

/** The types the files export; `only` names those that matter to a caller, if not all do. */
function typesOf(files: readonly ts.SourceFile[], only?: readonly string[]): Entry[] {
  const types: Entry[] = [];
  for (const file of files) {
    for (const s of file.statements) {
      if (!(ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) || !ts.getModifiers(s)?.some(x => x.kind === ts.SyntaxKind.ExportKeyword) || (only && !only.includes(s.name.text))) continue;
      types.push({ name: s.name.text, signature: s.getText().replace(/^export /, '').replace(/\/\*\*([\s\S]*?)\*\//g, (_, d: string) => `/** ${d.replace(/\n\s*\*/g, ' ').replace(/\{@link (?:Files\.)?([^}]+)\}/g, '$1').trim()} */`), doc: docOf(s) });
    }
  }
  return types;
}

export function readReference(src: Sources): Reference {
  const api = parse('api.ts', src.api), walletFile = parse('wallet.ts', src.wallet);
  const sections = methodsOf(api, 'NeuronChainAPI'), types = typesOf([api, parse('files.ts', src.files)]);
  const wallet = {
    sections: methodsOf(walletFile, 'WalletAPI'),
    types: typesOf([walletFile, parse('signup.ts', src.signup), parse('pins.ts', src.pins), parse('person.ts', src.person)],
      ['OwnAccount', 'ServerRequest', 'WalletOptions', 'NewAccount', 'PinState', 'Person', 'CameraRun', 'Step', 'PinAnswer', 'FaceFailure']),
  };

  const map = parse('events.ts', src.events).statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === 'ApiEvents');
  const events = [...(map?.members ?? [])].filter((m): m is ts.PropertySignature => ts.isPropertySignature(m)).map(m => ({ name: (m.name as ts.StringLiteral).text, signature: m.type!.getText().replace('None', '{}'), doc: docOf(m) }));

  const errors: Entry[] = [];
  const walk = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && n.name.getText() === 'ERRORS') {
      const o = (n.initializer as ts.AsExpression).expression as ts.ObjectLiteralExpression;
      for (const p of o.properties) if (ts.isPropertyAssignment(p)) errors.push({ name: p.name.getText(), signature: '', doc: (p.initializer as ts.StringLiteral).text });
    }
    ts.forEachChild(n, walk);
  };
  walk(parse('errors.ts', src.errors));

  const examples = [...src.examples.replace(/\r\n/g, '\n').matchAll(/^ *\/\/ #region (.+)\n([\s\S]*?)^ *\/\/ #endregion/gm)].map(([, title, code]) => {
    const lines = code!.trimEnd().split('\n'), indent = Math.min(...lines.filter(l => l.trim()).map(l => l.length - l.trimStart().length));
    return { title: title!, code: lines.map(l => l.slice(indent)).join('\n') };
  });
  return { sections, types, wallet, events, errors, examples };
}

const HEAD = 'An app names an account by its public key; the key pair is given once, to `registerKey`. A method returns its result or throws a `NeuronError`: decide by its `code`, the text may change. '
  + 'Amounts are whole milli-UNIT (1 UNIT = 1,000). What this device cannot know is left out, never shown as 0. While the network is in development the API may still change (`NeuronChainAPI.VERSION`).';

const WALLET = 'For programs a person trusts with their keys: a wallet, or an interface of your own for this network. It keeps the accounts of a device, sealed, and has everything only their owner may do. '
  + 'Its `api` is the class above, already knowing those accounts. Any other app should take that class alone and never ask for a PIN or a face. '
  + '`person` is what only the person can do, as your interface shows it: open the camera, enter a PIN.';

export function toMarkdown(r: Reference): string {
  const cell = (s: string) => s.replace(/\|/g, '\\|');
  const out = ['# NeuronChainAPI', '', '<!-- Written by `npm run api-docs` from src/api/ and src/app/. Change the comments there, not this file. -->', '', HEAD, '',
    'One warning before all others: **the same key must never be used in two places at once.** Two blocks for one place in a chain freeze the account for good.', '', '## Examples', ''];
  for (const e of r.examples) out.push(`### ${e.title}`, '', '```ts', e.code, '```', '');
  for (const s of r.sections) {
    out.push(`## ${s.title}`, '');
    for (const e of s.entries) out.push(`### ${e.name}`, '', '```ts', e.signature, '```', '', ...(e.doc ? [e.doc, ''] : []));
  }
  out.push('## Events', '', '`on(event, listener)` returns the function that takes the listener off again.', '', '| Event | Payload | Meaning |', '|---|---|---|', ...r.events.map(e => `| \`${e.name}\` | \`${cell(e.signature)}\` | ${cell(e.doc)} |`), '');
  out.push('## Error codes', '', '| Code | Meaning |', '|---|---|', ...r.errors.map(e => `| \`${e.name}\` | ${cell(e.doc)} |`), '');
  out.push('## Types', '', '```ts', r.types.map(t => t.signature).join('\n\n'), '```', '');
  out.push('# WalletAPI', '', WALLET, '');
  for (const s of r.wallet.sections) {
    out.push(`## ${s.title}`, '');
    for (const e of s.entries) out.push(`### ${e.name}`, '', '```ts', e.signature, '```', '', ...(e.doc ? [e.doc, ''] : []));
  }
  out.push('## Its types', '', '```ts', r.wallet.types.map(t => t.signature).join('\n\n'), '```', '');
  return out.join('\n');
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const inline = (s: string) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

/** The same for the Docs tab, between the two marks in index.html. */
export function toHtml(r: Reference): string {
  const table = (head: string[], rows: string[][]) =>
    `<table class="help-table">\n<thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead>\n<tbody>\n${rows.map(c => `<tr>${c.map((x, i) => `<td${i < c.length - 1 ? ' class="mono"' : ''}>${x}</td>`).join('')}</tr>`).join('\n')}\n</tbody>\n</table>`;
  return [
    `<p>${inline(HEAD)}</p>`,
    '<div class="help-callout">The same key must <strong>never</strong> be used in two places at once: two blocks for one place in a chain freeze the account for good.</div>',
    '<div id="help-api-examples">', '<h3>Examples</h3>',
    ...r.examples.map(e => `<h4>${esc(e.title)}</h4>\n<pre class="help-pre">${esc(e.code)}</pre>`), '</div>',
    '<div id="help-api-ref">', '<h3>Methods</h3>',
    ...r.sections.map(s => `<h4>${esc(s.title)}</h4>\n${table(['Method', 'Description'], s.entries.map(e => [esc(e.signature), inline(e.doc)]))}`), '</div>',
    '<div id="help-api-events">', '<h3>Events</h3>', '<p><code>on(event, listener)</code> returns the function that takes the listener off again.</p>',
    table(['Event', 'Payload', 'Meaning'], r.events.map(e => [esc(e.name), esc(e.signature), inline(e.doc)])), '</div>',
    '<div id="help-api-errors">', '<h3>Error codes</h3>', table(['Code', 'Meaning'], r.errors.map(e => [esc(e.name), inline(e.doc)])), '</div>',
    '<div id="help-api-types">', '<h3>Types</h3>', `<pre class="help-pre">${esc(r.types.map(t => t.signature).join('\n\n'))}</pre>`, '</div>',
    '<div id="help-api-wallet">', '<h3>WalletAPI</h3>', `<p>${inline(WALLET)}</p>`,
    ...r.wallet.sections.map(s => `<h4>${esc(s.title)}</h4>\n${table(['Method', 'Description'], s.entries.map(e => [esc(e.signature), inline(e.doc)]))}`),
    `<pre class="help-pre">${esc(r.wallet.types.map(t => t.signature).join('\n\n'))}</pre>`, '</div>',
  ].join('\n');
}

const BEGIN = '<!-- api-reference:begin (npm run api-docs) -->', END = '<!-- api-reference:end -->';

/** `page` with what stands between the marks replaced. */
export function intoPage(page: string, html: string): string {
  const text = page.replace(/\r\n/g, '\n'), a = text.indexOf(BEGIN), b = text.indexOf(END);
  if (a < 0 || b < a) throw new Error('index.html has no place for the API reference');
  return `${text.slice(0, a + BEGIN.length)}\n${html}\n${text.slice(b)}`;
}
