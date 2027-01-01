/** What labels (labels.ts) need to know of accounts and files, from this relay's archive. */
import type { KeyPair } from '../src/engine/core/keys.js';
import { requestArchiveBackfill, requestRecordBackfill } from './backfill.js';
import { engineBlockStore } from './engine-blocks.js';
import { fileStore } from './files.js';
import { holderListsFor } from './holder-lists.js';
import type { LabelDeps } from './labels.js';
import { voteDepsOf } from './vote-archive.js';

export const labelDepsOf = (me: KeyPair) => (network: string): LabelDeps => {
  const { referees, personOf, peers, ask } = voteDepsOf(me)(network), isPerson = (p: string): boolean => engineBlockStore.hasOpen(network, p);
  return {
    me, referees, personOf, isPerson, peers, ask,
    // Private files are announced like public ones, and only the owner's list of holders says which it is: that of a private file never reaches a relay (holder-lists.ts).
    isPublic: cid => holderListsFor(fileStore.ofCid(network, cid)).length > 0,
    publishersOf: cid => [...new Set(fileStore.ofCid(network, cid).filter(r => !r.removed).flatMap(r => personOf(r.uploaderPub) ?? []).filter(isPerson))],
    missing: s => { const of = s.slice(2); if (s.startsWith('a:')) requestArchiveBackfill(of, network, -1); else requestRecordBackfill('file', `cid=${encodeURIComponent(of)}&holders=1`, network); },
  };
};
