import { describe, it, expect, vi } from 'vitest';
import type { Block as EngineBlock } from '../../engine/core/block';
import type { CounterpartyPacket, MintProof } from '../../engine/core/counterparty-proof';
import { claimViaProofWith, ownHeadIsCurrent, type ProofClaimDeps } from './proof-claim';

const SEND = 'send-hash';
const sendBlock = (over: Partial<EngineBlock> = {}) => ({ hash: SEND, type: 'send', ...over }) as unknown as EngineBlock;
const packetOf = (b: EngineBlock) => ({ sendBlock: b }) as unknown as CounterpartyPacket;
const mintProof = { mintBlock: { hash: 'mint-hash' } } as unknown as MintProof;

function harness(over: Partial<ProofClaimDeps> = {}) {
  const calls: string[] = [];
  const deps: ProofClaimDeps = {
    ownChainIsCurrent: async () => true,
    fetchHeadProof: async () => packetOf(sendBlock()),
    fetchMintProof: async () => mintProof,
    hasNftInfo: () => false,
    registerVerifiedMint: () => { calls.push('mint'); return { ok: true }; },
    registerVerifiedSend: () => { calls.push('send'); return { ok: true }; },
    saveEngineBlock: async (b) => { calls.push(`save:${b.hash}`); },
    autoReceive: async () => { calls.push('claim'); },
    ...over,
  };
  return { deps, calls };
}

describe('claimViaProofWith', () => {
  it('a verified send is registered, persisted, then claimed — in that order', async () => {
    const { deps, calls } = harness();
    expect(await claimViaProofWith(deps, 'me', 'sender', SEND)).toBe(true);
    expect(calls).toEqual(['send', `save:${SEND}`, 'claim']);
  });

  it('a stale own head is "handled" (no chain pull) and registers nothing', async () => {
    const fetchHeadProof = vi.fn();
    const { deps, calls } = harness({ ownChainIsCurrent: async () => false, fetchHeadProof });
    expect(await claimViaProofWith(deps, 'me', 'sender', SEND)).toBe(true);
    expect(fetchHeadProof).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('no packet, or a packet for a DIFFERENT send, refuses and falls back', async () => {
    expect(await claimViaProofWith(harness({ fetchHeadProof: async () => null }).deps, 'me', 's', SEND)).toBe(false);
    const other = harness({ fetchHeadProof: async () => packetOf(sendBlock({ hash: 'other' })) });
    expect(await claimViaProofWith(other.deps, 'me', 's', SEND)).toBe(false);
    expect(other.calls).toEqual([]);
  });

  it('a ledger refusal registers nothing further; "already claimed" counts as handled', async () => {
    const refused = harness({ registerVerifiedSend: () => ({ ok: false, error: 'bad proof' }) });
    expect(await claimViaProofWith(refused.deps, 'me', 's', SEND)).toBe(false);
    expect(refused.calls).toEqual([]);
    const done = harness({ registerVerifiedSend: () => ({ ok: false, error: 'already claimed' }) });
    expect(await claimViaProofWith(done.deps, 'me', 's', SEND)).toBe(true);
    expect(done.calls).toEqual([]);
  });

  it('a payer shown to have signed two blocks in one place: the second is on disk before the refusal, for it freezes them again', async () => {
    const shown = harness({ registerVerifiedSend: () => ({ ok: false, error: 'sender equivocated', fork: sendBlock({ hash: 'second' }) }) });
    expect(await claimViaProofWith(shown.deps, 'me', 's', SEND)).toBe(false);
    expect(shown.calls).toEqual(['save:second']);
  });

  it('an NFT registers + persists its verified mint BEFORE the transfer', async () => {
    const nft = sendBlock({ type: 'nft-send', tokenId: 't1' } as Partial<EngineBlock>);
    const { deps, calls } = harness({ fetchHeadProof: async () => packetOf(nft) });
    expect(await claimViaProofWith(deps, 'me', 's', SEND)).toBe(true);
    expect(calls).toEqual(['mint', 'save:mint-hash', 'send', `save:${SEND}`, 'claim']);
  });

  it('an NFT whose mint is already known skips the mint fetch', async () => {
    const nft = sendBlock({ type: 'nft-send', tokenId: 't1' } as Partial<EngineBlock>);
    const fetchMintProof = vi.fn();
    const { deps, calls } = harness({ fetchHeadProof: async () => packetOf(nft), hasNftInfo: () => true, fetchMintProof });
    expect(await claimViaProofWith(deps, 'me', 's', SEND)).toBe(true);
    expect(fetchMintProof).not.toHaveBeenCalled();
    expect(calls[0]).toBe('send');
  });

  it('an NFT with no token id, no mint proof, or a refused mint is refused before the transfer', async () => {
    const noToken = harness({ fetchHeadProof: async () => packetOf(sendBlock({ type: 'nft-send' } as Partial<EngineBlock>)) });
    expect(await claimViaProofWith(noToken.deps, 'me', 's', SEND)).toBe(false);
    const nft = sendBlock({ type: 'nft-send', tokenId: 't1' } as Partial<EngineBlock>);
    const noMint = harness({ fetchHeadProof: async () => packetOf(nft), fetchMintProof: async () => null });
    expect(await claimViaProofWith(noMint.deps, 'me', 's', SEND)).toBe(false);
    expect(noMint.calls).toEqual([]);
    const badMint = harness({ fetchHeadProof: async () => packetOf(nft), registerVerifiedMint: () => ({ ok: false }) });
    expect(await claimViaProofWith(badMint.deps, 'me', 's', SEND)).toBe(false);
    expect(badMint.calls).toEqual([]);
  });

  it('a failed save does not abort the claim; a thrown fetch falls back', async () => {
    const { deps, calls } = harness({ saveEngineBlock: async () => { throw new Error('idb'); } });
    expect(await claimViaProofWith(deps, 'me', 's', SEND)).toBe(true);
    expect(calls).toEqual(['send', 'claim']);
    const thrown = harness({ fetchHeadProof: async () => { throw new Error('net'); } });
    expect(await claimViaProofWith(thrown.deps, 'me', 's', SEND)).toBe(false);
  });
});

describe('ownHeadIsCurrent', () => {
  it('behind the archive is not current; level or ahead is; no head counts as -1', () => {
    expect(ownHeadIsCurrent(5, 4)).toBe(false);
    expect(ownHeadIsCurrent(5, 5)).toBe(true);
    expect(ownHeadIsCurrent(5, 6)).toBe(true);
    expect(ownHeadIsCurrent(-1, undefined)).toBe(true);
    expect(ownHeadIsCurrent(0, undefined)).toBe(false);
  });
});
