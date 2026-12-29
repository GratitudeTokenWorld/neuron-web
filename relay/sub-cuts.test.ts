import './test-data-dir.js';
import './test-chains.js';   // trusts the test attesters at admission
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, beforeEach } from 'vitest';
import { encodeBlock, type Block } from '../src/engine/core/block.js';
import { checkpointPolicyFrom, checkpointToHex, decodeStatement, type Cosignature } from '../src/engine/core/checkpoint.js';
import { subCutRequestPayload, subCutToHex, subCutFromHex } from '../src/engine/core/sub-cut.js';
import { generateKeyPair, sign, type KeyPair } from '../src/engine/core/keys.js';
import { TEST_ATTESTERS, testIdentityPolicy } from '../src/engine/core/test-identity.js';
import { testLedger } from '../src/ledger/test-ledger.js';
import { all, append, burn, copy, forgedReceive, head, mint, nftReceive, nftSend, open, permutations, pub, receive, revoke, send, sub, type Chain } from '../src/ledger/test-chains.js';
import { MINT } from '../src/ledger/engine/types.js';
import { archiveEngineBlock, clearEngineBlocks, engineBlockStore } from './engine-blocks.js';
import { clearCosignerLedgers, cosignCheckpoint, cosignerView, REBUILD_MIN_MS } from './checkpoints.js';
import { clearSendOutcomes, forgetFinalSends, loadSendOutcomes, noteArchivedBlock, outcomeOf, saveSendOutcomes } from './send-outcomes.js';
import { clearSubCuts, decideSubCut, loadSubCuts, saveSubCuts, signedCutOf } from './sub-cuts.js';

/**
 * D25's referee, attacked: one human, a main and a device, wanting the same
 * money twice — swept to the main by a cut, and final at a payee. Both need
 * these referees, so the test is what one honest referee signs, in each order.
 */
const [R1, R2] = TEST_ATTESTERS as [KeyPair, KeyPair];
const policy = checkpointPolicyFrom(testIdentityPolicy('testnet'));
const archive = (...blocks: Block[]) => { for (const b of blocks) archiveEngineBlock(encodeBlock(b), 'testnet'); };
let clock = Date.now();
const NOW = () => (clock += REBUILD_MIN_MS + 1);   // every look past the replay interval
beforeEach(() => { clearEngineBlocks(); clearCosignerLedgers(); clearSendOutcomes(); clearSubCuts(); });

function ask(main: Chain, child: Chain, cut: Block, over: { by?: KeyPair; ts?: number; cutIndex?: number } = {}, now = NOW()) {
  const s = { network: 'testnet', main: pub(main), sub: pub(child), cutIndex: over.cutIndex ?? cut.index, cutHash: cut.hash };
  const ts = over.ts ?? now;
  return decideSubCut({ ...s, ts, sig: sign(subCutRequestPayload(s, ts), (over.by ?? main.keys).priv) }, engineBlockStore, policy, R1, now);
}
function cosignHead(c: Chain, key = R1) {
  const now = NOW();
  const v = cosignerView('testnet', engineBlockStore, now);
  return cosignCheckpoint(v.ledger, engineBlockStore, 'testnet', pub(c), head(c).index, head(c).hash, key, now, v.pot);
}
/** luci funds her device with 1000; it pays the shop 600. */
function funded() {
  const luci = open(), home = sub(luci), shop = open();
  const got = receive(home, send(luci, home, 1000n));
  const paid = send(home, shop, 600n);
  return { luci, home, shop, got, paid };
}

describe('a cut racing a checkpoint', () => {
  it('checkpoint first: no cut goes under it — at it is fine', () => {
    const { luci, home, got, paid } = funded();
    archive(...all(luci, home));
    expect(cosignHead(home).ok).toBe(true);          // the author may withhold it: this referee remembers
    expect(ask(luci, home, got)).toMatchObject({ ok: false, status: 409, floor: paid.index });
    expect(signedCutOf('testnet', pub(home))).toBeUndefined();
    expect(ask(luci, home, paid).ok).toBe(true);
  });

  it('a checkpoint on the chain is not cut away: closes may have paid from the lock it filled', () => {
    const { luci, home, paid } = funded();
    archive(...all(luci, home));
    const a = cosignHead(home), b = cosignHead(home, R2);
    if (!a.ok || !b.ok) throw new Error('refused');
    const at = append(home, { type: 'checkpoint', balance: head(home).balance, checkpoint: checkpointToHex({ statement: decodeStatement(a.statement), cosigs: [a.cosig, b.cosig] }) }, a.cosig.issuedAt - head(home).timestamp);
    archive(at);
    expect(ask(luci, home, paid)).toMatchObject({ ok: false, status: 409, floor: at.index });
    expect(ask(luci, home, at).ok).toBe(true);
  });

  it('cut first: no checkpoint of the sub past it, published or withheld', () => {
    const { luci, home, got, paid } = funded();
    archive(...all(luci, home));
    expect(ask(luci, home, got).ok).toBe(true);
    expect(cosignHead(home)).toMatchObject({ ok: false, status: 409, error: `this sub-account was revoked at #${got.index}` });
    archive(revoke(luci, home, got));
    expect(cosignHead(home)).toMatchObject({ ok: false, status: 409 });
    expect(paid.index).toBeGreaterThan(got.index);
  });

  it('a payment claimed first cannot be cut away, checkpointed or not', () => {
    const { luci, home, shop, got, paid } = funded();
    receive(shop, paid);
    archive(...all(luci, home, shop));
    expect(ask(luci, home, got)).toMatchObject({ ok: false, status: 409, floor: paid.index });
  });

  it('a cut signed first, then the claim: the payee\'s checkpoint lists it as pending, so the money exists once', () => {
    const { luci, home, shop, got, paid } = funded();
    archive(...all(luci, home, shop));
    expect(ask(luci, home, got).ok).toBe(true);      // withheld: no sub-revoke is archived
    receive(shop, paid);
    archive(...shop.blocks);
    const out = cosignHead(shop);
    if (!out.ok) throw new Error(out.error);
    expect(decodeStatement(out.statement)).toMatchObject({ pending: 600n, pendingReceives: [1] });
    // Nor does passing it on launder it: the next payee's referee sees it unbacked.
    const third = open();
    receive(third, send(shop, third, MINT + 600n));
    archive(...all(shop, third));
    const hop = cosignHead(third);
    if (!hop.ok) throw new Error(hop.error);
    expect(decodeStatement(hop.statement)).toMatchObject({ pendingReceives: [1] });
    // A higher cut asked for later releases exactly what it keeps.
    expect(ask(luci, home, paid).ok).toBe(true);
    expect(signedCutOf('testnet', pub(home))?.index).toBe(got.index);   // until published, the lowest signed one rules here
    archive(revoke(luci, home, paid));
    const after = cosignHead(shop);
    if (!after.ok) throw new Error(after.error);
    expect(decodeStatement(after.statement).pendingReceives).toEqual([]);
    // In every replay order: the published cut may be read after the sends it lets through.
    for (const p of permutations([luci, home, shop])) {
      const l = testLedger();
      l.setCutOverlay(id => signedCutOf('testnet', id));
      l.replayPersisted(all(...p));
      expect(l.checkpointStatement(pub(shop))!.pendingReceives).toEqual([]);
    }
  });

  it('whichever order the referees work in, main + payee never hold more than was funded', () => {
    const steps = ['cut', 'claim', 'cosign'] as const;
    for (const order of permutations(steps)) {
      clearEngineBlocks(); clearCosignerLedgers(); clearSendOutcomes(); clearSubCuts();
      const { luci, home, shop, got, paid } = funded();
      archive(...all(luci, home), shop.blocks[0]!);
      let cut = false;
      for (const step of order) {
        if (step === 'claim') archive(receive(shop, paid));
        if (step === 'cut') { cut = ask(luci, home, got).ok; if (cut) archive(revoke(luci, home, got)); }
        if (step === 'cosign') {
          const a = cosignHead(shop, R1), b = cosignHead(shop, R2);
          if (!a.ok || !b.ok) throw new Error('refused');
          const at = Math.max(a.cosig.issuedAt, b.cosig.issuedAt);
          archive(append(shop, { type: 'checkpoint', timestamp: at, checkpoint: checkpointToHex({ statement: decodeStatement(b.statement), cosigs: [a.cosig, b.cosig] }) }));
        }
      }
      for (const p of permutations([luci, home, shop])) {
        const l = testLedger();
        expect(l.replayPersisted(all(...p)).failed, order.join()).toBe(0);
        const total = l.getAccountBalance(pub(luci)) + l.getAccountBalance(pub(shop)) + (cut ? 0 : l.getAccountBalance(pub(home)));
        expect(total, order.join()).toBeLessThanOrEqual(2 * Number(MINT));
      }
    }
  });
});

describe('who may ask, and for what', () => {
  it('only the sub\'s own main, freshly, about a block of that sub\'s chain archived here', () => {
    const { luci, home, shop, got } = funded();
    const work = sub(luci, 'work'), mal = open();
    archive(...all(luci, home, shop, work, mal));
    expect(ask(mal, home, got)).toMatchObject({ ok: false, status: 404 });                         // not mal's device
    expect(ask(luci, home, got, { by: mal.keys })).toMatchObject({ ok: false, status: 403 });
    expect(ask(luci, home, got, { by: home.keys })).toMatchObject({ ok: false, status: 403 });     // the thief holds this key
    expect(ask(luci, home, got, { ts: clock - 10 * 60_000 })).toMatchObject({ ok: false, status: 400 });
    expect(ask(luci, home, work.blocks[0]!)).toMatchObject({ ok: false, status: 404 });
    expect(ask(luci, home, got, { cutIndex: 2 })).toMatchObject({ ok: false, status: 404 });       // that hash is at #1
    expect(ask(luci, home, got, { cutIndex: -1 })).toMatchObject({ ok: false, status: 400 });
    expect(ask(luci, home, got, { cutIndex: NaN })).toMatchObject({ ok: false, status: 400 });
    expect(ask(luci, shop, shop.blocks[0]!)).toMatchObject({ ok: false, status: 404 });            // a main is nobody's sub
    expect(signedCutOf('testnet', pub(home))).toBeUndefined();                                     // nothing was committed
  });

  it('a policy that cannot make two signatures exclusive referees nothing', () => {
    const { luci, home, got } = funded();
    archive(...all(luci, home));
    const s = { network: 'testnet', main: pub(luci), sub: pub(home), cutIndex: got.index, cutHash: got.hash };
    const req = { ...s, ts: clock, sig: sign(subCutRequestPayload(s, clock), luci.keys.priv) };
    const loose = { ...policy, cosigners: new Set([R1.pub, R2.pub, generateKeyPair().pub, generateKeyPair().pub]) };
    expect(decideSubCut(req, engineBlockStore, loose, R1, clock)).toMatchObject({ ok: false, status: 503 });
  });
});

describe('the sub-revoke block', () => {
  const verdict = (luci: Chain, home: Chain) => {
    const l = testLedger();
    for (const b of all(luci, home).filter(b => b !== head(luci))) expect(l.addBlock(b).success).toBe(true);
    return l.addBlock(head(luci)).error;
  };
  it('needs k referees over exactly its own cut, in window; anything else is refused on every holder', () => {
    const edit = (f: (b: Block) => Partial<Block>, signers = TEST_ATTESTERS) => {
      const { luci, home, got } = funded();
      const redo = copy(luci);
      const b = revoke(luci, home, got, signers);
      append(redo, { type: 'sub-revoke', timestamp: b.timestamp, recipient: b.recipient, sourceHash: b.sourceHash, cutIndex: b.cutIndex, amount: b.amount, balance: b.balance, outcome: b.outcome, ...f(b) });
      return verdict(redo, home);
    };
    expect(edit(() => ({}))).toBeUndefined();
    expect(edit(() => ({ outcome: undefined }))).toMatch(/^sub-revoke/);
    expect(edit(() => ({}), [R1])).toMatch(/1\/2/);
    expect(edit(() => ({}), [R1, generateKeyPair()])).toMatch(/1\/2/);
    expect(edit(b => ({ cutIndex: b.cutIndex! - 1 }))).toMatch(/not the one its referees signed/);
    expect(edit(() => ({ sourceHash: 'ab'.repeat(32) }))).toMatch(/not the one its referees signed/);
    expect(edit(b => ({ timestamp: b.timestamp + 16 * 60_000 }))).toMatch(/0\/2/);
    expect(edit(b => ({ outcome: `${b.outcome}00` }))).toMatch(/trailing/);
    expect(edit(b => ({ outcome: `02${b.outcome!.slice(2)}` }))).toMatch(/version/);
    expect(edit(b => { const c = subCutFromHex(b.outcome); return { outcome: subCutToHex({ ...c, statement: { ...c.statement, network: 'mainnet' } }) }; })).toMatch(/another network/);
  });
});

describe('the commitment outlives the process, and is on disk before the signature leaves', () => {
  it('survives a restart; an unwritable disk rejects, so the route answers 503 instead of signing', async () => {
    const { luci, home, got, paid } = funded();
    archive(...all(luci, home));
    expect(cosignHead(home).ok).toBe(true);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sub-cuts-'));
    const file = path.join(dir, 'cuts.json');
    await expect(saveSubCuts(path.join(dir, 'missing', 'cuts.json'))).rejects.toThrow();
    await saveSubCuts(file);                          // still marked: the failed write lost nothing
    clearSubCuts();
    await loadSubCuts(file);
    expect(ask(luci, home, got)).toMatchObject({ ok: false, floor: paid.index });
    const c: Cosignature | false = (() => { const r = ask(luci, home, paid); return r.ok && r.cosig; })();
    expect(c && c.signer).toBe(R1.pub);
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe('forged credit', () => {
  it('a device spending it raises no floor: nobody was paid', () => {
    const luci = open(), home = sub(luci), shop = open();
    forgedReceive(home, 500n);
    const s = send(home, shop, 500n);
    archive(...all(luci, home, shop));
    expect(ask(luci, home, home.blocks[1]!).ok).toBe(true);
    expect(s.index).toBe(2);
  });
});

describe('NFTs on the device: one token is never both collected by the main and final at a payee', () => {
  function withToken() {
    const luci = open(), home = sub(luci), shop = open();
    const token = mint(home).tokenId!, before = head(home);
    const passed = nftSend(home, shop, token);
    return { luci, home, shop, token, before, passed };
  }

  it('received or burned first: no cut goes under it, in either arrival order, and after a restart', async () => {
    for (const order of [0, 1]) {
      clearEngineBlocks(); clearCosignerLedgers(); clearSendOutcomes(); clearSubCuts();
      const { luci, home, shop, token, before, passed } = withToken();
      nftReceive(shop, token, passed.hash);
      archive(...(order ? all(shop, luci, home) : all(luci, home, shop)));
      expect(ask(luci, home, before)).toMatchObject({ ok: false, status: 409, floor: passed.index });
      const file = path.join(os.tmpdir(), `nft-claims-${process.pid}-${order}.json`);
      await saveSendOutcomes(file);
      clearSendOutcomes();
      await loadSendOutcomes(file);
      await fs.rm(file);
      expect(ask(luci, home, before)).toMatchObject({ ok: false, floor: passed.index });
      expect(ask(luci, home, passed).ok).toBe(true);
    }
    clearEngineBlocks(); clearCosignerLedgers(); clearSendOutcomes(); clearSubCuts();
    const { luci, home, before, shop } = withToken();
    const ticket = mint(home, 'ticket').tokenId!, gone = burn(home, ticket);
    archive(...all(luci, home, shop));
    expect(ask(luci, home, before)).toMatchObject({ ok: false, floor: gone.index });
  });

  it('a stranger\'s receive raises no floor', () => {
    const { luci, home, token, before, passed } = withToken();
    const mal = open();
    nftReceive(mal, token, passed.hash);
    archive(...all(luci, home, mal));
    expect(ask(luci, home, before).ok).toBe(true);
  });

  it('cut first, withheld: the payee\'s checkpoint states the token as not yet theirs', () => {
    const { luci, home, shop, token, before, passed } = withToken();
    archive(...all(luci, home, shop));
    expect(ask(luci, home, before).ok).toBe(true);
    archive(nftReceive(shop, token, passed.hash));
    const out = cosignHead(shop);
    if (!out.ok) throw new Error(out.error);
    expect(decodeStatement(out.statement)).toMatchObject({ pendingReceives: [1], tokens: 0 });
    const r = revoke(luci, home, before);
    archive(r, nftReceive(luci, token, r.hash));
    const mine = cosignHead(luci);
    if (!mine.ok) throw new Error(mine.error);
    expect(decodeStatement(mine.statement)).toMatchObject({ pendingReceives: [], tokens: 1 });
  });

  it('dropping final entries keeps the floor over the NFTs between them', () => {
    const { luci, home, shop, token, before, passed } = withToken();
    nftReceive(shop, token, passed.hash);
    receive(home, send(luci, home, 100n));
    const paid = send(home, shop, 100n);
    receive(shop, paid);
    archive(...all(luci, home, shop));
    const a = cosignHead(shop, R1), b = cosignHead(shop, R2);
    if (!a.ok || !b.ok) throw new Error('refused');
    archive(append(shop, { type: 'checkpoint', timestamp: Math.max(a.cosig.issuedAt, b.cosig.issuedAt), checkpoint: checkpointToHex({ statement: decodeStatement(b.statement), cosigs: [a.cosig, b.cosig] }) }));
    expect(outcomeOf('testnet', passed.hash)?.kind).toBe('claim');
    expect(forgetFinalSends('testnet', pub(home), cosignerView('testnet', engineBlockStore, NOW()).ledger)).toBe(1);
    expect(outcomeOf('testnet', passed.hash)).toBeUndefined();
    for (const b of [passed, ...shop.blocks]) noteArchivedBlock('testnet', b, engineBlockStore, policy);   // gossiped again
    expect(outcomeOf('testnet', passed.hash)).toBeUndefined();
    expect(ask(luci, home, before)).toMatchObject({ ok: false, floor: paid.index });
  });
});
