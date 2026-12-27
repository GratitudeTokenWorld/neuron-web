// Run by file-records.test.ts and killed at a random moment: extends one chain, saving each block, until it dies.
// Prints each block's hash once its save resolved, and HOLD once it holds the lock (data-dir.test.ts).
import { generateKeyPair } from '../engine/core/keys.js';
import { testIdentity } from '../engine/core/test-identity.js';
import { testLedger } from '../ledger/test-ledger.js';
import { openDataDir } from './data-dir.js';

const [dir, mode] = process.argv.slice(2) as [string, string | undefined];
const dd = await openDataDir(dir, { init: true });
if (mode === 'hold') { process.stdout.write('HOLD\n'); setInterval(() => {}, 1 << 30); }
else {
  const records = dd.records('testnet');
  await records.open();
  const l = testLedger();
  const alice = generateKeyPair(), bob = generateKeyPair();
  await l.openAccount(alice.pub, alice, testIdentity(alice.pub, `nid-a-${alice.pub.slice(0, 8)}#0`));
  await l.openAccount(bob.pub, bob, testIdentity(bob.pub, `nid-b-${bob.pub.slice(0, 8)}#0`));
  l.registerAccount({ username: 'bob', pub: bob.pub });
  for (const pub of [alice.pub, bob.pub]) {
    const b = l.getAccountChain(pub)[0]!;
    await records.saveEngineBlock(b);
    process.stdout.write(`${b.hash}\n`);
  }
  for (let i = 1; ; i++) {
    const b = (await l.createSend(alice.pub, bob.pub, 1, alice)).block!;
    // Not awaited one at a time: saves of one turn share a flush, as gossip bursts do.
    const saved = records.saveEngineBlock(b);
    if (i % 3 === 0) await records.putKnownRelay({ addr: `/dns4/r${i % 40}/tcp/1/ws/p2p/x`, peerId: 'x', lastSeen: i, failCount: 0, announcerPub: '' });
    await saved;
    dd.kv.set('sent', String(i));
    process.stdout.write(`${b.hash}\n`);
  }
}
