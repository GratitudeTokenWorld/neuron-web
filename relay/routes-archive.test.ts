import './test-data-dir.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'http';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import { archiveEngineBlock, clearEngineBlocks, engineBlockStore } from './engine-blocks.js';
import { accountStore, archiveAccountRecord, clearAccounts } from './accounts.js';
import { handleHeadProof, handlePendingSends, handleProviders, handleResolve, handleToken } from './routes-archive.js';
import { TestChain, hexOf } from './test-chains.js';

/** Run a GET handler against a bare req/res pair; the parsed JSON body and status. */
function get(handler: (req: IncomingMessage, res: ServerResponse) => void, url: string) {
  let status = 0;
  let body = '';
  const res = {
    writeHead(s: number) { status = s; return res; },
    end(b: string) { body = b; },
  } as unknown as ServerResponse;
  handler({ url } as IncomingMessage, res);
  return { status, body: JSON.parse(body) as Record<string, unknown> };
}

const ITERATORS = ['values', 'keys', 'entries', 'forEach', Symbol.iterator] as const;
/** Make every way of walking `store` throw, so a per-request scan cannot pass unnoticed. */
function forbidScans(store: Map<string, unknown>) {
  for (const m of ITERATORS) {
    Object.defineProperty(store, m, { configurable: true, value: () => { throw new Error('archive scanned per request'); } });
  }
}
function allowScans(store: Map<string, unknown>) {
  for (const m of ITERATORS) delete (store as unknown as Record<PropertyKey, unknown>)[m];
}

function accountRecord(username: string) {
  const kp = generateKeyPair();
  const createdAt = 1_700_000_000_000;
  const faceMapHash = 'ab'.repeat(32);
  const _sig = sign(`account:${kp.pub}:${username}:${createdAt}:${faceMapHash}`, kp.priv);
  return { pub: kp.pub, username, createdAt, faceMapHash, _sig };
}

beforeEach(() => { clearEngineBlocks(); clearAccounts(); });
afterEach(() => { allowScans(engineBlockStore); allowScans(accountStore); });

describe('archive queries answer from indexes — a request never walks the archive', () => {
  it('/head-proof, /pending-sends, /token and /providers', () => {
    const me = new TestChain();
    const sender = new TestChain();
    const send = sender.append('send', { recipient: me.pub, amount: 1n, balance: sender.blocks[0].balance - 1n });
    const tokenId = 'cd'.repeat(32);
    const minter = new TestChain();
    const mint = minter.append('nft-mint', { tokenId, contentRef: 'cid' });
    const provider = new TestChain();
    const reg = provider.append('storage-register', { storage: { capacityGB: 5, deviceId: 'dev' } });
    // Unrelated archive bulk the queries must not touch.
    const others = Array.from({ length: 3 }, () => new TestChain());
    for (const c of [me, sender, minter, provider, ...others]) for (const b of c.blocks) archiveEngineBlock(hexOf(b), 'testnet');

    forbidScans(engineBlockStore);

    const head = get(handleHeadProof, `/head-proof?network=testnet&pub=${sender.pub}&send=${send.hash}`);
    expect(head.status).toBe(200);
    expect(head.body.sendHex).toBe(hexOf(send));

    const pending = get(handlePendingSends, `/pending-sends?network=testnet&pub=${me.pub}`);
    expect(pending.body).toEqual({ headIndex: 0, sends: [{ sender: sender.pub, blockHash: send.hash, shard: send.shard, type: 'send' }] });

    const token = get(handleToken, `/token?network=testnet&id=${tokenId}`);
    expect(token.status).toBe(200);
    expect(token.body.mintHex).toBe(hexOf(mint));

    const providers = get(handleProviders, '/providers?network=testnet&limit=10');
    expect(providers.body).toEqual({ blocks: [hexOf(reg)] });
  });

  it('/resolve by an unattested username', () => {
    const rec = accountRecord('Erin');
    archiveAccountRecord(rec, 'testnet');
    for (let i = 0; i < 3; i++) archiveAccountRecord(accountRecord(`other${i}`), 'testnet');

    forbidScans(accountStore);

    const got = get(handleResolve, '/resolve?network=testnet&username=erin');
    expect(got.status).toBe(200);
    expect(got.body.pub).toBe(rec.pub);
  });
});
