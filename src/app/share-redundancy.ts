/**
 * Recovery shares are kept on every relay there is (once per account per session): `n` is fixed when an account is made, so
 * one made while a relay was down stays one custodian loss from unrecoverable. Best effort; never delays anybody.
 */
import { getCachedRecoveryShare } from '../core/pin-crypto';
import type { NeuronNode } from '../network/node';
import { refreshShareRedundancy } from '../network/recovery-share';
import { attesterHttpBases } from './attesters';
import type { Log } from './session';
import { signerFor, type WalletAccount } from './wallet';

export class ShareRepair {
  private readonly checked = new Set<string>();

  constructor(private readonly node: Pick<NeuronNode, 'getKnownRelays' | 'ledger'>, private readonly log: Log) {}

  repair(accountId: string, secret: Uint8Array, enginePriv: string): void {
    if (this.checked.has(accountId)) return;
    this.checked.add(accountId);
    const { network, identityPolicy } = this.node.ledger;
    void refreshShareRedundancy(attesterHttpBases(this.node), { accountId, network, priv: enginePriv, trusted: identityPolicy.trustedAttesters }, secret)
      .then(r => {
        if (r.refreshed) this.log(`Recovery: share redundancy repaired — ${r.reason}`, 'success');
        else if (r.custodians === 0) this.log(`Recovery: share redundancy NOT repaired — ${r.reason}`, 'error');
      })
      .catch(() => { /* retried next session */ });
  }

  /** The only repair for an account that is never recovered: the other callers act on events. */
  async sweep(accounts: readonly WalletAccount[]): Promise<void> {
    for (const acc of accounts) {
      const cached = await getCachedRecoveryShare(acc.pub);
      if (cached) this.repair(acc.pub, cached, signerFor(acc).priv);
    }
  }
}
