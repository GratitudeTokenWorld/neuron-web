// 100 reads of 1 KB, each asked only after the last arrived, over one open TLS connection: what borrowing the answers costs on real lines.
import https from 'node:https'; import { readFileSync } from 'node:fs';
const get = (agent, u, a) => new Promise((ok, no) => { https.get(u, { agent, headers: { Range: `bytes=${a}-${a + 1023}` } }, r => { let n = 0; r.on('data', d => n += d.length); r.on('end', () => ok(r.statusCode)); }).on('error', no); });
for (const [name, u] of [['same country (relay 1)', process.argv[2]], ['same country (relay 2)', process.argv[3]], ['Frankfurt', 'https://s3.eu-central-1.amazonaws.com/'], ['Ireland', 'https://s3.eu-west-1.amazonaws.com/'], ['US east', 'https://s3.us-east-1.amazonaws.com/']]) {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 }); await get(agent, u, 0);
  const runs = [];
  for (let k = 0; k < (name.startsWith('US') ? 1 : 3); k++) { const t = performance.now(), each = []; for (let i = 0; i < 100; i++) { const s = performance.now(); await get(agent, u, i * 1000); each.push(performance.now() - s); } each.sort((a, b) => a - b); runs.push([((performance.now() - t) / 1000).toFixed(2), each[50].toFixed(1), each[98].toFixed(0)]); }
  console.log(name.padEnd(24), 'seconds for 100 / typical ms / slowest-but-one ms:', runs.map(r => r.join(' / ')).join('   ')); agent.destroy();
}
