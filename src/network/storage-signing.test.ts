import { describe, it, expect } from 'vitest';
import { signStorageMsg, verifyStorageMsg, receiptSigningPayload, verifyReceipt } from './storage-signing';
import { generateKeyPair as appKeyPair } from '../core/crypto';
import { engineAccountId } from '../ledger/key-bridge';
import { generateKeyPair as engineKeyPair } from '../engine/core/keys';

/**
 * The mismatch these functions exist to prevent.
 *
 * Storage messages are signed with the account's ENGINE key and verified against
 * its engine id. When the signer and verifier disagreed about the key FORMAT —
 * app JWK on one side, engine hex on the other — nothing threw: the verifier's
 * key import failed inside a catch and returned "invalid signature". Content
 * distribution, the file index, receipt scoring and content deletion were each
 * silently dead for as long as the mismatch existed, and the same mistake was
 * made three times in one day because signers and verifiers lived apart.
 */
describe('storage message signing', () => {
  it('verifies against the account id the wire actually carries', async () => {
    const keys = await appKeyPair();
    const enginePub = engineAccountId(keys.priv);      // the `026…` id on the wire
    const payload = 'delete:cid1,cid2:owner:12345';
    expect(verifyStorageMsg(signStorageMsg(payload, keys), payload, enginePub)).toBe(true);
  });

  it('is NOT verifiable against the app JWK pub — the mismatch that broke everything', async () => {
    // `keys.pub` is a base64 JWK; the engine id is compressed hex. They are the
    // same key and the signature is fine, but a verifier handed the wrong FORM
    // of it fails — and fails quietly.
    const keys = await appKeyPair();
    const payload = 'cache:cid:owner:1';
    const sig = signStorageMsg(payload, keys);
    expect(keys.pub).not.toBe(engineAccountId(keys.priv));
    expect(verifyStorageMsg(sig, payload, keys.pub)).toBe(false);
  });

  it('rejects a tampered payload', async () => {
    const keys = await appKeyPair();
    const enginePub = engineAccountId(keys.priv);
    const sig = signStorageMsg('delete:cid1:owner:1', keys);
    expect(verifyStorageMsg(sig, 'delete:cid2:owner:1', enginePub)).toBe(false);
  });

  it('rejects another account\'s signature', async () => {
    const alice = await appKeyPair();
    const mallory = await appKeyPair();
    const payload = 'delete:cid1:alice:1';
    expect(verifyStorageMsg(signStorageMsg(payload, mallory), payload, engineAccountId(alice.priv))).toBe(false);
  });

  it('never throws on malformed input — a bad signature is not an exception', async () => {
    const enginePub = engineKeyPair().pub;
    for (const bad of [undefined, null, '', 42, {}, 'not-hex', 'zz'.repeat(32)]) {
      expect(verifyStorageMsg(bad, 'payload', enginePub)).toBe(false);
    }
    expect(verifyStorageMsg('ab'.repeat(32), 'payload', '')).toBe(false);
  });

  it('round-trips every storage payload shape in use', async () => {
    const keys = await appKeyPair();
    const pub = engineAccountId(keys.priv);
    for (const payload of [
      `cache:bafkreiMeta,bafkreiContent:${pub}:1700000000000`,
      `delete:bafkreiA,bafkreiB:${pub}:1700000000000`,
      `replace:bafkreiOld,bafkreiOldInner:bafkreiNew,bafkreiNewInner:${pub}:1700000000000`,
      `receipt:bafkrei:${pub}:${pub}:97003:true:1700000000000:smoke-addr`,
      `file:bafkrei:106168320:${pub}:1700000000000`,
      `file-remove:bafkrei:${pub}:1700000000000`,
      `stats:${pub}:106168320:1700000000000`,
    ]) {
      expect(verifyStorageMsg(signStorageMsg(payload, keys), payload, pub)).toBe(true);
    }
  });
});

/**
 * Receipts arrive over gossip. Until 2026-09-23 the success path believed them
 * as sent, so a stranger could name any provider as a confirmed holder of any
 * CID — enough to complete a publish handoff, after which the uploader releases
 * its own copy.
 */
describe('storage receipt verification', () => {
  async function receipt(signer: Awaited<ReturnType<typeof appKeyPair>>, fields: Partial<{ requesterPub: string; providerPub: string }> = {}) {
    const me = engineAccountId(signer.priv);
    const unsigned = {
      cid: 'bafy-cid', providerPub: fields.providerPub ?? me, requesterPub: fields.requesterPub ?? me,
      latencyMs: 42, success: true, timestamp: 1_700_000_000_000,
    };
    return { ...unsigned, signature: signStorageMsg(receiptSigningPayload(unsigned), signer) };
  }

  it('accepts a receipt signed by the requester it names', async () => {
    const provider = await appKeyPair();
    expect(verifyReceipt(await receipt(provider))).toBe(true);
  });

  it('refuses a receipt forged in another account’s name', async () => {
    // Mallory claims the provider confirmed custody of a CID it never took.
    const provider = await appKeyPair();
    const mallory = await appKeyPair();
    const victim = engineAccountId(provider.priv);
    const forged = await receipt(mallory, { providerPub: victim, requesterPub: victim });
    expect(verifyReceipt(forged)).toBe(false);
  });

  it('refuses any field edited after signing', async () => {
    const provider = await appKeyPair();
    const r = await receipt(provider);
    expect(verifyReceipt({ ...r, cid: 'bafy-other' })).toBe(false);
    expect(verifyReceipt({ ...r, success: false })).toBe(false);
    expect(verifyReceipt({ ...r, timestamp: r.timestamp + 1 })).toBe(false);
  });

  it('refuses a providerSmokeAddr swapped or added after signing — a replayed self-receipt cannot redirect routing', async () => {
    // handleReceipt takes a SELF-receipt's address as the provider's own; an
    // unsigned field let anyone replay a genuine receipt with their address in it.
    const provider = await appKeyPair();
    const me = engineAccountId(provider.priv);
    const unsigned = {
      cid: 'bafy-cid', providerPub: me, requesterPub: me, latencyMs: 0, success: true,
      timestamp: 1_700_000_000_000, providerSmokeAddr: 'smoke-holder',
    };
    const r = { ...unsigned, signature: signStorageMsg(receiptSigningPayload(unsigned), provider) };
    expect(verifyReceipt(r)).toBe(true);
    expect(verifyReceipt({ ...r, providerSmokeAddr: 'smoke-attacker' })).toBe(false);
    expect(verifyReceipt({ ...r, providerSmokeAddr: undefined })).toBe(false);
    // Signed with no address: one added later is refused too.
    const bare = await receipt(provider);
    expect(verifyReceipt({ ...bare, providerSmokeAddr: 'smoke-attacker' })).toBe(false);
    // A non-string address is malformed, not coerced.
    expect(verifyReceipt({ ...r, providerSmokeAddr: 42 as never })).toBe(false);
  });

  it('refuses an unsigned or malformed receipt without throwing', () => {
    expect(verifyReceipt({})).toBe(false);
    expect(verifyReceipt({ cid: 'x', providerPub: 'p', requesterPub: 'r', latencyMs: 1, success: true, timestamp: 1 })).toBe(false);
    expect(verifyReceipt(undefined as never)).toBe(false);
  });
});
