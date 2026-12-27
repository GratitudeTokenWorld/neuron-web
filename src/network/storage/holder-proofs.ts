/**
 * What holders have proven about who they are: the human behind each key and
 * the backing keys it belongs to (engine/content/holder-proof.ts). Nearly every
 * holder is known from a relay page only, so its genesis is asked for by name
 * (`GET /providers?pub=…`) and checked here — a relay can only leave a holder
 * uncounted, and any other relay undoes that.
 *
 * A human is remembered for as long as the holder is (`sweep`), and saved with
 * the files it holds; so is a device's revoke by its own main, which makes it
 * count for nothing (storage-node.md §3): permanent, and ranked by no time. A
 * group only while the holder keeps naming it: a backing key can leak, and one
 * remembered for ever joined its victims for ever (S68).
 */

import type { QuorumPolicy } from '../../engine/core/attestation';
import { checkpointPolicyFrom } from '../../engine/core/checkpoint';
import { subCutBlockError } from '../../engine/core/sub-cut';
import { verifyBlock, type Block } from '../../engine/core/block';
import { blockFromBase64 } from '../../engine/core/block-codec';
import { MAX_OPEN_TEXT_CHARS } from '../../engine/core/open-identity';
import { genesisOwner, provenGroups, shownHuman, MAX_BACKINGS, type GenesisOwner } from '../../engine/content/holder-proof';
import type { SignedPresence } from '../../engine/content/presence';
import { MAX_OFFLINE_MS } from '../../engine/content/provider-ledger';

/** Groups remembered per holder. Past it none is added: that only leaves the holder's own keys unmerged. */
export const MAX_GROUPS_PER_HOLDER = 2 * MAX_BACKINGS;
/** How old a saved time may get. Under a lease, or a restart would split a holder whose next beacon arrives without its groups. */
const SAVE_EVERY_MS = MAX_OFFLINE_MS / 2;

/** One holder's proofs as saved with a tracked file; each group with the time of the holder's last beacon that proved it. */
export interface HolderProof { human?: string; groups?: Record<string, number>; cut?: true }

export class HolderProofs {
  private readonly humans = new Map<string, string>();
  /** holder → group → its newest beacon that proved it, on the HOLDER's clock. */
  private readonly groups = new Map<string, Map<string, number>>();
  /** Newest beacon of each holder whose group signatures were checked: every relay serves every beacon, and one check is enough. */
  private readonly checked = new Map<string, number>();
  /** Devices whose own main signed a `sub-revoke` of them, seen in a relay's answer. */
  private readonly cut = new Set<string>();

  constructor(private readonly deps: {
    network: () => string;
    identityPolicy: () => QuorumPolicy | undefined;
    /** The genesis of a chain held here, which the ledger has already checked. */
    heldGenesis: (pub: string) => Block | undefined;
    /**
     * Something new is known about `pub` — also when a mere lookup found it,
     * because the main's chain has reached this ledger meanwhile. What was
     * inferred without it is wrong: one human's devices would stay so many copies.
     */
    onProven: (pub: string) => void;
    /** The holder still names its groups: what is saved about it has grown old. */
    onRenewed: (pub: string) => void;
    /** When the holder signed its newest beacon still held; undefined when it is silent. */
    newestBeaconOf: (pub: string) => number | undefined;
    /** Has `main` revoked `sub` on a main chain held here (EngineLedger.revokedBy)? */
    heldCut?: (sub: string, main: string) => boolean;
  }) {}

  /** The attested human behind a key, or undefined while nobody has shown it (D33.2). */
  humanOf(pub: string): string | undefined {
    return this.humans.get(pub) ?? this.resolve(pub, () => undefined);
  }

  /** The human behind a holder that may count as a copy: none for a device its main has cut. */
  countedHumanOf(pub: string): string | undefined {
    return this.isCut(pub) ? undefined : this.humanOf(pub);
  }

  /** Did the device's own main revoke it — on a chain held here, or in a block a relay served? */
  isCut(pub: string): boolean {
    if (this.cut.has(pub)) return true;
    const main = this.parentOf(pub);
    return main !== undefined && !!this.deps.heldCut?.(pub, main);
  }

  /** A shown device: a revoke of it can only come later, so it is worth asking about again. */
  isDevice(pub: string): boolean {
    return this.parentOf(pub) !== undefined;
  }

  private parentOf(pub: string, served?: (id: string) => GenesisOwner | undefined): string | undefined {
    const held = this.deps.heldGenesis(pub);
    if (held) return held.type === 'sub-open' ? held.parent : undefined;
    const known = this.humans.get(pub);
    if (known !== undefined) return known === pub ? undefined : known;
    return served?.(pub)?.parent;
  }

  /**
   * The groups this holder belongs to: it has signed no beacon more than a lease
   * newer than its last one that proved the group. Its own two times, so an
   * owner that was away, or a holder that is silent, splits nobody.
   */
  groupsOf(pub: string): string[] {
    const held = this.groups.get(pub);
    if (!held) return [];
    const newest = Math.max(this.deps.newestBeaconOf(pub) ?? -Infinity, this.checked.get(pub) ?? -Infinity);
    // Deleted, not hidden: once that beacon has aged out, nothing here would say that the group lapsed.
    for (const [g, at] of [...held]) if (newest - at > MAX_OFFLINE_MS) held.delete(g);
    if (held.size === 0) this.groups.delete(pub);
    return [...held.keys()];
  }

  private resolve(pub: string, served: (id: string) => GenesisOwner | undefined): string | undefined {
    const human = shownHuman(pub, id => {
      const held = this.deps.heldGenesis(id);
      if (held) return { parent: held.type === 'sub-open' ? held.parent : undefined };
      const known = this.humans.get(id);
      if (known !== undefined) return { parent: known === id ? undefined : known };
      return served(id);
    });
    if (human !== undefined) {
      for (const id of new Set([pub, human])) {
        if (this.humans.get(id) === human) continue;
        this.humans.set(id, human);
        this.deps.onProven(id);
      }
    }
    return human;
  }

  /**
   * Check the genesis blocks each relay served (one list per relay) for the
   * accounts asked about; returns how many are newly shown. ONE block per relay
   * and account is tried — an archive serves one — so however many false ones a
   * relay sends, they cost one check and never displace another relay's genuine one.
   */
  ingest(answers: readonly (readonly string[])[], asked: readonly string[]): number {
    const policy = this.deps.identityPolicy();
    if (!policy) return 0;
    const byAccount = new Map<string, Map<string, Block>>();
    const revokes = new Map<string, Block[]>();
    const wanted = new Set(asked);
    for (const texts of answers) {
      const named = new Set<string>();
      const revoked = new Set<string>();
      for (const text of texts) {
        if (typeof text !== 'string' || text.length > MAX_OPEN_TEXT_CHARS) continue;
        let block: Block;
        try { block = blockFromBase64(text); } catch { continue; }
        if (block.type === 'sub-revoke') {
          // One per relay and device asked about, as for a genesis.
          const sub = block.recipient;
          if (typeof sub !== 'string' || !wanted.has(sub) || revoked.has(sub)) continue;
          revoked.add(sub);
          revokes.set(sub, [...(revokes.get(sub) ?? []), block]);
          continue;
        }
        if (named.has(block.accountId)) continue;
        named.add(block.accountId);
        const seen = byAccount.get(block.accountId) ?? new Map<string, Block>();
        byAccount.set(block.accountId, seen.set(text, block));
      }
    }
    // Verified only for the accounts asked about and the mains they lead to, once each.
    const owners = new Map<string, GenesisOwner | undefined>();
    const served = (id: string) => {
      if (!owners.has(id)) {
        let owner: GenesisOwner | undefined;
        for (const b of byAccount.get(id)?.values() ?? []) if ((owner = genesisOwner(b, this.deps.network(), policy))) break;
        owners.set(id, owner);
      }
      return owners.get(id);
    };
    const cutPolicy = revokes.size > 0 ? checkpointPolicyFrom(policy) : undefined;   // its referees: the static attester set
    for (const [sub, blocks] of revokes) {
      if (this.cut.has(sub) || !cutPolicy) continue;
      const main = this.parentOf(sub, served);
      // The device's own main signed it: its human disowning the key. The block names no network, so its referees'
      // cut must (subCutBlockError): a revoke from another network or relay generation, same keys, cuts nothing here.
      if (main === undefined || !blocks.some(b => b.accountId === main && verifyBlock(b) && !subCutBlockError(b, cutPolicy))) continue;
      this.cut.add(sub);
      this.deps.onProven(sub);
    }
    let shown = 0;
    for (const pub of asked) if (!this.humans.has(pub) && this.resolve(pub, served) !== undefined) shown++;
    return shown;
  }

  /**
   * Remember the groups a holder's beacon proves, and that it still names them.
   * Read from every new beacon: a time that lags behind the last naming splits
   * two accounts of one device as soon as one of them goes quiet.
   */
  noteBackings(env: SignedPresence): void {
    const { pub, ts } = env.beacon;
    const last = this.checked.get(pub) ?? -Infinity;
    if (!Array.isArray(env.backings) || ts <= last) return;
    const named = provenGroups(env, this.deps.network());
    if (!named) return;   // not the provider's word, so its own may still come
    const before = new Set(this.groupsOf(pub));
    const held = this.groups.get(pub) ?? new Map<string, number>();
    for (const g of named) if (held.has(g)) held.set(g, Math.max(ts, held.get(g)!));
    this.checked.set(pub, ts);
    this.groupsOf(pub);   // what this beacon lets lapse makes room
    for (const g of named) if (!held.has(g) && held.size < MAX_GROUPS_PER_HOLDER) held.set(g, ts);
    if (held.size > 0) this.groups.set(pub, held);
    if (held.size !== before.size || [...held.keys()].some(g => !before.has(g))) this.deps.onProven(pub);
    else if (Math.floor(ts / SAVE_EVERY_MS) > Math.floor(last / SAVE_EVERY_MS)) this.deps.onRenewed(pub);
  }

  proofOf(pub: string): HolderProof | undefined {
    const human = this.humanOf(pub);
    const groups = this.groupsOf(pub).map(g => [g, this.groups.get(pub)!.get(g)!] as const);
    const cut = this.cut.has(pub);
    if (human === undefined && groups.length === 0 && !cut) return undefined;
    return {
      ...(human !== undefined ? { human } : {}), ...(groups.length > 0 ? { groups: Object.fromEntries(groups) } : {}), ...(cut ? { cut: true as const } : {}),
    };
  }

  /** What this node itself verified and saved before a restart. Reports nothing: the caller drops what it inferred. */
  restore(pub: string, proof: HolderProof): void {
    if (proof.human !== undefined) { this.humans.set(pub, proof.human); this.humans.set(proof.human, proof.human); }
    if (proof.cut === true) this.cut.add(pub);
    const groups = Object.entries(proof.groups ?? {}).filter(([, at]) => Number.isFinite(at)).slice(0, MAX_GROUPS_PER_HOLDER);
    if (groups.length > 0) this.groups.set(pub, new Map(groups));
  }

  /** Forget everyone `keep` does not name — except the mains the kept ones lead to. */
  sweep(keep: (pub: string) => boolean): void {
    const mains = new Set<string>();
    for (const [pub, human] of this.humans) if (keep(pub)) mains.add(human);
    for (const pub of [...this.humans.keys()]) if (!keep(pub) && !mains.has(pub)) this.humans.delete(pub);
    for (const pub of [...this.groups.keys()]) if (!keep(pub)) this.groups.delete(pub);
    for (const pub of [...this.checked.keys()]) if (!keep(pub)) this.checked.delete(pub);
    for (const pub of [...this.cut]) if (!keep(pub)) this.cut.delete(pub);
  }

  /** Keys remembered (tests, the scale invariant). */
  size(): number { return new Set([...this.humans.keys(), ...this.groups.keys(), ...this.checked.keys(), ...this.cut]).size; }

  clear(): void { this.humans.clear(); this.groups.clear(); this.checked.clear(); this.cut.clear(); }
}
