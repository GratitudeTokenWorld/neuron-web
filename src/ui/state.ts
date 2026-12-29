/**
 * The ONE owner of the UI's shared mutable state.
 *
 * Two shapes, by how the value changes:
 *
 * - `node`, `api` and `savedNetwork` are set exactly once, by `initState()`, and never
 *   reassigned. They are exported as live `let` bindings so call sites keep
 *   reading `node.ledger…`; only this module ever assigns them (an importer
 *   cannot — an ES module binding is read-only from outside). `initState()` is
 *   called by main.ts AFTER the single-tab lock and the reload monitor, which is
 *   where the original script constructed the node.
 *
 * - Everything that changes during a session lives on `appState`, one object, so
 *   a write anywhere is visibly a write to shared state (`appState.x = …`).
 *
 * Module-private state (the log badge count, the explorer page size, the PIN
 * session cache, …) stays private to the module that owns it; a module that
 * needs another's private state changes it through a function that module
 * exports (e.g. explorer.ts → resetExplorerSyncTracking).
 */
import { NeuronNode } from '../network/node';
import { NeuronChainAPI } from '../api/neuronchain-api';
import type { AccountWithKeys } from '../core/account';
import type { NetworkType } from '../core/dag-ledger';

export let savedNetwork!: NetworkType;
export let node!: NeuronNode;
/** The API other apps use, over the same node: what the UI does goes through it, one screen after the other (UI-ACTIONS-AND-API.md C3). */
export let api!: NeuronChainAPI;

/** Construct the node from the saved network. Called once, from main.ts. */
export function initState(): void {
  savedNetwork = (localStorage.getItem('neuronchain_network') || 'testnet') as NetworkType;
  node = new NeuronNode(savedNetwork);
  api = new NeuronChainAPI(node);
}

export const appState = {
  /** The local wallet's accounts (keys included). Replaced wholesale on load, delete and wipe. */
  localAccounts: [] as AccountWithKeys[],
  /** The live camera stream while the capture modal is open; hideCameraModal stops and clears it. */
  cameraStream: null as MediaStream | null,
  /** True while a face recovery runs, so a network reset defers its reload. */
  isRecovering: false,
  /** A network reset arrived mid-recovery; finishRecovery reloads. */
  pendingGenerationReset: false,
};
