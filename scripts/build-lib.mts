/**
 * `npm run build:lib`: the package other apps install or host (docs/UI-ACTIONS-AND-API.md C6), into dist-lib/.
 * Everything is bundled, the patched smoke included; only node-datachannel, native code, stays a dependency of the Node part.
 * What all clients must agree on is fixed here at its production value, and no environment variable is read.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type InlineConfig } from 'vite';
import { PRODUCTION_RELAYS } from '../src/storage-node/headless-constants';

const root = fileURLToPath(new URL('..', import.meta.url)), out = join(root, process.argv[2] ?? 'dist-lib');
const text = (p: string) => readFileSync(p, 'utf8');
const pkg = JSON.parse(text(join(root, 'package.json'))) as { license: string; repository: unknown; dependencies: Record<string, string> };
const version = /static readonly VERSION = '([^']+)'/.exec(text(join(root, 'src/api/neuronchain-api.ts')))![1]!;

const FIXED = {
  __REQUIRED_ATTESTERS__: '2', __DEV_ATTESTERS__: '[]', __RECALL_AFTER_MS__: 'undefined', __STORAGE_TIMING__: '"normal"', __TEST_FACE__: 'false',
};
const common = (dir: string): InlineConfig => ({ root, configFile: false, publicDir: false, logLevel: 'warn', build: { outDir: join(out, dir), emptyOutDir: true, target: 'esnext', minify: true, license: { fileName: 'THIRD-PARTY.md' } } });

rmSync(out, { recursive: true, force: true });
const browser = common('browser');
await build({
  ...browser,
  define: { ...FIXED, __BOOTSTRAP_ADDRS__: JSON.stringify(PRODUCTION_RELAYS), __SERVED_BY_A_RELAY__: 'false', __SIGNER_URLS__: JSON.stringify(PRODUCTION_RELAYS.map(r => `https://${r.split('/')[2]}/connect.html`)), 'process.env': '{}', global: 'globalThis' },
  resolve: { alias: { buffer: 'buffer/' } },
  build: { ...browser.build, lib: { entry: { api: 'src/lib/api.ts', wallet: 'src/lib/wallet.ts', connect: 'src/lib/connect.ts' }, formats: ['es'] } },
});
const node = common('node');
await build({
  ...node,
  define: FIXED,
  ssr: { noExternal: true, external: ['node-datachannel'] },
  build: { ...node.build, ssr: true, target: 'node24', rolldownOptions: { input: { node: 'src/lib/node.ts', 'neuron-node': 'src/lib/neuron-node.ts' }, external: [/^node-datachannel/] } },
});

execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tsconfig.lib.json'), '--outDir', join(out, 'types')], { stdio: 'inherit' });

const files = (dir: string): string[] => readdirSync(dir).flatMap(f => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : [p]; });
// Node's own resolution, which many projects type-check with, wants the ending.
for (const f of files(join(out, 'types')).filter(f => f.endsWith('.test.d.ts'))) rmSync(f);
for (const f of files(join(out, 'types'))) writeFileSync(f, text(f).replace(/((?:from|import)\s*\(?\s*')(\.{1,2}\/[^']+?)(?:\.js|\.ts)?(')/g, '$1$2.js$3'));

copyFileSync(join(root, 'public/sw.js'), join(out, 'sw.js'));
copyFileSync(join(root, 'LICENSE'), join(out, 'LICENSE'));
copyFileSync(join(root, 'docs/API.md'), join(out, 'API.md'));
const entry = (dir: string, name: string) => ({ types: `./types/src/lib/${name}.d.ts`, default: `./${dir}/${name}.js` });
writeFileSync(join(out, 'package.json'), `${JSON.stringify({
  name: 'neuron-web', version, description: 'The API of the Neuron network for other apps: accounts, payments, NFTs and files, in a browser and in Node.',
  type: 'module', license: pkg.license, repository: pkg.repository, engines: { node: '>=24' },
  exports: { './api': entry('browser', 'api'), './wallet': entry('browser', 'wallet'), './connect': entry('browser', 'connect'), './node': entry('node', 'node'), './sw.js': './sw.js', './package.json': './package.json' },
  bin: { 'neuron-node': './node/neuron-node.js' },
  // Needed by ./node alone; a page never loads it.
  optionalDependencies: { 'node-datachannel': pkg.dependencies['node-datachannel'] },
}, null, 2)}\n`);

const js = files(out).filter(f => f.endsWith('.js'));
const DEV = /neuron_test_face|SYNTHETIC FACE|dev-synthetic/;
const found = js.filter(f => DEV.test(text(f)));
if (found.length) throw new Error(`a development switch is in ${found.join(', ')}`);

mkdirSync(out, { recursive: true });
const sums = files(out).map(f => `${createHash('sha256').update(readFileSync(f)).digest('hex')}  ${relative(out, f).replaceAll('\\', '/')}`);
writeFileSync(join(out, 'SHA256SUMS'), `${sums.join('\n')}\n`);
for (const f of js.filter(f => !f.includes('sw.js'))) console.log(`${(statSync(f).size / 1024).toFixed(0).padStart(6)} kB  ${relative(out, f)}`);
