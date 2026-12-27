// How fast can an uploader make a copy only it can make, and anyone undo it? Raw RSA per block, OpenSSL through Node, one core.
import { generateKeyPairSync, privateEncrypt, publicDecrypt, constants, randomBytes } from 'node:crypto';
const P = constants.RSA_NO_PADDING;
for (const bits of [1024, 2048, 3072]) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: bits });
  const n = bits / 8, blocks = Array.from({ length: 200 }, () => { const b = randomBytes(n); b[0] = 0; return b; });
  const run = (f, xs, ms) => { let k = 0; const t = performance.now(); while (performance.now() - t < ms) { f(xs[k % xs.length]); k++; } return k / ((performance.now() - t) / 1000); };
  const lock = b => privateEncrypt({ key: privateKey, padding: P }, b), locked = blocks.map(lock);
  const open = b => publicDecrypt({ key: publicKey, padding: P }, b);
  if (!open(locked[0]).equals(blocks[0])) throw new Error('does not open');
  const a = run(lock, blocks, 2500), b = run(open, locked, 1500);
  console.log(`RSA-${bits}: lock ${(a * (n - 1) / 1e6).toFixed(2)} MB/s, open ${(b * (n - 1) / 1e6).toFixed(1)} MB/s per core`);
}
