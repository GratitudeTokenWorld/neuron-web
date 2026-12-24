/**
 * Which provider is really behind a smoke address (ARCHITECTURE §13 S35).
 *
 * A presence beacon is signed, but the address inside it is whatever the
 * provider writes: any registered provider could claim an honest one's address
 * and take its read credit and its liveness evidence. So before a read is
 * credited, the serving peer signs OUR fresh nonce together with ITS OWN
 * address. The address is in the signed bytes, so an impostor cannot pass off
 * an answer it fetched from the honest provider as its own.
 *
 * Asked after the read, once per address per PROOF_TTL_MS: the read never waits.
 */
import type { KeyPair } from '../../core/crypto';
import { signStorageMsg, verifyStorageMsg } from '../storage-signing';

const NONCE = /^[0-9a-f]{32}$/;
/** Accounts one device answers for, and the most a reader checks. */
export const MAX_PROOFS = 8;
/** A smoke address is one running device, so its keys rarely change; a day bounds a device handed on. */
export const PROOF_TTL_MS = 24 * 60 * 60 * 1000;
/** After no usable answer: soon enough for a provider that just started, not on every block of a file. */
export const PROOF_RETRY_MS = 60_000;
/** Addresses remembered; the oldest goes first. */
export const MAX_PROVEN = 1024;

export interface ProviderProof { pub: string; sig: string }

const payload = (addr: string, nonce: string) => `provider-at-v1|${addr}|${nonce}`;

/** The serving side: one signature per local provider account, over this device's own address. */
export function answerProviderProof(
  nonce: unknown, ownAddr: string | undefined, localKeys: ReadonlyMap<string, KeyPair>, isProvider: (pub: string) => boolean,
): ProviderProof[] | undefined {
  if (typeof nonce !== 'string' || !NONCE.test(nonce) || !ownAddr) return undefined;
  return [...localKeys].filter(([pub]) => isProvider(pub)).slice(0, MAX_PROOFS)
    .map(([pub, keys]) => ({ pub, sig: signStorageMsg(payload(ownAddr, nonce), keys) }));
}

export interface ProvenProvidersDeps {
  /** Ask the peer at `addr`; its raw answer. */
  ask(addr: string, nonce: string): Promise<unknown>;
  /** Is this account a registered provider, as far as this node knows? */
  isProvider(pub: string): boolean;
  /** Does ANY known provider name this address? A peer nobody names is a reader's cache: never asked. */
  isClaimed(addr: string): boolean;
  now?: () => number;
}

/** The reader's side: address → the provider that proved it. */
export class ProvenProviders {
  private readonly known = new Map<string, { pub?: string; until: number }>();
  private readonly asking = new Map<string, Promise<string | undefined>>();

  constructor(private readonly deps: ProvenProvidersDeps) {}

  async at(addr: string): Promise<string | undefined> {
    if (!this.deps.isClaimed(addr)) return undefined;
    const now = (this.deps.now ?? Date.now)();
    const hit = this.known.get(addr);
    if (hit && now < hit.until) return hit.pub !== undefined && this.deps.isProvider(hit.pub) ? hit.pub : undefined;
    let run = this.asking.get(addr);
    if (!run) {
      run = this.prove(addr, now).finally(() => this.asking.delete(addr));
      this.asking.set(addr, run);
    }
    return run;
  }

  private async prove(addr: string, now: number): Promise<string | undefined> {
    const nonce = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).map(b => b.toString(16).padStart(2, '0')).join('');
    const answer = await this.deps.ask(addr, nonce).catch(() => undefined);
    const proofs = Array.isArray(answer) ? answer.slice(0, MAX_PROOFS) as Partial<ProviderProof>[] : [];
    const pub = proofs.find(p => typeof p?.pub === 'string' && this.deps.isProvider(p.pub)
      && verifyStorageMsg(p.sig, payload(addr, nonce), p.pub))?.pub;
    if (pub === undefined) console.warn(`[StorageManager] ${addr.slice(0, 12)}… did not prove which provider it is — reads from it are not credited`);
    this.known.delete(addr);
    this.known.set(addr, { pub, until: now + (pub === undefined ? PROOF_RETRY_MS : PROOF_TTL_MS) });
    if (this.known.size > MAX_PROVEN) this.known.delete(this.known.keys().next().value!);
    return pub;
  }

  size(): number { return this.known.size; }
}
