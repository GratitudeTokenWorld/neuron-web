/**
 * Account display names: the live username when known, else a truncated pub.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { type AnyBlock, blockAccount } from './blocks';
import { escHtml, trunc } from './dom';
import { api, appState } from './state';

/** For a receive block, the account that sent it (resolved via the source send block). */
function blockSender(b: AnyBlock): string {
  if (b.senderPub) return String(b.senderPub);   // engine: denormalized onto the receive
  if (b.sendFrom) return String(b.sendFrom);       // legacy AccountBlock
  const src = b.sourceHash ?? b.sendBlockHash;
  if (typeof src === 'string') {
    const send = api.getBlock(src) as AnyBlock | undefined;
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
    if (nameOf(pub)) return resolveName(pub);
  }
  if (b.senderName) return escHtml(String(b.senderName));
  return pub ? resolveName(pub) : '?';
}

const nameOf = (pub: string): string | undefined => appState.localAccounts.find(a => a.pub === pub)?.username ?? api.getAccount(pub).username;

export function resolveNamePlain(pub: string): string {
  return pub ? nameOf(pub) ?? trunc(pub) : '-';
}

export function resolveName(pub: string): string {
  if (!pub) return '-';
  const name = resolveNamePlain(pub);
  return `<a class="account-link" style="cursor:pointer;color:var(--primary);text-decoration:underline;" data-pub="${escHtml(pub)}">${escHtml(name)}</a>`;
}
