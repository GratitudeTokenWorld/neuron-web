/**
 * PIN session cache and the PIN dialog.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { AccountWithKeys } from '../core/account';
import { signData } from '../core/crypto';
import { LockoutNotice, checkPinLockout, decryptWithPinKey, derivePinRawBits, getBackoffMs, lockoutPayload, recordPinFailure, recordPinSuccess } from '../core/pin-crypto';
import { toast } from './dom';
import { node } from './state';
import { saveWallet } from './wallet';

// ──── PIN Session Cache ────
// Holds the derived CryptoKey and raw PBKDF2 bits per account for 5 minutes.
// rawBits are needed for combined-key face+PIN operations (face update, PIN change).
const PIN_CACHE_TTL_MS = 5 * 60 * 1000;
const pinSessionCache = new Map<string, { key: CryptoKey; rawBits?: Uint8Array; expiry: number }>();

export function getCachedPinKey(accountPub: string): CryptoKey | null {
  const entry = pinSessionCache.get(accountPub);
  if (!entry || entry.expiry < Date.now()) { pinSessionCache.delete(accountPub); return null; }
  return entry.key;
}

export function getCachedPinRawBits(accountPub: string): Uint8Array | null {
  const entry = pinSessionCache.get(accountPub);
  if (!entry || entry.expiry < Date.now()) { pinSessionCache.delete(accountPub); return null; }
  return entry.rawBits ?? null;
}

export function cachePinKey(accountPub: string, key: CryptoKey, rawBits?: Uint8Array): void {
  pinSessionCache.set(accountPub, { key, rawBits, expiry: Date.now() + PIN_CACHE_TTL_MS });
}

export function clearPinCache(accountPub?: string): void {
  if (accountPub) pinSessionCache.delete(accountPub);
  else pinSessionCache.clear();
}

// ──── PIN Dialog ────

/**
 * Modal 4-digit PIN entry; resolves the PIN, or null if cancelled. With
 * `validate`, the modal stays open: it returns 'ok' to accept, 'cancel' to
 * dismiss, or an error message to show while the user retries.
 */
export function promptPin(
  title = 'Enter your PIN',
  subtitle = '',
  validate?: (pin: string) => Promise<'ok' | 'cancel' | string>,
): Promise<string | null> {
  return new Promise(resolve => {
    // Inject shake keyframes once into the document
    if (!document.getElementById('nc-pin-shake')) {
      const s = document.createElement('style');
      s.id = 'nc-pin-shake';
      s.textContent = '@keyframes ncPinShake{0%,100%{transform:translateX(0)}15%{transform:translateX(-8px)}30%{transform:translateX(8px)}45%{transform:translateX(-6px)}60%{transform:translateX(6px)}75%{transform:translateX(-4px)}90%{transform:translateX(4px)}}';
      document.head.appendChild(s);
    }

    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.8);z-index:9999;display:flex;align-items:center;justify-content:center;backdrop-filter:blur(4px);';

    const card = document.createElement('div');
    card.style.cssText = 'background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:36px 32px 28px;width:320px;text-align:center;box-shadow:0 24px 48px rgba(0,0,0,0.5);';

    const icon = document.createElement('div');
    icon.style.cssText = 'font-size:32px;margin-bottom:12px;line-height:1;';
    icon.textContent = '🔐';

    const titleEl = document.createElement('h3');
    titleEl.style.cssText = 'margin:0 0 6px;color:var(--text);font-size:17px;font-weight:700;letter-spacing:-0.01em;';
    titleEl.textContent = title;

    const subtitleEl = document.createElement('p');
    subtitleEl.style.cssText = 'margin:0 0 20px;color:var(--text-muted);font-size:13px;min-height:18px;line-height:1.4;';
    subtitleEl.innerHTML = subtitle;

    const dotsRow = document.createElement('div');
    dotsRow.style.cssText = 'display:flex;justify-content:center;gap:14px;margin-bottom:16px;';
    const dots: HTMLElement[] = [];
    for (let i = 0; i < 4; i++) {
      const dot = document.createElement('div');
      dot.style.cssText = 'width:14px;height:14px;border-radius:50%;border:2px solid var(--border);background:transparent;transition:background 0.15s,border-color 0.15s;';
      dots.push(dot);
      dotsRow.appendChild(dot);
    }

    const input = document.createElement('input');
    input.type = 'password';
    input.inputMode = 'numeric';
    input.maxLength = 4;
    input.pattern = '[0-9]{4}';
    input.autocomplete = 'off';
    input.style.cssText = 'position:absolute;opacity:0;pointer-events:none;';

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:10px;margin-top:24px;';

    const btnCancel = document.createElement('button');
    btnCancel.textContent = 'Cancel';
    btnCancel.style.cssText = 'flex:1;padding:10px 0;border-radius:10px;border:1px solid var(--border);background:transparent;color:var(--text-dim);font-size:14px;font-weight:500;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background 0.15s;';
    btnCancel.onmouseenter = () => { btnCancel.style.background = 'var(--surface2)'; };
    btnCancel.onmouseleave = () => { btnCancel.style.background = 'transparent'; };

    const btnOk = document.createElement('button');
    btnOk.textContent = 'Confirm';
    btnOk.style.cssText = 'flex:1;padding:10px 0;border-radius:10px;border:none;background:var(--primary);color:#fff;font-size:14px;font-weight:600;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background 0.15s;';
    btnOk.onmouseenter = () => { btnOk.style.background = 'var(--primary-hover)'; };
    btnOk.onmouseleave = () => { btnOk.style.background = 'var(--primary)'; };

    // Clicking anywhere on the card focuses the hidden input
    card.addEventListener('click', () => input.focus());

    const updateDots = () => {
      const len = input.value.length;
      dots.forEach((dot, i) => {
        if (i < len) {
          dot.style.background = 'var(--primary)';
          dot.style.borderColor = 'var(--primary)';
        } else {
          dot.style.background = 'transparent';
          dot.style.borderColor = 'var(--border)';
        }
      });
    };

    btnRow.appendChild(btnCancel);
    btnRow.appendChild(btnOk);
    card.appendChild(icon);
    card.appendChild(titleEl);
    card.appendChild(subtitleEl);
    card.appendChild(dotsRow);
    card.appendChild(input);
    card.appendChild(btnRow);
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    // Focus hidden input; slight delay so overlay is mounted
    setTimeout(() => input.focus(), 50);

    const finish = (value: string | null) => {
      document.body.removeChild(overlay);
      resolve(value);
    };

    const showError = (message: string) => {
      subtitleEl.innerHTML = `<span style="color:var(--danger)">${message}</span>`;
      dots.forEach(d => {
        d.style.opacity = '';
        d.style.background = 'var(--danger)';
        d.style.borderColor = 'var(--danger)';
      });
      // Restart animation even if already playing (force reflow trick)
      card.style.animation = 'none';
      void card.offsetWidth;
      card.style.animation = 'ncPinShake 0.45s ease';
      card.addEventListener('animationend', () => {
        card.style.animation = '';
        input.value = '';
        updateDots();
        btnOk.disabled = false;
        btnCancel.disabled = false;
        setTimeout(() => input.focus(), 50);
      }, { once: true });
    };

    let validating = false;

    const tryConfirm = async () => {
      if (validating) return;
      const pin = input.value.trim();
      if (!/^\d{4}$/.test(pin)) {
        showError('Enter exactly 4 digits');
        return;
      }
      if (!validate) { finish(pin); return; }
      validating = true;
      btnOk.disabled = true;
      btnCancel.disabled = true;
      // Show immediate visual feedback while async validation (PBKDF2) runs
      subtitleEl.innerHTML = '<span style="color:var(--text-muted)"><span class="spinner"></span> Verifying…</span>';
      dots.forEach(d => { d.style.opacity = '0.45'; });
      const result = await validate(pin);
      if (result === 'ok') { finish(pin); return; }
      if (result === 'cancel') { finish(null); return; }
      validating = false;
      showError(result);
    };

    btnOk.addEventListener('click', tryConfirm);
    btnCancel.addEventListener('click', () => finish(null));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') tryConfirm();
      if (e.key === 'Escape') finish(null);
    });
    input.addEventListener('input', () => {
      input.value = input.value.replace(/\D/g, '').slice(0, 4);
      updateDots();
      if (input.value.length === 4) setTimeout(tryConfirm, 80);
    });
  });
}

/**
 * PIN confirmation for a sensitive action, honouring the lockout. False on
 * cancel, lockout or a wrong PIN; true at once for legacy no-PIN accounts. The
 * derived key is cached in pinSessionCache for 5 minutes.
 */
export async function requirePin(account: AccountWithKeys): Promise<boolean> {
  const acc = account as AccountWithKeys & { pinSalt?: string; pinVerifier?: string };
  const { pub } = acc;
  let pinSalt = acc.pinSalt;
  let pinVerifier = acc.pinVerifier;

  // Older wallets may lack these fields: fetch them from the key blob in IDB.
  if (!pinSalt || !pinVerifier) {
    const blobData = await node.net.loadKeyBlob(pub)
      || await node.net.findKeyBlobByUsername(acc.username);
    if (blobData) {
      pinSalt = blobData.pinSalt ? String(blobData.pinSalt) : undefined;
      pinVerifier = blobData.pinVerifier ? String(blobData.pinVerifier) : undefined;
      if (pinSalt && pinVerifier) {
        // Patch the live account object and persist so this lookup only happens once
        Object.assign(acc, { pinSalt, pinVerifier });
        saveWallet();
      }
    }
  }

  if (!pinSalt || !pinVerifier) return true;

  // Check session cache - PIN already verified recently
  if (getCachedPinKey(pub)) return true;

  const lockout = await checkPinLockout(pub);
  if (lockout.locked) {
    const remaining = Math.ceil(lockout.remainingMs / 1000);
    const mins = Math.floor(remaining / 60);
    const secs = remaining % 60;
    const msg = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
    toast(`PIN locked - try again in ${msg}`, 'error');
    return false;
  }

  const saltBytes = Uint8Array.from(atob(pinSalt), c => c.charCodeAt(0));
  const storedVerifier = pinVerifier;

  const pin = await promptPin('Enter your PIN', '', async (enteredPin) => {
    // derivePinRawBits + importKey = one PBKDF2 call; produces identical key to derivePinKey
    const rawBits = await derivePinRawBits(enteredPin, saltBytes);
    const pinKey = await crypto.subtle.importKey('raw', rawBits as unknown as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

    // Verify against stored verifier (fast - no full blob decryption needed)
    const result = await decryptWithPinKey(storedVerifier, pinKey);
    if (result === 'PINOK') {
      await recordPinSuccess(pub);
      cachePinKey(pub, pinKey, rawBits);
      return 'ok';
    }

    const state = await recordPinFailure(pub);
    const backoffMs = getBackoffMs(state.failedAttempts);

    // Publish decentralised lockout notice when backoff kicks in
    if (backoffMs > 0 && node.net.running) {
      const notice: LockoutNotice = {
        accountPub: pub,
        failedAttempts: state.failedAttempts,
        lockedUntil: state.lockedUntil,
        timestamp: Date.now(),
      };
      const keys = node.localKeys.get(pub);
      if (keys) notice.signature = await signData(lockoutPayload(notice), keys);
      node.net.publishLockout(notice);
    }

    if (state.lockedUntil > Date.now()) {
      const remaining = Math.ceil((state.lockedUntil - Date.now()) / 1000);
      const mins = Math.floor(remaining / 60);
      const secs = remaining % 60;
      toast(`Wrong PIN - locked for ${mins > 0 ? `${mins}m ${secs}s` : `${secs}s`}`, 'error');
      return 'cancel';
    }

    return `Wrong PIN (attempt ${state.failedAttempts}) - try again`;
  });

  return pin !== null;
}

/** Prompt user to set a new 4-digit PIN, confirming entry twice. Returns the PIN string or null. */
export async function promptSetPin(): Promise<string | null> {
  while (true) {
    const pin1 = await promptPin('Set a 4-digit PIN', 'This PIN will be required for sensitive actions');
    if (pin1 === null) return null;
    const pin2 = await promptPin('Confirm your PIN', 'Enter the same PIN again to confirm');
    if (pin2 === null) return null;
    if (pin1 === pin2) return pin1;
    toast('PINs do not match - try again', 'error');
  }
}
