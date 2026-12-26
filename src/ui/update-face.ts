/**
 * Update face (re-enrollment rebinds the account biometric).
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { AccountWithKeys } from '../core/account';
import { EncryptedKeyBlob, deriveCombinedKey, deriveTripleKey } from '../core/face-store';
import { deriveFaceKey, deriveFaceRawBits, encryptWithFaceKey, type FaceMap, loadModels, quantizeDescriptor, startCamera, stopCamera } from '../core/face-verify';
import { writeCanonical } from '../core/face/matching';
import { encryptWithPinKey, getCachedRecoveryShare } from '../core/pin-crypto';
import { syncAccountRecord } from './account-record';
import { refreshAccount } from './account-tab';
import { CameraClosed, openCamera, untilClosed } from './camera-run';
import { CHECK_NOT_STARTED, faceCaptureErrorHtml, hideCameraModal, judgedRebindCapture, setCameraStatus, showCameraModal, spin } from './capture';
import { attesterHttpBases } from './attestation';
import { modelsReady } from './post-judge';
import { REQUIRED_ATTESTERS } from '../ledger/engine-ledger';
import { requestTickets } from '../network/judge-client';
import { CAMERA_STATUS } from '../core/camera-status-text';
import { $, escHtml, toast } from './dom';
import { addLog } from './log';
import { getCachedPinKey, getCachedPinRawBits, requirePin } from './pin';
import { appState, node } from './state';
import { engineSigner, saveWallet } from './wallet';

export function wireUpdateFace(): void {
  $('#btnUpdateFace').addEventListener('click', async () => {
    const pub = $<HTMLSelectElement>('#updateSecurityAccount').value;
    const acc = appState.localAccounts.find(a => a.pub === pub) as (AccountWithKeys & { pinSalt?: string; pinVerifier?: string; linkedAnchor?: string; pqPub?: string; pqKemPub?: string; encryptedFaceDescriptor?: string }) | undefined;
    if (!acc) { toast('Account not found', 'error'); return; }
    const statusEl = $('#updateSecurityStatus');

    // Verify current face+PIN first
    if (!await requirePin(acc)) { statusEl.innerHTML = '<span style="color:var(--danger)">Authentication cancelled or failed.</span>'; return; }

    const pinKey = getCachedPinKey(pub);

    // Fetch the blob NOW before starting camera so we can detect a missing PIN key
    // early instead of wasting the user's time on a full face scan.
    statusEl.innerHTML = '<span class="spinner"></span> Preparing…';
    const blobRawPre = await node.net.findKeyBlobByUsername(acc.username, acc.pub);
    if (!blobRawPre) { toast('Could not fetch key blob', 'error'); statusEl.innerHTML = ''; return; }
    const blobPre: EncryptedKeyBlob = {
      encryptedKeys: String(blobRawPre.encryptedKeys), faceMapHash: String(blobRawPre.faceMapHash),
      username: String(blobRawPre.username), pub: String(blobRawPre.pub), createdAt: Number(blobRawPre.createdAt),
      linkedAnchor: blobRawPre.linkedAnchor ? String(blobRawPre.linkedAnchor) : undefined,
      pinSalt: blobRawPre.pinSalt ? String(blobRawPre.pinSalt) : undefined,
      pinVersion: typeof blobRawPre.pinVersion === 'number' ? blobRawPre.pinVersion : 0,
      pinAttemptState: blobRawPre.pinAttemptState ? String(blobRawPre.pinAttemptState) : undefined,
      pinVerifier: blobRawPre.pinVerifier ? String(blobRawPre.pinVerifier) : undefined,
      encryptedCanonical: blobRawPre.encryptedCanonical ? String(blobRawPre.encryptedCanonical) : undefined,
    };

    // If the blob requires a PIN but we don't have the key cached, requirePin returned via
    // an early path (no pinSalt/pinVerifier on the in-memory account at the time it ran).
    // Abort here so the user isn't stuck re-doing the face scan only to hit "Session expired".
    if ((blobPre.pinVersion === 1 || blobPre.pinVersion === 2) && !pinKey) {
      toast('Session expired - please close and re-open Security Settings to authenticate again', 'error');
      statusEl.innerHTML = '';
      return;
    }

    statusEl.innerHTML = '<span class="spinner"></span> Starting camera…';
    const video = $<HTMLVideoElement>('#faceVideo');
    const closed = showCameraModal();

    let faceMap: FaceMap | null = null;
    try {
      setCameraStatus(spin(CAMERA_STATUS.preparing));
      await untilClosed(closed, modelsReady(loadModels));
      setCameraStatus(spin(CAMERA_STATUS.startingCamera));
      appState.cameraStream = await openCamera(closed, () => startCamera(video), stopCamera);
      // Judged on the relays, which also add the new face to the one they hold: updating only this
      // device's copy left relay recovery matching the old face (S41 (e)).
      setCameraStatus(spin(CAMERA_STATUS.connecting));
      const tickets = await untilClosed(closed, requestTickets(attesterHttpBases(), node.ledger.network, engineSigner(acc),
        node.ledger.identityPolicy.trustedAttesters, REQUIRED_ATTESTERS, fetch, 'rebind'));
      if ('error' in tickets) {
        hideCameraModal();
        addLog(`FaceID: ${tickets.error}`, 'error');
        statusEl.innerHTML = `<span style="color:var(--danger)">${CHECK_NOT_STARTED} Nothing was changed.</span>`;
        return;
      }
      setCameraStatus('');
      const captured = await judgedRebindCapture(video, tickets, closed);
      if ('failure' in captured) {
        hideCameraModal();
        statusEl.innerHTML = faceCaptureErrorHtml(captured.failure);
        if (captured.refusal === 'face') toast('Face does not match this account', 'error');
        return;
      }
      faceMap = captured.faceMap;
    } catch (err) {
      hideCameraModal();
      statusEl.innerHTML = err instanceof CameraClosed ? '<span style="color:var(--text-muted)">Cancelled.</span>'
        : '<span style="color:var(--danger)">Camera error. Try again.</span>';
      return;
    }
    hideCameraModal();

    if (!faceMap || !faceMap.canonical) {
      statusEl.innerHTML = '<span style="color:var(--danger)">Face enrollment failed. Try again.</span>';
      return;
    }

    try {
      const newQuantized = quantizeDescriptor(faceMap.canonical);
      const newFaceKey = await deriveFaceKey(newQuantized, pub);  // for pinAttemptState

      // Reuse blob fetched before camera (already validated above)
      const blob: EncryptedKeyBlob = blobPre;

      // Use the in-memory keys directly - identity was already proved by requirePin + liveness.
      const keysJson: string = JSON.stringify(acc.keys);

      // v3 stays v3; v2 is UPGRADED to v3 when the share is cached (a rebind
      // re-seals everything anyway), else stays v2 rather than failing.
      let newEncryptedKeys: string;
      let newPinVersion: number;
      let newEncryptedCanonical: string | undefined;
      if (pinKey) {
        const pinRawBits = getCachedPinRawBits(pub);
        if (!pinRawBits) {
          hideCameraModal();
          toast('Session expired - please close and re-open Security Settings to authenticate again', 'error');
          statusEl.innerHTML = '';
          return;
        }
        const share = await getCachedRecoveryShare(pub);
        if (blob.pinVersion === 3 && !share) {
          // Never silently downgrade a custody-split blob to PIN-strength.
          hideCameraModal();
          toast('Recovery share not cached on this device - run Recover Account once, then retry', 'error');
          statusEl.innerHTML = '<span style="color:var(--danger)">This device does not hold the recovery share. Run <strong>Recover Account</strong> (face + PIN) once on this device, then update the face.</span>';
          return;
        }
        const newFaceBytes = await deriveFaceRawBits(newQuantized, pub);
        if (share) {
          newEncryptedKeys = await encryptWithPinKey(keysJson, await deriveTripleKey(newFaceBytes, pinRawBits, share));
          newEncryptedCanonical = await encryptWithPinKey(
            writeCanonical(faceMap.canonical), await deriveCombinedKey(pinRawBits, share),
          );
          newPinVersion = 3;
        } else {
          const newSharedKey = await deriveCombinedKey(newFaceBytes, pinRawBits);
          newEncryptedKeys = await encryptWithPinKey(keysJson, newSharedKey);
          newEncryptedCanonical = await encryptWithPinKey(writeCanonical(faceMap.canonical), pinKey);
          newPinVersion = 2;
        }
      } else {
        newEncryptedKeys = await encryptWithFaceKey(keysJson, newFaceKey);
        newPinVersion = 0;
      }

      const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(newQuantized)));
      const newFaceMapHash = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');

      const anchorInput = `${newEncryptedKeys}:${newFaceMapHash}:${acc.pub}`;
      const anchorBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(anchorInput));
      const newLinkedAnchor = Array.from(new Uint8Array(anchorBuf)).map(b => b.toString(16).padStart(2, '0')).join('');

      // Build and save updated blob.
      // Use acc.pinSalt (authoritative in-memory value) - the blob fetched from IDB may have a
      // stale pinSalt from before a previous PIN change that didn't publish an updated blob.
      const newPinVerifier = pinKey ? await encryptWithPinKey('PINOK', pinKey) : blob.pinVerifier;
      const newBlob: EncryptedKeyBlob = {
        ...blob,
        pinSalt: acc.pinSalt ?? blob.pinSalt,
        pinVersion: newPinVersion,
        updatedAt: Date.now(),
        encryptedKeys: newEncryptedKeys,
        faceMapHash: newFaceMapHash,
        linkedAnchor: newLinkedAnchor,
        encryptedCanonical: newEncryptedCanonical ?? blob.encryptedCanonical,
        pinVerifier: newPinVerifier,
        pinAttemptState: await encryptWithFaceKey(JSON.stringify({ failedAttempts: 0, lockedUntil: 0 }), newFaceKey),
      };
      await node.net.saveKeyBlob(acc.pub, newBlob as unknown as Record<string, unknown>, engineSigner(acc).priv);

      // Sync the record (linkedAnchor + faceMapHash, re-signed). v3: no biometric
      // in the public record — the canonical lives only in the blob.
      await syncAccountRecord(acc, {
        linkedAnchor: newLinkedAnchor, faceMapHash: newFaceMapHash,
        ...(newPinVersion === 3 ? {} : { encryptedFaceDescriptor: newEncryptedCanonical }),
      });

      Object.assign(acc, {
        faceMapHash: newFaceMapHash, linkedAnchor: newLinkedAnchor,
        ...(newPinVersion === 3 ? { encryptedFaceDescriptor: undefined } : { encryptedFaceDescriptor: newEncryptedCanonical }),
      });
      saveWallet();
      statusEl.innerHTML = '<span style="color:var(--success)">Face updated successfully.</span>';
      toast('Face updated', 'success');
      addLog(`Face updated for ${acc.username}`, 'success');
      refreshAccount();
    } catch (e) {
      toast('Face update failed', 'error');
      statusEl.innerHTML = `<span style="color:var(--danger)">Error: ${escHtml(String(e))}</span>`;
    }
  });
}
