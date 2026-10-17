/**
 * Network switch (testnet/mainnet): save and reload, never swap in place.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { NetworkType } from '../core/dag-ledger';
import { $ } from './dom';
import { node, savedNetwork } from './state';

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
  if (node.net.running) await node.stop().catch(() => {});
  location.reload();
}
