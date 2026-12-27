/**
 * A file from a real browser page, held by the storage node program and read back by other browsers after the
 * publisher closed (storage-node.md §6, step 8). Attaches to a running local stack and a running program; starts neither.
 *
 *   # the stack (PowerShell): $env:TEST_FACE='1'; $env:LOCAL_ONLY='1'; npx vite --port 5173 --strictPort
 *   # the program: no development switch in its environment; its settings name the local relay as its only relay
 *   #   ("relays": ["/ip4/127.0.0.1/tcp/9090/ws/p2p/<peerId from http://127.0.0.1:9092/relay-info>"]).
 *   #   tsx directly, not npm run, whose banner would land in the request file:
 *   npx tsx src/storage-node/headless-program-main.ts init --config <cfg> > request.txt
 *   npx tsx scripts/storage-node-proof/program-browser.mts join request.txt answer.txt   # A approves it on its own page
 *   npx tsx src/storage-node/headless-program-main.ts join --config <cfg> --answer-file answer.txt
 *   npx tsx src/storage-node/headless-program-main.ts run --config <cfg>                 # leave it running
 *   npx tsx scripts/storage-node-proof/program-browser.mts publish   # A publishes two files, waits until the node's disk holds every block, closes
 *   npx tsx scripts/storage-node-proof/program-browser.mts read b    # a fresh profile reads both; hashes compared, sources named
 *   # stop the program (Ctrl-C), start it again, and read from another fresh profile:
 *   npx tsx scripts/storage-node-proof/program-browser.mts read c
 *   # a reader with an account signs read receipts for the node (a settlement needs three readers and 64 MiB):
 *   npx tsx scripts/storage-node-proof/program-browser.mts read d account
 *
 * NODE_CONFIG (publish, read): the program's settings file; its status socket and its disk are read.
 * WORK: profiles, page logs and state.json (default <tmp>/neuron-program-browser). E2E_BASE_URL: the page
 * (http://localhost:5173). SMALL_KB (40) and BIG_MB (20): the two files. Times printed are MEASURED, loopback only.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Device } from '../../e2e/device';
import { readConfig } from '../../src/storage-node/program-config';
import { readStatus, statusEndpoint, type StatusFigures } from '../../src/storage-node/program-status';
import { blockNameOfHex } from '../../src/storage/block-name';
import { computeCID } from '../../src/network/smoke/cid';
import { decodeFileManifest } from '../../src/network/smoke/manifest-codec';

const WORK = process.env.WORK || join(tmpdir(), 'neuron-program-browser');
const STATE = join(WORK, 'state.json');
const [phase, ...args] = process.argv.slice(2);
// Read by e2e/device.ts as it loads: every page's whole console is written there on close.
process.env.E2E_LOG_DIR ??= join(WORK, 'logs', phase === 'read' ? `read-${args[0] || 'b'}` : String(phase));
mkdirSync(WORK, { recursive: true });
const { openDevice, newAccountDevice, openStorageTab, enterPin, pinDialogUp, clickForToast } = await import('../../e2e/device');
const say = (m: string) => console.log(`[proof] ${m}`);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

interface FileState { name: string; cid: string; size: number; sha256: string }
interface State { username: string; seed: string; files: FileState[] }
const load = (): State => JSON.parse(readFileSync(STATE, 'utf8')) as State;
const save = (s: State) => writeFileSync(STATE, JSON.stringify(s, null, 2));

function nodeConfig() {
  const path = process.env.NODE_CONFIG;
  if (!path) throw new Error('NODE_CONFIG must name the program\'s settings file');
  return readConfig(path);
}
const nodeStatus = async (): Promise<StatusFigures> => {
  const f = await readStatus(statusEndpoint(nodeConfig().dataDir));
  if (!f) throw new Error('the program is not running');
  return f;
};

/** Every block on the node's disk, by name, each checked to hash to its name. */
async function disk(): Promise<Map<string, Uint8Array>> {
  const root = nodeConfig().blocksDir;
  const out = new Map<string, Uint8Array>();
  for (const sub of readdirSync(root, { withFileTypes: true })) {
    if (!sub.isDirectory()) continue;
    for (const f of readdirSync(join(root, sub.name))) {
      if (!/^[0-9a-f]{64}$/.test(f)) continue;
      const bytes = new Uint8Array(readFileSync(join(root, sub.name, f)));
      const name = blockNameOfHex(f);
      if (await computeCID(bytes) !== name) throw new Error(`${f} on the node's disk does not hash to its name`);
      out.set(name, bytes);
    }
  }
  return out;
}

/** The blocks a file is made of, from its manifest as the node holds it; undefined while any is missing. */
function blocksOf(cid: string, held: Map<string, Uint8Array>): string[] | undefined {
  const m = held.get(cid);
  if (!m) return undefined;
  const meta = decodeFileManifest(m);
  const parts = meta.streamChunks?.map(c => c.cid) ?? (meta.contentCid ? [meta.contentCid] : []);
  return parts.every(p => held.has(p)) ? [cid, ...parts] : undefined;
}

async function join_(requestFile: string, answerFile: string): Promise<void> {
  const lines = readFileSync(requestFile, 'utf8').split(/\r?\n/).filter(Boolean);
  const request = lines.find(l => l.startsWith('neuron-join-request-v1 '));
  if (!request) throw new Error(`no request line in ${requestFile}`);
  if (lines.length > 1) say(`note: ${requestFile} holds ${lines.length - 1} line(s) besides the request; only the request is pasted`);
  const seed = `pb${Date.now().toString(36)}`;
  const a = await newAccountDevice('a', { userDataDir: join(WORK, 'profile-a'), fresh: true, testFaceSeed: `${seed}-face` });
  try {
    const p = a.page;
    await p.click('[data-tab="account"]');
    await p.click('#joinServer summary');
    await p.fill('#joinRequest', request);
    const code = await p.locator('#joinCode').textContent({ timeout: 30_000 })
      .catch(async () => { throw new Error(`no code on the page: ${await p.locator('#joinCheck').textContent()}`); });
    say(`the page shows code ${code}`);
    const approved = clickForToast(a, '#btnAnswerJoin', 60_000);
    await p.waitForTimeout(1_500);
    if (await pinDialogUp(a, /Enter your PIN/)) await enterPin(a, '1234', /Enter your PIN/);
    say(`toast: ${await approved}`);
    const answer = await p.locator('#joinAnswerText').inputValue();
    if (!answer) throw new Error('no answer on the page');
    writeFileSync(answerFile, `${answer}\n`);
    save({ username: a.username!, seed: `${seed}-face`, files: [] });
    say(`account ${a.username}; the answer is in ${answerFile}`);
  } finally { await a.close(); }
}

/** Publishes `bytes` publicly from the Storage tab; returns the CID and what the result panel said about sending. */
async function publishFile(d: Device, name: string, bytes: Uint8Array): Promise<{ cid: string; sent: string; ms: number }> {
  await openStorageTab(d);
  await d.page.selectOption('#storageContentType', 'other');
  await d.page.selectOption('#storageVisibility', 'public');
  await d.page.setInputFiles('#otherFile', { name, mimeType: 'application/octet-stream', buffer: Buffer.from(bytes) });
  await d.page.fill('#storageContentName', name);
  await d.page.evaluate(() => {
    const panel = document.getElementById('storageCidResult');
    if (panel) { panel.style.display = 'none'; panel.textContent = ''; }
  });
  const t = performance.now();
  await d.page.click('#btnStoreContent');
  await d.page.waitForSelector('#storageCidResult', { state: 'visible', timeout: 300_000 });
  const ms = performance.now() - t;
  const text = (await d.page.textContent('#storageCidResult')) ?? '';
  const cid = /CID:\s*([A-Za-z0-9]+)/.exec(text)?.[1] ?? '';
  if (cid.length < 40) throw new Error(`no CID in the result panel: ${text}`);
  const sent = /Sent to \d+ provider\(s\)/.exec(text)?.[0];
  if (!sent || text.includes('⚠')) throw new Error(`not sent to a provider: ${text.trim().slice(0, 300)}`);
  return { cid, sent, ms };
}

async function publish(): Promise<void> {
  const st = load();
  const before = await nodeStatus();
  say(`node before: registered ${JSON.stringify(before.registered)}, blocks ${before.blocksHeld}, peer ${before.peerId}`);
  const a = await openDevice('a', { userDataDir: join(WORK, 'profile-a'), headless: true, testFaceSeed: st.seed });
  const files: FileState[] = [];
  try {
    // The node must be a provider A knows before A picks where to send.
    const short = st.username;
    for (const [label, size] of [['small', Number(process.env.SMALL_KB || 40) * 1024], ['big', Number(process.env.BIG_MB || 20) * 1_048_576]] as const) {
      const bytes = new Uint8Array(randomBytes(size));
      const name = `${label}-${short}.bin`;
      const r = await publishFile(a, name, bytes);
      files.push({ name, cid: r.cid, size, sha256: sha(bytes) });
      say(`${label}: ${size} bytes, CID ${r.cid}, ${r.sent}; stored and sent in ${r.ms.toFixed(0)} ms (MEASURED)`);
    }
    save({ ...st, files });
    const t = performance.now();
    let held: Map<string, Uint8Array> = new Map();
    let parts: (string[] | undefined)[] = [];
    for (;;) {
      held = await disk();
      parts = files.map(f => blocksOf(f.cid, held));
      if (parts.every(Boolean)) break;
      if (performance.now() - t > 600_000) {
        throw new Error(`after 10 min the node holds ${held.size} block(s); files whole: ${parts.map(p => !!p).join(', ')}`);
      }
      await sleep(2_000);
    }
    say(`the node's disk holds every block of both files ${(performance.now() - t).toFixed(0)} ms after the second publish (MEASURED):`);
    for (const [i, f] of files.entries()) {
      say(`  ${f.name}: ${parts[i]!.length} block(s), ${parts[i]!.reduce((n, c) => n + held.get(c)!.byteLength, 0)} bytes on disk, each hashing to its name`);
    }
    // The program's own count catches up once it has indexed the pushes.
    const all = new Set(parts.flat() as string[]);
    for (let i = 0; i < 60; i++) {
      const f = await nodeStatus();
      if (typeof f.blocksHeld === 'number' && f.blocksHeld >= all.size) { say(`node status: blocksHeld ${f.blocksHeld}, bytesHeld ${f.bytesHeld}`); break; }
      await sleep(1_000);
    }
    say(`A log, pushes: ${a.log.all(/push|provider/i).slice(-8).join(' | ')}`);
  } finally {
    await a.close();
  }
  say('A closed (its browser and profile are no longer running)');
}

/** `account`: the reader opens an account first, so it can sign read receipts for the node (economy.ts). */
async function read(profile: string, account: boolean): Promise<void> {
  const st = load();
  if (st.files.length === 0) throw new Error('nothing published yet: run publish first');
  const status0 = await nodeStatus();
  const server = String(status0.peerId);
  say(`node: peer ${server}, blocks ${status0.blocksHeld}, served since start ${status0.bytesServedSinceStart} bytes`);
  const dir = join(WORK, `profile-${profile}`);
  if (existsSync(dir)) throw new Error(`profile ${profile} was used before, so its own copy may answer: name another`);
  const b = account
    ? await newAccountDevice(profile, { userDataDir: dir, fresh: true, channel: 'msedge' })
    : await openDevice(profile, { userDataDir: dir, headless: true, channel: 'msedge' });
  if (account) say(`${profile} opened account ${b.username}`);
  try {
    for (const f of st.files) {
      await openStorageTab(b);
      const t = performance.now();
      await b.page.fill('#retrieveCid', f.cid);
      await b.page.click('#btnRetrieveContent');
      await b.page.waitForFunction(
        () => /Visibility:|public \/ unencrypted|not found|Error/i.test(document.getElementById('retrieveResult')?.textContent ?? ''),
        undefined, { timeout: 300_000 },
      );
      const panel = (await b.page.textContent('#retrieveResult')) ?? '';
      if (/not found|Error/i.test(panel) && !/Download/.test(panel)) throw new Error(`${f.name}: ${panel.trim().slice(0, 200)}`);
      const download = b.page.waitForEvent('download', { timeout: 300_000 });
      await b.page.locator('#retrieveResult a[download], #retrieveResult button:has-text("Download")').first().click();
      const path = await (await download).path();
      const got = new Uint8Array(readFileSync(path));
      const ms = performance.now() - t;
      const same = got.byteLength === f.size && sha(got) === f.sha256;
      say(`${f.name}: ${got.byteLength} bytes read in ${ms.toFixed(0)} ms (MEASURED, from the click to the saved file); sha256 ${same ? 'matches' : 'DIFFERS'}`);
      if (!same) process.exitCode = 1;
    }
    await sleep(account ? 15_000 : 3_000);
    const status1 = await nodeStatus();
    // Bytes the node put on the channel, delivered or not; the hashes above say what arrived.
    const served = (status1.bytesServedSinceStart as number) - (status0.bytesServedSinceStart as number);
    say(`node: served since start ${status1.bytesServedSinceStart} bytes (+${served})`);
    const lines = b.log.all(/\[SmokeStore\] retrieve: (received|fetching)|read of .* credited|receipt/);
    for (const l of lines) say(`  ${profile}: ${l}`);
    const from = new Set(b.log.all(/received .* MB from |fetching .* from /).map(l => / from (\S+)/.exec(l)![1]!));
    say(`${profile} received blocks from: ${[...from].join(', ') || 'nobody'} (the node is ${server.slice(0, 12)})`);
    const total = st.files.reduce((n, f) => n + f.size, 0);
    if (from.size !== 1 || !server.startsWith([...from][0]!.replace(/\W+$/, '')) || !(served >= total)) {
      say(`FAILED: the blocks did not all come from the node, or it served less than the ${total} bytes of the files`);
      process.exitCode = 1;
    }
  } finally { await b.close(); }
}

const run = phase === 'join' ? () => join_(args[0]!, args[1]!)
  : phase === 'publish' ? publish
  : phase === 'read' ? () => read(args[0] || 'b', args[1] === 'account')
  : undefined;
if (!run) { console.error('use: join <request-file> <answer-file> | publish | read [profile] [account]'); process.exit(2); }
run().then(() => process.exit(process.exitCode ?? 0), (e: unknown) => { console.error(e); process.exit(1); });
