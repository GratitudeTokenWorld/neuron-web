import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPair, publicKeyFromPrivate, type KeyPair } from '../engine/core/keys.js';
import { MAX_OFFLINE_MS } from '../engine/content/provider-ledger.js';
import { RemoteError } from '../storage/s3-backend.js';
import { BudgetExceededError } from '../storage/transfer-budget.js';

/**
 * The account's shared key (storage-node.md §5.3; DECISIONS D33): one object at the root of the bucket, outside every
 * node's prefix, holds a random private key. Every node on the bucket signs its provider key with it beside its beacon,
 * so owners count all of them as one copy: closing the account loses them together. Whoever can read the bucket can
 * join them, nobody else. Two buckets of one account: copy the object from one to the other.
 *
 * A declaration can only merge, so nothing here stops the node. Readers keep a group for a lease after it was last
 * named (holder-proofs.ts), so dropping the key splits the nodes a lease later while they may still share the account:
 * the key last read is named on through every failure (no answer, a refusal such as a key limited to its prefix, a
 * used-up budget, an object that holds no key), and is dropped only when the root holds another key, or when the
 * settings name another account.
 */

/** At the root as `.neuron-group` (S3Backend.noteKey). */
export const GROUP_NOTE = 'neuron-group';
/** The key last read from the root, in the index directory, 0600: what the node names while the account cannot say. */
export const GROUP_FILE = 'account-group.json';

/**
 * Under a lease (DERIVED): after the key is replaced, each node changes over at its next read, and readers keep the old
 * group a lease after its last naming, so the nodes stay one copy if all of them change over within a lease.
 */
export const groupReadEveryMs = (): number => MAX_OFFLINE_MS / 4;

export interface GroupRemote {
  readNote(name: string, atRoot: boolean): Promise<string | undefined>;
  writeNote(name: string, text: string, onlyIfAbsent: boolean, atRoot: boolean): Promise<'written' | 'exists'>;
}

interface Where { endpoint: string; bucket: string }

const objectText = (priv: string) => `neuron storage group\nkey ${priv}\n`;

/** The key an object or the saved file holds; undefined for anything else, whose text is never quoted. */
function keyOf(priv: unknown): KeyPair | undefined {
  if (typeof priv !== 'string' || !/^[0-9a-f]{64}$/.test(priv)) return undefined;
  try { return { priv, pub: publicKeyFromPrivate(priv) }; } catch { return undefined; }
}
const keyInObject = (text: string) => keyOf(/^neuron storage group\r?\nkey ([0-9a-f]{64})\s*$/.exec(text)?.[1]);

class NoKeyThere extends Error {}

/**
 * What the root holds now, after creating it if absent: whatever is there is what every node uses. `blind.may`: whether a
 * 403 may stand for "absent"; false once a key was read or one such write was made.
 */
async function readOrCreate(remote: GroupRemote, blind: { may: boolean }): Promise<KeyPair> {
  const fresh = objectText(generateKeyPair().priv);
  const readBack = async () => {
    const t = await remote.readNote(GROUP_NOTE, true);
    if (t === undefined) throw new NoKeyThere('the account did not keep the .neuron-group object written just now');
    return t;
  };
  let text: string | undefined;
  try { text = await remote.readNote(GROUP_NOTE, true); } catch (e) {
    // AWS answers 403, not 404, for a missing object to a key that may not list the bucket. Created then under the
    // condition only, and never once a key was read: an object this key cannot read is not overwritten. One try a run:
    // on a store that ignores the condition, a key that may write there and not read would replace the others' key each time.
    if (!blind.may || !(e instanceof RemoteError && e.status === 403)) throw e;
    blind.may = false;
    await remote.writeNote(GROUP_NOTE, fresh, true, true);
    text = await readBack();
  }
  if (text === undefined) {
    try { await remote.writeNote(GROUP_NOTE, fresh, true, true); } catch (e) {
      // 501: the store has no conditional write. Two first starts may then each write; the next read settles it.
      if (!(e instanceof RemoteError && e.status === 501)) throw e;
      await remote.writeNote(GROUP_NOTE, fresh, false, true);
    }
    text = await readBack();
  }
  const key = keyInObject(text);
  if (!key) throw new NoKeyThere('the .neuron-group object at the bucket\'s root holds no key this program wrote');
  return key;
}

function why(e: unknown): string {
  if (e instanceof RemoteError) {
    return e.status === 403 || e.status === 401
      ? `the account refused the .neuron-group object at the bucket's root (status ${e.status}): give this node's key read and write on it to be counted with the other nodes on this account`
      : `the account could not be asked for the .neuron-group object (${e.message.replace(/^S3Backend: /, '')})`;
  }
  if (e instanceof BudgetExceededError || e instanceof NoKeyThere) return e.message;
  return `the shared key could not be kept (${(e as Error).name})`;
}

export interface GroupFigures {
  /** Whether the node names a shared key in its beacons; never the key. */
  known: boolean;
  /** When the account last answered with it; "not known" before it has. */
  readAt: string | 'not known';
  /** Why the last read gave no key, if it did not. */
  problem?: string;
}

export interface SharedKey {
  key(): KeyPair | undefined;
  figures(): GroupFigures;
  /** Read the root again; never throws. */
  refresh(): Promise<void>;
  /** At once: a read still in flight names and saves nothing. */
  stop(): void;
}

/**
 * Names the saved key at once (`use`), then reads the root now and every `everyMs`; `use` is called again whenever the
 * key changes. `dir` is the index directory, under the store's lock.
 */
export function keepSharedKey(o: {
  remote: GroupRemote; where: Where; dir: string; use: (key: KeyPair | undefined) => void; log: (m: string) => void;
  now?: () => number; everyMs?: number;
}): SharedKey {
  const file = join(o.dir, GROUP_FILE), now = o.now ?? Date.now;
  let current: KeyPair | undefined, readAt: number | undefined, problem: string | undefined;
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { endpoint?: unknown; bucket?: unknown; priv?: unknown; readAt?: unknown } | null;
    const key = keyOf(saved?.priv);
    if (key && saved?.endpoint === o.where.endpoint && saved.bucket === o.where.bucket) {
      current = key;
      if (Number.isSafeInteger(saved.readAt)) readAt = saved.readAt as number;
    } else o.log(key ? 'the saved shared key was another account\'s: dropped' : `${GROUP_FILE} holds no key: ignored`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') o.log(`${GROUP_FILE} could not be read: ignored`);
  }
  if (current) o.use(current);

  let said = '';
  const say = (m: string) => { if (m !== said) o.log(m); said = m; };
  let running: Promise<void> | undefined, stopped = false;
  const blind = { may: true };
  const refresh = () => running ??= (async () => {
    try {
      if (current) blind.may = false;
      const key = await readOrCreate(o.remote, blind);
      if (stopped) return;   // the index directory may be another process's by now
      problem = undefined;
      readAt = now();
      const changed = key.priv !== current?.priv;
      current = key;
      try {
        writeFileSync(`${file}.tmp`, JSON.stringify({ endpoint: o.where.endpoint, bucket: o.where.bucket, priv: key.priv, readAt }), { mode: 0o600 });
        renameSync(`${file}.tmp`, file);
      } catch (e) { o.log(`the shared key could not be saved (${(e as NodeJS.ErrnoException).code ?? 'error'}): a restart will read it again`); }
      if (changed) o.use(key);
      say('the account\'s shared key is known: owners count this node with every node on the same account as one copy');
    } catch (e) {
      if (stopped) return;
      problem = why(e);
      say(`${problem}: ${current ? 'naming the shared key it read last' : 'naming no shared key: owners may count this node apart from other nodes on the same account'}`);
    } finally { running = undefined; }
  })();
  void refresh();
  const t = setInterval(() => void refresh(), o.everyMs ?? groupReadEveryMs());
  t.unref();
  return {
    key: () => current,
    figures: () => ({ known: !!current, readAt: readAt === undefined ? 'not known' : new Date(readAt).toISOString(), ...(problem ? { problem } : {}) }),
    refresh,
    stop: () => { stopped = true; clearInterval(t); },
  };
}
