/**
 * Every path by which a local account claims what was sent to it — the live
 * challenge-window claim, the 20 s fallback sweep, offline-transfer discovery
 * from the archives, and the G2 proof claim — behind ONE safety gate
 * (ownChainIsCurrent). Owns no state: it acts on the host's ledger, network
 * and local keys, which the node owns.
 */
import type { KeyPair } from '../../core/crypto';
import type { Block as EngineBlock } from '../../engine/core/block';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { Libp2pNetwork } from '../libp2p-network';
import { CHALLENGE_WINDOW_MS } from '../../ledger/engine-ledger';
import { engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { fetchPendingSends, fetchHeadProof, fetchMintProof, SENDS_NAMED_MAX, type PendingSendsResult } from '../account-resolver';
import { claimViaProofWith, ownHeadIsCurrent } from './proof-claim';
import { gated, type OwnWriteGate } from './own-writes';
import { FOREIGN_SHARD_MS } from './interest';

export interface ClaimHost {
  ledger: Pick<EngineLedger,
    | 'isEquivocated' | 'createReceive' | 'createReceiveNft' | 'addBlock'
    | 'unshownClaims' | 'getUnclaimedForAccount' | 'getUnclaimedNftsForAccount' | 'transferSettled' | 'getAccountHead'
    | 'getAccountChain' | 'getNftInfo' | 'registerVerifiedMint' | 'registerVerifiedSend' | 'getShardOf' | 'getBlock' | 'network'>;
  net: Pick<Libp2pNetwork, 'publishEngineBlock' | 'saveEngineBlock' | 'watchEngineShard'>;
  /** Keyed by engine accountId; app keys (the engine signer is derived). */
  localKeys: ReadonlyMap<string, KeyPair>;
  /** Archive query bases. */
  bases(): string[];
  /** Pull an account's chain tail from its shard's holders. */
  /** `sendHash`: the payment the chain is pulled for. */
  resync(accountId: string, sendHash?: string): void;
  emit(event: string, data: unknown): void;
  /** A timer that a stop() ends. */
  later(fn: () => void, ms: number): void;
  /** A block registered from a proof: somebody else published it. */
  fromOthers?(block: EngineBlock): void;
  /** Devices of `pub`, as relays name them (own-devices.ts). */
  learnDevices?(pub: string, named: readonly string[]): void;
  /** D21: has a referee recalled or pooled this send? (asked only for sends past the recall horizon) */
  voidedByReferees?(sendHash: string): Promise<boolean>;
  /** A server's rule for its own chain (own-writes.ts); none in the browser. */
  ownWriteGate?(): OwnWriteGate | undefined;
}

/** Times a missing block is sent again to relays that go on saying they lack it, and most blocks at once. A relay that lies costs no more. ASSUMED. */
const SEND_AGAIN = 3, SEND_AGAIN_BLOCKS = 256;

/** Own claims not yet shown here that one look asks about (a recovered device has all it made since its checkpoint): twenty questions. ASSUMED. */
const MAX_UNSHOWN = 1_000;

export class Claims {
  /** Own accounts a relay lacks blocks of: from where, and how often they were sent for it. One entry an own account. */
  private readonly lacking = new Map<string, { whole: number; times: number }>();
  /** Answers a server's gate counted (enough relays stated them); weak, so nothing to sweep. */
  private readonly counted = new WeakSet<PendingSendsResult>();

  /** Transfer to a local account → when its challenge window began here. An entry goes at the sweep that finds the transfer no longer on offer. */
  private readonly windows = new Map<string, number>();

  constructor(private readonly host: ClaimHost) {}

  /** May the sweep claim this? However it came, only once its window is over. */
  private windowOver(hash: string, now = Date.now()): boolean {
    const began = this.windows.get(hash);
    // A clock set back must not hold a payment.
    return began !== undefined && !(now >= began && now - began < CHALLENGE_WINDOW_MS);
  }

  /** What a challenge window is for: a second block in the place of `sender`'s payment at `index` would show meanwhile. */
  private listen(sender: string, index: number): void {
    const { ledger, net } = this.host;
    // Proof of a double spend comes on the sender's shard.
    net.watchEngineShard(ledger.getShardOf(sender), FOREIGN_SHARD_MS);
    // The sender's chain held here ends earlier (the payment was taken by proof): that second block would only wait for its
    // parent, never be compared.
    const head = ledger.getAccountHead(sender);
    if (head && head.index < index) this.host.resync(sender);
  }

  /** The node stops: it hears nobody's shard any more, so what is still on offer waits anew. */
  stopped(): void { this.windows.clear(); }

  /**
   * Recipient-witnessed finality: wait the challenge window, then claim ONLY
   * if the sender hasn't been proven to double-spend. NFTs claim the same way.
   */
  async autoReceiveEngine(block: EngineBlock): Promise<void> {
    const { ledger, net } = this.host;
    if (block.type !== 'send' && block.type !== 'nft-send') return;
    if (!block.recipient) return;
    const appKeys = this.host.localKeys.get(block.recipient); // localKeys is keyed by engine accountId
    if (!appKeys) return; // not addressed to a local account
    if (!this.windows.has(block.hash)) this.windows.set(block.hash, Date.now());
    const signer = engineKeysFromAppPrivate(appKeys.priv);
    const isNft = block.type === 'nft-send';
    const claim = async () => {
      if (ledger.isEquivocated(block.accountId)) return; // sender double-spent → don't honor
      // Refused for now by a server's gate: the entry survives for the sweep, and the refusal cost no request.
      await gated(this.host.ownWriteGate?.(), block.recipient!, async () => {
        // Never claim on a stale own-head (see ownChainIsCurrent); the entry
        // survives for the 20 s sweep.
        if (!(await this.ownChainIsCurrent(block.recipient!))) return;
        if (!isNft && await this.host.voidedByReferees?.(block.hash)) return;
        const result = isNft
          ? await ledger.createReceiveNft(block.recipient!, block.hash, signer)
          : await ledger.createReceive(block.recipient!, block.hash, signer);
        if (result.block) {
          ledger.addBlock(result.block);
          net.publishEngineBlock(result.block);
          if (isNft) this.host.emit('nft:received', { from: block.accountId, to: block.recipient, tokenId: block.tokenId });
          else this.host.emit('auto:received', { from: block.accountId, to: block.recipient, amount: Number(block.amount ?? 0) });
        }
      });
    };
    // Caught: thrown from a timer it would end a server's process. The entry stays for the sweep.
    setTimeout(() => { claim().catch((e: unknown) => console.warn(`[Claims] not claimed yet: ${(e as Error).message}`)); }, CHALLENGE_WINDOW_MS);
    this.listen(block.accountId, block.index);   // beside the claim, which waits for no pull
  }

  // Fallback claim path: the receive events fire once per block hash (gossip
  // dedup), so a missed delivery is never re-emitted. This works off the
  // ledger's unclaimed sends however they arrived. Runs 6 s after start, every
  // 20 s, and 1.5 s after addLocalKey().
  async sweepUnclaimedReceives(): Promise<void> {
    // Never rejects: it runs from timers, where a throw would end a server's process. The next sweep tries again.
    try { await this.sweep(); } catch (e) { console.warn(`[Claims] sweep failed: ${(e as Error).message}`); }
  }

  private async sweep(): Promise<void> {
    const { ledger, net } = this.host;
    const open = new Map([...this.host.localKeys.keys()].flatMap(pub => [
      ...ledger.getUnclaimedForAccount(pub).map(u => [u.sendBlockHash, u.fromPub] as const),
      ...ledger.getUnclaimedNftsForAccount(pub).map(u => [u.nftSendHash, u.fromPub] as const)]));
    for (const hash of this.windows.keys()) if (!open.has(hash)) this.windows.delete(hash);
    // On offer, and no window began here: left from before a restart, as a rule. It begins now; one pull a sender.
    const fresh = new Map<string, number>();
    for (const [hash, sender] of open) {
      if (this.windows.has(hash)) continue;
      this.windows.set(hash, Date.now());
      fresh.set(sender, Math.max(fresh.get(sender) ?? 0, ledger.getBlock(hash)?.index ?? 0));
    }
    if (fresh.size > 0) this.host.later(() => { void this.sweepUnclaimedReceives(); }, CHALLENGE_WINDOW_MS);
    for (const [sender, index] of fresh) this.listen(sender, index);
    for (const [pub, keys] of this.host.localKeys) {
      const signer = engineKeysFromAppPrivate(keys.priv); // localKeys holds app keys; the engine needs engine keys
      // Safety gate (ownChainIsCurrent), checked only when there is work, so
      // the common empty sweep costs nothing.
      const sends = ledger.getUnclaimedForAccount(pub).filter(u => this.windowOver(u.sendBlockHash));
      const nfts = ledger.getUnclaimedNftsForAccount(pub).filter(u => this.windowOver(u.nftSendHash));
      const hasWork = sends.length > 0 || nfts.length > 0;
      const gate = this.host.ownWriteGate?.();
      if (hasWork && !gate && !(await this.ownChainIsCurrent(pub))) continue;
      // A server's gate takes one block per sweep at most: the next waits for this one to reach its relays. It checks
      // the head inside the gate, so a refused write costs no request.
      let current = !gate;
      const isCurrent = async () => current || (current = await this.ownChainIsCurrent(pub));
      let refused = false;
      for (const { sendBlockHash, fromPub, amount } of sends) {
        if (await this.host.voidedByReferees?.(sendBlockHash)) continue;
        const done = await gated(gate, pub, async () => {
          if (!await isCurrent()) return false;
          const result = await ledger.createReceive(pub, sendBlockHash, signer);
          if (result.block) {
            ledger.addBlock(result.block);
            net.publishEngineBlock(result.block);
            this.host.emit('auto:received', { from: fromPub, to: pub, amount });
          }
          return true;
        });
        if (!done) { refused = true; break; }
      }
      if (refused) continue;
      // NFTs too — needed for same-node transfers, since a node gets none of its own gossip.
      for (const { nftSendHash, fromPub, tokenId } of nfts) {
        const done = await gated(gate, pub, async () => {
          if (!await isCurrent()) return false;
          const result = await ledger.createReceiveNft(pub, nftSendHash, signer, tokenId);
          if (result.block) {
            ledger.addBlock(result.block);
            net.publishEngineBlock(result.block);
            this.host.emit('nft:received', { from: fromPub, to: pub, tokenId });
          }
          return true;
        });
        if (!done) break;
      }
    }
  }

  /**
   * Offline-transfer discovery: ask the archives which sends are addressed to
   * `pub` and claim each unknown one via proof (chain pull as fallback) — how a
   * recipient that was offline, or a recovered device, finds them. A hint only.
   */
  async checkPendingInbound(pub: string): Promise<void> {
    const { ledger } = this.host;
    try {
      const unshown = ledger.unshownClaims(pub), from = unshown.length > MAX_UNSHOWN ? Math.floor(Math.random() * (unshown.length - MAX_UNSHOWN)) : 0;
      const pages = Array.from({ length: Math.max(1, Math.ceil(Math.min(unshown.length, MAX_UNSHOWN) / SENDS_NAMED_MAX)) },
        (_, i) => unshown.slice(from + i * SENDS_NAMED_MAX, from + (i + 1) * SENDS_NAMED_MAX));
      let pending = await fetchPendingSends(this.host.bases(), pub, ledger.network, undefined, undefined, pages[0]);
      this.sendWhatRelaysLack(pub, pending.whole);
      if (pending.devices) this.host.learnDevices?.(pub, pending.devices);
      // A server counts a head only from enough relays (ownChainIsCurrent): asked once here, for every send below.
      const gate = this.host.ownWriteGate?.();
      if (gate && pending.sends.length > 0) {
        const stated = await gate.relayHeadIndex(pub).catch(() => undefined);
        if (stated === undefined) return;
        pending = { ...pending, headIndex: Math.max(pending.headIndex, stated) };
        this.counted.add(pending);
      }
      // SAFETY GATE (see ownChainIsCurrent): behind the archive ⇒ resync and let
      // the 60 s backstop claim once current.
      if (!ownHeadIsCurrent(pending.headIndex, ledger.getAccountHead(pub)?.index)) {
        this.host.resync(pub);
        return;
      }
      const sends = new Map(pending.sends.map(h => [h.blockHash, h]));
      for (const page of pages.slice(1)) {
        for (const h of (await fetchPendingSends(this.host.bases(), pub, ledger.network, undefined, undefined, page)).sends) sends.set(h.blockHash, h);
      }
      for (const h of sends.values()) {
        // Claimed or on offer ⇒ nothing for a proof to add. A send we merely
        // HOLD may spend credit still pending here (D16): its proof releases it.
        if (ledger.transferSettled(h.blockHash)) continue;
        // The gate is re-checked against the answer we already hold, so a claim
        // costs no extra archive round trip (one per send, before).
        if (!await this.claimViaProof(pub, h.sender, h.blockHash, pending)) this.host.resync(h.sender, h.blockHash);
      }
    } catch { /* best-effort — the 60s backstop retries */ }
  }

  /**
   * Gossip promises nothing: a new account's first block goes out before the relays have joined its shard's topic, and nobody
   * sends it again. Without it the relay has no such account: it can neither be paid nor store, and loses its face slot.
   */
  private sendWhatRelaysLack(pub: string, whole: number | undefined): void {
    if (whole === undefined || !this.host.localKeys.has(pub)) return;
    const missing = this.host.ledger.getAccountChain(pub).filter(b => b.index > whole);
    if (missing.length === 0) { this.lacking.delete(pub); return; }
    const before = this.lacking.get(pub), times = before?.whole === whole ? before.times + 1 : 1;
    this.lacking.set(pub, { whole, times });
    if (times > SEND_AGAIN) return;
    console.log(`[Claims] a relay has ${pub.slice(0, 12)}… only through #${whole}: sent again from there`);
    for (const b of missing.slice(0, SEND_AGAIN_BLOCKS)) this.host.net.publishEngineBlock(b);
  }

  /**
   * G2 — claim a payment or NFT from a proof packet instead of pulling the
   * sender's chain (proof-claim.ts). False ⇒ the caller should fall back to
   * the chain pull. `pending` is an archive answer for `recipientPub` the
   * caller already fetched; the own-head gate then reuses it instead of asking again.
   */
  claimViaProof(
    recipientPub: string, senderId: string, sendBlockHash: string, pending?: PendingSendsResult,
  ): Promise<boolean> {
    const { ledger, net } = this.host;
    return claimViaProofWith({
      ownChainIsCurrent: (pub) => this.ownChainIsCurrent(pub, pub === recipientPub ? pending : undefined),
      fetchHeadProof: (sender, hash) => fetchHeadProof(this.host.bases(), sender, hash, ledger.network),
      fetchMintProof: (tokenId) => fetchMintProof(this.host.bases(), tokenId, ledger.network),
      hasNftInfo: (tokenId) => !!ledger.getNftInfo(tokenId),
      registerVerifiedMint: (mint, tokenId) => ledger.registerVerifiedMint(mint, tokenId),
      registerVerifiedSend: (packet, recipient) => ledger.registerVerifiedSend(packet, recipient),
      saveEngineBlock: (block) => net.saveEngineBlock(block).then(() => this.host.fromOthers?.(block)),
      autoReceive: (block) => this.autoReceiveEngine(block),
    }, recipientPub, senderId, sendBlockHash);
  }

  /**
   * SAFETY GATE for every claim path: true iff our head for `pub` is at least
   * the archives' (`headIndex`). Claiming while behind forks OUR OWN chain,
   * which freezes the account as a double-spender (SUPERNODE.md → headIndex).
   * Behind ⇒ resync and refuse. No relay answering ⇒ permissive in the browser, or claims
   * deadlock; a server (its gate) refuses unless enough relays answer, since it writes unwatched.
   * `pending`: an answer for `pub` already in hand — checked against the CURRENT
   * local head, so it is the same decision without the round trip.
   * `unwatched`: a write nobody asked for just now, which can wait for a relay in the browser too.
   */
  async ownChainIsCurrent(pub: string, pending?: PendingSendsResult, unwatched = false): Promise<boolean> {
    const { ledger } = this.host;
    const gate = this.host.ownWriteGate?.();
    if (gate) {
      // An answer in hand counts only if the gate counted it: a bare one cannot say how many relays stated it.
      const headIndex = pending && this.counted.has(pending) ? pending.headIndex : await gate.relayHeadIndex(pub).catch(() => undefined);
      if (headIndex === undefined) return false;
      if (ownHeadIsCurrent(headIndex, ledger.getAccountHead(pub)?.index)) return true;
      this.host.resync(pub);
      return false;
    }
    try {
      const { headIndex } = pending ?? await fetchPendingSends(this.host.bases(), pub, ledger.network);
      if (!ownHeadIsCurrent(headIndex, ledger.getAccountHead(pub)?.index)) {
        this.host.resync(pub);
        return false;
      }
      return true;
    } catch { return !unwatched; }
  }
}
