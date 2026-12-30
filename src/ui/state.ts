/**
 * The ONE owner of the UI's shared mutable state.
 *
 * Two shapes, by how the value changes:
 *
 * - `api`, `wallet` and `savedNetwork` are set exactly once, by `initState()`, and never
 *   reassigned. They are exported as live `let` bindings so call sites keep
 *   reading `api.getAccount(…)`; only this module ever assigns them (an importer
 *   cannot — an ES module binding is read-only from outside). `initState()` is
 *   called by main.ts AFTER the single-tab lock and the reload monitor, which is
 *   where the node is constructed. The node itself is not here: every screen
 *   goes through the API other apps have (UI-ACTIONS-AND-API.md C3).
 *
 * - Everything that changes during a session lives on `appState`, one object, so
 *   a write anywhere is visibly a write to shared state (`appState.x = …`).
 *
 * Module-private state (the log badge count, the explorer page size, the PIN
 * session cache, …) stays private to the module that owns it; a module that
 * needs another's private state changes it through a function that module
 * exports (e.g. explorer.ts → resetExplorerSyncTracking).
 */
import type { NetworkType, NeuronChainAPI } from '../api/neuronchain-api';
import { WalletAPI, type Log, type OwnAccount } from '../api/wallet-api';

export let savedNetwork!: NetworkType;
/** The API other apps use. */
export let api!: NeuronChainAPI;
/** The accounts of this device and what only their owner may do with them; their keys stay in there. */
export let wallet!: WalletAPI;

/** Construct the node from the saved network. Called once, from main.ts. */
export function initState(log: Log): void {
  savedNetwork = (localStorage.getItem('neuronchain_network') || 'testnet') as NetworkType;
  wallet = new WalletAPI(savedNetwork, { log });
  api = wallet.api;
}

export const isRunning = (): boolean => api.getStats().status !== 'stopped';

export const appState = {
  /** The accounts on this device, without their keys. */
  get localAccounts(): OwnAccount[] { return wallet.listAccounts(); },
  /** The live camera stream while the capture modal is open; hideCameraModal stops and clears it. */
  cameraStream: null as MediaStream | null,
  /** True while a face recovery runs, so a network reset defers its reload. */
  isRecovering: false,
  /** A network reset arrived mid-recovery; the recovery reloads when it ends. */
  pendingGenerationReset: false,
};
