/**
 * Before a server writes its own chain for the first time after a start
 * (docs/research/2026-12-26/storage-node.md §3): a chain has ONE writer, and a
 * restored snapshot is a second one that forks it for good. So the local head
 * must be what the relays state — never behind it, never beside it, and
 * confirmed, not assumed, when they cannot be asked.
 *
 * What it cannot see: a second copy of the disk while neither has written since
 * the copy was made. Both hold the head every relay states, and both may write.
 * A data-directory lock cannot see a copy on another machine either; their
 * beacons show it (storage-node/headless-twin.ts).
 *
 * How a caller gets each relay's answer from existing queries, one relay at a time (never a union):
 *  - `GET /pending-sends?network=…&pub=<own>` → `headIndex`: the highest index that relay archives (−1: none);
 *  - `at` = min(local index, headIndex); when `at` ≥ 0, `GET /block?network=…&hash=<own hash at at>` →
 *    `hashes` = [that hash] if it answers 200 with a block that decodes to it, else []. A row exists at `at`
 *    (it is the relay's head, or the relay is ahead), so a 404 means another block is there.
 * `/block` cannot show a sibling archived beside ours at one index; that fork is the archive's fork alarm's to raise.
 */

/**
 * The local chain: its head index (−1 when nothing is written) and the hash it
 * holds at an index. `publishedBefore`: this key has published a block, by a
 * marker kept OUTSIDE the data directory, so an empty or unmounted one reads as missing, not fresh.
 */
export interface LocalChain { index: number; hashAt: (index: number) => string | undefined; publishedBefore: boolean }

/** One relay's statement, or that it could not be asked. `hashes`: what it holds at index `at`. */
export type RelayHead =
  | { reached: false }
  | { reached: true; headIndex: number; at: number; hashes: readonly string[] };

export type HeadCheck =
  | { write: true }
  | { write: false; reason: 'behind' | 'differs' | 'unconfirmed' | 'missing'; detail: string };

/**
 * May this process write? `answers` has ONE entry per known relay, the
 * unreached included; `publishQuorum` is how many of them hold each block
 * before the next is written (the caller's publish rule). A write needs
 * `answers.length − publishQuorum + 1` relays that hold exactly the local head:
 * every such set includes a relay holding the newest block that REACHED the
 * quorum, so as long as one of those is honest, a stale or lying relay can stop
 * a write, never start one. A block lost from the disk while fewer held it is
 * seen only if one of those relays answers: the caller makes a block durable
 * before it sends it anywhere, and starts from a restored backup only with every relay reached.
 * `behind` and `differs` from any one relay refuse whatever the others say; a
 * relay that lags with our prefix neither confirms nor refuses.
 */
export function headCheck(local: LocalChain, answers: readonly RelayHead[], publishQuorum: number): HeadCheck {
  if (local.index === -1 && local.publishedBefore) {
    return { write: false, reason: 'missing', detail: 'this key has published a chain, and this disk holds none of it' };
  }
  const known = answers.length;
  if (!Number.isSafeInteger(publishQuorum) || publishQuorum < 1 || publishQuorum > known) {
    return { write: false, reason: 'unconfirmed', detail: `a publish quorum of ${publishQuorum} among ${known} relay(s) confirms nothing` };
  }
  let confirming = 0;
  for (const a of answers) {
    if (!a.reached) continue;
    if (!Number.isSafeInteger(a.headIndex) || a.headIndex < -1) continue;
    if (a.headIndex > local.index) {
      return { write: false, reason: 'behind', detail: `a relay holds this chain to #${a.headIndex}, this disk to #${local.index}` };
    }
    if (a.headIndex === -1) { if (local.index === -1) confirming++; continue; }
    if (a.at !== a.headIndex) continue;   // not an answer to the question asked
    const ours = local.hashAt(a.at);
    if (ours === undefined || a.hashes.length !== 1 || a.hashes[0] !== ours) {
      return { write: false, reason: 'differs', detail: `a relay holds another block at #${a.at}` };
    }
    if (a.headIndex === local.index) confirming++;
  }
  const need = known - publishQuorum + 1;
  if (confirming < need) {
    return { write: false, reason: 'unconfirmed', detail: `${confirming} of ${need} relay(s) needed hold this head: publish it and ask again` };
  }
  return { write: true };
}
