/**
 * What remains of the legacy ledger: two types the app layer still imports.
 *
 * The `DAGLedger` class lived here until 2026-09-23. Its last constructor call
 * was `NeuronNode.switchNetwork`, which put a DAGLedger into the EngineLedger
 * field while StorageManager kept the old ledger (the known bug CLAUDE.md
 * warned about). Switching network now reloads the page into a freshly built
 * node, so nothing constructs the class and it was deleted — taking the legacy
 * storage heartbeat and storage-reward paths with it. The engine ledger
 * (`src/ledger/engine-ledger.ts`) is the only ledger.
 */

export type NetworkType = 'testnet' | 'mainnet';

/**
 * The app-facing name for a storage provider's live profile. An alias of the
 * engine's record rather than a copy: the legacy interface had drifted to
 * carry heartbeat and reward fields that nothing wrote any more.
 */
export type { StorageProviderState as StorageProvider } from '../engine/content/provider-ledger';
