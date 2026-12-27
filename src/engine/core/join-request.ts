/**
 * Joining a device to a main account with no private key moving
 * (docs/research/2026-12-26/storage-node.md §3): the device prints a request,
 * the owner's browser answers with the main key's delegation, the device
 * builds and signs its own `sub-open` (sub-accounts.ts — its validity rule is
 * unchanged). Neither text holds a secret. Each has exactly one encoding, and
 * the main key only ever signs `delegationPayload`: an attacker who gets a
 * request answered gains a device under the victim's name, never a signature
 * over text of its choosing.
 */

import { randomBytes } from '@noble/hashes/utils';
import { bytesToHex, hashHex, utf8ToBytes } from './hash.js';
import { verify, type KeyPair } from './keys.js';
import { delegationPayload, isValidLabel, MAX_SUBS_PER_PARENT, signDelegation } from './sub-accounts.js';

const REQUEST_TAG = 'neuron-join-request-v1';
const ANSWER_TAG = 'neuron-join-answer-v1';
/** Lowercase, digits and inner hyphens: no field can carry the separator or a newline into `delegationPayload`. */
const NETWORK_RE = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;
const PUB_RE = /^0[23][0-9a-f]{64}$/;
const CODE_RE = /^[0-9a-f]{16}$/;
const SIG_RE = /^[0-9a-f]{128}$/;

/** What the device asks for. `code` is one-time, public and not signed: it guards against pasting another request's answer, nothing more. */
export interface JoinRequest { network: string; child: string; label: string; code: string }
/** The owner's answer: the request echoed, the main key, and its signature over `delegationPayload`. */
export interface JoinAnswer extends JoinRequest { parent: string; delegation: string }

function requestFieldError(r: JoinRequest): string | undefined {
  if (!NETWORK_RE.test(r.network)) return 'invalid network name';
  if (!PUB_RE.test(r.child)) return 'invalid device key';
  if (!isValidLabel(r.label)) return 'invalid device name';
  if (!CODE_RE.test(r.code)) return 'invalid one-time code';
  return undefined;
}

/** A fresh request for the device key `child`; throws on an invalid field. */
export function newJoinRequest(network: string, child: string, label: string): JoinRequest {
  const r = { network, child, label, code: bytesToHex(randomBytes(8)) };
  const err = requestFieldError(r);
  if (err) throw new Error(err);
  return r;
}

export function encodeJoinRequest(r: JoinRequest): string {
  const err = requestFieldError(r);
  if (err) throw new Error(err);
  return [REQUEST_TAG, r.network, r.child, r.label, r.code].join(' ');
}

/** The request in `text`, or why not. Nothing is trimmed or repaired: the one encoding or nothing. */
export function parseJoinRequest(text: string): { request?: JoinRequest; error?: string } {
  const f = typeof text === 'string' ? text.split(' ') : [];
  if (f.length !== 5 || f[0] !== REQUEST_TAG) return { error: 'not a device request' };
  const request: JoinRequest = { network: f[1]!, child: f[2]!, label: f[3]!, code: f[4]! };
  const error = requestFieldError(request);
  return error ? { error } : { request };
}

export function encodeJoinAnswer(a: JoinAnswer): string {
  const err = requestFieldError(a) ?? (!PUB_RE.test(a.parent) ? 'invalid main key' : !SIG_RE.test(a.delegation) ? 'invalid delegation' : undefined);
  if (err) throw new Error(err);
  return [ANSWER_TAG, a.network, a.parent, a.child, a.label, a.code, a.delegation].join(' ');
}

export function parseJoinAnswer(text: string): { answer?: JoinAnswer; error?: string } {
  const f = typeof text === 'string' ? text.split(' ') : [];
  if (f.length !== 7 || f[0] !== ANSWER_TAG) return { error: 'not a device answer' };
  const answer: JoinAnswer = { network: f[1]!, parent: f[2]!, child: f[3]!, label: f[4]!, code: f[5]!, delegation: f[6]! };
  const error = requestFieldError(answer) ?? (!PUB_RE.test(answer.parent) ? 'invalid main key' : !SIG_RE.test(answer.delegation) ? 'invalid delegation' : undefined);
  return error ? { error } : { answer };
}

/**
 * The owner's side: sign the delegation a request asks for, or say why not.
 * `devices` is every device the main already has, revoked ones included:
 * the relays archive at most MAX_SUBS_PER_PARENT, a second device under one
 * name would make `label.main` resolve by arrival order, which a requester
 * steers, and a second delegation of one key lets it sign two geneses.
 */
export function answerJoinRequest(
  text: string, owner: { network: string; parent: Pick<KeyPair, 'pub' | 'priv'>; devices: readonly { pub: string; label: string }[] },
): { answer?: string; request?: JoinRequest; error?: string } {
  const { request, error } = parseJoinRequest(text);
  if (!request) return { error };
  if (request.network !== owner.network) return { error: `the device is on ${request.network}, this account on ${owner.network}` };
  if (request.child === owner.parent.pub) return { error: 'a key cannot delegate to itself' };
  if (owner.devices.length >= MAX_SUBS_PER_PARENT) return { error: `at most ${MAX_SUBS_PER_PARENT} sub-accounts` };
  if (owner.devices.some(d => d.pub === request.child)) return { error: 'this device already belongs, or once belonged, to this account: it needs a new key' };
  if (owner.devices.some(d => d.label === request.label)) return { error: `this account already has a device named ${request.label}` };
  const delegation = signDelegation(request.network, owner.parent, request.child, request.label);
  return { request, answer: encodeJoinAnswer({ ...request, parent: owner.parent.pub, delegation }) };
}

/** The device's side: the answer is to THIS request and its delegation verifies; returns what the `sub-open` needs. */
export function acceptJoinAnswer(text: string, request: JoinRequest): { parent?: string; delegation?: string; error?: string } {
  const { answer, error } = parseJoinAnswer(text);
  if (!answer) return { error };
  if (answer.network !== request.network) return { error: 'the answer is for another network' };
  if (answer.child !== request.child) return { error: 'the answer is for another device key' };
  if (answer.label !== request.label) return { error: 'the answer names another device name' };
  if (answer.code !== request.code) return { error: 'the answer is to another request' };
  if (answer.parent === answer.child) return { error: 'a key cannot delegate to itself' };
  if (!verify(answer.delegation, delegationPayload(answer.network, answer.parent, answer.child, answer.label), answer.parent)) {
    return { error: 'the delegation is not signed by the main key it names' };
  }
  return { parent: answer.parent, delegation: answer.delegation };
}

/** What the owner compares with what the device prints: 80 bits of the key's hash, too many to grind a look-alike key for. */
export function joinFingerprint(child: string): string {
  return hashHex(utf8ToBytes(`neuron-join-fp-v1|${child}`)).slice(0, 20).match(/.{4}/g)!.join('-');
}
