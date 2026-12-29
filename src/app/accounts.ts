/** The accounts whose keys are on this device, and the one check before any of them signs. No DOM. */
import type { KeyPair } from '../core/crypto';
import type { SignerKeys } from '../ledger/engine/types';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import type { NeuronNode } from '../network/node';
import { NeuronError } from './errors';

/** An account's own keys. The node must run: what is signed while it does not reaches nobody. */
export function keysOf(node: Pick<NeuronNode, 'store' | 'localKeys'>, pub: string): KeyPair {
  if (!node.store.isStarted()) throw new NeuronError('NOT_STARTED', 'The node is not started');
  const keys = node.localKeys.get(pub);
  if (!keys) throw new NeuronError('UNKNOWN_ACCOUNT', 'The key of this account is not on this device');
  return keys;
}

export const signerOf = (node: Pick<NeuronNode, 'store' | 'localKeys'>, pub: string): SignerKeys => engineKeysFromAppPrivate(keysOf(node, pub).priv);

/** A name or a key as a person types it. */
export const identifier = (s: string): string => {
  if (typeof s !== 'string' || !s.trim()) throw new NeuronError('INVALID_INPUT', 'A username or a public key is needed');
  return s.trim().toLowerCase();
};
