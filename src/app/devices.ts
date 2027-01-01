/**
 * Devices = sub-accounts (engine/core/sub-accounts.ts): each device its own key and chain, named `label.main`, all one
 * human. The main key makes and revokes them; revoking cuts the device's chain where this node's copy ends, cosigned by the
 * referees (D25), and moves its balance to the main, which then collects its NFTs (node/claims.ts). No DOM.
 */
import { buildAccount } from '../core/account';
import { generateKeyPair } from '../core/crypto';
import { isValidLabel, subAccountName } from '../engine/core/sub-accounts';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import type { NeuronNode } from '../network/node';
import { NeuronError, refusal } from './errors';
import type { Session } from './session';
import { signerFor, type WalletAccount } from './wallet';

/** Half a minute for a relay to know a new device: until then nobody can look it up to pay it. */
const KNOWN_WITHIN_MS = 30_000;
export async function untilRelaysKnow(node: Pick<NeuronNode, 'relaysKnow' | 'nameOwnDevice' | 'publishLocalData'>, pub: string): Promise<void> {
  // Sent again while it is awaited: a relay listens for an account's blocks only from the moment somebody follows that account.
  for (const end = Date.now() + KNOWN_WITHIN_MS; !await node.relaysKnow(pub);) {
    if (Date.now() > end) throw new NeuronError('NOT_ENOUGH_RELAYS', 'The account is made, but no relay knows it yet. Call this again');
    await node.nameOwnDevice(pub);
    await node.publishLocalData();
    await new Promise(ok => setTimeout(ok, 1_000));
  }
}

async function mainOf(s: Session, pub: string): Promise<WalletAccount> {
  const main = s.wallet.get(pub);
  if (s.node.ledger.isSubAccount(pub)) throw new NeuronError('NOT_PERMITTED', 'A device has no devices of its own');
  await s.pins.require(pub);
  return main;
}

/** Another account on THIS device, answering to its human's PIN. */
export async function addDevice(s: Session, mainPub: string, label: string): Promise<{ pub: string; username: string }> {
  if (!isValidLabel(label)) throw new NeuronError('INVALID_INPUT', 'Device name: lowercase letters, digits and hyphens');
  const main = await mainOf(s, mainPub), keys = await generateKeyPair(), child = engineKeysFromAppPrivate(keys.priv);
  const r = s.node.ledger.createSubAccount(main.pub, signerFor(main), child, label);
  if (!r.block) throw refusal(r.error);
  const username = subAccountName(main.username, label)!;
  // Kept BEFORE it is published: a published device whose key this one lost is a device nobody holds.
  await s.wallet.add({ ...buildAccount(username, child.pub, main.faceMapHash, { pinSalt: main.pinSalt, pinVerifier: main.pinVerifier }), keys })
    .catch(e => { s.node.ledger.purgeAccount(child.pub); throw e; });
  await s.node.submitBlock(r.block);
  s.log(`Device sub-account ${username} created`, 'success');
  return { pub: child.pub, username };
}

/** A server's join request (engine/core/join-request.ts), approved: the answer goes back to that server, whose key never left it. */
export async function approveServer(s: Session, mainPub: string, request: string): Promise<{ answer: string; username: string; pub: string }> {
  const main = await mainOf(s, mainPub), r = s.node.ledger.answerJoinRequest(main.pub, signerFor(main), request);
  if (!r.answer || !r.request) throw refusal(r.error);
  s.node.expectDevice(main.pub, r.request.child);
  const username = subAccountName(main.username, r.request.label) ?? r.request.label;
  s.log(`Server ${username} approved; it joins once it has the answer`, 'success');
  return { answer: r.answer, username, pub: r.request.child };
}

/** For good. `cutAt`: the last block of the device that still counts. */
export async function revokeDevice(s: Session, mainPub: string, devicePub: string): Promise<{ cutAt: number }> {
  const main = await mainOf(s, mainPub), r = await s.node.revokeSub(main.pub, devicePub, signerFor(main));
  if (!r.block) throw refusal(r.error);
  s.log(`Device revoked at #${r.block.cutIndex}`, 'success');
  return { cutAt: Number(r.block.cutIndex) };
}
