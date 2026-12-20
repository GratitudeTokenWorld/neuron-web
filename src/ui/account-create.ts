/**
 * Account creation (FaceID mandatory).
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { AccountWithKeys, buildAccount, validateUsername } from '../core/account';
import type { KeyPair } from '../core/crypto';
import type { FaceMap } from '../core/face-verify';
import { VERIFICATION_MINT_AMOUNT, formatUNIT } from '../core/dag-block';
import { createEncryptedKeyBlob, generateRecoveryShare } from '../core/face-store';
import { loadModels, startCamera } from '../core/face-verify';
import { cacheRecoveryShare, derivePinRawBits } from '../core/pin-crypto';
import type { TypedAttestation } from '../engine/core/attestation';
import type { Block as EngineBlock } from '../engine/core/block';
import { sign as engineSignRecord } from '../engine/core/keys';
import { accountRecordPayload } from '../network/account-resolver';
import { requestTickets } from '../network/judge-client';
import { REQUIRED_ATTESTERS } from '../ledger/engine-ledger';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { storeRecoveryShare } from '../network/recovery-share';
import { refreshAccount } from './account-tab';
import { attesterHttpBases } from './attestation';
import { encodeBackupKey } from './backup-key';
import { faceCaptureErrorHtml, hideCameraModal, judgedCapture, setCameraStatus, showCameraModal, spin } from './capture';
import { CAMERA_STATUS } from '../core/camera-status-text';
import { modelsReady } from './post-judge';
import { refreshContracts } from './contracts';
import { $, escHtml, toast } from './dom';
import { addLog } from './log';
import { cachePinKey, promptSetPin } from './pin';
import { repairShareRedundancy, shareToHex } from './share-redundancy';
import { appState, node } from './state';
import { refreshTransfer } from './transfer-view';
import { beginAttempt, endAttempt, reusableAttestation } from './signup-attempt';
import { engineSigner, saveWallet } from './wallet';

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

    let partialPub: string | null = null;
    try {
      // Keys first: every ticket, the judged attestation and the receipt bind the
      // engine accountId (D0, D14). A retry reuses the attempt's key — relays bound
      // a face slot to it — and its attestations while their window lasts.
      const network = node.ledger.network;
      const attempt = await beginAttempt<FaceMap>(network, isOpenedHere);
      const keys = attempt.keys;
      const engineKeys = engineKeysFromAppPrivate(keys.priv);
      const accountId = engineKeys.pub; // on-chain identity = the engine pubkey
      if (attempt.resumed) addLog(`FaceID: retrying with this attempt's account key ${accountId.slice(0, 12)}… (its face slots, no new one)`, 'info');

      let stage = reusableAttestation(attempt, username);
      if (stage) {
        addLog(`FaceID: reusing ${stage.attestations.length} attestation(s) from this attempt — no new camera session`, 'success');
      } else {
        showCameraModal();
        // Loads AND warms the nets, so nothing compiles after the judged session (post-judge.ts).
        setCameraStatus(spin(CAMERA_STATUS.preparing));
        await modelsReady(loadModels);

        setCameraStatus(spin(CAMERA_STATUS.startingCamera));
        appState.cameraStream = await startCamera(video);

        // D14: a ticket from every attester relay; together they pick who judges
        // this session and who spot-checks it. Only the trusted set counts (D0).
        setCameraStatus(spin(CAMERA_STATUS.contactingAttesters));
        const trusted = node.ledger.identityPolicy.trustedAttesters;
        const tickets = await requestTickets(attesterHttpBases(), network, engineKeys, trusted, REQUIRED_ATTESTERS);
        if ('error' in tickets) {
          hideCameraModal();
          addLog(`FaceID: ${tickets.error}`, 'error');
          toast(`Need ${REQUIRED_ATTESTERS} attester relays online`, 'error');
          statusEl.innerHTML = `<span style="color:var(--danger)">Identity needs <strong>${REQUIRED_ATTESTERS} independent attester relays</strong> (one judges the camera session, another checks it), but: ${escHtml(tickets.error)}. Try again when they are reachable.</span>`;
          restoreCreateBtn(); return;
        }
        setCameraStatus('');

        const captured = await judgedCapture(video, tickets, username);
        hideCameraModal();
        if ('failure' in captured) {
          if (captured.refusal === 'username') {
            addLog(`Username taken: ${username}`, 'error');
            toast('Username already taken', 'error');
            statusEl.innerHTML = `<span style="color:var(--danger)">The username "${escHtml(username)}" is already registered to another account. Choose a different one.</span>`;
            restoreCreateBtn(); return;
          }
          if (captured.refusal === 'face-limit') {
            const why = captured.failure.kind === 'judge' ? captured.failure.error : 'Face limit reached.';
            addLog(`FaceID: ${why}`, 'error');
            toast('Face limit reached for this face', 'error');
            statusEl.innerHTML = `<span style="color:var(--danger)">${escHtml(why)} You cannot create more accounts with this face on ${escHtml(network)}.</span>`;
            restoreCreateBtn(); return;
          }
          toast(captured.failure.kind === 'presence' ? 'Out of frame / Too dark!'
            : captured.failure.kind === 'quality' ? 'Not enough light — face not captured cleanly' : 'Face check failed', 'error');
          statusEl.innerHTML = faceCaptureErrorHtml(captured.failure);
          restoreCreateBtn(); return;
        }
        // Only the baked set counts at consensus (D0): drop anything else before it reaches the open.
        const attestations: TypedAttestation[] = captured.attestations.filter(a => trusted.has(a.attesterPub));
        if (attestations.length < REQUIRED_ATTESTERS) {
          addLog(`FaceID: ${attestations.length}/${REQUIRED_ATTESTERS} trusted attestations obtained`, 'error');
          toast(`Need ${REQUIRED_ATTESTERS} independent attesters; reached ${attestations.length}`, 'error');
          statusEl.innerHTML = `<span style="color:var(--danger)">Identity needs <strong>${REQUIRED_ATTESTERS} independent personhood attestations</strong>, but only ${attestations.length} came back. Try again.</span>`;
          restoreCreateBtn(); return;
        }
        addLog(`FaceID: ${attestations.length} attestation(s) collected`, 'success');
        // The relays that judged and checked this face hold its nid entry (relay/face-slots.ts) — the share goes to them.
        stage = { username, faceMap: captured.faceMap, nullifier: captured.nullifier, attestations, shareBases: [...new Set([...tickets.baseOf.values()])] };
        attempt.attested = stage;
      }
      const { faceMap, nullifier, attestations, shareBases } = stage;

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
      // A retry's new split overwrites the last one on each relay (newest ts wins, routes-identity.ts).
      const shareResult = await storeRecoveryShare(shareBases, accountId, network, recoveryShare, engineKeys.priv);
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
      repairShareRedundancy(accountId, recoveryShare, engineKeys.priv);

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

      // Into the wallet BEFORE anything is published, then end the attempt: a
      // published open whose key this device lost is an account nobody holds,
      // and a retry must never sign a second open for the key (equivocation).
      const fullAcc: AccountWithKeys & { openBlock?: EngineBlock } = { ...account, keys, balance: 1000000, openBlock };
      partialPub = null; // committed — a publish failure below must not purge it
      appState.localAccounts.push(fullAcc);
      node.addLocalKey(accountId, keys);
      await saveWallet();
      endAttempt(network);

      // Publishing is retried by the node's own republish (publishLocalData) if any of it fails here.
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

/** This device already holds an open, or a wallet entry, for the key: never reuse it. */
function isOpenedHere(keys: KeyPair): boolean {
  const id = engineKeysFromAppPrivate(keys.priv).pub;
  return node.ledger.getAccountHead(id) !== null || appState.localAccounts.some(a => a.pub === id);
}

function restoreCreateBtn() {
  $('#btnCreateAccount').removeAttribute('disabled');
  $('#btnCancelCreate').style.display = 'none';
}
