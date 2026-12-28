import './test-data-dir.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'http';
import { sign } from '../src/engine/core/keys.js';
import { encodeBlock } from '../src/engine/core/block.js';
import { holderListPayload } from '../src/engine/content/holder-list.js';
import { payloadFor, type FileRecord } from '../src/engine/content/file-index.js';
import { TestChain } from './test-chains.js';

vi.mock('./config.js', async (original) => ({
  ...(await original<typeof import('./config.js')>()), PEER_RELAYS: ['/dns4/peer.example/tcp/443/wss/http-path/relay-ws/p2p/x'],
}));

import { handleFiles } from './routes-archive.js';
import { archiveEngineBlock } from './engine-blocks.js';
import { clearFiles, fileStore } from './files.js';
import { clearHolderLists, holderListStore } from './holder-lists.js';
import { backfill } from './backfill-limiter.js';

const CID = 'bafy-missed';
function ask(q: string) {
  let body = '';
  const res = { writeHead: () => res, end: (b: string) => { body = b; } } as unknown as ServerResponse;
  handleFiles({ url: `/files?network=testnet&cid=${CID}${q}` } as IncomingMessage, res);
  return JSON.parse(body) as { records: unknown[]; lists?: unknown[] };
}

afterEach(() => { vi.unstubAllGlobals(); clearFiles(); clearHolderLists(); backfill.clear(); });

describe('a list this relay missed is fetched from a peer when asked for (D32 (a))', () => {
  it('heals record and list together, once, and takes no forged list', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const c = new TestChain(), now = Date.now();
    archiveEngineBlock(encodeBlock(c.blocks[0]!), 'testnet');
    const r: FileRecord = { cid: CID, sizeBytes: 1, timestamp: now - 9, uploaderPub: c.pub, signature: '' };
    const record = { ...r, signature: sign(payloadFor(r), c.kp.priv) };
    const l = { cid: CID, owner: c.pub, timestamp: now, holders: ['02' + '1'.repeat(64)], standIns: [], parts: '0'.repeat(64) };
    const list = { ...l, signature: sign(holderListPayload(l, 'testnet'), c.kp.priv) };
    const forged = { ...list, timestamp: now + 1 };
    let answer: unknown = { records: [record], lists: [forged] };
    const fetched = vi.fn(async (_url: string) => new Response(JSON.stringify(answer)));
    vi.stubGlobal('fetch', fetched);

    expect(ask('&holders=1')).toMatchObject({ records: [], lists: [] });
    ask('&holders=1');                                             // a retry while in flight asks nobody
    await vi.waitFor(() => expect(fileStore.size).toBe(1));
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(fetched.mock.calls[0]![0]).toContain(`cid=${CID}&holders=1&network=testnet`);
    expect(holderListStore.size).toBe(0);

    // The record is here, its list is not: that is asked for too — but not by a query that wants no list.
    answer = { records: [record], lists: [list] };
    ask('');
    expect(fetched).toHaveBeenCalledTimes(1);
    ask('&holders=1');
    await vi.waitFor(() => expect(ask('&holders=1').lists).toEqual([list]));
    expect(fetched).toHaveBeenCalledTimes(2);
  });
});
