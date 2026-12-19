/**
 * Account creation (FaceID mandatory).
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { AccountWithKeys, buildAccount, generateAccountKeys, validateUsername } from '../core/account';
import { VERIFICATION_MINT_AMOUNT, formatUNIT } from '../core/dag-block';
import { createEncryptedKeyBlob, generateRecoveryShare } from '../core/face-store';
import { loadModels, startCamera } from '../core/face-verify';
import { cacheRecoveryShare, derivePinRawBits } from '../core/pin-crypto';
import type { TypedAttestation } from '../engine/core/attestation';
import type { Block as EngineBlock } from '../engine/core/block';
import { sign as engineSignRecord } from '../engine/core/keys';
import { accountRecordPayload } from '../network/account-resolver';
import { REQUIRED_ATTESTERS } from '../ledger/engine-ledger';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { storeRecoveryShare } from '../network/recovery-share';
import { refreshAccount } from './account-tab';
import { attesterCandidates, collectAttestation, getRelayChallenges, pickRandomRelays, withAttesterKeys } from './attestation';
import { encodeBackupKey } from './backup-key';
import { challengeAndCapture, faceCaptureErrorHtml, hideCameraModal, setCameraStatus, showCameraModal } from './capture';
import { refreshContracts } from './contracts';
import { $, escHtml, toast } from './dom';
import { addLog } from './log';
import { cachePinKey, promptSetPin } from './pin';
import { repairShareRedundancy, shareToHex } from './share-redundancy';
import { appState, node } from './state';
import { refreshTransfer } from './transfer-view';
import { engineSigner, saveWallet } from './wallet';

/**
 * Relays bind a face slot to the first account key they attest (F1, D0), so a
 * retry in this page reuses the keys of an attempt that never produced an open.
 * Memory only (a private key at rest is not worth it): a reload spends a slot.
 * Dropped the moment an open exists — a second open for one key is equivocation.
 */
let retryKeys: Awaited<ReturnType<typeof generateAccountKeys>> | null = null;

/** Camera modal close button. Lives here (not capture.ts) because it restores the create button. */
export function wireCameraModalClose(): void {
  $('#cameraModalClose').addEventListener('click', () => {
    hideCameraModal();
    restoreCreateBtn();
    $('#createStatus').innerHTML = '<span style="color:var(--text-muted)">Cancelled.</span>';
    $('#btnRecoverFace').removeAttribute('disabled');
  });
}

export function wireAccountCreate(): void {
  $('#btnCreateAccount').addEventListener('click', async () => {
    const username = $<HTMLInputElement>('#newUsername').value.trim().toLowerCase();
    const v = validateUsername(username);
    if (!v.valid) { toast(v.error!, 'error'); return; }
    if (node.ledger.getAccountByUsername(username)) { toast('Username taken', 'error'); return; }
    if (appState.localAccounts.find((a) => a.username === username)) { toast('Username taken', 'error'); return; }

    const statusEl = $('#createStatus');
    const video = $<HTMLVideoElement>('#faceVideo');

    $('#btnCreateAccount').setAttribute('disabled', '');
      showCameraModal();

    let partialPub: string | null = null;
    try {
      setCameraStatus('<span class="spinner"></span> Loading face recognition models...');
      await loadModels();

      setCameraStatus('<span class="spinner"></span> Starting camera...');
      appState.cameraStream = await startCamera(video);


      // Step 2: Pre-fetch relay challenges BEFORE face capture, then show the challenge
      // instruction during enrollment so the user performs the action on camera.
      setCameraStatus('<span class="spinner"></span> Contacting relay nodes...');
      const pendingChallenges = await getRelayChallenges(pickRandomRelays(await withAttesterKeys(attesterCandidates()), 5));

      // Challenges + capture under one presence guard (see challengeAndCapture).
      // The relay-issued type fixes the turn direction and is the attestation nonce.
      const issued = pendingChallenges.map(c => c.type);
      const turnHint = issued.find(t => t === 'look-left' || t === 'look-right') as
        'look-left' | 'look-right' | undefined;
      const captured = await challengeAndCapture(video, turnHint);
      hideCameraModal();
      if ('failure' in captured) {
        toast(captured.failure.kind === 'presence' ? 'Out of frame / Too dark!'
          : captured.failure.kind === 'quality' ? 'Not enough light — face not captured cleanly' : 'Face check failed', 'error');
        statusEl.innerHTML = faceCaptureErrorHtml(captured.failure);
        restoreCreateBtn(); return;
      }
      const faceMap = captured.faceMap;

      // Step 3: generate the account keys now (so we have the engine accountId the
      // attester binds the identity to), then collect engine personhood attestation(s).
      const keys = retryKeys ?? await generateAccountKeys();
      retryKeys = keys;
      const engineKeys = engineKeysFromAppPrivate(keys.priv);
      const accountId = engineKeys.pub; // on-chain identity = the engine pubkey

      let attestations: TypedAttestation[] = [];
      let nullifier: string | undefined;
      let faceLimitError: string | undefined;
      let usernameTakenError: string | undefined;
      if (pendingChallenges.length > 0) {
        statusEl.innerHTML = '<span style="color:var(--accent)"><span class="spinner"></span> Verifying identity with attester(s)...</span>';
        const result = await collectAttestation(
          pendingChallenges, faceMap.canonical, faceMap.hash, accountId, username,
          // escHtml: the status carries the relay's own error text (attestation.ts).
          (msg) => { statusEl.innerHTML = `<span style="color:var(--accent)"><span class="spinner"></span> ${escHtml(msg)}</span>`; },
        );
        // Only the baked set counts at consensus (D0); a non-baked relay (the dev
        // stack's local one) may answer but its attestation is dropped here.
        const trusted = node.ledger.identityPolicy.trustedAttesters;
        attestations = result.attestations.filter(a => trusted.has(a.attesterPub));
        if (attestations.length < result.attestations.length) {
          addLog(`FaceID: ignored ${result.attestations.length - attestations.length} attestation(s) from relays outside the trusted set`, 'info');
        }
        nullifier = result.nullifier;
        faceLimitError = result.faceLimitError;
        usernameTakenError = result.usernameTakenError;
      }
      if (attestations.length < REQUIRED_ATTESTERS || !nullifier) {
        if (usernameTakenError) {
          addLog(`Username taken: ${username}`, 'error');
          toast('Username already taken', 'error');
          statusEl.innerHTML = `<span style="color:var(--danger)">The username "${escHtml(username)}" is already registered to another account. Choose a different one.</span>`;
          restoreCreateBtn(); return;
        }
        if (faceLimitError) {
          addLog(`FaceID: ${faceLimitError}`, 'error');
          toast('Face limit reached for this face', 'error');
          statusEl.innerHTML = `<span style="color:var(--danger)">${escHtml(faceLimitError)} You cannot create more accounts with this face on ${escHtml(node.ledger.network)}.</span>`;
          restoreCreateBtn(); return;
        }
        // Attester-#2 / k-of-N: a unique human must be vouched for by REQUIRED_ATTESTERS
        // INDEPENDENT relays so no single compromised attester can mint Sybils.
        addLog(`FaceID: ${attestations.length}/${REQUIRED_ATTESTERS} independent attestations obtained`, 'error');
        toast(`Need ${REQUIRED_ATTESTERS} independent attesters; reached ${attestations.length}`, 'error');
        statusEl.innerHTML = `<span style="color:var(--danger)">Identity needs <strong>${REQUIRED_ATTESTERS} independent personhood attestations</strong> (Sybil resistance), but only ${attestations.length} attester relay(s) responded. Ensure ${REQUIRED_ATTESTERS} relays are online and reachable, then try again.</span>`;
        restoreCreateBtn(); return;
      }
      addLog(`FaceID: ${attestations.length} attestation(s) collected`, 'success');

      statusEl.innerHTML = '<span style="color:var(--accent)">Face enrolled. Now set your account PIN...</span>';
      const pin = await promptSetPin();
      if (!pin) {
        statusEl.innerHTML = '<span style="color:var(--danger)">PIN setup cancelled. Account not created.</span>';
        restoreCreateBtn(); return;
      }

      // v3: mint the third factor and Shamir-split it (2-of-n) across the attesters
      // just reached BEFORE sealing the blob. Fewer than REQUIRED_ATTESTERS stored
      // ⇒ no account: a blob without a releasable share is unrecoverable.
      statusEl.innerHTML = '<span style="color:var(--accent)"><span class="spinner"></span> Storing recovery share with attesters...</span>';
      const recoveryShare = generateRecoveryShare();
      const shareBases = [...new Set(pendingChallenges.map(c => c.faceVerifyBase))];
      const shareResult = await storeRecoveryShare(shareBases, accountId, node.ledger.network, recoveryShare, engineKeys.priv);
      if (shareResult.stored < REQUIRED_ATTESTERS) {
        addLog(`Recovery: share stored on ${shareResult.stored}/${REQUIRED_ATTESTERS} relays (${shareResult.mode}) — aborting creation`, 'error');
        toast('Could not store recovery share on enough relays', 'error');
        statusEl.innerHTML = `<span style="color:var(--danger)">The recovery share reached only ${shareResult.stored}/${REQUIRED_ATTESTERS} relays. Without it a wiped device could never recover this account, so creation was aborted. Check relay connectivity and try again.</span>`;
        restoreCreateBtn(); return;
      }
      addLog(`Recovery: share ${shareResult.mode === 'shamir' ? `2-of-${shareResult.stored} split` : 'stored'} across ${shareResult.stored} relay(s)`, 'success');

      statusEl.innerHTML = '<span style="color:var(--accent)"><span class="spinner"></span> Encrypting keys with face + PIN + share...</span>';
      const keyBlob = await createEncryptedKeyBlob(keys, username, faceMap.canonical, faceMap.hash, pin, accountId, recoveryShare);
      // This device has proved itself (it IS the enrollment) — cache the share so
      // PIN/face changes here never need a relay round trip.
      await cacheRecoveryShare(accountId, shareToHex(recoveryShare));
      // If some attester was unreachable just now, this account is narrower than
      // the relay fleet — heal it as soon as the missing relay is back, rather
      // than leaving it one custodian loss from unrecoverable.
      repairShareRedundancy(accountId, recoveryShare, engineKeys.priv, faceMap.canonical);

      const pinSalt = keyBlob.pinSalt!;
      const saltBytes = Uint8Array.from(atob(pinSalt), c => c.charCodeAt(0));
      const pinRawBits = await derivePinRawBits(pin, saltBytes);
      const pinKey = await crypto.subtle.importKey('raw', pinRawBits as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

      // Identity is the engine accountId (username is an alias). Deliberately NO
      // encryptedFaceDescriptor: in the PUBLIC record (with pinSalt + pinVerifier)
      // it was a 4-digit wall around a face. The canonical lives only in the blob.
      statusEl.innerHTML = '<span style="color:var(--accent)"><span class="spinner"></span> Creating account on-chain...</span>';
      const account = buildAccount(username, accountId, faceMap.hash, {
        pinSalt,
        pinVerifier: keyBlob.pinVerifier,
        linkedAnchor: keyBlob.linkedAnchor,
        pqPub: keys.pqPub,
        pqKemPub: keys.pqKemPub,
      });
      node.ledger.registerAccount(account);
      partialPub = account.pub;

      // Open the account on the engine (mints the genesis balance), attested + deduped by nullifier
      const openBlock = await node.ledger.openAccount(accountId, engineKeys, { nullifier, attestations });
      retryKeys = null;

      // Submit through node (publishes to libp2p network)
      await node.submitBlock(openBlock);
      const accPayload = accountRecordPayload({ pub: accountId, username, createdAt: account.createdAt, faceMapHash: faceMap.hash });
      // Engine-signed from the start (G1): /resolve verifies against the engine accountId.
      const accSig = engineSignRecord(accPayload, engineSigner({ keys }).priv);
      node.net.saveAccount({
        // No balance/nonce: a directory record never carries chain state (ownAccountRecord).
        username, pub: accountId,
        createdAt: account.createdAt, faceMapHash: faceMap.hash,
        pinSalt, pinVerifier: keyBlob.pinVerifier,
        linkedAnchor: keyBlob.linkedAnchor, pqPub: keys.pqPub, pqKemPub: keys.pqKemPub,
        _sig: accSig,
      });
      await node.net.saveKeyBlob(accountId, keyBlob as unknown as Record<string, unknown>, engineKeys.priv);

      // Cache PIN for this session (rawBits needed for combined-key face update later)
      cachePinKey(accountId, pinKey, pinRawBits);

      // Store locally — keep the signed open block so it can be replayed verbatim on restart.
      const fullAcc: AccountWithKeys & { openBlock?: EngineBlock } = { ...account, keys, balance: 1000000, openBlock };
      partialPub = null; // fully committed — no rollback needed
      appState.localAccounts.push(fullAcc);
      node.addLocalKey(accountId, keys);
      saveWallet();

      const backupCode = encodeBackupKey(keys);
      statusEl.innerHTML = `<div style="margin-top:12px;">
      <span style="color:var(--success);font-weight:600;">Account created! +${formatUNIT(VERIFICATION_MINT_AMOUNT)} UNIT minted.</span><br>
      <div class="stat-item" style="margin-top:8px;"><div class="stat-label">Username</div><div class="stat-value small" style="user-select:all;">${escHtml(username)}</div></div>
      <div class="stat-item" style="margin-top:4px;"><div class="stat-label">Public Key</div><input readonly class="form-input" style="font-size:11px;font-family:monospace;user-select:all;" value="${escHtml(accountId)}" onclick="this.select()"/></div>
      <div class="stat-item" style="margin-top:4px;"><div class="stat-label">Face Map Hash</div><input readonly class="form-input" style="font-size:11px;font-family:monospace;user-select:all;" value="${escHtml(faceMap.hash)}" onclick="this.select()"/></div>
      <div class="secret-box" style="margin-top:12px;">
        <div class="warn-text">&#9888; BACKUP KEY - save this secret key as a secondary recovery method.</div>
        <input readonly class="form-input secret-value" style="font-size:12px;font-family:monospace;user-select:all;letter-spacing:1px;cursor:pointer;" value="${escHtml(backupCode)}" onclick="this.select();ncCopyToClip(this.value,'Backup key copied')"/>
        <p style="color:var(--text-muted);font-size:11px;margin-top:6px;">Contains your two private keys encoded as Base58. Import via "Recover with Key Pair" on any device.</p>
      </div>
      <p style="font-size:12px;margin-top:10px;line-height:1.7;">Primary recovery: <span style="display:inline-flex;align-items:center;gap:4px;background:rgba(99,102,241,0.15);color:var(--primary-hover);border:1px solid rgba(99,102,241,0.3);border-radius:6px;padding:1px 8px;font-size:11px;font-weight:600;">&#x1F4F7; Face</span> + <span style="display:inline-flex;align-items:center;gap:4px;background:rgba(34,211,238,0.12);color:var(--accent);border:1px solid rgba(34,211,238,0.3);border-radius:6px;padding:1px 8px;font-size:11px;font-weight:600;">&#x1F511; PIN</span> on any device.</p>
      <p style="font-size:12px;margin-top:4px;line-height:1.7;">Backup: <span style="display:inline-flex;align-items:center;gap:4px;background:rgba(16,185,129,0.12);color:var(--success);border:1px solid rgba(16,185,129,0.3);border-radius:6px;padding:1px 8px;font-size:11px;font-weight:600;">&#x1F4CB; Secret Key</span> - paste in the recovery field.</p>
    </div>`;

      toast(`${username} created - ${formatUNIT(VERIFICATION_MINT_AMOUNT)} UNIT`, 'success');
      addLog(`Account created: ${username} (+1M UNIT, face-locked)`, 'success');
      refreshAccount(); refreshTransfer(); refreshContracts();
    } catch (err) {
      if (partialPub) { node.ledger.purgeAccount(partialPub); partialPub = null; }
      const msg = err instanceof Error ? err.message : String(err);
      addLog(`Account creation failed: ${msg}`, 'error');
      statusEl.innerHTML = `<span style="color:var(--danger)">${escHtml(msg)}</span>`;
      toast(`Error: ${msg}`, 'error');
      hideCameraModal();
    }
    restoreCreateBtn();
  });

  $('#btnCancelCreate').addEventListener('click', () => {
    hideCameraModal();
    $('#createStatus').innerHTML = '';
    restoreCreateBtn();
  });
}

function restoreCreateBtn() {
  $('#btnCreateAccount').removeAttribute('disabled');
  $('#btnCancelCreate').style.display = 'none';
}
