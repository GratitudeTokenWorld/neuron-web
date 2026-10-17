/**
 * Key pair recovery (backup method).
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { Account, AccountWithKeys, buildAccount } from '../core/account';
import { KeyPair } from '../core/crypto';
import { engineAccountId } from '../ledger/key-bridge';
import { refreshAccount } from './account-tab';
import { decodeBackupKey } from './backup-key';
import { refreshContracts } from './contracts';
import { $, escHtml, toast } from './dom';
import { addLog } from './log';
import { appState, node } from './state';
import { refreshTransfer } from './transfer-view';
import { saveWallet } from './wallet';

export function wireKeyRecovery(): void {
  $('#btnToggleKeyRecover').addEventListener('click', () => {
    const section = $('#keyRecoverSection');
    section.style.display = section.style.display === 'none' ? 'block' : 'none';
  });

  $('#btnRecoverKeys').addEventListener('click', async () => {
    const username = $<HTMLInputElement>('#recoverUsername').value.trim().toLowerCase();
    const keysRaw = $<HTMLTextAreaElement>('#recoverKeyPair').value.trim();
    if (!username || !keysRaw) { toast('Enter username and backup code', 'error'); return; }

    let keys: KeyPair;
    try {
      // Accept both the compact Base58 backup code and the legacy full JSON format
      const isBase58 = /^[1-9A-HJ-NP-Za-km-z]+$/.test(keysRaw) && !keysRaw.startsWith('{');
      if (isBase58) {
        const decoded = await decodeBackupKey(keysRaw);
        if (!decoded) { toast('Invalid backup code', 'error'); return; }
        keys = decoded as KeyPair;
      } else {
        keys = JSON.parse(keysRaw) as KeyPair;
      }
      if (!keys.pub || !keys.priv || !keys.epub || !keys.epriv) { toast('Invalid key format', 'error'); return; }
      // On-chain identity = engine pubkey derived from the recovered keys.
      const accountId = engineAccountId(keys.priv);

      // The username must provably belong to these keys: the account record or the
      // key-blob must bind it to accountId. Fail CLOSED when neither is reachable,
      // so a backup key cannot be attached to a username it does not own.
      const existing = node.ledger.getAccountByUsername(username);
      // Fetch the key blob to reliably get pinSalt/pinVerifier - don't rely on sync timing
      const blobData = await node.net.findKeyBlobByUsername(username);
      if (!existing && !blobData) {
        toast('No account found for this username', 'error');
        $('#recoverStatus').innerHTML = '<span style="color:var(--danger)">No account found for that username. Check the username and that your node is running/synced.</span>';
        return;
      }
      if (existing && existing.pub !== accountId) { toast('This key does not match this username', 'error'); return; }
      if (blobData && String(blobData.pub) !== accountId) { toast('This key does not match this username', 'error'); return; }
      const blobPinSalt = blobData?.pinSalt ? String(blobData.pinSalt) : (existing as Account & { pinSalt?: string } | undefined)?.pinSalt;
      const blobPinVerifier = blobData?.pinVerifier ? String(blobData.pinVerifier) : (existing as Account & { pinVerifier?: string } | undefined)?.pinVerifier;

      const account = buildAccount(username, accountId, existing?.faceMapHash || blobData?.faceMapHash as string || '', {
        pinSalt: blobPinSalt,
        pinVerifier: blobPinVerifier,
        linkedAnchor: blobData?.linkedAnchor ? String(blobData.linkedAnchor) : existing?.linkedAnchor,
        pqPub: existing?.pqPub,
        pqKemPub: existing?.pqKemPub,
      });
      if (!existing) node.ledger.registerAccount(account);

      if (!appState.localAccounts.find((a) => a.pub === accountId)) {
        const fullAcc: AccountWithKeys = { ...account, keys, balance: existing?.balance || 0 };
        appState.localAccounts.push(fullAcc);
        node.addLocalKey(accountId, keys);
        saveWallet();
      }

      $('#recoverStatus').innerHTML = `<span style="color:var(--success);">Recovered: ${escHtml(username)}</span>`;
      toast(`Recovered: ${username}`, 'success');
      addLog(`Account recovered via backup code: ${username}`, 'success');
      refreshAccount(); refreshTransfer(); refreshContracts();
    } catch { toast('Invalid backup code or JSON', 'error'); }
  });
}
