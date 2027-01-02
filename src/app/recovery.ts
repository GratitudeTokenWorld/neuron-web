/** An account back on a device that does not have it: by face and PIN, or by its backup key. No DOM. */
import { buildAccount } from '../core/account';
import type { KeyPair } from '../core/crypto';
import type { FaceMap } from '../core/face-verify';
import { type EncryptedKeyBlob, openBlobPin, parseKeyBlob, recoverKeysWithFace, verifyKeyBlobHash } from '../core/face-store';
import { cacheRecoveryShare, checkPinLockout, getCachedRecoveryShare, type PinFactor, recordPinFailure, recordPinSuccess } from '../core/pin-crypto';
import { bytesToHex } from '../engine/core/hash';
import { REQUIRED_ATTESTERS } from '../ledger/engine-ledger';
import { engineAccountId, engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { requestRecoveryTickets } from '../network/judge-client';
import { combineReleasedShares } from '../network/recovery-share';
import { attesterHttpBases } from './attesters';
import { decodeBackupKey } from './backup-key';
import { NeuronError } from './errors';
import { cancelled, FaceCheckError, type Person } from './person';
import type { Session } from './session';
import { notStarted } from './signup';

/** The account's public key. */
export async function recover(s: Session, person: Person, name: string): Promise<string> {
  const username = name.trim().toLowerCase();
  if (!username) throw new NeuronError('INVALID_INPUT', 'Enter your username');
  person.progress('connecting');
  const blob = await sealedKeysOf(s, username);
  const pin = await askPin(person, blob);

  const camera = await person.camera();
  let faceMap: FaceMap, share: Uint8Array, released = false;
  try {
    // Without a share on this device the relays release it, each custodian on ITS OWN judgement of this live session,
    // matching the face IT computed against the account's bound human (D14). The blob is public, so this gate is what
    // stands between a leaked PIN and the account. With the share here no relay is asked: the check is this device's own.
    const cached = await getCachedRecoveryShare(blob.pub);
    s.log(cached ? 'Recovery: share already cached on this device → no relay release' : 'Recovery: no cached share on this device → judged release by the relays', 'info');
    if (cached) {
      const r = await camera.local();
      if ('failure' in r) throw new FaceCheckError(r.failure);
      ({ faceMap } = r); share = cached;
    } else {
      person.progress('connecting');
      const { ledger } = s.node;
      const tickets = await camera.unlessClosed(requestRecoveryTickets(attesterHttpBases(s.node), ledger.network, blob.pub, ledger.identityPolicy.trustedAttesters, REQUIRED_ATTESTERS));
      if ('error' in tickets) throw notStarted(s, tickets.error);
      const r = await camera.recovery(tickets);
      camera.close();
      if ('failure' in r) {
        s.log(`Recovery: judged session refused — ${JSON.stringify(r.failure)}${r.refusal ? ` (${r.refusal})` : ''}`, 'error');
        throw new FaceCheckError(r.failure, r.refusal, r.retryAfterS);
      }
      person.progress('checking');
      const whole = await combineReleasedShares(r.shares, tickets, tickets.eph!);
      if (!whole.ok) {
        s.log(`Recovery: share release incomplete — ${whole.reason}`, 'error');
        throw new NeuronError('NOT_ENOUGH_RELAYS', 'Your account could not be opened. Try again in a few minutes.');
      }
      ({ faceMap } = r); share = whole.secret; released = true;
    }
  } finally { camera.close(); }

  person.progress('recovering');
  const got = await recoverKeysWithFace(blob, faceMap.canonical, pin, share, released);
  if (!got || engineAccountId(got.keys.priv) !== blob.pub) {
    throw released ? new NeuronError('INTERNAL', 'Your face and PIN are right, but the account did not open. Please report this.')
      : new NeuronError('FACE_CHECK_FAILED', 'Your face did not match on this device.');
  }
  if (!got.deviceMatched) s.log('Recovery: the relays matched your face; this device\'s own comparison did not', 'info');
  const { keys } = got, { pub } = blob, { priv } = engineKeysFromAppPrivate(keys.priv);

  await cacheRecoveryShare(pub, bytesToHex(share));
  s.shares.repair(pub, share, priv);   // the strongest moment for it: the secret is in hand and the relays have just answered
  await recordPinSuccess(pub);
  s.pins.keep(pub, pin);
  await bringBack(s, username, keys, blob);
  s.publishRecord(s.wallet.get(pub));   // what this device knew of the account may be older than what it has just opened
  await s.node.net.saveKeyBlob(pub, blob as unknown as Record<string, unknown>, priv);   // to every relay that lacks it
  s.log(`Account recovered via face + PIN: ${username}`, 'success');
  return pub;
}

/**
 * The backup key also has to be this username's: the account's record or its sealed keys must bind the two. Fails when
 * neither can be read, so that a key is never put under a name it does not own.
 */
export async function importBackupKey(s: Session, name: string, code: string): Promise<string> {
  const username = name.trim().toLowerCase(), text = code.trim();
  if (!username || !text) throw new NeuronError('INVALID_INPUT', 'Enter username and backup code');
  const keys = text.startsWith('{') ? keysFromJson(text) : await decodeBackupKey(text) as KeyPair | null;
  if (!keys?.pub || !keys.priv || !keys.epub || !keys.epriv) throw new NeuronError('INVALID_INPUT', 'Invalid backup code');
  const pub = engineAccountId(keys.priv), { ledger, net } = s.node;
  const known = ledger.getAccountByUsername(username), blob = await net.findKeyBlobByUsername(username, pub);
  if (!known && !blob) throw new NeuronError('NOT_FOUND', 'No account found for that username. Check the username and that your node is running/synced.');
  if (known && known.pub !== pub) throw new NeuronError('NOT_PERMITTED', 'This key does not match this username');
  await bringBack(s, username, keys, blob ?? known!, known?.faceMapHash);
  s.log(`Account recovered via backup code: ${username}`, 'success');
  return pub;
}

const keysFromJson = (text: string): KeyPair | null => { try { return JSON.parse(text) as KeyPair; } catch { return null; } };

async function bringBack(s: Session, username: string, keys: KeyPair, from: object, faceMapHash?: string): Promise<void> {
  const f = from as Partial<Record<'faceMapHash' | 'pinSalt' | 'pinVerifier' | 'linkedAnchor', string>> & { createdAt?: number };
  const account = {
    ...buildAccount(username, engineAccountId(keys.priv), String(f.faceMapHash ?? faceMapHash ?? ''), {
      pinSalt: f.pinSalt, pinVerifier: f.pinVerifier, linkedAnchor: f.linkedAnchor, pqPub: keys.pqPub, pqKemPub: keys.pqKemPub,
    }),
    ...(f.createdAt ? { createdAt: Number(f.createdAt) } : {}),
  };
  s.node.ledger.registerAccount(account);
  await s.wallet.add({ ...account, keys });
}

/** The account's sealed keys. Who owns the name is /resolve's answer, not the blob's: anyone can sign one that NAMES any username. */
async function sealedKeysOf(s: Session, username: string): Promise<EncryptedKeyBlob> {
  const { node } = s, owner = await node.resolveAccount(username).catch(() => null);
  const blob = parseKeyBlob(await node.net.findKeyBlobByUsername(username, owner ?? undefined));
  if (!blob) throw new NeuronError('NOT_FOUND', 'Account not found. Check the username and that your node is running.');
  // Against the account's own record, so that no relay can hand out other sealed keys.
  let record = await node.net.loadAccount(blob.pub);
  if (!record) { await node.resolveAccount(blob.pub).catch(() => null); record = await node.net.loadAccount(blob.pub); }
  if (record?.linkedAnchor && !await verifyKeyBlobHash(blob, String(record.linkedAnchor))) {
    throw new NeuronError('NOT_PERMITTED', 'Key blob integrity check failed. The relay may have served a tampered blob.');
  }
  return blob;
}

/** Before the camera: a wrong PIN used to cost the whole face check and read as "face or PIN". */
async function askPin(person: Person, blob: EncryptedKeyBlob): Promise<PinFactor> {
  let open: PinFactor | null = null;
  const pin = await person.pin(async p => {
    const lock = await checkPinLockout(blob.pub);
    if (lock.locked) return { lockedMs: lock.remainingMs };
    open = await openBlobPin(blob, p);
    if (open) return 'ok';
    await recordPinFailure(blob.pub);
    return 'wrong';
  });
  if (pin === null || !open) throw cancelled('PIN entry cancelled.');
  return open;
}
