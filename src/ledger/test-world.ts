/**
 * TEST FIXTURE — a seeded random history over ten years: honest accounts and a
 * dishonest one, payments claimed, recalled and pooled, devices opened and
 * revoked, tokens passed on, a storage provider, checkpoints. What the
 * checkpoint-start tests replay two ways and compare.
 */
import { EngineLedger } from './engine-ledger.js';
import { append, forgedReceive, head, mint, open, pub, revoke, sub, type Chain } from './test-chains.js';
import { buildSettlePayload, settlePayable } from './engine/storage-blocks.js';
import { TEST_ATTESTERS, testIdentityPolicy } from '../engine/core/test-identity.js';
import {
  balanceAfter, checkpointPolicyFrom, checkpointToHex, cosign, type CheckpointPolicy, type CheckpointStatement,
} from '../engine/core/checkpoint.js';
import { cosignOutcome, outcomeToHex, OUTCOME_RECALL } from '../engine/core/send-outcome.js';
import { receiptPayload, type ReadReceipt } from '../engine/content/read-receipts.js';
import { periodIndexAt, settlementPeriodMs } from '../engine/content/storage-settlement.js';
import { STORAGE_EPOCH_MS } from '../engine/content/provider-ledger.js';
import { storedBytesOf } from '../engine/content/storage-charge.js';
import { raiseFee } from '../engine/content/escrow.js';
import { dayOf } from '../engine/content/checker-draw.js';
import { lockPlan, storageLockOf, type LockWish } from '../engine/core/storage-lock.js';
import { generateKeyPair, sign, type KeyPair } from '../engine/core/keys.js';
import type { Block, BlockContent } from '../engine/core/block.js';

export const DAY = 24 * 3600_000;
export const YEAR = 365 * DAY;
export const RETENTION = 3;
/** Decided clocks, but three years of retention and pooling, so ten years of history cross both. */
export const WORLD_POLICY: CheckpointPolicy = checkpointPolicyFrom(testIdentityPolicy('testnet'), { retentionPeriods: RETENTION, poolAfterMs: RETENTION * YEAR } as object);

export function worldLedger(): EngineLedger {
  const l = new EngineLedger('testnet', undefined, testIdentityPolicy('testnet'));
  l.setCheckpointPolicy(WORLD_POLICY);
  l.claimEvidenceRequired = false;   // S42 judges by each node's own first sight: not a fact of the chains
  return l;
}

/** Append at an absolute time, with the storage fields every linked block carries (D2). `move` = the balance change. */
export function at(c: Chain, ts: number, fields: Partial<BlockContent> & { type: Block['type'] }, move = 0n): Block {
  const h = head(c), stored = storedBytesOf(h), charge = fields.type === 'storage-commit' ? raiseFee(stored, fields.storedBytes ?? 0) : 0n;
  return append(c, {
    balance: h.balance - charge + move, ...(stored > 0 ? { storedBytes: stored } : {}), ...(charge > 0n ? { storageCharge: charge } : {}), ...fields,
  }, ts - h.timestamp);
}
export function checkpointAt(c: Chain, v: EngineLedger, ts: number, over: Partial<CheckpointStatement> = {}, wish?: LockWish): Block {
  const honest = v.checkpointStatement(pub(c), undefined, { ubiThrough: 0, ubi: 0n, pooled: over.pooled ?? [] }, ts, { wish })!;
  const st = { ...honest, ...over };
  return at(c, ts, { type: 'checkpoint', checkpoint: checkpointToHex({ statement: st, cosigs: TEST_ATTESTERS.map(a => cosign(st, a, ts)) }) }, balanceAfter(st) - st.balance);
}
export function recallAt(c: Chain, s: Block, ts: number): Block {
  const statement = { network: 'testnet', sendHash: s.hash, kind: OUTCOME_RECALL } as const;
  return at(c, ts, { type: 'recall', sourceHash: s.hash, amount: s.amount!, outcome: outcomeToHex({ statement, cosigs: TEST_ATTESTERS.map(a => cosignOutcome(statement, a, ts)) }) }, s.amount!);
}

export interface World { chains: Chain[]; names: string[]; v: EngineLedger; sends: Block[]; at: number; count: Record<string, number> }

export function random(seed: number): (n: number) => number {
  let s = seed * 2654435761 % 4294967296 || 1;
  return n => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % n; };
}

/** Every block of the result is one `v`, a full holder in causal order, accepted. */
export function buildWorld(seed: number, steps = 150): World {
  const rnd = random(seed), pick = <T>(xs: readonly T[]) => xs[rnd(xs.length)];
  let now = Date.now() - 11 * YEAR;
  const v = worldLedger();
  const names = ['alice', 'bob', 'carol', 'eve'];
  const chains = names.map(() => open(now));
  const eve = chains[3]!, provider = chains[1]!;
  const readers = Array.from({ length: 4 }, () => ({ keys: generateKeyPair(), bytes: 0, n: 0 }));
  const sends: Block[] = [], count: Record<string, number> = {};
  const subs = new Map<Chain, Chain>();
  const taken = new Set<string>(), gone = new Set<string>(), stopped = new Set<Chain>();
  const add = (kind: string, b: Block) => {
    const r = v.addBlock(b);
    if (!r.success) throw new Error(`world ${seed}: ${kind} refused: ${r.error}`);
    count[kind] = (count[kind] ?? 0) + 1;
  };
  for (const c of chains) add('open', head(c));
  const live = () => chains.filter(c => !stopped.has(c));
  const spendable = (c: Chain) => head(c).balance - BigInt(v.getPendingCredit(pub(c)));

  const receipt = (r: { keys: KeyPair; bytes: number; n: number }) => {
    const x: ReadReceipt = { reader: r.keys.pub, provider: pub(provider), counter: r.n, bytesTotal: r.bytes, readsTotal: r.n, lastLatencyMs: 9, ts: now };
    return { receipt: x, signature: sign(receiptPayload(x), r.keys.priv) };
  };

  for (let i = 0; i < steps; i++) {
    now += DAY + rnd(48) * DAY;
    const c = pick(live())!;
    const t = Math.max(now, head(c).timestamp);
    const roll = rnd(100);
    if (roll < 24) {
      const to = pick(live().filter(x => x !== c))!;
      // Eve also spends what she only claims to hold.
      const max = c === eve ? head(c).balance : spendable(c);
      if (max < 20_000n) continue;
      const amount = BigInt(1 + rnd(10_000));
      const s = at(c, t, { type: 'send', recipient: pub(to), amount }, -amount);
      add('send', s); sends.push(s);
    } else if (roll < 44) {
      const s = pick(sends.filter(x => !taken.has(x.hash) && !gone.has(x.hash) && x.recipient === pub(c) && x.timestamp + WORLD_POLICY.recallAfterMs > now));
      if (!s) continue;
      taken.add(s.hash);
      add('receive', at(c, t, { type: 'receive', sourceHash: s.hash, amount: s.amount! }, s.amount!));
    } else if (roll < 52) {
      // Eve: invented credit, a send claimed twice, somebody else's send, a wrong amount.
      const et = Math.max(now, head(eve).timestamp), s = pick(sends);
      if (rnd(3) === 0 || !s) add('forged', forgedReceive(eve, BigInt(1 + rnd(9_999)), generateKeyPair().priv));
      else {
        const amount = rnd(2) ? s.amount! : s.amount! + 7n;
        add(taken.has(s.hash) && s.recipient === pub(eve) ? 'repeat' : 'stolen', at(eve, et, { type: 'receive', sourceHash: s.hash, amount }, amount));
        if (s.recipient === pub(eve)) taken.add(s.hash);
      }
    } else if (roll < 58) {
      const s = pick(sends.filter(x => x.accountId === pub(c) && !taken.has(x.hash) && !gone.has(x.hash) && t >= x.timestamp + WORLD_POLICY.recallAfterMs));
      if (!s || rnd(2)) continue;
      gone.add(s.hash);
      add('recall', recallAt(c, s, t));
    } else if (roll < 66) {
      const mine = v.getNftsOwnedBy(pub(c));
      const token = pick(mine);
      if (token && rnd(3)) {
        const to = pick(live().filter(x => x !== c))!;
        const s = at(c, t, { type: 'nft-send', tokenId: token.tokenId, recipient: pub(to) });
        add('nft-send', s);
        if (rnd(4)) add('nft-receive', at(to, Math.max(t, head(to).timestamp), { type: 'nft-receive', tokenId: token.tokenId, sourceHash: s.hash }));
      } else if (token && rnd(3) === 0) add('nft-burn', at(c, t, { type: 'nft-burn', tokenId: token.tokenId }));
      else if (storedBytesOf(head(c)) === 0) add('nft-mint', mint(c, `cid${i}`));
    } else if (roll < 69) {
      // Eve claims a token never sent to her, and passes it on.
      const et = Math.max(now, head(eve).timestamp), tokenId = generateKeyPair().priv;
      add('nft-forged', at(eve, et, { type: 'nft-receive', tokenId, sourceHash: generateKeyPair().priv }));
      add('nft-forged', at(eve, et, { type: 'nft-send', tokenId, recipient: pub(pick(chains)!) }));
    } else if (roll < 73) {
      const main = pick(chains.slice(0, 3))!;
      if (subs.has(main)) continue;
      const d = sub(main, `dev${i}`, Math.max(now, head(main).timestamp));
      subs.set(main, d); chains.push(d); names.push(`${names[chains.indexOf(main)]}.dev${i}`);
      add('sub-open', head(d));
    } else if (roll < 76) {
      const [main, d] = pick([...subs]) ?? [];
      if (!main || !d || storedBytesOf(head(main)) > 0) continue;
      const cut = d.blocks[Math.max(0, d.blocks.length - 1 - rnd(2))]!;
      if (v.checkpointStatement(pub(d))!.seq > 1 && cut !== head(d)) continue;   // never cut below what was checkpointed
      const r = revoke(main, d, cut);
      add('sub-revoke', r);
      // A thief passes on or burns what the device held; its main collects it.
      for (const u of v.getUnclaimedNftsForAccount(pub(main)).filter(x => x.nftSendHash === r.hash)) {
        const act = rnd(3);
        if (act === 1) {
          const s = at(d, Math.max(now, head(d).timestamp), { type: 'nft-send', tokenId: u.tokenId, recipient: pub(eve) });
          add('nft-stolen', s);
          add('nft-stolen', at(eve, Math.max(now, head(eve).timestamp), { type: 'nft-receive', tokenId: u.tokenId, sourceHash: s.hash }));
        } else if (act === 2) add('nft-stolen', at(d, Math.max(now, head(d).timestamp), { type: 'nft-burn', tokenId: u.tokenId }));
        if (rnd(4)) add('nft-collected', at(main, Math.max(now, head(main).timestamp), { type: 'nft-receive', tokenId: u.tokenId, sourceHash: r.hash }));
      }
      subs.delete(main); stopped.add(d);
    } else if (roll < 86) {
      const p = v.providerLedger.providers.get(pub(provider)), pt = Math.max(now, head(provider).timestamp);
      const what = rnd(8);
      if (!p || what === 0) add('register', at(provider, pt, { type: 'storage-register', storage: { capacityGB: 1 + rnd(50), ...(rnd(2) ? { deviceId: `d${rnd(3)}` } : {}) } }));
      else if (what === 1) add('deregister', at(provider, pt, { type: 'storage-deregister', storage: { capacityGB: p.capacityGB } }));
      else {
        const some = readers.filter(() => rnd(2) === 0);
        for (const r of some) { r.bytes += 1e9 + rnd(1e9); r.n++; }
        const periodIndex = periodIndexAt(pt, settlementPeriodMs(STORAGE_EPOCH_MS));
        const storage = buildSettlePayload(some.map(receipt), periodIndex);
        const pay = settlePayable(v.providerLedger.settlementCredit({ accountId: pub(provider), storage } as unknown as Block), periodIndex);
        if ('error' in pay || periodIndex <= (p.lastSettledPeriod ?? -1)) continue;
        const b = { type: 'storage-settle' as const, storage, amount: pay.amount };
        add('settle', at(provider, pt, b, pay.amount));
      }
    } else if (roll < 88) {
      const who = chains[0]!;
      add('commit', at(who, Math.max(now, head(who).timestamp), { type: 'storage-commit', storage: { publishRoot: 'ab'.repeat(32), fileCount: 1 }, storedBytes: 1e9 * (1 + rnd(4)) }));
    } else if (roll < 90) add('update', at(c, t, { type: 'update', updates: { username: `n${i}` } }));
    else {
      const pooled = v.ownUnclaimedSends(pub(c)).filter(s => t >= s.timestamp + WORLD_POLICY.poolAfterMs).map(s => s.hash).sort();
      for (const h of pooled) { gone.add(h); count.pooled = (count.pooled ?? 0) + 1; }
      const lock = storageLockOf(c.blocks), plan = lock && c !== eve ? lockPlan(lock, dayOf(t), spendable(c)) : undefined;
      if (plan) count.lock = (count.lock ?? 0) + 1;
      add('checkpoint', checkpointAt(c, v, t, { pooled }, plan?.wish));
    }
  }
  return { chains, names, v, sends, at: now, count };
}
