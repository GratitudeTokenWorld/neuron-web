import { describe, it, expect } from 'vitest';
import {
  PROTOCOL_VERSION, classifyTopic, startupTopics, engineShardTopics, topicInbox,
  topicAccounts, topicGeneration, topicEngineBlocks, topicEngineVote,
  topicRelays,
} from './topics';

describe('topic names', () => {
  it('are namespaced by protocol version and network', () => {
    expect(topicGeneration('testnet')).toBe(`neuronchain/${PROTOCOL_VERSION}/testnet/generation`);
    expect(topicGeneration('mainnet')).toBe(`neuronchain/${PROTOCOL_VERSION}/mainnet/generation`);
    expect(topicEngineBlocks('testnet', 17)).toBe(`neuronchain/${PROTOCOL_VERSION}/testnet/engine-blocks/17`);
    expect(topicInbox('testnet', 'abcd')).toBe(`neuronchain/${PROTOCOL_VERSION}/testnet/inbox/abcd`);
  });

  it('subscribes at start to no accounts topic (G1) and no keyblobs topic (G3)', () => {
    const topics = startupTopics('testnet');
    expect(topics).not.toContain(topicAccounts('testnet'));
    expect(topics.some(t => t.includes('keyblob'))).toBe(false);
    expect(topics.some(t => t.includes('engine-'))).toBe(false); // per-shard only
    expect(topics).toContain(topicGeneration('testnet'));
    expect(topics).toContain(topicRelays('testnet'));
  });

  it('a shard subscription covers blocks, delta-req, conflict and vote', () => {
    expect(engineShardTopics('testnet', 3).map(t => t.split('/').slice(3).join('/')))
      .toEqual(['engine-blocks/3', 'engine-delta-req/3', 'engine-conflict/3', 'engine-vote/3']);
  });

});

describe('classifyTopic', () => {
  const net = 'testnet';

  it('the deleted legacy topics (blocks/0..3, votes) are not ours: neither subscribed nor routed', () => {
    const legacy = [0, 1, 2, 3].map(i => `neuronchain/${PROTOCOL_VERSION}/${net}/blocks/${i}`)
      .concat(`neuronchain/${PROTOCOL_VERSION}/${net}/votes`);
    for (const t of legacy) {
      expect(classifyTopic(net, t)).toBeNull();
      expect(startupTopics(net)).not.toContain(t);
    }
  });

  it('the topics D8 removed are neither subscribed nor routed (DECISIONS.md D8)', () => {
    // lockouts: nothing ever read a notice — the backoff is the device's own.
    // files: publish-only, like accounts; own records come from /files?owner=.
    // peer-addrs: nothing needs every peer's address; holders' are presence.
    // storage/*: presence is asked of the relays; requests and receipts go
    // point to point to the parties they name.
    const removed = ['lockouts', 'files', 'peer-addrs', 'storage/receipts',
      'storage/cache-requests', 'storage/delete-requests', 'storage/replace-requests'];
    for (const name of removed) {
      const t = `neuronchain/${PROTOCOL_VERSION}/${net}/${name}`;
      expect(classifyTopic(net, t), name).toBeNull();
      expect(startupTopics(net), name).not.toContain(t);
    }
  });

  it('a node subscribes at start to the reset epoch and the relay list — nothing else is global (D8)', () => {
    expect(startupTopics(net)).toEqual([topicGeneration(net), topicRelays(net)]);
  });

  it('routes each topic to its handler', () => {
    expect(classifyTopic(net, topicGeneration(net))).toBe('generation');
    expect(classifyTopic(net, topicEngineBlocks(net, 9))).toBe('engine-blocks');
    expect(classifyTopic(net, topicEngineVote(net, 9))).toBe('engine-vote');
    expect(classifyTopic(net, topicAccounts(net))).toBe('accounts');
    expect(classifyTopic(net, topicInbox(net, 'deadbeef'))).toBe('inbox');
    expect(classifyTopic(net, topicRelays(net))).toBe('relays');
  });

  it('drops another network\'s topics, other protocol versions and unknown topics', () => {
    expect(classifyTopic(net, topicGeneration('mainnet'))).toBeNull();
    expect(classifyTopic(net, topicEngineBlocks('mainnet', 1))).toBeNull();
    expect(classifyTopic(net, `neuronchain/v0/${net}/generation`)).toBeNull();
    expect(classifyTopic(net, `neuronchain/${PROTOCOL_VERSION}/${net}/keyblobs`)).toBeNull();
    expect(classifyTopic(net, `neuronchain/${PROTOCOL_VERSION}/${net}/blocks/4`)).toBeNull();
    // An inbox prefix without the version segment once silently dropped every signal.
    expect(classifyTopic(net, `neuronchain/${net}/inbox/abcd`)).toBeNull();
  });
});
