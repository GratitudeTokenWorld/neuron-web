/**
 * What holders have proven about who they are: the human behind each key and
 * the backing keys it belongs to (engine/content/holder-proof.ts). Nearly every
 * holder is known from a relay page only, so its genesis is asked for by name
 * (`GET /providers?pub=…`) and checked here — a relay can only leave a holder
 * uncounted, and any other relay undoes that.
 *
 * Remembered for as long as the holder is (`sweep`), and saved with the files
 * it holds: a holder may not drop a declaration to be counted apart again.
 */

import type { QuorumPolicy } from '../../engine/core/attestation';
import type { Block } from '../../engine/core/block';
import { blockFromBase64 } from '../../engine/core/block-codec';
import { MAX_OPEN_TEXT_CHARS } from '../../engine/core/open-identity';
import { genesisOwner, provenGroups, shownHuman, MAX_BACKINGS, type GenesisOwner } from '../../engine/content/holder-proof';
import type { SignedPresence } from '../../engine/content/presence';

/** Groups remembered per holder. Past it none is added: that only leaves the holder's own keys unmerged. */
export const MAX_GROUPS_PER_HOLDER = 2 * MAX_BACKINGS;

/** One holder's proofs as saved with a tracked file. */
export interface HolderProof { human?: string; groups?: string[] }

export class HolderProofs {
  private readonly humans = new Map<string, string>();
  private readonly groups = new Map<string, Set<string>>();
  /** Newest beacon of each holder whose group signatures were checked: ones that prove nothing are not checked at every ask. */
  private readonly checked = new Map<string, number>();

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
  }) {}

  /** The attested human behind a key, or undefined while nobody has shown it (D33.2). */
  humanOf(pub: string): string | undefined {
    return this.humans.get(pub) ?? this.resolve(pub, () => undefined);
  }

  /** The groups this holder has proven it belongs to. */
  groupsOf(pub: string): Iterable<string> {
    return this.groups.get(pub) ?? [];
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
    for (const texts of answers) {
      const named = new Set<string>();
      for (const text of texts) {
        if (typeof text !== 'string' || text.length > MAX_OPEN_TEXT_CHARS) continue;
        let block: Block;
        try { block = blockFromBase64(text); } catch { continue; }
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
    let shown = 0;
    for (const pub of asked) if (!this.humans.has(pub) && this.resolve(pub, served) !== undefined) shown++;
    return shown;
  }

  /** Remember the groups a holder's beacon proves. */
  noteBackings(env: SignedPresence): void {
    const { pub, ts } = env.beacon;
    const held = this.groups.get(pub);
    if (!Array.isArray(env.backings) || (held && held.size >= MAX_GROUPS_PER_HOLDER)) return;
    // Every relay serves the same beacon each time it is asked: nothing new, nothing to verify.
    if (held && env.backings.every(b => held.has(b?.group))) return;
    if (ts <= (this.checked.get(pub) ?? -Infinity)) return;
    const named = provenGroups(env, this.deps.network());
    if (!named) return;   // not the provider's word, so its own may still come
    this.checked.set(pub, ts);
    const proven = named.filter(g => !held?.has(g));
    if (proven.length === 0) return;
    this.groups.set(pub, new Set([...(held ?? []), ...proven].slice(0, MAX_GROUPS_PER_HOLDER)));
    this.deps.onProven(pub);
  }

  proofOf(pub: string): HolderProof | undefined {
    const human = this.humanOf(pub);
    const groups = [...this.groupsOf(pub)];
    if (human === undefined && groups.length === 0) return undefined;
    return { ...(human !== undefined ? { human } : {}), ...(groups.length > 0 ? { groups } : {}) };
  }

  /** What this node itself verified and saved before a restart. Reports nothing: the caller drops what it inferred. */
  restore(pub: string, proof: HolderProof): void {
    if (proof.human !== undefined) { this.humans.set(pub, proof.human); this.humans.set(proof.human, proof.human); }
    if (proof.groups?.length) this.groups.set(pub, new Set(proof.groups.slice(0, MAX_GROUPS_PER_HOLDER)));
  }

  /** Forget everyone `keep` does not name — except the mains the kept ones lead to. */
  sweep(keep: (pub: string) => boolean): void {
    const mains = new Set<string>();
    for (const [pub, human] of this.humans) if (keep(pub)) mains.add(human);
    for (const pub of [...this.humans.keys()]) if (!keep(pub) && !mains.has(pub)) this.humans.delete(pub);
    for (const pub of [...this.groups.keys()]) if (!keep(pub)) this.groups.delete(pub);
    for (const pub of [...this.checked.keys()]) if (!keep(pub)) this.checked.delete(pub);
  }

  /** Keys remembered (tests, the scale invariant). */
  size(): number { return new Set([...this.humans.keys(), ...this.groups.keys(), ...this.checked.keys()]).size; }

  clear(): void { this.humans.clear(); this.groups.clear(); this.checked.clear(); }
}
