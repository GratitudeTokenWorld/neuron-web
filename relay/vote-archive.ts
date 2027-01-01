/** What the vote (votes.ts) needs to know of accounts, from this relay's archive. */
import { base64ToBytes, bytesToBase64 } from '../src/engine/core/block-codec.js';
import type { KeyPair } from '../src/engine/core/keys.js';
import { humansOn, isRevoked, personsOf, refereesOf } from './attendance.js';
import { askPeers, PEER_HTTP_BASES } from './backfill.js';
import { archiveEngineBlock, engineBlockStore, openedOnDay, personsJudge } from './engine-blocks.js';
import type { VoteDeps } from './votes.js';

export const voteDepsOf = (me: KeyPair) => (network: string): VoteDeps => ({
  me, peers: PEER_HTTP_BASES.length, ask: async (path, i) => (await askPeers(path, undefined, PEER_HTTP_BASES.slice(i, i + 1)))[0], referees: refereesOf(network), people: day => humansOn(network, day),
  judgeOf: person => personsJudge(network, person), openedOn: person => openedOnDay(network, person),
  personOf: device => { const persons = personsOf(network, device); return persons.length === 1 && !isRevoked(network, device) ? persons[0] : undefined; },
  opensOf: person => engineBlockStore.atIndex(network, person, 0).filter(r => r.type === 'open').map(r => bytesToBase64(r.block)),
  takeOpen: open => { try { archiveEngineBlock(base64ToBytes(open), network); } catch { /* not a block */ } },   // the archive checks it
});
