/** Another PIN, another face: the same keys sealed anew under it. Both need the present PIN and a device that holds the account's share. No DOM. */
import { type EncryptedKeyBlob, openStoredFace, parseKeyBlob, sealKeyBlob } from '../core/face-store';
import { measuredFace, type StoredFace } from '../core/face/matching';
import { getCachedRecoveryShare, type PinFactor, pinFactor } from '../core/pin-crypto';
import { REQUIRED_ATTESTERS } from '../ledger/engine-ledger';
import { requestTickets } from '../network/judge-client';
import { attesterHttpBases } from './attesters';
import { NeuronError } from './errors';
import { cancelled, FaceCheckError, type Person } from './person';
import type { Session } from './session';
import { notStarted } from './signup';
import { signerFor, type WalletAccount } from './wallet';

interface Sealed { acc: WalletAccount; blob: EncryptedKeyBlob; pin: PinFactor; share: Uint8Array; face: StoredFace }

/** What the present PIN and this device's share open. All of it before a person is asked for anything new. */
async function opened(s: Session, pub: string): Promise<Sealed> {
  const acc = s.wallet.get(pub);
  await s.pins.require(pub);
  const blob = parseKeyBlob(await s.node.net.findKeyBlobByUsername(acc.username, pub));
  if (!blob) throw new NeuronError('NOT_FOUND', 'Your account\'s data could not be read. Check that your node is running and try again.');
  const pin = s.pins.current(pub), share = await getCachedRecoveryShare(pub);
  const face = pin && share ? await openStoredFace(blob, pin, share) : null;
  // No share here, or the PIN or the face was changed on another device since. Never a way to have a share released.
  if (!pin || !share || !face) throw new NeuronError('NOT_PERMITTED', 'Recover this account on this device once (face and PIN), then try again.');
  return { acc, blob, pin, share, face };
}

async function reseal(s: Session, was: Sealed, now: { pin?: PinFactor; face?: StoredFace; faceMapHash?: string }): Promise<void> {
  const { acc, blob } = was, pin = now.pin ?? was.pin;
  const next = await sealKeyBlob({
    keys: acc.keys, username: acc.username, pub: acc.pub, createdAt: blob.createdAt, share: was.share,
    pin, face: now.face ?? was.face, faceMapHash: now.faceMapHash ?? blob.faceMapHash,
  });
  await s.node.net.saveKeyBlob(acc.pub, next as unknown as Record<string, unknown>, signerFor(acc).priv);
  Object.assign(acc, { pinSalt: next.pinSalt, pinVerifier: next.pinVerifier, linkedAnchor: next.linkedAnchor, faceMapHash: next.faceMapHash });
  s.publishRecord(acc);
  s.pins.keep(acc.pub, pin);
  await s.wallet.save();
}

export async function changePin(s: Session, person: Person, pub: string): Promise<void> {
  person.progress('preparing');
  const was = await opened(s, pub), pin = await person.newPin();
  if (!pin) throw cancelled();
  await reseal(s, was, { pin: await pinFactor(pin) });
  s.log(`PIN updated for ${was.acc.username}`, 'success');
}

export async function changeFace(s: Session, person: Person, pub: string): Promise<void> {
  person.progress('preparing');
  const was = await opened(s, pub), { ledger } = s.node, camera = await person.camera();
  try {
    // Judged on the relays, which also add the new face to the one they hold: changing only this device's copy left the
    // recovery there matching the old face (S41 (e)).
    person.progress('connecting');
    const tickets = await camera.unlessClosed(requestTickets(attesterHttpBases(s.node), ledger.network, signerFor(was.acc),
      ledger.identityPolicy.trustedAttesters, REQUIRED_ATTESTERS, fetch, 'rebind'));
    if ('error' in tickets) throw notStarted(s, tickets.error);
    const r = await camera.rebind(tickets);
    if ('failure' in r) throw new FaceCheckError(r.failure, r.refusal, r.retryAfterS);
    camera.close();
    await reseal(s, was, { face: measuredFace(r.faceMap.canonical), faceMapHash: r.faceMap.hash });
  } finally { camera.close(); }
  s.log(`Face updated for ${was.acc.username}`, 'success');
}
