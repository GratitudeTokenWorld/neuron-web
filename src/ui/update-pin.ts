/**
 * Update PIN.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { AccountWithKeys } from '../core/account';
import { EncryptedKeyBlob, deriveCombinedKey, deriveTripleKey } from '../core/face-store';
import { readCanonical } from '../core/face/matching';
import { deriveFaceRawBits, quantizeDescriptor } from '../core/face-verify';
import { decryptWithPinKey, derivePinRawBits, encryptWithPinKey, generatePinSalt, getCachedRecoveryShare } from '../core/pin-crypto';
import { syncAccountRecord } from './account-record';
import { refreshAccount } from './account-tab';
import { $, escHtml, toast } from './dom';
import { addLog } from './log';
import { cachePinKey, getCachedPinKey, getCachedPinRawBits, promptSetPin, requirePin } from './pin';
import { appState, node } from './state';
import { engineSigner, saveWallet } from './wallet';

export function wireUpdatePin(): void {
  $('#btnUpdatePin').addEventListener('click', async () => {
    const pub = $<HTMLSelectElement>('#updateSecurityAccount').value;
    const acc = appState.localAccounts.find(a => a.pub === pub) as (AccountWithKeys & { pinSalt?: string; pinVerifier?: string; linkedAnchor?: string; pqPub?: string; pqKemPub?: string }) | undefined;
    if (!acc || !acc.pinSalt || !acc.pinVerifier) { toast('Account not found or no PIN set', 'error'); return; }
    const statusEl = $('#updateSecurityStatus');

    if (!await requirePin(acc)) { statusEl.innerHTML = '<span style="color:var(--danger)">PIN verification cancelled or failed.</span>'; return; }

    const newPin = await promptSetPin();
    if (!newPin) { statusEl.innerHTML = '<span style="color:var(--text-muted)">Cancelled.</span>'; return; }

    try {
      // Fetch the current encrypted blob from the network.
      statusEl.innerHTML = '<span class="spinner"></span> Fetching current blob...';
      const blobRaw = await node.net.findKeyBlobByUsername(acc.username, acc.pub);
      if (!blobRaw) { toast('Could not fetch key blob from network', 'error'); statusEl.innerHTML = ''; return; }

      const blob: EncryptedKeyBlob = {
        encryptedKeys: String(blobRaw.encryptedKeys), faceMapHash: String(blobRaw.faceMapHash),
        username: String(blobRaw.username), pub: String(blobRaw.pub), createdAt: Number(blobRaw.createdAt),
        linkedAnchor: blobRaw.linkedAnchor ? String(blobRaw.linkedAnchor) : undefined,
        pinSalt: blobRaw.pinSalt ? String(blobRaw.pinSalt) : undefined,
        pinVersion: typeof blobRaw.pinVersion === 'number' ? blobRaw.pinVersion : 0,
        pinAttemptState: blobRaw.pinAttemptState ? String(blobRaw.pinAttemptState) : undefined,
        pinVerifier: blobRaw.pinVerifier ? String(blobRaw.pinVerifier) : undefined,
        encryptedCanonical: blobRaw.encryptedCanonical ? String(blobRaw.encryptedCanonical) : undefined,
      };
      if (!blob.pinVersion || blob.pinVersion < 1) { toast('Legacy account - no PIN to update', 'error'); statusEl.innerHTML = ''; return; }

      // Derive new PIN key (rawBits used for combined key on v2 blobs)
      const newSaltBytes = generatePinSalt();
      const newPinSalt = btoa(String.fromCharCode(...newSaltBytes));
      const newPinRawBits = await derivePinRawBits(newPin, newSaltBytes);
      const newPinKey = await crypto.subtle.importKey('raw', newPinRawBits as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

      const oldPinKey = getCachedPinKey(pub);
      if (!oldPinKey) { toast('Session expired - please retry', 'error'); statusEl.innerHTML = ''; return; }

      let newEncryptedKeys: string;
      let newPinVersion: number;
      let newEncryptedCanonicalV3: string | undefined;

      if (blob.pinVersion === 3) {
        // v3: re-sealing needs the SHARE, from this device's cache. If the cache is
        // gone, a full recovery re-earns it — a PIN change must never become a
        // share-release side channel.
        const share = await getCachedRecoveryShare(pub);
        const oldPinRawBits = getCachedPinRawBits(pub);
        if (!share || !oldPinRawBits) {
          toast('Recovery share not cached on this device - run Recover Account once, then retry', 'error');
          statusEl.innerHTML = '<span style="color:var(--danger)">This device does not hold the recovery share. Run <strong>Recover Account</strong> (face + PIN) once on this device, then change the PIN.</span>';
          return;
        }
        if (!blob.encryptedCanonical) {
          toast('Security data missing - use Update Face first to repair it, then change your PIN', 'error');
          statusEl.innerHTML = '<span style="color:var(--danger)">Security data missing. Go to <strong>Update Face</strong> to repair, then retry PIN change.</span>';
          return;
        }
        const canonicalJson = await decryptWithPinKey(
          blob.encryptedCanonical, await deriveCombinedKey(oldPinRawBits, share),
        );
        const stored = canonicalJson ? readCanonical(canonicalJson) : null;
        if (!canonicalJson || !stored) {
          toast('Security data is out of sync - please use Update Face first to repair it, then change your PIN', 'error');
          statusEl.innerHTML = '<span style="color:var(--danger)">Security data out of sync. Go to <strong>Update Face</strong> to repair, then retry PIN change.</span>';
          return;
        }
        const storedQuantized = quantizeDescriptor(stored.descriptor);
        const faceBytes = await deriveFaceRawBits(storedQuantized, pub);
        newEncryptedKeys = await encryptWithPinKey(
          JSON.stringify(acc.keys), await deriveTripleKey(faceBytes, newPinRawBits, share),
        );
        newEncryptedCanonicalV3 = await encryptWithPinKey(
          canonicalJson, await deriveCombinedKey(newPinRawBits, share),
        );
        newPinVersion = 3;
      } else if (blob.pinVersion === 2) {
        // Combined-key blob: recover face bytes from stored canonical, form new combined key
        if (!blob.encryptedCanonical) {
          toast('Security data missing - use Update Face first to repair it, then change your PIN', 'error');
          statusEl.innerHTML = '<span style="color:var(--danger)">Security data missing. Go to <strong>Update Face</strong> to repair, then retry PIN change.</span>';
          return;
        }
        const canonicalJson = await decryptWithPinKey(blob.encryptedCanonical, oldPinKey);
        const stored = canonicalJson ? readCanonical(canonicalJson) : null;
        if (!canonicalJson || !stored) {
          toast('Security data is out of sync - please use Update Face first to repair it, then change your PIN', 'error');
          statusEl.innerHTML = '<span style="color:var(--danger)">Security data out of sync. Go to <strong>Update Face</strong> to repair, then retry PIN change.</span>';
          return;
        }
        const storedQuantized = quantizeDescriptor(stored.descriptor);
        const faceBytes = await deriveFaceRawBits(storedQuantized, pub);
        const newSharedKey = await deriveCombinedKey(faceBytes, newPinRawBits);
        // Re-encrypt directly from in-memory keys - identity already proved by requirePin
        newEncryptedKeys = await encryptWithPinKey(JSON.stringify(acc.keys), newSharedKey);
        newPinVersion = 2;
      } else {
        // v1 two-layer blob: strip PIN outer layer and re-wrap with new PIN key
        const innerCiphertext = await decryptWithPinKey(blob.encryptedKeys, oldPinKey);
        if (!innerCiphertext) {
          toast('Security data is out of sync - please use Update Face first to repair it, then change your PIN', 'error');
          statusEl.innerHTML = '<span style="color:var(--danger)">Security data out of sync. Go to <strong>Update Face</strong> to repair, then retry PIN change.</span>';
          return;
        }
        newEncryptedKeys = await encryptWithPinKey(innerCiphertext, newPinKey);
        newPinVersion = 1;
      }

      const newPinVerifier = await encryptWithPinKey('PINOK', newPinKey);

      // Re-encrypt face descriptor with new PIN key if present
      let newEncryptedFaceDescriptor: string | undefined;
      if (acc.encryptedFaceDescriptor) {
        const oldDesc = await decryptWithPinKey(acc.encryptedFaceDescriptor, oldPinKey);
        if (oldDesc) newEncryptedFaceDescriptor = await encryptWithPinKey(oldDesc, newPinKey);
      }

      // Re-encrypt encryptedCanonical under the new PIN — v1/v2 only; v3 was
      // re-sealed above under XOR(newPin, share), and the old-PIN path would brick it.
      let newEncryptedCanonical: string | undefined = newEncryptedCanonicalV3;
      if (blob.pinVersion !== 3 && blob.encryptedCanonical) {
        const oldCanonical = await decryptWithPinKey(blob.encryptedCanonical, oldPinKey);
        if (oldCanonical) newEncryptedCanonical = await encryptWithPinKey(oldCanonical, newPinKey);
      }

      const newAnchorInput = `${newEncryptedKeys}:${blob.faceMapHash}:${acc.pub}`;
      const anchorBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(newAnchorInput));
      const newLinkedAnchor = Array.from(new Uint8Array(anchorBuf)).map(b => b.toString(16).padStart(2, '0')).join('');

      // Persist the rotated blob, then sync the record's linkedAnchor (syncAccountRecord).
      const updatedBlob: EncryptedKeyBlob = {
        ...blob,
        updatedAt: Date.now(),
        encryptedKeys: newEncryptedKeys,
        pinSalt: newPinSalt,
        pinVersion: newPinVersion,
        pinVerifier: newPinVerifier,
        linkedAnchor: newLinkedAnchor,
        encryptedCanonical: newEncryptedCanonical ?? blob.encryptedCanonical,
      };
      await node.net.saveKeyBlob(acc.pub, updatedBlob as unknown as Record<string, unknown>, engineSigner(acc).priv);
      await syncAccountRecord(acc, {
        linkedAnchor: newLinkedAnchor, pinSalt: newPinSalt, pinVerifier: newPinVerifier,
        encryptedFaceDescriptor: newEncryptedFaceDescriptor,
      });

      Object.assign(acc, { pinSalt: newPinSalt, pinVerifier: newPinVerifier, linkedAnchor: newLinkedAnchor, encryptedFaceDescriptor: newEncryptedFaceDescriptor, encryptedCanonical: newEncryptedCanonical });
      cachePinKey(pub, newPinKey, newPinRawBits);
      saveWallet();
      statusEl.innerHTML = '<span style="color:var(--success)">PIN updated successfully.</span>';
      toast('PIN updated', 'success');
      addLog(`PIN updated for ${acc.username}`, 'success');
      refreshAccount();
    } catch (e) {
      toast('PIN update failed', 'error');
      statusEl.innerHTML = `<span style="color:var(--danger)">Error: ${escHtml(String(e))}</span>`;
    }
  });
}
