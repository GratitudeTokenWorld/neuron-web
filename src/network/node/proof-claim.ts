/**
 * G2 — claim a payment or NFT from a proof packet instead of pulling the
 * sender's chain (~3.4 KB flat; sim/counterparty.ts). The ledger verifies it
 * and registers JUST the send; then the normal challenge-window claim runs.
 *
 * The flow (what is fetched, registered, persisted or refused) lives here; the
 * archive queries and ledger calls are injected.
 */
import type { Block as EngineBlock } from '../../engine/core/block';
import type { CounterpartyPacket, MintProof } from '../../engine/core/counterparty-proof';

export interface ProofClaimDeps {
  /** SAFETY GATE: our head for `pub` is at least the archives'. */
  ownChainIsCurrent(pub: string): Promise<boolean>;
  fetchHeadProof(senderId: string, sendBlockHash: string): Promise<CounterpartyPacket | null>;
  fetchMintProof(tokenId: string): Promise<MintProof | null>;
  hasNftInfo(tokenId: string): boolean;
  registerVerifiedMint(mint: MintProof, tokenId: string): { ok: boolean; error?: string };
  registerVerifiedSend(packet: CounterpartyPacket, recipientPub: string): { ok: boolean; error?: string; fork?: EngineBlock };
  /** Persist a proof-registered block: nothing else rebuilds it after a reload. */
  saveEngineBlock(block: EngineBlock): Promise<void>;
  /** The normal challenge-window claim, which also hears the sender's shard for evidence against it. */
  autoReceive(sendBlock: EngineBlock): Promise<void>;
}

/**
 * True ⇒ handled (claimed, already claimed, or deferred because our own head
 * is stale — the 60 s backstop retries once we have caught up). False ⇒ the
 * caller should fall back to the chain pull.
 */
export async function claimViaProofWith(
  deps: ProofClaimDeps, recipientPub: string, senderId: string, sendBlockHash: string,
): Promise<boolean> {
  try {
    // Stale own-head: report "handled" so the caller does NOT chain-pull.
    if (!(await deps.ownChainIsCurrent(recipientPub))) return true;
    const packet = await deps.fetchHeadProof(senderId, sendBlockHash);
    if (!packet || packet.sendBlock.hash !== sendBlockHash) return false;

    // An NFT also needs its verified MINT record (on the minter's chain),
    // fetched BEFORE registering the transfer or it claims as an empty tile.
    const tokenId = packet.sendBlock.tokenId;
    if (packet.sendBlock.type === 'nft-send') {
      if (!tokenId) return false;
      if (!deps.hasNftInfo(tokenId)) {
        const mint = await deps.fetchMintProof(tokenId);
        if (!mint) return false;                                  // fall back to the chain pull
        if (!deps.registerVerifiedMint(mint, tokenId).ok) return false;
        // Persist: nothing else rebuilds it after a reload (restored in start()).
        await deps.saveEngineBlock(mint.mintBlock).catch(() => {});
      }
    }

    const reg = deps.registerVerifiedSend(packet, recipientPub);
    // At once, not with the next save: a freeze lives in memory, and only the stored pair freezes the payer again after a restart.
    if (reg.fork) await deps.saveEngineBlock(reg.fork).catch(() => {});
    if (!reg.ok) return reg.error === 'already claimed'; // claimed ⇒ nothing left to do
    // Persist the proven send — the only evidence the sender gave it up; without
    // it a reload hands an NFT back to them.
    await deps.saveEngineBlock(packet.sendBlock).catch(() => {});
    await deps.autoReceive(packet.sendBlock);
    return true;
  } catch { return false; }
}

/**
 * The own-head safety gate's decision: claiming while behind the archives'
 * `headIndex` forks OUR OWN chain, which freezes the account as a
 * double-spender (SUPERNODE.md → headIndex). No local head counts as -1.
 */
export function ownHeadIsCurrent(archiveHeadIndex: number, localHeadIndex: number | undefined): boolean {
  return !(archiveHeadIndex > (localHeadIndex ?? -1));
}
