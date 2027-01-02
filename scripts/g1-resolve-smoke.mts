/**
 * G1 deploy smoke test — run after deploying the relay update:
 *
 *   npx tsx scripts/g1-resolve-smoke.mts
 *
 * RELAYS below names the cloud boxes; a rebuild changes them (docs/CLOUD.md →
 * Baked addresses).
 *
 * Acts as a headless client: dials the first relay in RELAYS (relay-1) over
 * raw TCP (port 9091), publishes ENGINE-SIGNED account records on the global
 * `accounts` topic (exactly what a browser's publish tick does), then queries
 * EVERY relay in RELAYS over HTTPS (through the TLS proxy, as a browser does)
 * to exercise the full G1 resolution path:
 *
 *   1. a bare keypair's record is never served (S40 (c): the directory admits
 *      a record only for an account whose attested open it has archived)
 *   2. the probe identity's record, published BEFORE its open, is not served
 *      until the open lands, then is — on the relays we did NOT publish to too
 *   3. GET /resolve serves it, and the client-side verifier accepts it
 *   4. a FORGED record (bad signature, higher _version) must NOT evict it
 *
 * Also covers /pending-sends, /head-proof, /token, the owner-signed v3 key-blob
 * store (unsigned and wrong-key blobs must be refused), the recovery-share
 * gates (store, status, the judged release's ticket gate; the client-evidence
 * release endpoints gone), /files — the file index, including the inflated-size and
 * wrong-CID records its client-side fold must reject — /calibration (D11), /label,
 * /labels, /my-labels and /votes.
 *
 * 48 checks per relay in RELAYS + 19 network-wide (163 with three relays)
 * (two of the per-relay ones run only when a packet / challenge came back).
 *
 * Leaves one throwaway `g1smoke…` account (open, sends, directory record) in
 * the relays' archives — dev-mode data, wiped with the next reset.
 */
import { createLibp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@libp2p/yamux';
import { gossipsub } from '@chainsafe/libp2p-gossipsub';
import { identify } from '@libp2p/identify';
import { multiaddr } from '@multiformats/multiaddr';
import { applyGossipsubCompat } from '../src/network/gossipsub-compat.js';
import { generateKeyPair, sign, verify as engineVerifySig } from '../src/engine/core/keys.js';
import { encodeBlock } from '../src/engine/core/block.js';
import { encodeBlockMessage } from '../src/engine/core/block-codec.js';
import { buildSenderChain } from '../src/engine/sim/counterparty.js';
import { accountRecordPayload, resolveAccountFromRelays, verifyAccountRecordSig, fetchPendingSends, fetchHeadProof, fetchMintProof, type AccountRecord } from '../src/network/account-resolver.js';
import { verifyPacket, verifyMintProof } from '../src/engine/core/counterparty-proof.js';
import { createBlock } from '../src/engine/core/block.js';
import { hashHex, utf8ToBytes } from '../src/engine/core/hash.js';
import { identityPolicyFor } from '../src/engine/core/trusted-attesters.js';
import { attestedOpenText } from '../src/engine/core/open-identity.js';
import { blockToBase64 } from '../src/engine/core/block-codec.js';
import { checkSignedProbeResult, probeResultPayload, calibrationWindowMs, type ProbeResult } from '../src/engine/content/probe-result.js';
import { liveIdentity } from './probe-identity.mjs';
import { recoverySharePayload, sealPubOf, shareContext, signTicketRequest } from '../src/core/judge-protocol.js';
import { newSealKeys, seal } from '../src/core/sealed-box.js';
import { fetchCosignatures } from '../src/network/node/checkpoints.js';
import { checkpointPolicyFrom, cosignaturesError } from '../src/engine/core/checkpoint.js';
import { outcomeAnswerValid, recallRequestPayload } from '../src/engine/core/send-outcome.js';
import { nftTokenId } from '../src/engine/core/nft.js';
import { subCutRequestPayload } from '../src/engine/core/sub-cut.js';

const POLICY = identityPolicyFor('testnet');

const RELAYS = [
  { name: 'relay-1', ssh: 'ubuntu@185.104.183.48', dial: '/ip4/185.104.183.48/tcp/9091/p2p/12D3KooWEzfPFtKNYrp9VegJmyPxJGUMzZqc3XyFsku6bxJzEh9Z', http: 'https://185-104-183-48.nip.io' },
  { name: 'relay-2', ssh: 'ubuntu@185.104.183.235', dial: '/ip4/185.104.183.235/tcp/9091/p2p/12D3KooWRS8DmWeEKPysuyKWgv85Yagipc3GxzbpjQCRGMqxH83K', http: 'https://185-104-183-235.nip.io' },
  { name: 'relay-3', ssh: 'ubuntu@185.104.181.42', dial: '/ip4/185.104.181.42/tcp/9091/p2p/12D3KooWKkBQZpjpP3wMd8TX7Kh5vC5JNBLZLpX6bwRQQVoTDTqg', http: 'https://185-104-181-42.nip.io' },
];
const TOPIC = 'neuronchain/v1/testnet/accounts';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok: boolean, label: string) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures++;
};

// ── The record a browser's publish tick would emit, engine-signed ────────────
// For the probe's attested identity (its open is published further down), and for a bare keypair.
// Attested by every relay in RELAYS: archives admit only baked-attester opens (D0).
const senderIdentity = await liveIdentity(RELAYS.map((r) => r.ssh));
const keys = senderIdentity.keys;
const signedRecord = (kp: { pub: string; priv: string }, name: string): AccountRecord => {
  const rec: AccountRecord = {
    username: name, pub: kp.pub, balance: 1_000_000, nonce: 0,
    createdAt: Date.now(), faceMapHash: 'a'.repeat(64),
    _gen: 0, _version: 1,
  };
  rec._sig = sign(accountRecordPayload(rec), kp.priv);
  return rec;
};
const username = `g1smoke${Date.now().toString(36)}`;
const record = signedRecord(keys, username);
const bare = generateKeyPair();
const bareName = `g1bare${Date.now().toString(36)}`;
const bareRecord = signedRecord(bare, bareName);

// A forgery a malicious peer might gossip: same username, higher version,
// attacker-controlled fields — but it cannot produce the owner's signature.
const forged = { ...record, pinSalt: 'evil', _version: 99, _sig: 'ab'.repeat(32) };

applyGossipsubCompat();
const node = await createLibp2p({
  transports: [tcp()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  services: {
    pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false }),
    identify: identify(),
  },
});
const pubsub = node.services.pubsub as { subscribe(t: string): void; publish(t: string, d: Uint8Array): Promise<unknown> };

// Dial ONLY relay-1: relay-2 must get the record via PEER_RELAYS federation.
await node.dial(multiaddr(RELAYS[0]!.dial));
console.log(`connected to ${RELAYS[0]!.name}`);
pubsub.subscribe(TOPIC);
await sleep(4000); // let the gossipsub mesh form (1–3 heartbeats)

await pubsub.publish(TOPIC, new TextEncoder().encode(JSON.stringify(record)));
console.log(`published signed record username=${username} (its open not yet published)`);
await pubsub.publish(TOPIC, new TextEncoder().encode(JSON.stringify(bareRecord)));
console.log(`published a bare keypair's signed record username=${bareName}`);
await pubsub.publish(TOPIC, new TextEncoder().encode(JSON.stringify(forged)));
console.log('published forged record (must be dropped by relays)');
await sleep(3000); // relay ingest + federation hop

// ── S40 (c): no attested open archived, no directory entry ──────────────────
for (const r of RELAYS) {
  const early = await resolveAccountFromRelays([r.http], { pub: keys.pub }, 'testnet');
  check(early === null, `${r.name} holds a record back until its account's open is archived`);
  const viaBare = await resolveAccountFromRelays([r.http], { username: bareName }, 'testnet');
  const viaBarePub = await resolveAccountFromRelays([r.http], { pub: bare.pub }, 'testnet');
  check(viaBare === null && viaBarePub === null, `${r.name} never serves a bare keypair's record`);
}

// The open (and the rest of the chain, used by the /pending-sends checks below).
const recipient = generateKeyPair().pub;
const chain = buildSenderChain(4, 2, recipient, senderIdentity); // open + 3 sends, index 2 → recipient
const blockTopic = `neuronchain/v1/testnet/engine-blocks/${chain.blocks[0]!.shard}`;
pubsub.subscribe(blockTopic);
await sleep(2000);
for (const b of chain.blocks) {
  await pubsub.publish(blockTopic, encodeBlockMessage(0, encodeBlock(b)));
}
console.log(`published ${chain.blocks.length}-block sender chain (send @2 → offline recipient)`);
await sleep(3000); // relay ingest + federation

// ── Resolve from each relay directly: the held record came in with its open ─
for (const r of RELAYS) {
  const viaName = await resolveAccountFromRelays([r.http], { username }, 'testnet');
  check(!!viaName && viaName.pub === keys.pub, `${r.name} resolves username → verified record`);
  check(!!viaName && viaName._version === 1 && viaName.pinSalt === undefined,
    `${r.name} kept the real record (forgery with _version=99 did not evict it)`);
  const viaPub = await resolveAccountFromRelays([r.http], { pub: keys.pub }, 'testnet');
  check(!!viaPub && viaPub.username === username, `${r.name} resolves pub → verified record`);
}

// ── The client path as node.resolveAccount uses it: all bases in parallel ────
const best = await resolveAccountFromRelays(RELAYS.map((r) => r.http), { username }, 'testnet');
check(!!best && verifyAccountRecordSig(best), 'multi-relay resolve returns a signature-valid record');

// Unknown names still 404 → null.
const missing = await resolveAccountFromRelays(RELAYS.map((r) => r.http), { username: 'no-such-user' }, 'testnet');
check(missing === null, 'unknown username resolves to null');

// ── Offline-transfer discovery (/pending-sends) ──────────────────────────────
// The sender chain published above has a send addressed to a recipient that
// is NOT online: the relays must archive the blocks and then answer "what is
// addressed to <recipient>?" — the query a wiped-and-recovered device uses to
// find transfers it slept through.

for (const r of RELAYS) {
  const { headIndex, sends } = await fetchPendingSends([r.http], recipient, 'testnet');
  check(
    sends.length === 1 && sends[0]!.sender === chain.blocks[0]!.accountId && sends[0]!.blockHash === chain.blocks[2]!.hash,
    `${r.name} reports exactly the pending send addressed to the offline recipient`,
  );
  // The recipient has no chain, so the claim safety gate must see headIndex −1
  // for them (nothing to be behind of).
  check(headIndex === -1, `${r.name} reports headIndex −1 for a chainless recipient`);
  const claims = await fetch(`${r.http}/claims?network=testnet&of=${chain.blocks[2]!.hash}`).then(async a => a.ok ? (await a.json() as { claims?: unknown[] }).claims : undefined).catch(() => undefined);
  check(Array.isArray(claims) && claims.length === 0, `${r.name} shows no receipt for a payment nobody took`);
}
const none = await fetchPendingSends(RELAYS.map((r) => r.http), generateKeyPair().pub, 'testnet');
check(none.sends.length === 0, 'an account with no inbound sends gets an empty pending list');
// The claim safety gate's other half: the archive's head index for the SENDER
// must match its real chain head (a recovering sender must sync to here
// before it may claim anything).
const senderView = await fetchPendingSends(RELAYS.map((r) => r.http), chain.blocks[0]!.accountId, 'testnet');
check(senderView.headIndex === chain.blocks.length - 1, 'archive reports the sender chain head index');

// ── D11: signed calibration results (/calibration) ─────────────────────────
// The sender's attested open makes it a prober that counts; a fresh key's does
// not, and a forged signature is refused. Results are posted to every relay
// (they are not gossiped), and each relay serves back exactly what was signed.
{
  const prober = senderIdentity.keys;
  const open = blockToBase64(chain.blocks[0]!);
  const provider = generateKeyPair().pub;
  const result: ProbeResult = { network: 'testnet', prober: prober.pub, provider, size: 'small', knee: 4, ceiling: 16, judged: 3, samples: 12, ts: Date.now() };
  for (const r of RELAYS) {
    const send = (body: unknown) => fetch(`${r.http}/calibration`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': 'testnet' }, body: JSON.stringify(body),
    });
    const ok = await send({ result, signature: sign(probeResultPayload(result), prober.priv), open });
    check(ok.status === 200, `${r.name} stores an attested prober's signed calibration result (${ok.status})`);
    const forgedSig = await send({ result: { ...result, knee: 128, ceiling: 128 }, signature: sign(probeResultPayload(result), prober.priv), open });
    check(forgedSig.status === 403, `${r.name} refuses a calibration result whose signature does not cover it (${forgedSig.status})`);
    const stranger = generateKeyPair();
    const r2 = { ...result, prober: stranger.pub };
    const unattested = await send({ result: r2, signature: sign(probeResultPayload(r2), stranger.priv), open });
    check(unattested.status === 403, `${r.name} refuses a result from a key with no attested open (${unattested.status})`);
    const got = await (await fetch(`${r.http}/calibration?network=testnet&provider=${provider}`)).json() as { results?: unknown[]; opens?: Record<string, unknown> };
    const verified = (got.results ?? []).filter((x) => 'ok' in checkSignedProbeResult(x, {
      network: 'testnet', now: Date.now(), windowMs: calibrationWindowMs(), verify: (sig, payload, pub) => engineVerifySig(sig, payload, pub),
    }));
    check(verified.length === 1 && attestedOpenText(got.opens?.[prober.pub], prober.pub, POLICY),
      `${r.name} serves the result back verifiable, with an open that attests its prober`);
  }
}

// ── G2: counterparty proof packet (/head-proof) ─────────────────────────────
// The recipient claims from a compact packet the archive builds — verified
// end-to-end here exactly as the client ledger verifies it. No chain pull.
const senderId = chain.blocks[0]!.accountId;
const sendHash = chain.blocks[2]!.hash;
for (const r of RELAYS) {
  const packet = await fetchHeadProof([r.http], senderId, sendHash, 'testnet');
  const verdict = packet ? verifyPacket(packet, recipient, POLICY) : { ok: false, reason: 'no packet' };
  check(verdict.ok === true, `${r.name} serves a proof packet that verifies for the recipient (${verdict.reason ?? 'ok'})`);
  if (packet) {
    check(
      packet.headBlock.index === chain.blocks.length - 1 && packet.sendBlock.hash === sendHash,
      `${r.name} packet spans the full chain head and the exact send`,
    );
  }
}
// Unknown send hash → no packet.
check(
  (await fetchHeadProof(RELAYS.map((r) => r.http), senderId, 'ab'.repeat(32), 'testnet')) === null,
  'unknown send hash yields no packet',
);

// ── Checkpoint cosigning (/checkpoint, chain retention step 2) ─────────────
// Every relay replays its archive under the holder rules and cosigns the
// probe chain's head with its BAKED attester key; the k answers must state the
// same balance and pending credit, and satisfy the consensus policy.
{
  const h = chain.blocks[chain.blocks.length - 1]!;
  const got = await fetchCosignatures(RELAYS.map((r) => r.http), keys, h.index, h.hash, 'testnet');
  const cpPolicy = checkpointPolicyFrom(POLICY);
  check(!!got && got.cosigs.length === RELAYS.length && got.statement.balance === h.balance && got.statement.pending === 0n,
    `every relay cosigns the same statement for the probe chain's head (${got?.cosigs.length ?? 0}/${RELAYS.length})`);
  const at = Math.max(...(got?.cosigs ?? []).map((c) => c.issuedAt));
  check(!!got && cosignaturesError(got, at, cpPolicy) === undefined,
    `the cosignatures satisfy the baked checkpoint policy (${got ? cosignaturesError(got, at, cpPolicy) ?? 'ok' : 'none'})`);
  for (const r of RELAYS) {
    const early = await fetchCosignatures([r.http], keys, 1, chain.blocks[1]!.hash, 'testnet');
    const res = await fetch(`${r.http}/checkpoint`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ network: 'testnet', pub: senderId, through: h.index, hash: h.hash, from: '00'.repeat(8), ts: Date.now(), sig: '00'.repeat(64) }) });
    check(res.status === 403, `${r.name} cosigns for nobody but the account itself: ${res.status}`);
    check(early === null, `${r.name} refuses to cosign a non-head index (a checkpoint there would fork its author)`);
  }
  // D21 referee: every relay answers about a send with a signed, designated answer; a
  // recall of a fresh send (horizon 360 days) is refused before anything is committed.
  const sendHash = chain.blocks.find((b) => b.type === 'send')?.hash;
  for (const r of RELAYS) {
    if (!sendHash) break;
    const a = await (await fetch(`${r.http}/outcome?network=testnet&send=${sendHash}`)).json();
    check(outcomeAnswerValid(a, 'testnet', sendHash, cpPolicy.cosigners) && ['none', 'claim'].includes(a.kind),
      `${r.name} answers /outcome signed by a baked attester (${a?.kind})`);
    const ts = Date.now();
    const rec = await fetch(`${r.http}/recall`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ network: 'testnet', sendHash, ts, sig: sign(recallRequestPayload('testnet', sendHash, ts), keys.priv) }) });
    check(rec.status === 425 || rec.status === 409, `${r.name} refuses to recall a send before its 360-day horizon: ${rec.status}`);
    // D25 referee: a cut of an account that is not the asker's sub-account.
    const cut = { network: 'testnet', main: senderId, sub: senderId, cutIndex: 0, cutHash: chain.blocks[0]!.hash };
    const sc = await fetch(`${r.http}/sub-cut`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...cut, ts, sig: sign(subCutRequestPayload(cut, ts), keys.priv) }) });
    check(sc.status === 404, `${r.name} refuses to cut an account that is not a sub of the asker: ${sc.status}`);
  }
}

// ── G2 for NFTs: mint proof (/token) ────────────────────────────────────────
// Extend the same chain with a mint so the archive can prove what a token IS —
// the half a transfer packet cannot carry (the mint lives on the MINTER's
// chain, a different account once the token has moved).
const mintTokenId = nftTokenId(senderId, chain.blocks.length, 'cid-smoke');   // valid only at its derived id (D24)
const mintBlock = createBlock(
  {
    accountId: senderId, index: chain.blocks.length, type: 'nft-mint',
    previousHash: chain.blocks[chain.blocks.length - 1]!.hash, shard: chain.blocks[0]!.shard,
    timestamp: chain.blocks[chain.blocks.length - 1]!.timestamp + 1, balance: chain.blocks[chain.blocks.length - 1]!.balance,
    tokenId: mintTokenId, contentRef: 'cid-smoke', nftMeta: { name: 'Smoke' },
  },
  chain.keys.priv,
  chain.accumulator,
);
await pubsub.publish(blockTopic, encodeBlockMessage(0, encodeBlock(mintBlock)));
console.log('published an nft-mint block');
await sleep(3000);

for (const r of RELAYS) {
  const proof = await fetchMintProof([r.http], mintTokenId, 'testnet');
  const verdict = proof ? verifyMintProof(proof, mintTokenId, POLICY) : { ok: false, reason: 'no proof' };
  check(verdict.ok === true, `${r.name} serves a mint proof that verifies (${verdict.reason ?? 'ok'})`);
  check(
    !!proof && proof.mintBlock.contentRef === 'cid-smoke' && proof.mintBlock.accountId === senderId,
    `${r.name} mint proof carries the token's content ref + minter`,
  );
}
check(
  (await fetchMintProof(RELAYS.map((r) => r.http), 'cd'.repeat(32), 'testnet')) === null,
  'unknown token id yields no mint proof',
);

// ── v3 custody endpoints (2026-08-15): targeted key-blob path + share gates ──
// The keyblobs gossip topic is gone; these HTTP endpoints replaced it. The
// probe leaves one throwaway blob per run (dev-mode data, wiped on reset).
{
  const { storeKeyBlobOnRelays, fetchKeyBlobFromRelays } = await import('../src/network/recovery-share.js');
  const bases = RELAYS.map((r) => r.http);
  const blobUser = `g3smoke${Date.now().toString(36)}`;
  const { signKeyBlob } = await import('../src/engine/core/key-blob-sig.js');
  const unsignedBlob = {
    pub: bare.pub, username: blobUser, encryptedKeys: 'ff'.repeat(24),
    faceMapHash: 'a'.repeat(64), createdAt: Date.now(), updatedAt: Date.now(), pinVersion: 3,
  };
  // Unsigned first, so a relay that stored it would fail the round trip below.
  check((await storeKeyBlobOnRelays(bases, unsignedBlob, 'testnet')) === 0, 'POST /keyblob refuses an unsigned blob on every relay');
  const fakeBlob = { ...unsignedBlob, sig: signKeyBlob(unsignedBlob, 'testnet', bare.priv) };
  const stored = await storeKeyBlobOnRelays(bases, fakeBlob, 'testnet');
  check(stored === RELAYS.length, `POST /keyblob accepted by ${stored}/${RELAYS.length} relays`);
  // A stranger's newer blob for the same pub (its own signature) must not replace it.
  const forged = { ...unsignedBlob, encryptedKeys: '00'.repeat(24), updatedAt: Date.now() + 1000 };
  check((await storeKeyBlobOnRelays(bases, { ...forged, sig: signKeyBlob(forged, 'testnet', generateKeyPair().priv) }, 'testnet')) === 0,
    'POST /keyblob refuses a blob signed by another key');
  const fetched = await fetchKeyBlobFromRelays(bases, { username: blobUser }, 'testnet');
  check(!!fetched && fetched.pub === bare.pub && fetched.encryptedKeys === fakeBlob.encryptedKeys,
    'GET /keyblob round-trips the stored blob');
  check((await fetchKeyBlobFromRelays(bases, { username: `nosuch${Date.now().toString(36)}` }, 'testnet')) === null,
    'GET /keyblob for an unknown username yields null');

  for (const r of RELAYS) {
    // Share store without an attested identity must be refused (this throwaway
    // account never went through face attestation on the relays).
    const ts = Date.now();
    const offer = ((await (await fetch(`${r.http}/recovery-share/status?accountId=${bare.pub}&network=testnet`)).json()) as { seal?: unknown }).seal;
    const sealTo = sealPubOf(offer, POLICY.trustedAttesters);
    check(!!sealTo, `${r.name} offers a key to seal shares to, signed by a baked attester`);
    const sealed = sealTo ? await seal(sealTo, shareContext('store', 'testnet', bare.pub, undefined, ts), new Uint8Array(32)) : '';
    const res = await fetch(`${r.http}/recovery-share`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': 'testnet' },
      body: JSON.stringify({ accountId: bare.pub, sealed, ts, sig: sign(recoverySharePayload(bare.pub, 'testnet', undefined, sealed, ts), bare.priv) }),
    });
    check(res.status === 409, `${r.name} refuses a share for an un-attested account (409, got ${res.status})`);
    // A forged store signature must be refused outright.
    const badSig = await fetch(`${r.http}/recovery-share`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': 'testnet' },
      body: JSON.stringify({ accountId: bare.pub, sealed, ts: ts + 1, sig: 'cd'.repeat(32) }),
    });
    check(badSig.status === 403, `${r.name} refuses a forged share-store signature (403, got ${badSig.status})`);
    // D14 recovery step: no endpoint releases a share on client-supplied evidence — the trajectory release is gone.
    const rel = await fetch(`${r.http}/recovery-share/release`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': 'testnet' },
      body: JSON.stringify({ accountId: bare.pub, challengeId: 'bogus', proof: {}, ephPub: '04' + 'ab'.repeat(64) }),
    });
    check(rel.status === 404, `${r.name} has no client-evidence share release (404, got ${rel.status})`);

    // Share status: reports holding without leaking secret material, and must
    // answer for an unknown account (the client's refresh planner treats an
    // error as "unreachable", which would wrongly suppress a repair).
    const stRes = await fetch(`${r.http}/recovery-share/status?accountId=${bare.pub}&network=testnet`);
    const st = stRes.ok ? await stRes.json() as Record<string, unknown> : {};
    check(
      stRes.status === 200 && st.has === false && st.shareHex === undefined,
      `${r.name} reports share status for an unknown account without leaking material`,
    );

    const chRes = await fetch(`${r.http}/recovery-share/challenge`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': 'testnet' }, body: '{}',
    });
    check(chRes.status === 404, `${r.name} has no trajectory-challenge endpoint (404, got ${chRes.status})`);
    // D14: no endpoint attests a client-supplied descriptor any more — not the
    // old one, and not the dev-only synthetic route, which must never exist on a box.
    const legacy = await fetch(`${r.http}/face-verify/verify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': 'testnet' },
      body: JSON.stringify({ accountId: bare.pub, challengeId: 'x', descriptor: new Array(128).fill(0.01), faceMapHash: 'x' }),
    });
    check(legacy.status === 404, `${r.name} has no client-descriptor attestation endpoint (404, got ${legacy.status})`);
    const dev = await fetch(`${r.http}/judge/dev-synthetic`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    check(dev.status === 404, `${r.name} has no dev synthetic-face route (404, got ${dev.status})`);
    // S38 (f): a ticket is issued only on a request the ACCOUNT key signed.
    const commit = hashHex(utf8ToBytes(`smoke-${Date.now()}-${r.name}`));
    const ticketReq = (body: unknown) => fetch(`${r.http}/judge/ticket`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': 'testnet' }, body: JSON.stringify(body),
    });
    const unsigned = await ticketReq({ accountId: bare.pub, requestCommit: commit });
    check(unsigned.status === 400, `${r.name} refuses an unsigned judge-ticket request (400, got ${unsigned.status})`);
    const forgedTicket = await ticketReq({ ...signTicketRequest('testnet', generateKeyPair(), commit), accountId: bare.pub });
    check(forgedTicket.status === 403, `${r.name} refuses a judge-ticket request signed by another key (403, got ${forgedTicket.status})`);
    const js = await fetch(`${r.http}/judge/status`).then(x => x.json()).catch(() => ({})) as { judging?: boolean; slots?: number };
    check(js.judging === true && (js.slots ?? 0) >= 1, `${r.name} judges (slots=${js.slots ?? 'none'})`);
    // A recovery ticket (the only way to a judged release) is issued only for an account whose share is held here.
    const recTicket = await ticketReq({ purpose: 'recovery', accountId: bare.pub, requestCommit: commit, ephPub: newSealKeys().pub });
    check(recTicket.status === 404, `${r.name} issues no recovery ticket for an account it holds no share for (404, got ${recTicket.status})`);
  }
}

// ── Labels and votes (D37, DECISIONS 2026-12-24): one relay's word, signed by its baked key ────
// How a label travels to the other relays is not seen here: they ask each other every ten minutes.
{
  const { labelsPayload, minePayload, readLabelsAnswer, signLabel } = await import('../src/engine/core/label.js');
  const { readVotesAnswer, votesPayload } = await import('../src/engine/core/vote.js');
  const subject = `a:${keys.pub}`, post = (base: string, label: unknown) => fetch(`${base}/label`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ network: 'testnet', label }) });
  const told = async (r: Response, payload: (body: string) => string): Promise<string | undefined> => {
    const body = await r.text(), who = r.headers.get('x-referee') ?? '';
    return r.ok && POLICY.trustedAttesters.has(who) && engineVerifySig(r.headers.get('x-referee-sig') ?? '', payload(body), who) ? body : undefined;
  };
  for (const r of RELAYS) {
    const at = Date.now(), mine = signLabel('testnet', { subject, label: 'spam', on: true, at }, keys);
    const took = await post(r.http, mine);
    check(took.status === 200, `${r.name} takes a label signed by an attested account (${took.status})`);
    const changed = await post(r.http, { ...mine, label: 'scam' });
    check(changed.status === 400, `${r.name} refuses a label changed after it was signed (${changed.status})`);
    const stranger = await post(r.http, signLabel('testnet', { subject, label: 'spam', on: true, at }, bare));
    check(stranger.status === 400, `${r.name} refuses a label from a key with no attested open (${stranger.status})`);
    const own = (key: { pub: string; priv: string }) => fetch(`${r.http}/my-labels?${new URLSearchParams({ network: 'testnet', pub: keys.pub, ts: String(at), sig: sign(minePayload('testnet', keys.pub, at), key.priv) })}`);
    const said = await (await own(keys)).json() as { of?: Array<{ sig?: string }> };
    check(!!said.of?.some((l) => l.sig === mine.sig), `${r.name} tells an account what it said itself`);
    check((await own(bare)).status === 403, `${r.name} tells nobody else who said it`);
    await post(r.http, signLabel('testnet', { subject, label: 'spam', on: false, at: at + 1 }, keys));
    const counts = await told(await fetch(`${r.http}/labels?network=testnet&ts=${at}&of=${encodeURIComponent(subject)}`), (b) => labelsPayload('testnet', at, b));
    check(!!counts && readLabelsAnswer(JSON.parse(counts)) !== undefined, `${r.name} signs the numbers of the day with its baked key`);
    const votes = await told(await fetch(`${r.http}/votes?network=testnet&ts=${at}`), (b) => votesPayload('testnet', at, b));
    check(!!votes && readVotesAnswer(JSON.parse(votes)) !== undefined, `${r.name} signs the list of votes with its baked key`);
  }
}

// ── File index (2026-08-16): GET /files replaced the global `files` topic ────
// The last O(N) in storage. Announcements still gossip — that is how archives
// learn them — but no client keeps another account's, so this endpoint is the
// only way a node sees a file it does not own. relay/ is typechecked by nothing
// and tested by nothing, so this is the only automated coverage its ingest path
// (verify → newest-wins → tombstone) has.
{
  const { fileAnnouncePayload, fileRemovePayload, foldFileRecords } = await import('../src/engine/content/file-index.js');
  const { fetchFileRecords } = await import('../src/network/account-resolver.js');
  const bases = RELAYS.map((r) => r.http);
  // Signed with the ENGINE key against the engine id, exactly as a real client
  // does. The probe previously used the app's JWK signer, which is what let the
  // whole /files path pass here while failing for every actual upload: the probe
  // was the only participant whose pub matched its signer.
  const verify = (payload: string, pk: string, sig: string) => {
    try { return engineVerifySig(sig, payload, pk); } catch { return false; }
  };
  const filesTopic = 'neuronchain/v1/testnet/files';
  pubsub.subscribe(filesTopic);

  // File records are signed with the APP's WebCrypto key, not the engine's.
  const fileKeys = generateKeyPair();
  const cid = 'f' + hashHex(utf8ToBytes(`smoke-file-${username}`)).slice(1);
  const meta = { cid, sizeBytes: 4096, mimeType: 'image/png', timestamp: Date.now(), uploaderPub: fileKeys.pub };
  const announce = { ...meta, signature: sign(fileAnnouncePayload(meta), fileKeys.priv) };

  // An INFLATED record: the signature is honest, the size is not. A verifier
  // that trusted the signed envelope's own string, instead of rebuilding the
  // payload from the record's fields, would accept this.
  // Each derived CID must DIFFER from the real one — the real CID is random per
  // run, and when it already ended in the substituted digits the "bad" record
  // was the good one and the check failed 1 run in 16 (2026-10-17).
  const otherTail = (c: string, tail: string, alt: string) => c.slice(0, -tail.length) + (c.endsWith(tail) ? alt : tail);
  const inflated = { ...announce, cid: otherTail(cid, '0', '1'), sizeBytes: 1_073_741_824 };
  // And one whose signature belongs to a different CID entirely.
  const forgedFile = { ...meta, cid: otherTail(cid, 'ab', 'cd'), signature: announce.signature };

  const pubFile = (r: unknown) => pubsub.publish(filesTopic, new TextEncoder().encode(JSON.stringify(r)));
  await pubFile(announce); await pubFile(inflated); await pubFile(forgedFile);
  console.log('published a signed file record (+ an inflated and a forged one)');
  await sleep(4000);

  for (const r of RELAYS) {
    const res = await fetch(`${r.http}/files?network=testnet&cid=${encodeURIComponent(cid)}`);
    const body = await res.json() as { records?: unknown[]; total?: number };
    check(res.ok && Array.isArray(body.records) && body.records.length === 1,
      `${r.name} serves the signed file record via /files?cid=`);
    check(typeof body.total === 'number',
      `${r.name} reports its own archive total (never a network figure)`);
  }

  // The two bad records must die at the RELAY, not merely at the client. Both
  // checks below would pass either way if we only tested the fold, so ask the
  // archive for them directly — this is the only automated coverage the relay's
  // own verifier has.
  for (const r of RELAYS) {
    for (const [label, badCid] of [['inflated size', inflated.cid], ['wrong-CID signature', forgedFile.cid]] as const) {
      const res = await fetch(`${r.http}/files?network=testnet&cid=${encodeURIComponent(badCid)}`);
      const body = await res.json() as { records?: unknown[] };
      check((body.records ?? []).length === 0,
        `${r.name} refuses to ARCHIVE a record with a ${label}`);
    }
  }

  const { records } = await fetchFileRecords(bases, 'testnet', { limit: 50 });
  const folded = await foldFileRecords(records, verify);
  check(folded.has(cid), 'the honest file record survives client-side verification');
  check(!folded.has(inflated.cid),
    'an INFLATED size is rejected — the payload is rebuilt from the record, not trusted');
  check(!folded.has(forgedFile.cid), 'a record carrying another CID\'s signature is rejected');

  // Holder lists (D32 (a)): served on request, taken only from the file's owner, and only if its open is archived.
  {
    const { holderListPayload, partsHash } = await import('../src/engine/content/holder-list.js');
    const l = { cid, owner: fileKeys.pub, timestamp: Date.now(), holders: ['02' + '1'.repeat(64)], standIns: ['02' + '2'.repeat(64)], parts: partsHash([]) };
    const post = (r: { http: string }, signer: { priv: string }, list: Parameters<typeof holderListPayload>[0] = l) => fetch(`${r.http}/holders`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': 'testnet' },
      body: JSON.stringify({ ...list, signature: sign(holderListPayload(list, 'testnet'), signer.priv) }),
    });
    for (const r of RELAYS) {
      const forged = await post(r, generateKeyPair());
      check(forged.status === 403, `${r.name} refuses a holder list its owner did not sign (403, got ${forged.status})`);
      const bare = await post(r, fileKeys);
      const code = (await bare.json() as { code?: string }).code;
      check(bare.status === 404 && code === 'no-attested-open', `${r.name} refuses a holder list from an account with no attested open (got ${bare.status} ${code})`);
      const hidden = await post(r, fileKeys, { ...l, private: true });
      check(hidden.status === 400, `${r.name} refuses the list of a private file (400, got ${hidden.status})`);
      const body = await (await fetch(`${r.http}/files?network=testnet&cid=${encodeURIComponent(cid)}&holders=1`)).json() as { lists?: unknown[] };
      check(Array.isArray(body.lists) && body.lists.length === 0, `${r.name} answers holders=1 with a list array, empty here`);
    }
  }

  // A withdrawal must be served as a TOMBSTONE, not as an absence: a node that
  // already holds the file has to be able to LEARN it was withdrawn.
  const tombTs = Date.now() + 1;
  const tomb = { cid, sizeBytes: 0, timestamp: tombTs, uploaderPub: fileKeys.pub, removed: true,
    signature: sign(fileRemovePayload(cid, fileKeys.pub, tombTs), fileKeys.priv) };
  await pubFile(tomb);
  await sleep(4000);
  const after = await fetchFileRecords(bases, 'testnet', { cid, limit: 50 });
  check(after.records.some((r) => r.cid === cid && r.removed === true),
    'a withdrawal is served as a tombstone, not as an absent row');
  check(!(await foldFileRecords(after.records, verify)).has(cid),
    'and the fold drops the withdrawn file rather than listing it');

  const unknownCid = await fetchFileRecords(bases, 'testnet', { cid: 'ab'.repeat(32) });
  check(unknownCid.records.length === 0, 'an unknown cid yields no file records');
}

await node.stop();
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
