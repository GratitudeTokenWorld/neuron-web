// Run by program-dirs.test.ts and killed while an upload is under way: opens the store in front of the fake account,
// as `run` does, and takes in blocks until it dies, a dot per block held.
import { randomBytes } from 'node:crypto';
import { computeCID } from '../network/smoke/cid.js';
import { openStore } from './program-dirs.js';

const [dataDir, endpoint, keyFile] = process.argv.slice(2) as [string, string, string];
const store = await openStore({
  dataDir, blocksDir: `${dataDir}/blocks`, indexDir: `${dataDir}/index`, offerGB: 1, free: () => 100e9,
  account: {
    s3: { endpoint, bucket: 'neuron-test', region: 'us-east-1', prefix: 'node-1', pathStyle: true, credentialsFile: keyFile },
    budget: { period: 'month', downloadBytes: 100_000_000, reads: 400, writes: 400 }, localGB: 0.001, env: {},
  },
});
await store.running();
process.stdout.write('o');
for (;;) {
  const bytes = new Uint8Array(randomBytes(20_000 + Math.floor(Math.random() * 200_000)));
  await store.blocks.write(await computeCID(bytes), bytes);
  process.stdout.write('.');
}
