/**
 * `neuron-node`: a device of an account that programs in any language can use (loopback.ts).
 *
 *   neuron-node --data <directory> [--create <name>] [--relay <multiaddr>]… [--port <n>] [--space <GB>]
 *
 * With --create it makes the directory and prints the request the person approves under Account, Devices.
 */
import { parseArgs } from 'node:util';
import { NeuronError, openNode } from './node';
import { serveLoopback } from './loopback';

const say = (s: string) => { process.stderr.write(`${s}\n`); };
const USAGE = 'neuron-node --data <directory> [--create <name>] [--relay <multiaddr>]... [--port <n>] [--space <GB>]';

async function main(): Promise<void> {
  const { values: v } = parseArgs({ options: {
    data: { type: 'string' }, create: { type: 'string' }, relay: { type: 'string', multiple: true }, port: { type: 'string' }, space: { type: 'string' },
  } });
  const num = (s: string | undefined, what: string): number | undefined => {
    if (s === undefined) return undefined;
    if (!/^\d+(\.\d+)?$/.test(s)) throw new NeuronError('INVALID_INPUT', `${what} must be a number`);
    return Number(s);
  };
  if (!v.data) throw new NeuronError('INVALID_INPUT', USAGE);
  process.umask(0o077);
  const port = num(v.port, '--port'), spaceGB = num(v.space, '--space');
  const n = await openNode({ dataDir: v.data, create: v.create !== undefined, relays: v.relay, spaceGB, log: say });
  const api = await serveLoopback(n, { dataDir: v.data, port }).catch(async (e: unknown) => { await n.stop(); throw e; });
  say(`listening on ${api.url}; the token is in ${v.data}/api.json`);
  if (!n.joined()) {
    say(`not a device of an account yet. Code ${n.code}: approve only if the app shows the same one`);
    if (v.create !== undefined) process.stdout.write(`${n.joinRequest(v.create)}\n`);
    say('paste that line under Account, Devices, Add a server; then POST the answer to /v1/join');
  }
  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    setTimeout(() => process.exit(1), 20_000).unref();
    void api.close().then(() => n.stop()).catch((e: unknown) => { say((e as Error).message); process.exitCode = 1; });
  };
  process.on('SIGINT', end);
  process.on('SIGTERM', end);
}

main().catch((e: unknown) => { say(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
