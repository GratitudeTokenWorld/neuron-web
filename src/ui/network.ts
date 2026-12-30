/**
 * Network switch (testnet/mainnet): save and reload, never swap in place.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import type { NetworkType } from '../api/neuronchain-api';
import { $ } from './dom';
import { isRunning, savedNetwork, wallet } from './state';

export function wireNetworkSwitch(): void {
  $('#btnTestnet').addEventListener('click', () => switchNet('testnet'));
  $('#btnMainnet').addEventListener('click', () => switchNet('mainnet'));
}

/**
 * Switch network by saving it and reloading: the node is built from
 * `neuronchain_network` at startup, and ledger, transport and storage manager
 * are wired together. Never swap one in place.
 */
async function switchNet(network: NetworkType) {
  if (network === savedNetwork) return;
  localStorage.setItem('neuronchain_network', network);
  if (isRunning()) await wallet.stop().catch(() => {});
  location.reload();
}
