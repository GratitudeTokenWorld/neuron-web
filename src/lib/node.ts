/**
 * The network for a program in Node: a bot, a server, a small device. It is a device of somebody's account, with a key and
 * a chain of its own: the key is made in `dataDir` and never leaves it.
 *
 *   const n = await openNode({ dataDir: '/var/lib/shop', create: true });
 *   if (!n.joined()) {
 *     console.log(n.joinRequest('shop'), n.code);     // the person approves it: Account, Devices, Add a server
 *     await n.join(answer);
 *   }
 *   await n.api.send({ from: n.pub, to: 'maria', amount: parseUNIT('0.5') });
 *
 * It can spend what the person moves to it and nothing else, and the person can cut it off.
 * ⚠ Never copy or restore `dataDir`, and never run two programs on it: two blocks for one place in the chain freeze it for good.
 */
import { releaseRtc } from './rtc';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { NeuronChainAPI, NeuronError, type NetworkType } from '../api/neuronchain-api';
import { refusal } from '../app/errors';
import { joinFingerprint } from '../engine/core/join-request';
import { SmokeStore } from '../network/smoke-store';
import { RecordDir } from '../storage-node/file-records-dir';
import { startServerNode, type ServerNode } from '../storage-node/headless-node';
import { ConfigError } from '../storage-node/program-config';
import { openStore, prepareStoreDirs, type OpenStore } from '../storage-node/program-dirs';

export * from '../api/neuronchain-api';

export interface NodeOptions {
  /** Its key, chains and files. One program at a time. */
  dataDir: string;
  /** Make `dataDir` if it is not there. Without it a missing one is refused: a disk that was not mounted must not begin as a new device. */
  create?: boolean;
  network?: NetworkType;
  /** Other relays than the network's own, as multiaddrs that end in /p2p/ and the relay's peer id. */
  relays?: readonly string[];
  /** The most its files, and those it keeps for others, may take. 5 GB unless given. */
  spaceGB?: number;
  /** Where it is noted that this key has written blocks: outside `dataDir`, to notice when that was put back to an older state. */
  markDir?: string;
  log?: (line: string) => void;
}

export interface AppNode {
  readonly api: NeuronChainAPI;
  /** The public key of this device. */
  readonly pub: string;
  /** Shown beside the join request; the person approves only if their screen shows the same. */
  readonly code: string;
  /** Is it a device of somebody's account yet? Until then it can only read. */
  joined(): boolean;
  /** One line for the person to paste under Account, Devices. The same until it is answered. */
  joinRequest(label: string): string;
  /** Takes the person's answer and writes the first block of this device's chain. */
  join(answer: string): Promise<void>;
  stop(): Promise<void>;
}

const SPACE_GB = 5;

/** Opens the data directory and connects. One at a time in a process. */
export async function openNode(o: NodeOptions): Promise<AppNode> {
  const dataDir = resolve(o.dataDir), log = o.log ?? (() => {}), create = !!o.create;
  const dirs = { dataDir, blocksDir: join(dataDir, 'blocks'), indexDir: join(dataDir, 'index') };
  let store: OpenStore | undefined, server: ServerNode | undefined;
  try {
    prepareStoreDirs(dirs, create);
    store = await openStore({ ...dirs, offerGB: o.spaceGB ?? SPACE_GB, log });
    const blocks = store.blocks, records = await RecordDir.open(join(dataDir, 'records'));
    server = await startServerNode({
      dataDir, markDir: o.markDir ?? join(homedir(), '.neuron', 'written'), init: create, network: o.network, relays: o.relays, log,
      contentStore: () => new SmokeStore({ blocks, records }),
    });
    await store.running();
  } catch (e) {
    await server?.stop().catch(() => {});
    await store?.close().catch(() => {});
    releaseRtc();
    throw e instanceof ConfigError ? new NeuronError('INVALID_INPUT', e.message) : e;
  }
  const s = server, held = store;
  let stopping: Promise<void> | undefined;
  return {
    api: new NeuronChainAPI(s.node),
    pub: s.pub,
    code: joinFingerprint(s.pub),
    joined: () => !!s.node.ledger.getAccountHead(s.pub),
    joinRequest: (label) => { try { return s.joinRequest(label); } catch (e) { throw new NeuronError('INVALID_INPUT', (e as Error).message); } },
    join: async (answer) => { const r = await s.join(answer.trim()); if (!r.ok) throw refusal(r.error); },
    stop: () => stopping ??= (async () => { try { await s.stop(); await held.close(); } finally { releaseRtc(); } })(),
  };
}
