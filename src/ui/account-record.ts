/**
 * Off-chain account record sync after a key/anchor rotation.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { AccountWithKeys } from '../core/account';
import { sign as engineSignRecord } from '../engine/core/keys';
import { accountRecordPayload } from '../network/account-resolver';
import { node } from './state';
import { engineSigner } from './wallet';

/**
 * Sync the local account record (IDB) after a key/anchor rotation, so the
 * recovery integrity check (blob vs the record's linkedAnchor) stays consistent.
 * Re-signs when a signed field (faceMapHash) changes. ⚠ Off-chain only — not
 * yet written as an EngineLedger.createUpdate block.
 */
export async function syncAccountRecord(
  acc: AccountWithKeys & { createdAt: number },
  changed: Record<string, unknown>,
): Promise<void> {
  const existing = (await node.net.loadAccount(acc.pub)) ?? {};
  const merged: Record<string, unknown> = { ...existing, ...changed, pub: acc.pub, username: acc.username };
  if ('faceMapHash' in changed) {
    const payload = accountRecordPayload({ pub: acc.pub, username: acc.username, createdAt: acc.createdAt, faceMapHash: String(changed.faceMapHash) });
    // Engine-signed (G1): relays verify records against the engine accountId
    // before archiving them for /resolve — an app-JWK signature would be dropped.
    merged._sig = engineSignRecord(payload, engineSigner(acc).priv);
  }
  node.net.saveAccount(merged as Parameters<typeof node.net.saveAccount>[0]);
  // Keep the ledger's in-memory copy in step: publishLocalData() rebuilds the
  // gossiped record from it every 20s and would otherwise revert what we just
  // wrote, orphaning the rotated key-blob (recovery integrity check would fail).
  node.ledger.updateAccountFields(acc.pub, changed);
}
