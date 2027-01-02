/**
 * Which gossiped blocks this node takes at all (ARCHITECTURE §6.1). A shard's topic carries everybody in it; what is
 * held, stored and replayed at each start must stay O(own + followed), so the question is asked before a signature is
 * checked. Anything refused here leaves no trace.
 */
import type { Block as EngineBlock } from '../../engine/core/block';
import { attestedOpenText } from '../../engine/core/open-identity';
import { MAX_SUBS_PER_PARENT } from '../../engine/core/sub-accounts';
import type { EngineLedger } from '../../ledger/engine-ledger';

/** How long the blocks of an account whose chain was asked for are let in; once its first is held, no limit applies. ASSUMED. */
export const ASKED_MS = 5 * 60_000;
/** How long a stranger's shard is heard after each payment from it or pull, for proof of a double spend: the claim waits seconds, a relay that is away minutes. ASSUMED. */
export const FOREIGN_SHARD_MS = 15 * 60_000;
/** Accounts asked for at once; the oldest goes first, and the minute's check asks again. ASSUMED. */
export const MAX_ASKED = 256;
/** Times the relays are asked, for one pull, who is behind a device: its key is free and may sign any number of first blocks. ASSUMED. */
export const HUMAN_QUESTIONS = 3;

export interface InterestHost {
  isLocal(pub: string): boolean;
  isHeld(pub: string): boolean;
}

export class Interest {
  /** Oldest first. An entry goes after ASKED_MS, or as the oldest past MAX_ASKED. */
  private readonly asked = new Map<string, { until: number; questions: number }>();

  constructor(private readonly host: InterestHost) {}

  /** Called by every pull, before it. Our own accounts and chains already held need no entry. */
  ask(pub: string, now = Date.now()): void {
    for (const [p, a] of this.asked) if (a.until <= now) this.asked.delete(p);
    if (this.host.isLocal(pub) || this.host.isHeld(pub)) return;
    this.asked.delete(pub);
    this.asked.set(pub, { until: now + ASKED_MS, questions: HUMAN_QUESTIONS });
    if (this.asked.size > MAX_ASKED) this.asked.delete(this.asked.keys().next().value!);
  }

  /** 'chain': a block of a chain we hold or want to. 'inbound': a transfer to us, which only wakes the normal claim. */
  wants(block: EngineBlock, now = Date.now()): 'chain' | 'inbound' | undefined {
    const pub = block.accountId;
    if (this.host.isLocal(pub) || this.host.isHeld(pub)) return 'chain';
    if ((this.asked.get(pub)?.until ?? 0) > now) return 'chain';
    if (block.type === 'sub-open' && block.parent && this.host.isLocal(block.parent)) return 'chain';
    if ((block.type === 'send' || block.type === 'nft-send') && block.recipient && this.host.isLocal(block.recipient)) return 'inbound';
    return undefined;
  }

  /** May the relays be asked once more who is behind `pub`? Counted. */
  mayQuestion(pub: string): boolean {
    const a = this.asked.get(pub);
    return !!a && a.questions-- > 0;
  }

  clear(): void { this.asked.clear(); }
  get size(): number { return this.asked.size; }
}

export interface HumanHost {
  ledger: Pick<EngineLedger, 'getAccountHead' | 'getAccountChain' | 'subAccountsOf' | 'identityPolicy'>;
  isLocal(pub: string): boolean;
  /** Each relay's genesis blocks of these accounts, unverified (account-resolver.ts → fetchProviderGenesis). */
  genesis(pubs: string[]): Promise<string[][]>;
}

/** Is there still room for this foreign device beside its main's others? Asked in the same step as the block is held: what passed earlier may have waited beside many more. */
export function deviceFits(genesis: EngineBlock, { ledger, isLocal }: Pick<HumanHost, 'ledger' | 'isLocal'>): boolean {
  const main = genesis.parent;
  return genesis.type !== 'sub-open' || !main || isLocal(genesis.accountId) || isLocal(main) || !!ledger.getAccountHead(genesis.accountId)
    || ledger.subAccountsOf(main).length < MAX_SUBS_PER_PARENT;
}

/**
 * May a chain that begins with `genesis` be held here? An open carries its own attestations, which the ledger checks. A
 * foreign device's first block names as its main whatever key signed it, and keys are free: it counts once that main's
 * attested open is shown, and no more devices a main than relays archive (deviceFits). A rule of this node, never of `addBlock`:
 * there it would differ by what each node holds, and fork them.
 */
export async function humanShown(genesis: EngineBlock, host: HumanHost, mayAsk: () => boolean = () => true): Promise<boolean> {
  const { ledger } = host, main = genesis.parent;
  if (genesis.type !== 'sub-open' || !main) return true;
  if (host.isLocal(genesis.accountId) || host.isLocal(main) || ledger.getAccountHead(genesis.accountId)) return true;
  if (!deviceFits(genesis, host)) return false;
  return ledger.getAccountChain(main)[0]?.type === 'open'
    || (mayAsk() && (await host.genesis([main])).flat().some(text => attestedOpenText(text, main, ledger.identityPolicy)));
}
