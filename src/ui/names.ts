/**
 * Account display names: the live username when known, else a truncated pub.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { type AnyBlock, blockAccount } from './blocks';
import { escHtml, trunc } from './dom';
import { appState, node } from './state';

/** For a receive block, the account that sent it (resolved via the source send block). */
function blockSender(b: AnyBlock): string {
  if (b.senderPub) return String(b.senderPub);   // engine: denormalized onto the receive
  if (b.sendFrom) return String(b.sendFrom);       // legacy AccountBlock
  const src = b.sourceHash ?? b.sendBlockHash;
  if (typeof src === 'string') {
    const send = node.ledger.getBlock(src) as AnyBlock | undefined;
    if (send) return blockAccount(send);
  }
  return '';
}

/**
 * HTML-safe sender for a receive: the live username if we hold the record, else
 * the block's `senderName` snapshot (we rarely hold the sender's chain), else the pub.
 */
export function senderDisplay(b: AnyBlock): string {
  const pub = blockSender(b);
  if (pub) {
    const known = appState.localAccounts.some(a => a.pub === pub) || node.ledger.accounts.has(pub);
    if (known) return resolveName(pub);
  }
  if (b.senderName) return escHtml(String(b.senderName));
  return pub ? resolveName(pub) : '?';
}

export function resolveNamePlain(pub: string): string {
  if (!pub) return '-';
  for (const a of appState.localAccounts) if (a.pub === pub) return a.username;
  for (const [, acc] of node.ledger.accounts) if (acc.pub === pub && acc.username !== pub) return acc.username;
  return trunc(pub);
}

export function resolveName(pub: string): string {
  if (!pub) return '-';
  const name = resolveNamePlain(pub);
  return `<a class="account-link" style="cursor:pointer;color:var(--primary);text-decoration:underline;" data-pub="${escHtml(pub)}">${escHtml(name)}</a>`;
}
