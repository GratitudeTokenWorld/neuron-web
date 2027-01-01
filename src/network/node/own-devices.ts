/**
 * The owner's side of its devices (engine/core/sub-accounts.ts): a phone, a server, or what another browser added has a key of its own, so
 * nothing here tells the owner of it. Relays name them; each is taken only on the owner's own signature in its first block. Without this an
 * account recovered on a new computer could not cut off the phone it lost.
 */
import type { Block } from '../../engine/core/block';
import { blockFromBase64 } from '../../engine/core/block-codec';
import { verifyBlock } from '../../engine/core/block';
import { subOpenError } from '../../engine/core/sub-accounts';
import type { EngineLedger } from '../../ledger/engine-ledger';

export interface OwnDevicesHost {
  ledger: Pick<EngineLedger, 'subParentOf' | 'network'>;
  isLocal(pub: string): boolean;
  /** Each relay's genesis blocks of these accounts, unverified (account-resolver.ts → fetchProviderGenesis). */
  genesis(pubs: string[]): Promise<string[][]>;
  take(block: Block): Promise<void>;
  /** Pull the device's chain and hear of its later blocks. */
  follow(pub: string): void;
}

/** ASSUMED. Long beside the minute's check, short for a person waiting to cut off a lost phone. */
export const ASK_AGAIN_MS = 5 * 60_000;

export class OwnDevices {
  /** Devices followed since the start: at most the sixteen a main account may have, for each account here. */
  private readonly followed = new Set<string>();
  /** Names nothing was shown for, and when they were asked: a relay that makes names up would else cost a question every minute. Gone after ASK_AGAIN_MS. */
  private readonly unshown = new Map<string, number>();
  constructor(private readonly host: OwnDevicesHost) {}

  /** `named`: what relays say are devices of `main`. `sure`: approved here just now, so asked for again at once. */
  async learn(main: string, named: readonly string[], sure = false, now = Date.now()): Promise<void> {
    const { ledger } = this.host;
    const fresh = [...new Set(named)].filter(d => !this.host.isLocal(d) && !this.followed.has(d));
    for (const [d, at] of this.unshown) if (now - at >= ASK_AGAIN_MS) this.unshown.delete(d);
    const unknown = fresh.filter(d => ledger.subParentOf(d) === undefined && (sure || !this.unshown.has(d))), wanted = new Set(unknown);
    for (const text of unknown.length ? (await this.host.genesis(unknown)).flat() : []) {
      try {
        const b = blockFromBase64(text);
        if (!wanted.has(b.accountId) || b.parent !== main || subOpenError(b, ledger.network) !== undefined || !verifyBlock(b)) continue;
        wanted.delete(b.accountId);
        await this.host.take(b);
      } catch { /* not a block: another relay may have it */ }
    }
    if (!sure) for (const d of wanted) this.unshown.set(d, now);
    for (const d of fresh) {
      if (ledger.subParentOf(d) !== main) continue;
      this.followed.add(d);
      this.host.follow(d);
    }
  }
}
