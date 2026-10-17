/**
 * GossipSub topic names (ARCHITECTURE.md §6.1) and the topic → handler routing
 * table. Pure: no libp2p, no browser.
 */

// Nodes on a different PROTOCOL_VERSION share no topics, so they cannot corrupt
// each other's state even on the same relay and network name.
// relay/config.ts carries its own copy and must match.
export const PROTOCOL_VERSION = 'v1';

export const NUM_SYNAPSES = 4;

export function getSynapseIndex(accountPub: string): number {
  let hash = 0;
  for (let i = 0; i < accountPub.length; i++) {
    hash = ((hash << 5) - hash + accountPub.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % NUM_SYNAPSES;
}

const base = (network: string): string => `neuronchain/${PROTOCOL_VERSION}/${network}`;

export function topicBlocks(network: string, synapse: number): string { return `${base(network)}/blocks/${synapse}`; }
export function topicVotes(network: string): string { return `${base(network)}/votes`; }
export function topicAccounts(network: string): string { return `${base(network)}/accounts`; }
// The prefix must include the version segment to match topicInbox() (omitting
// it once silently dropped every signal).
export function inboxPrefix(network: string): string { return `${base(network)}/inbox/`; }
export function topicInbox(network: string, pubShort: string): string { return `${inboxPrefix(network)}${pubShort}`; }
export function topicGeneration(network: string): string { return `${base(network)}/generation`; }
export function topicStorageReceipts(network: string): string { return `${base(network)}/storage/receipts`; }
export function topicStorageCacheRequests(network: string): string { return `${base(network)}/storage/cache-requests`; }
export function topicStorageDeleteRequests(network: string): string { return `${base(network)}/storage/delete-requests`; }
export function topicStorageReplaceRequests(network: string): string { return `${base(network)}/storage/replace-requests`; }
export function topicLockouts(network: string): string { return `${base(network)}/lockouts`; }
// No keyblobs topic (G3): broadcasting every encrypted-key blob was O(N) and a
// harvesting surface. Blobs move over targeted HTTP only (recovery-share.ts).
// Do not resurrect it for convenience.
export function topicPeerAddrs(network: string): string { return `${base(network)}/peer-addrs`; }
export function topicRelays(network: string): string { return `${base(network)}/relays`; }
export function topicFileAnnouncements(network: string): string { return `${base(network)}/files`; }

// Per-shard engine-block topics: a node subscribes only to own + followed shards,
// so bandwidth is O(own + followed), never O(network).
export function engineBlocksPrefix(network: string): string { return `${base(network)}/engine-blocks/`; }
export function topicEngineBlocks(network: string, shard: number): string { return `${engineBlocksPrefix(network)}${shard}`; }
// Delta pull: a requester asks a shard's holders for an account's chain tail;
// a holder re-broadcasts the missing blocks on that shard's engine-blocks topic.
export function engineDeltaReqPrefix(network: string): string { return `${base(network)}/engine-delta-req/`; }
export function topicEngineDeltaReq(network: string, shard: number): string { return `${engineDeltaReqPrefix(network)}${shard}`; }
// Per-shard equivocation evidence — gossiped only when an account actually
// equivocates, so zero common-path cost.
export function engineConflictPrefix(network: string): string { return `${base(network)}/engine-conflict/`; }
export function topicEngineConflict(network: string, shard: number): string { return `${engineConflictPrefix(network)}${shard}`; }
// Committee finality votes, per-shard so traffic is O(committee). Each carries
// its VRF sortition proof, so membership is verifiable without a coordinator.
export function engineVotePrefix(network: string): string { return `${base(network)}/engine-vote/`; }
export function topicEngineVote(network: string, shard: number): string { return `${engineVotePrefix(network)}${shard}`; }

/** The four per-shard topics a shard subscription covers. */
export function engineShardTopics(network: string, shard: number): string[] {
  return [
    topicEngineBlocks(network, shard),
    topicEngineDeltaReq(network, shard),
    topicEngineConflict(network, shard),
    topicEngineVote(network, shard),
  ];
}

/**
 * Network-wide topics a client subscribes to at start. NOT `accounts` (G1):
 * clients only PUBLISH their own record for the relays to archive; foreign
 * accounts are resolved on demand (account-resolver.ts).
 */
export function startupTopics(network: string): string[] {
  const topics: string[] = [];
  for (let i = 0; i < NUM_SYNAPSES; i++) topics.push(topicBlocks(network, i));
  topics.push(
    topicVotes(network),
    topicGeneration(network),
    topicStorageReceipts(network),
    topicStorageCacheRequests(network),
    topicStorageDeleteRequests(network),
    topicStorageReplaceRequests(network),
    topicLockouts(network),
    topicPeerAddrs(network),
    topicRelays(network),
    topicFileAnnouncements(network),
  );
  return topics;
}

export type TopicKind =
  | 'generation' | 'legacy-blocks'
  | 'engine-blocks' | 'engine-delta-req' | 'engine-conflict' | 'engine-vote'
  | 'votes' | 'accounts' | 'inbox'
  | 'storage-receipts' | 'storage-cache-requests' | 'storage-delete-requests' | 'storage-replace-requests'
  | 'files' | 'lockouts' | 'peer-addrs' | 'relays';

/** Which handler an inbound topic goes to; null = not ours, dropped. */
export function classifyTopic(network: string, topic: string): TopicKind | null {
  if (topic === topicGeneration(network)) return 'generation';
  for (let i = 0; i < NUM_SYNAPSES; i++) {
    if (topic === topicBlocks(network, i)) return 'legacy-blocks';
  }
  if (topic.startsWith(engineBlocksPrefix(network))) return 'engine-blocks';
  if (topic.startsWith(engineDeltaReqPrefix(network))) return 'engine-delta-req';
  if (topic.startsWith(engineConflictPrefix(network))) return 'engine-conflict';
  if (topic.startsWith(engineVotePrefix(network))) return 'engine-vote';
  if (topic === topicVotes(network)) return 'votes';
  if (topic === topicAccounts(network)) return 'accounts';
  if (topic.startsWith(inboxPrefix(network))) return 'inbox';
  if (topic === topicStorageReceipts(network)) return 'storage-receipts';
  if (topic === topicStorageCacheRequests(network)) return 'storage-cache-requests';
  if (topic === topicStorageDeleteRequests(network)) return 'storage-delete-requests';
  if (topic === topicStorageReplaceRequests(network)) return 'storage-replace-requests';
  if (topic === topicFileAnnouncements(network)) return 'files';
  if (topic === topicLockouts(network)) return 'lockouts';
  if (topic === topicPeerAddrs(network)) return 'peer-addrs';
  if (topic === topicRelays(network)) return 'relays';
  return null;
}
