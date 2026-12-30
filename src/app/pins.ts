/**
 * The PIN of each account on this device: checked against the account's verifier, with a growing wait after wrong ones,
 * and then good for five minutes. What it opens is kept with it, because sealing the keys anew needs the PIN's own bits.
 * No DOM: who asks for the PIN is the caller's business.
 */
import { openBlobPin } from '../core/face-store';
import { checkPinLockout, type PinFactor, recordPinFailure, recordPinSuccess } from '../core/pin-crypto';
import type { NeuronNode } from '../network/node';
import { NeuronError } from './errors';
import type { Wallet, WalletAccount } from './wallet';

export const PIN_OPEN_MS = 5 * 60 * 1000;

/** 'none': the account has no PIN. 'open': entered less than five minutes ago. 'locked': too many wrong ones. */
export type PinState = { is: 'none' | 'open' | 'needed' } | { is: 'locked'; retryAfterMs: number };

export class Pins {
  private readonly opened = new Map<string, PinFactor & { expiry: number }>();

  constructor(private readonly wallet: Wallet, private readonly node: Pick<NeuronNode, 'net'>) {}

  current(pub: string): PinFactor | null {
    const e = this.opened.get(pub);
    if (!e || e.expiry < Date.now()) { this.opened.delete(pub); return null; }
    return e;
  }

  keep(pub: string, pin: PinFactor): void { this.opened.set(pub, { ...pin, expiry: Date.now() + PIN_OPEN_MS }); }

  forget(pub?: string): void { if (pub) this.opened.delete(pub); else this.opened.clear(); }

  async state(pub: string): Promise<PinState> {
    if (!await this.verifierOf(this.wallet.get(pub))) return { is: 'none' };
    if (this.current(pub)) return { is: 'open' };
    const lock = await checkPinLockout(pub);
    return lock.locked ? { is: 'locked', retryAfterMs: lock.remainingMs } : { is: 'needed' };
  }

  /** Throws WRONG_PIN; with `retryAfterMs` if it is locked for that long. */
  async unlock(pub: string, pin: string): Promise<void> {
    const v = await this.verifierOf(this.wallet.get(pub));
    if (!v) return;
    const lock = await checkPinLockout(pub);
    if (lock.locked) throw new NeuronError('WRONG_PIN', 'PIN locked', lock.remainingMs);
    const open = await openBlobPin(v, pin);
    if (open) {
      await recordPinSuccess(pub);
      this.keep(pub, open);
      return;
    }
    const s = await recordPinFailure(pub), wait = s.lockedUntil - Date.now();   // this device's own count (D8)
    throw new NeuronError('WRONG_PIN', `Wrong PIN (attempt ${s.failedAttempts}) - try again`, wait > 0 ? wait : undefined);
  }

  /** Before anything the PIN guards. */
  async require(pub: string): Promise<void> {
    const s = await this.state(pub);
    if (s.is !== 'none' && s.is !== 'open') throw new NeuronError('PIN_REQUIRED', 'Enter the PIN of this account first', 'retryAfterMs' in s ? s.retryAfterMs : undefined);
  }

  /** A wallet entry without them (a key brought back while no relay answered) gets them from the account's sealed record, once. */
  private async verifierOf(acc: WalletAccount): Promise<{ pinSalt: string; pinVerifier: string } | null> {
    if (!acc.pinSalt || !acc.pinVerifier) {
      const blob = await this.node.net.loadKeyBlob(acc.pub) || await this.node.net.findKeyBlobByUsername(acc.username, acc.pub);
      if (!blob?.pinSalt || !blob.pinVerifier) return null;
      Object.assign(acc, { pinSalt: String(blob.pinSalt), pinVerifier: String(blob.pinVerifier) });
      await this.wallet.save();
    }
    return { pinSalt: acc.pinSalt!, pinVerifier: acc.pinVerifier! };
  }
}
