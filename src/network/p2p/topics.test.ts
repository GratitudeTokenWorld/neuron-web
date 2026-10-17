import { describe, it, expect } from 'vitest';
import {
  PROTOCOL_VERSION, NUM_SYNAPSES, classifyTopic, startupTopics, engineShardTopics, topicInbox,
  topicBlocks, topicAccounts, topicGeneration, topicEngineBlocks, topicEngineVote, topicVotes,
  topicRelays, topicLockouts, topicPeerAddrs, getSynapseIndex,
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

  it('synapse index stays in range', () => {
    for (const pub of ['', 'a', 'x'.repeat(200), 'pub-🙂']) {
      const i = getSynapseIndex(pub);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThan(NUM_SYNAPSES);
    }
  });
});

describe('classifyTopic', () => {
  const net = 'testnet';

  it('routes every legacy block synapse 0..3 to the drop branch', () => {
    for (let i = 0; i < NUM_SYNAPSES; i++) expect(classifyTopic(net, topicBlocks(net, i))).toBe('legacy-blocks');
  });

  it('routes each topic to its handler', () => {
    expect(classifyTopic(net, topicGeneration(net))).toBe('generation');
    expect(classifyTopic(net, topicEngineBlocks(net, 9))).toBe('engine-blocks');
    expect(classifyTopic(net, topicEngineVote(net, 9))).toBe('engine-vote');
    expect(classifyTopic(net, topicVotes(net))).toBe('votes');
    expect(classifyTopic(net, topicAccounts(net))).toBe('accounts');
    expect(classifyTopic(net, topicInbox(net, 'deadbeef'))).toBe('inbox');
    expect(classifyTopic(net, topicLockouts(net))).toBe('lockouts');
    expect(classifyTopic(net, topicPeerAddrs(net))).toBe('peer-addrs');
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
