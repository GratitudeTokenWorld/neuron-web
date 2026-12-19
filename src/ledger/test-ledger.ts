/** TEST FIXTURE — a ledger that trusts the test attesters (engine/core/test-identity.ts). */
import { EngineLedger } from './engine-ledger.js';
import { testIdentityPolicy } from '../engine/core/test-identity.js';

export function testLedger(network: 'testnet' | 'mainnet' = 'testnet', numShards?: number): EngineLedger {
  return new EngineLedger(network, numShards, testIdentityPolicy(network));
}
