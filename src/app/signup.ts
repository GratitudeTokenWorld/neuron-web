/** A new account: the face check judged by the relays, a PIN, the recovery share on the relays, then the first block. No DOM. */
import { buildAccount, validateUsername } from '../core/account';
import type { KeyPair } from '../core/crypto';
import type { FaceMap } from '../core/face-verify';
import { generateRecoveryShare, sealKeyBlob } from '../core/face-store';
import { measuredFace } from '../core/face/matching';
import { cacheRecoveryShare, pinFactor } from '../core/pin-crypto';
import { bytesToHex } from '../engine/core/hash';
import { REQUIRED_ATTESTERS } from '../ledger/engine-ledger';
import { engineAccountId, engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { requestTickets } from '../network/judge-client';
import { storeRecoveryShare } from '../network/recovery-share';
import { attesterHttpBases } from './attesters';
import { encodeBackupKey } from './backup-key';
import { NeuronError } from './errors';
import { cancelled, FaceCheckError, type Person } from './person';
import type { Session } from './session';
import { type AttestedStage, beginAttempt, endAttempt, reusableAttestation, type SignupAttempt } from './signup-attempt';

export interface NewAccount {
  pub: string;
  username: string;
  /** Its two private keys as one text: a second way back in, for its owner alone. */
  backupKey: string;
  faceMapHash: string;
}

export async function signUp(s: Session, person: Person, name: string): Promise<NewAccount> {
  const username = name.trim().toLowerCase(), v = validateUsername(username);
  if (!v.valid) throw new NeuronError('INVALID_INPUT', v.error!);
  const { node, wallet, log } = s, { ledger } = node, network = ledger.network;
  if (!node.net.running) throw new NeuronError('NOT_STARTED', 'The node is not started');
  if (ledger.getAccountByUsername(username) || wallet.accounts.some(a => a.username === username)) throw new NeuronError('NAME_TAKEN', 'Username taken');

  // Keys first: every ticket, the judged attestation and the receipt bind the account id (D0, D14). A retry reuses the
  // attempt's key — relays bound a face slot to it — and its attestations while their window lasts.
  const attempt = await beginAttempt<FaceMap>(network, isOpenedHere(s), s.store);
  const { keys } = attempt, engineKeys = engineKeysFromAppPrivate(keys.priv), pub = engineKeys.pub;
  if (attempt.resumed) log(`FaceID: retrying with this attempt's account key ${pub.slice(0, 12)}… (its face slots, no new one)`, 'info');
  let stage = reusableAttestation(attempt, username);
  if (stage) log(`FaceID: reusing ${stage.attestations.length} attestation(s) from this attempt — no new camera session`, 'success');
  else stage = attempt.attested = await faceCheck(s, person, attempt, username);
  const { faceMap, nullifier, attestations, shareBases } = stage;

  person.progress('pin');
  const pin = await person.newPin();
  if (!pin) throw cancelled('PIN setup cancelled. Account not created.');

  // The third factor is on the relays BEFORE the keys are sealed: an account whose share nobody holds cannot be recovered.
  person.progress('saving');
  const share = generateRecoveryShare();
  // A retry's new split overwrites the last one on each relay (newest ts wins, routes-identity.ts).
  const kept = await storeRecoveryShare(shareBases, { accountId: pub, network, priv: engineKeys.priv, trusted: ledger.identityPolicy.trustedAttesters }, share);
  if (kept.stored < REQUIRED_ATTESTERS) {
    log(`Recovery: share stored on ${kept.stored}/${REQUIRED_ATTESTERS} relays (${kept.mode}) — aborting creation`, 'error');
    throw new NeuronError('NOT_ENOUGH_RELAYS', 'Your account was not created, because you could not have recovered it on another device. Try again in a few minutes.');
  }
  log(`Recovery: share ${kept.mode === 'shamir' ? `2-of-${kept.stored} split` : 'stored'} across ${kept.stored} relay(s)`, 'success');

  person.progress('calculating');
  const factor = await pinFactor(pin);
  const blob = await sealKeyBlob({ keys, username, pub, face: measuredFace(faceMap.canonical), faceMapHash: faceMap.hash, pin: factor, share });
  // This device has proved itself (it IS the enrollment): with the share here, changing the PIN or face asks no relay for it.
  await cacheRecoveryShare(pub, bytesToHex(share));
  s.shares.repair(pub, share, engineKeys.priv);   // a relay that was away just now gets its part when it is back

  // Never a face in the PUBLIC record, however sealed: beside pinSalt and pinVerifier it would be behind four digits.
  person.progress('creating');
  const account = buildAccount(username, pub, faceMap.hash, {
    pinSalt: blob.pinSalt, pinVerifier: blob.pinVerifier, linkedAnchor: blob.linkedAnchor, pqPub: keys.pqPub, pqKemPub: keys.pqKemPub,
  });
  let openBlock;
  try {
    ledger.registerAccount(account);
    openBlock = await ledger.openAccount(pub, engineKeys, { nullifier, attestations });
    // Kept here BEFORE anything is published: a published first block whose key this device lost is an account nobody holds,
    // and a retry must never sign a second one for the key (equivocation).
    await wallet.add({ ...account, keys, openBlock });
  } catch (e) {
    wallet.accounts = wallet.accounts.filter(a => a.pub !== pub);
    node.localKeys.delete(pub);
    ledger.purgeAccount(pub);
    throw e;
  }
  endAttempt(network, s.store);
  s.pins.keep(pub, factor);

  // Whatever of this fails, the node sends again by itself (publishLocalData).
  await node.submitBlock(openBlock);
  s.publishRecord(wallet.get(pub));
  await node.net.saveKeyBlob(pub, blob as unknown as Record<string, unknown>, engineKeys.priv);
  log(`Account created: ${username} (+1M UNIT, face-locked)`, 'success');
  return { pub, username, backupKey: encodeBackupKey(keys), faceMapHash: faceMap.hash };
}

/** The relays' judgement of a live face, bound to this attempt's key and name. */
async function faceCheck(s: Session, person: Person, attempt: SignupAttempt<FaceMap>, username: string): Promise<AttestedStage<FaceMap>> {
  const { ledger } = s.node, trusted = ledger.identityPolicy.trustedAttesters;   // only the baked set counts (D0)
  const camera = await person.camera();
  try {
    // A ticket from every attester relay; together they pick who judges this session and who spot-checks it (D14).
    person.progress('connecting');
    const tickets = await camera.unlessClosed(requestTickets(attesterHttpBases(s.node), attempt.network, engineKeysFromAppPrivate(attempt.keys.priv), trusted, REQUIRED_ATTESTERS));
    if ('error' in tickets) throw notStarted(s, tickets.error);
    const got = await camera.judged(tickets, username);
    if ('failure' in got) throw new FaceCheckError(got.failure, got.refusal, got.retryAfterS);
    const attestations = got.attestations.filter(a => trusted.has(a.attesterPub));
    if (attestations.length < REQUIRED_ATTESTERS) {
      s.log(`FaceID: ${attestations.length}/${REQUIRED_ATTESTERS} trusted attestations obtained`, 'error');
      throw new NeuronError('NOT_ENOUGH_RELAYS', 'Your face check could not be confirmed. Try again.');
    }
    s.log(`FaceID: ${attestations.length} attestation(s) collected`, 'success');
    // The share goes to the relays that judged and checked this face: they hold its entry (relay/face-slots.ts).
    return { username, faceMap: got.faceMap, nullifier: got.nullifier, attestations, shareBases: [...new Set(tickets.baseOf.values())] };
  } finally { camera.close(); }
}

/** Too few relays answered, or one refused; the log says which. */
export function notStarted(s: Session, why: string): NeuronError {
  s.log(`FaceID: ${why}`, 'error');
  return new NeuronError('NOT_ENOUGH_RELAYS', 'The face check could not start. Check your internet connection and try again in a few minutes.');
}

/** This device already holds a first block, or a wallet entry, for the key: never reuse it. */
const isOpenedHere = (s: Session) => (keys: KeyPair): boolean => {
  const pub = engineAccountId(keys.priv);
  return s.node.ledger.getAccountHead(pub) !== null || s.wallet.find(pub) !== undefined;
};
