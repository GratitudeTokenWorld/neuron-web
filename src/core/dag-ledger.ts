/**
 * What remains of the legacy ledger: two types the app layer still imports.
 * The `DAGLedger` class was deleted 2026-09-23; `src/ledger/engine-ledger.ts`
 * is the only ledger.
 */

export type NetworkType = 'testnet' | 'mainnet';

/** The app-facing name for a storage provider's live profile (an alias, not a copy, so it cannot drift). */
export type { StorageProviderState as StorageProvider } from '../engine/content/provider-ledger';
