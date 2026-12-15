/**
 * Account recovery by face (+ PIN + relay-released share for v3).
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { AccountWithKeys, buildAccount } from '../core/account';
import { signData } from '../core/crypto';
import { EncryptedKeyBlob, createEncryptedKeyBlob, generateRecoveryShare, recoverKeysWithFace, updateAttemptStateInBlob, verifyKeyBlobHash } from '../core/face-store';
import { type FaceMap, loadModels, startCamera } from '../core/face-verify';
import { LockoutNotice, cacheRecoveryShare, derivePinRawBits, getBackoffMs, getCachedRecoveryShare, lockoutPayload, recordPinFailure, recordPinSuccess } from '../core/pin-crypto';
import type { TrajectoryProof } from '../core/recovery-challenge';
import { writeReloadLog } from '../core/reload-monitor';
import { REQUIRED_ATTESTERS } from '../ledger/engine-ledger';
import { engineAccountId, engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { type RelayRecoveryChallenge, fetchRecoveryChallenges, releaseRecoveryShare, storeRecoveryShare } from '../network/recovery-share';
import { refreshAccount } from './account-tab';
import { attesterHttpBases } from './attestation';
import { challengeAndCapture, faceCaptureErrorHtml, hideCameraModal, recoveryProofCapture, setCameraStatus, showCameraModal } from './capture';
import { refreshContracts } from './contracts';
import { $, escHtml, toast } from './dom';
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
      setCameraStatus('<span class="spinner"></span> Loading models...');
      await loadModels();

      // Fetch encrypted key blob from libp2p network / IndexedDB
      setCameraStatus('<span class="spinner"></span> Fetching encrypted keys from chain...');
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
        const enteredPin = await promptPin('Enter your account PIN', 'Required to recover your keys');
        if (!enteredPin) {
          statusEl.innerHTML = '<span style="color:var(--danger)">PIN entry cancelled.</span>';
          finishRecovery(); $('#btnRecoverFace').removeAttribute('disabled');
          return;
        }
        pin = enteredPin;
        showCameraModal();
      }

      setCameraStatus('<span class="spinner"></span> Starting camera...');
      appState.cameraStream = await startCamera(video);

      // Recovery gets the SAME anti-spoofing as enrollment: the blob is public
      // (/keyblob), so without it a leaked PIN plus a photo would suffice. The
      // live scan is only a GATE (never key input for pinVersion ≥ 1), and a
      // 3-sample mean spends less match budget than one frame. v3: the share is
      // cached on a proven device, else two relays release it after each verifies
      // ITS OWN drawn sequence (fetched BEFORE the camera runs) in one session.
      let recoveryShare: Uint8Array | undefined;
      let challenges: RelayRecoveryChallenge[] = [];
      const needsRelease = blob.pinVersion === 3 && !(recoveryShare = (await getCachedRecoveryShare(blob.pub)) ?? undefined);
      // Say which path is taken and WHY — "why did I get the short sequence?" is
      // otherwise invisible, and the answer (cached share vs legacy blob) decides
      // whether the relay gate was exercised at all.
      addLog(
        needsRelease
          ? `Recovery: v3 blob, no cached share on this device → relay release required`
          : `Recovery: ${blob.pinVersion === 3 ? 'share already cached on this device' : `legacy blob (pinVersion=${blob.pinVersion})`} → no relay release`,
        'info',
      );
      if (needsRelease) {
        setCameraStatus('<span class="spinner"></span> Asking relays for recovery challenges...');
        challenges = await fetchRecoveryChallenges(attesterHttpBases(), node.ledger.network);
        if (!challenges.length) {
          hideCameraModal();
          addLog('Recovery: no relay issued a recovery challenge', 'error');
          toast('No relay is reachable for recovery', 'error');
          statusEl.innerHTML = '<span style="color:var(--danger)">No relay issued a recovery challenge — the network is unreachable, or these relays predate the recovery-share release endpoint. Check connectivity and retry.</span>';
          finishRecovery(); $('#btnRecoverFace').removeAttribute('disabled'); return;
        }
        addLog(`Recovery: ${challenges.length} relay challenge(s): ${challenges.map(c => c.sequence.join('→')).join(' | ')}`, 'info');
      }

      // The two capture helpers return different success shapes, so the proofs
      // are pulled out where each call site knows its own type — narrowing a
      // union of the two afterwards degrades `proofs` to `{}`.
      let captureProofs: Map<string, TrajectoryProof> | null = null;
      let faceMap: FaceMap;
      if (needsRelease) {
        const r = await recoveryProofCapture(video, challenges);
        hideCameraModal();
        if ('failure' in r) {
          toast(r.failure.kind === 'presence' ? 'Out of frame / Too dark!'
            : r.failure.kind === 'quality' ? 'Not enough light — face not captured cleanly' : 'Face check failed', 'error');
          statusEl.innerHTML = faceCaptureErrorHtml(r.failure);
          finishRecovery(); $('#btnRecoverFace').removeAttribute('disabled'); return;
        }
        captureProofs = r.proofs;
        faceMap = r.faceMap;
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

      if (needsRelease && captureProofs) {
        statusEl.innerHTML = '<span style="color:var(--accent)"><span class="spinner"></span> Requesting recovery share from relays...</span>';
        const released = await releaseRecoveryShare(
          challenges, captureProofs, blob.pub, node.ledger.network,
        );
        if (!released.ok) {
          const lockMsg = released.retryAfterS
            ? ` The relay has locked further attempts for ${released.retryAfterS}s (server-side backoff — clearing browser data does not reset it).`
            : '';
          addLog(`Recovery: share release refused — ${released.reason}`, 'error');
          toast('Relays refused to release the recovery share', 'error');
          statusEl.innerHTML = `<span style="color:var(--danger)">No relay released the recovery share: ${escHtml(released.reason)}.${lockMsg}</span>`;
          finishRecovery(); $('#btnRecoverFace').removeAttribute('disabled'); return;
        }
        recoveryShare = released.secret;
      }

      statusEl.innerHTML = '<span style="color:var(--accent)"><span class="spinner"></span> Decrypting keys with face + PIN...</span>';

      const recoveryResult = await recoverKeysWithFace(blob, faceMap.canonical, pin, recoveryShare);

      if (!recoveryResult) {
        const msg = (blob.pinVersion && blob.pinVersion >= 1)
          ? 'Face or PIN did not match. Decryption failed.'
          : 'Face did not match. Decryption failed. Try again with better lighting.';
        if (blob.pinVersion && blob.pinVersion >= 1 && pin) {
          const state = await recordPinFailure(blob.pub);
          const backoffMs = getBackoffMs(state.failedAttempts);
          if (backoffMs > 0 && node.net.running) {
            const notice: LockoutNotice = { accountPub: blob.pub, failedAttempts: state.failedAttempts, lockedUntil: state.lockedUntil, timestamp: Date.now() };
            const keys = node.localKeys.get(blob.pub);
            if (keys) notice.signature = await signData(lockoutPayload(notice), keys);
            node.net.publishLockout(notice);
          }
        }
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
        repairShareRedundancy(blob.pub, recoveryShare, engineKeysFromAppPrivate(keys.priv).priv, faceMap.canonical);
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
