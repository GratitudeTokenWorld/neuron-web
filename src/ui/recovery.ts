/**
 * Account recovery by face (+ PIN + relay-released share for v3).
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { AccountWithKeys, buildAccount } from '../core/account';
import { EncryptedKeyBlob, createEncryptedKeyBlob, generateRecoveryShare, isBlobPin, recoverKeysWithFace, updateAttemptStateInBlob, verifyKeyBlobHash } from '../core/face-store';
import { type FaceMap, loadModels, startCamera } from '../core/face-verify';
import { cacheRecoveryShare, checkPinLockout, derivePinRawBits, getCachedRecoveryShare, recordPinFailure, recordPinSuccess } from '../core/pin-crypto';
import { writeReloadLog } from '../core/reload-monitor';
import { REQUIRED_ATTESTERS } from '../ledger/engine-ledger';
import { engineAccountId, engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { requestRecoveryTickets } from '../network/judge-client';
import { combineReleasedShares, storeRecoveryShare } from '../network/recovery-share';
import { refreshAccount } from './account-tab';
import { attesterHttpBases } from './attestation';
import { challengeAndCapture, faceCaptureErrorHtml, hideCameraModal, judgedRecoveryCapture, setCameraStatus, showCameraModal, spin } from './capture';
import { CAMERA_STATUS } from '../core/camera-status-text';
import { modelsReady } from './post-judge';
import { refreshContracts } from './contracts';
import { $, escHtml, toast } from './dom';
import { fmtLockRemaining } from './format';
import { addLog } from './log';
import { cachePinKey, promptPin, promptSetPin } from './pin';
import { repairShareRedundancy, shareToHex } from './share-redundancy';
import { appState, node } from './state';
import { refreshTransfer } from './transfer-view';
import { saveWallet } from './wallet';

function finishRecovery(): void {
  appState.isRecovering = false;
  if (appState.pendingGenerationReset) {
    appState.pendingGenerationReset = false;
    toast('Network reset received - reloading...', 'info');
    writeReloadLog('generation:reset after face recovery');
    setTimeout(() => location.reload(), 800);
  }
}

export function wireFaceRecovery(): void {
  $('#btnRecoverFace').addEventListener('click', async () => {
    const username = $<HTMLInputElement>('#recoverUsername').value.trim().toLowerCase();
    if (!username) { toast('Enter your username', 'error'); return; }

    const statusEl = $('#recoverStatus');
    const video = $<HTMLVideoElement>('#faceVideo');

    appState.isRecovering = true;
    $('#btnRecoverFace').setAttribute('disabled', '');
    showCameraModal();

    try {
      // Loads AND warms the nets, so nothing compiles after the judged session (post-judge.ts).
      setCameraStatus(spin(CAMERA_STATUS.preparing));
      await modelsReady(loadModels);

      // Fetch encrypted key blob from libp2p network / IndexedDB
      setCameraStatus(spin(CAMERA_STATUS.fetchingKeys));
      // Who owns the name is /resolve's answer (attested registry, relay agreement),
      // not the blob's: anyone can sign a blob that NAMES any username. Unknown or
      // contested (null) ⇒ fall back to the best signature-verified blob.
      const ownerPub = await node.resolveAccount(username).catch(() => null);
      const blobData = await node.net.findKeyBlobByUsername(username, ownerPub ?? undefined);
      if (!blobData) {
        toast('No key blob found for this username on the chain', 'error');
        hideCameraModal();
        statusEl.innerHTML = '<span style="color:var(--danger)">Account not found on chain. Start node first.</span>';
        finishRecovery(); $('#btnRecoverFace').removeAttribute('disabled');
        return;
      }
      const blob: EncryptedKeyBlob = {
        encryptedKeys: String(blobData.encryptedKeys),
        faceMapHash: String(blobData.faceMapHash),
        username: String(blobData.username),
        pub: String(blobData.pub),
        createdAt: Number(blobData.createdAt),
        linkedAnchor: blobData.linkedAnchor ? String(blobData.linkedAnchor) : undefined,
        pinSalt: blobData.pinSalt ? String(blobData.pinSalt) : undefined,
        pinVersion: typeof blobData.pinVersion === 'number' ? blobData.pinVersion : 0,
        pinAttemptState: blobData.pinAttemptState ? String(blobData.pinAttemptState) : undefined,
        pinVerifier: blobData.pinVerifier ? String(blobData.pinVerifier) : undefined,
        encryptedCanonical: blobData.encryptedCanonical ? String(blobData.encryptedCanonical) : undefined,
      };

      // Verify linked anchor against on-chain account data (prevents relay from serving fake blobs).
      // G1: on a wiped device the record is no longer in IDB via gossip — resolve
      // it on demand (signature-verified) so this integrity check still runs.
      let onChainAccount = await node.net.loadAccount(blob.pub);
      if (!onChainAccount) {
        await node.resolveAccount(String(blob.pub));
        onChainAccount = await node.net.loadAccount(blob.pub);
      }
      if (onChainAccount && onChainAccount.linkedAnchor && blob.linkedAnchor) {
        const hashValid = await verifyKeyBlobHash(blob, String(onChainAccount.linkedAnchor));
        if (!hashValid) {
          toast('Key blob integrity check failed - blob may be tampered', 'error');
          hideCameraModal();
          statusEl.innerHTML = '<span style="color:var(--danger)">Key blob integrity check failed. The relay may have served a tampered blob.</span>';
          finishRecovery(); $('#btnRecoverFace').removeAttribute('disabled');
          return;
        }
      }

      // If PIN-protected, ask for PIN before camera (needed for decryption)
      let pin: string | undefined;
      if (blob.pinVersion && blob.pinVersion >= 1) {
        hideCameraModal();
        const enteredPin = await promptPin('Enter your account PIN', 'Required to recover your keys', async (p) => {
          // Here, not after the camera: a wrong PIN used to cost the whole face check and read as "face or PIN".
          const lock = await checkPinLockout(blob.pub);
          if (lock.locked) return `Too many wrong PINs. Try again in ${fmtLockRemaining(lock.remainingMs)}.`;
          if (await isBlobPin(blob, p)) return 'ok';
          await recordPinFailure(blob.pub);
          return 'Wrong PIN';
        });
        if (!enteredPin) {
          statusEl.innerHTML = '<span style="color:var(--danger)">PIN entry cancelled.</span>';
          finishRecovery(); $('#btnRecoverFace').removeAttribute('disabled');
          return;
        }
        pin = enteredPin;
        showCameraModal();
      }

      setCameraStatus(spin(CAMERA_STATUS.startingCamera));
      appState.cameraStream = await startCamera(video);

      // v3 without a cached share: the share is released by the relays, each
      // custodian on ITS OWN judgement of this live session (D14: the picked
      // judge on the whole session, the picked checker on its own draw), each
      // matching the face IT computed against the account's bound human. The
      // blob is public (/keyblob), so this gate is what stands between a leaked
      // PIN and the account. A device with the share cached (or a legacy blob)
      // involves no relay: its local check is this device's own policy.
      let recoveryShare: Uint8Array | undefined;
      const needsRelease = blob.pinVersion === 3 && !(recoveryShare = (await getCachedRecoveryShare(blob.pub)) ?? undefined);
      // Say which path is taken and WHY — "why did I get the short sequence?" is
      // otherwise invisible, and the answer (cached share vs legacy blob) decides
      // whether the relay gate was exercised at all.
      addLog(
        needsRelease
          ? `Recovery: v3 blob, no cached share on this device → judged release by the relays`
          : `Recovery: ${blob.pinVersion === 3 ? 'share already cached on this device' : `legacy blob (pinVersion=${blob.pinVersion})`} → no relay release`,
        'info',
      );
      const fail = (html: string) => {
        statusEl.innerHTML = `<span style="color:var(--danger)">${html}</span>`;
        finishRecovery(); $('#btnRecoverFace').removeAttribute('disabled');
      };
      const lockNote = (s?: number) => (s ? ` The relay has locked further attempts for ${s}s (server-side backoff — clearing browser data does not reset it).` : '');

      let faceMap: FaceMap;
      if (needsRelease) {
        setCameraStatus(spin(CAMERA_STATUS.contactingCustodians));
        const trusted = node.ledger.identityPolicy.trustedAttesters;
        const tickets = await requestRecoveryTickets(attesterHttpBases(), node.ledger.network, blob.pub, trusted, REQUIRED_ATTESTERS);
        if ('error' in tickets) {
          hideCameraModal();
          addLog(`Recovery: ${tickets.error}`, 'error');
          toast('The relays holding your share are not reachable', 'error');
          fail(`Recovery needs <strong>${REQUIRED_ATTESTERS} relays holding your share</strong> (one judges the camera session, another checks it): ${escHtml(tickets.error)}.`);
          return;
        }
        setCameraStatus('');
        const r = await judgedRecoveryCapture(video, tickets);
        hideCameraModal();
        if ('failure' in r) {
          addLog(`Recovery: judged session refused — ${JSON.stringify(r.failure)}${r.refusal ? ` (${r.refusal})` : ''}`, 'error');
          toast(r.refusal === 'face' ? 'Face does not match this account' : r.failure.kind === 'presence' ? 'Out of frame / Too dark!'
            : r.failure.kind === 'quality' ? 'Not enough light — face not captured cleanly' : 'Face check failed', 'error');
          statusEl.innerHTML = faceCaptureErrorHtml(r.failure);
          if (r.retryAfterS) statusEl.innerHTML += `<span style="color:var(--danger)">${lockNote(r.retryAfterS)}</span>`;
          finishRecovery(); $('#btnRecoverFace').removeAttribute('disabled'); return;
        }
        faceMap = r.faceMap;
        statusEl.innerHTML = '<span style="color:var(--accent)"><span class="spinner"></span> Opening the released recovery shares...</span>';
        const released = await combineReleasedShares(r.shares, tickets.eph!);
        if (!released.ok) {
          addLog(`Recovery: share release incomplete — ${released.reason}`, 'error');
          toast('The relays did not release enough of the recovery share', 'error');
          fail(`No usable recovery share: ${escHtml(released.reason)}.`);
          return;
        }
        recoveryShare = released.secret;
      } else {
        const r = await challengeAndCapture(video);
        hideCameraModal();
        if ('failure' in r) {
          toast(r.failure.kind === 'presence' ? 'Out of frame / Too dark!'
            : r.failure.kind === 'quality' ? 'Not enough light — face not captured cleanly' : 'Face check failed', 'error');
          statusEl.innerHTML = faceCaptureErrorHtml(r.failure);
          finishRecovery(); $('#btnRecoverFace').removeAttribute('disabled'); return;
        }
        faceMap = r.faceMap;
      }

      statusEl.innerHTML = '<span style="color:var(--accent)"><span class="spinner"></span> Decrypting keys with face + PIN...</span>';

      const recoveryResult = await recoverKeysWithFace(blob, faceMap.canonical, pin, recoveryShare, needsRelease);
      if (recoveryResult?.deviceMatched === false) addLog('Recovery: the relays matched your face; this device\'s own comparison did not', 'info');

      if (!recoveryResult) {
        const msg = needsRelease
          ? 'The relays matched your face and the PIN is right, but the keys did not open. Please report this.'
          : (blob.pinVersion && blob.pinVersion >= 1)
          ? 'Your face did not match on this device.'
          : 'Face did not match. Decryption failed. Try again with better lighting.';
        statusEl.innerHTML = `<span style="color:var(--danger)">${msg}</span>`;
        toast('Recovery failed', 'error');
        finishRecovery(); $('#btnRecoverFace').removeAttribute('disabled');
        return;
      }

      const { keys, faceKey } = recoveryResult;
      // On-chain identity = engine pubkey derived from the recovered (face-unlocked) keys.
      const accountId = engineAccountId(keys.priv);

      // This device just completed a full face+PIN+share recovery — it has proved
      // itself. Cache the share so PIN/face changes here work offline.
      if (recoveryShare) {
        await cacheRecoveryShare(blob.pub, shareToHex(recoveryShare));
        // A recovery is the strongest moment to repair custody: the secret is in
        // hand and the relay set was just probed for real.
        repairShareRedundancy(blob.pub, recoveryShare, engineKeysFromAppPrivate(keys.priv).priv);
      }

      // Reset attempt counter on successful recovery
      await recordPinSuccess(blob.pub);
      const updatedBlob = await updateAttemptStateInBlob(blob, faceKey, { failedAttempts: 0, lockedUntil: 0 });
      await node.net.saveKeyBlob(accountId, updatedBlob as unknown as Record<string, unknown>, engineKeysFromAppPrivate(keys.priv).priv);

      // Cache PIN key + raw bits for this session (raw bits needed for combined-key face update)
      if (pin && blob.pinSalt) {
        const saltBytes = Uint8Array.from(atob(blob.pinSalt), c => c.charCodeAt(0));
        const pinRawBits = await derivePinRawBits(pin, saltBytes);
        const pinKey = await crypto.subtle.importKey('raw', pinRawBits as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        cachePinKey(accountId, pinKey, pinRawBits);
      }

      const account = buildAccount(username, accountId, blob.faceMapHash, {
        pinSalt: blob.pinSalt,
        pinVerifier: blob.pinVerifier,
        linkedAnchor: blob.linkedAnchor,
      });
      node.ledger.registerAccount(account);
      const fullAcc: AccountWithKeys = { ...account, keys, balance: 0 };
      if (!appState.localAccounts.find((a) => a.pub === accountId)) {
        appState.localAccounts.push(fullAcc);
        node.addLocalKey(accountId, keys);
        saveWallet();
      }

      statusEl.innerHTML = `<div style="margin-top:8px;"><span style="color:var(--success);font-weight:600;">Account recovered: ${escHtml(username)}</span></div>`;
      toast(`Recovered: ${username}`, 'success');
      addLog(`Account recovered via face + PIN: ${username}`, 'success');
      refreshAccount(); refreshTransfer(); refreshContracts();

      // P6: prompt legacy face-only accounts to upgrade to PIN protection
      if (!blob.pinVersion || blob.pinVersion < 1) {
        const upgrade = confirm('This account uses legacy face-only security.\n\nAdd a PIN for stronger protection? (Recommended)');
        if (upgrade) {
          const newPin = await promptSetPin();
          if (newPin) {
            try {
              // Try the v3 upgrade (mint + store a share). If the quorum cannot take
              // it (no nid there), fall back to v2 rather than fail; the next face
              // update retries.
              let upgradeShare: Uint8Array | undefined = generateRecoveryShare();
              const up = await storeRecoveryShare(
                attesterHttpBases(), accountId, node.ledger.network, upgradeShare, engineKeysFromAppPrivate(keys.priv).priv,
              );
              if (up.stored < REQUIRED_ATTESTERS) {
                addLog(`Recovery: v3 upgrade unavailable (share stored ${up.stored}/${REQUIRED_ATTESTERS}) — using face+PIN (v2)`, 'info');
                upgradeShare = undefined;
              }
              const newBlob = await createEncryptedKeyBlob(keys, username, faceMap.canonical, blob.faceMapHash, newPin, accountId, upgradeShare);
              if (upgradeShare) await cacheRecoveryShare(accountId, shareToHex(upgradeShare));
              await node.net.saveKeyBlob(accountId, newBlob as unknown as Record<string, unknown>, engineKeysFromAppPrivate(keys.priv).priv);
              const saltBytes = Uint8Array.from(atob(newBlob.pinSalt!), c => c.charCodeAt(0));
              const newRawBits = await derivePinRawBits(newPin, saltBytes);
              const newPinKey = await crypto.subtle.importKey('raw', newRawBits as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
              cachePinKey(accountId, newPinKey, newRawBits);
              toast(upgradeShare ? 'PIN added - account upgraded to face + PIN + network share' : 'PIN added - account upgraded to face + PIN security', 'success');
            } catch {
              toast('PIN setup failed - account still accessible via face', 'error');
            }
          }
        }
      }
    } catch (err) {
      toast(`Recovery error: ${err}`, 'error');
      hideCameraModal();
    }
    finishRecovery();
    $('#btnRecoverFace').removeAttribute('disabled');
  });
}
