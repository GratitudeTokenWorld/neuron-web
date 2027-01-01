/**
 * Adding another phone or computer to an account. The owner's device shows a code that holds the account's public key and a secret; the new device reads it with its
 * camera, makes a key of its own, and sends its join request (engine/core/join-request.ts) sealed under that secret through any relay. The owner compares what both
 * screens show and approves; the answer goes back the same way. No private key travels. A relay can neither read nor swap a note; who else saw the code can send
 * a request of their own, which is why the two screens are compared. No DOM.
 */
import { buildAccount } from '../core/account';
import { generateKeyPair } from '../core/crypto';
import { encryptWithPinKey, pinFactor } from '../core/pin-crypto';
import { bytesToHex, hashHex, hexToBytes, utf8ToBytes, type Hex } from '../engine/core/hash';
import { acceptJoinAnswer, encodeJoinRequest, joinFingerprint, newJoinRequest, parseJoinAnswer, parseJoinRequest } from '../engine/core/join-request';
import { isValidLabel, subAccountName } from '../engine/core/sub-accounts';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { attesterHttpBases } from './attesters';
import { approveServer, untilRelaysKnow } from './devices';
import { NeuronError, refusal } from './errors';
import { cancelled, type Person } from './person';
import type { Session } from './session';

/** As long as a relay keeps a note (relay/link.ts). */
export const LINK_MS = 10 * 60_000;
const ASK_EVERY_MS = 2_000, WAIT_MS = 10_000, SECRET_BYTES = 16;
const REFUSED = 'refused';
/** `names`: the devices the account has, so the new one does not ask for a name that is taken. */
type Part = 'names' | 'ask' | 'answer';

const b64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b));
const unb64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), c => c.charCodeAt(0));

/** What the code says: whose account, and the secret both devices then share. */
export interface Link { pub: Hex; secret: Hex }
export const writeLink = (l: Link): string => b64(hexToBytes(l.pub + l.secret)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function readLink(code: string): Link {
  let hex = '';
  try { if (/^[\w-]{66}$/.test(code)) hex = bytesToHex(unb64(code.replace(/-/g, '+').replace(/_/g, '/'))); } catch { /* said below */ }
  if (!/^0[23][0-9a-f]{96}$/.test(hex)) throw new NeuronError('INVALID_INPUT', 'This is not a code for adding a device. Show a new one on your other device.');
  return { pub: hex.slice(0, 66), secret: hex.slice(66) };
}

const derive = (what: string, l: Link, part: Part): Hex => hashHex(utf8ToBytes(`neuron-device-link-v1|${what}|${part}|${l.pub}|${l.secret}`));
const noteId = (l: Link, part: Part): Hex => derive('id', l, part);
const noteKey = (l: Link, part: Part): Promise<CryptoKey> => crypto.subtle.importKey('raw', hexToBytes(derive('key', l, part)) as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt', 'decrypt']);
async function seal(l: Link, part: Part, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12)), body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await noteKey(l, part), utf8ToBytes(text) as Uint8Array<ArrayBuffer>));
  return b64(new Uint8Array([...iv, ...body]));
}
async function unseal(l: Link, part: Part, box: unknown): Promise<string | undefined> {
  try {
    const b = unb64(String(box));
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12) }, await noteKey(l, part), b.subarray(12)));
  } catch { return undefined; }   // not written by who has the secret
}

const NO_LONGER_GOOD = 'This code is no longer good. Show a new one.';
const SOMEBODY_ELSE = 'This code has been used already, maybe by somebody else. Do not approve anything; show a new code.';
/** The notes at the relays. One relay is enough; all are used, for either device may not reach one of them. */
export class Notes {
  constructor(private readonly bases: () => string[], private readonly ask: typeof fetch = (...a) => fetch(...a)) {}

  async put(l: Link, part: Part, text: string): Promise<void> {
    const body = JSON.stringify({ id: noteId(l, part), box: await seal(l, part, text) });
    const said = await Promise.all(this.bases().map(b => this.ask(`${b}/link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(WAIT_MS) }).then(r => r.status, () => 0)));
    // A relay that only says so stops nobody: who has the secret shows it by a note that opens.
    const there = said.includes(409) ? await this.get(l, part) : undefined;
    if (there !== undefined && there !== text) throw new NeuronError('NOT_PERMITTED', SOMEBODY_ELSE);
    if (there === undefined && !said.includes(200)) throw new NeuronError('NOT_ENOUGH_RELAYS', 'No relay answered. Try again.');
  }

  /** The note, or undefined while there is none. Two that differ: two devices have the secret. */
  async get(l: Link, part: Part): Promise<string | undefined> {
    const boxes = await Promise.all(this.bases().map(b => this.ask(`${b}/link?id=${noteId(l, part)}`, { signal: AbortSignal.timeout(WAIT_MS) }).then(r => r.json() as Promise<{ box?: unknown }>).then(j => j.box, () => undefined)));
    const texts = new Set((await Promise.all(boxes.filter(Boolean).map(b => unseal(l, part, b)))).filter(t => t !== undefined));
    if (texts.size > 1) throw new NeuronError('NOT_PERMITTED', SOMEBODY_ELSE);
    return [...texts][0];
  }

  async wait(l: Link, part: Part, until: number, signal?: AbortSignal): Promise<string> {
    for (;;) {
      if (signal?.aborted) throw cancelled();
      const t = await this.get(l, part);
      if (signal?.aborted) throw cancelled();
      if (t !== undefined) return t;
      if (Date.now() > until) throw new NeuronError('NOT_PERMITTED', NO_LONGER_GOOD);
      await new Promise(ok => setTimeout(ok, ASK_EVERY_MS));
    }
  }
}
const notesOf = (s: Session): Notes => new Notes(() => attesterHttpBases(s.node));

// ── On the device that has the account ────────────────────────────────────────

export interface DeviceCode { /** For the new device: as a picture, or inside a link. Who has it can ask to be added. */ code: string; until: number }
/** What the new device asks for. `code` is on its screen too. */
export interface DeviceRequest { name: string; code: string; request: string }

export async function newDeviceCode(s: Session, pub: string, notes = notesOf(s)): Promise<DeviceCode> {
  s.wallet.get(pub);
  if (s.node.ledger.isSubAccount(pub)) throw new NeuronError('NOT_PERMITTED', 'A device has no devices of its own');
  await s.pins.require(pub);
  const l = { pub, secret: bytesToHex(crypto.getRandomValues(new Uint8Array(SECRET_BYTES))) };
  void notes.put(l, 'names', JSON.stringify(s.node.ledger.subAccountsOf(pub).map(d => d.label))).catch(() => {});   // a help only
  return { code: writeLink(l), until: Date.now() + LINK_MS };
}
export async function awaitDevice(s: Session, c: DeviceCode, signal?: AbortSignal, notes = notesOf(s)): Promise<DeviceRequest> {
  const text = await notes.wait(readLink(c.code), 'ask', c.until, signal), { request } = parseJoinRequest(text);
  if (!request) throw new NeuronError('INVALID_INPUT', 'The other device runs another version of this app. Update both.');
  return { name: request.label, code: joinFingerprint(request.child), request: text };
}
export async function approveDevice(s: Session, c: DeviceCode, r: DeviceRequest, notes = notesOf(s)): Promise<{ username: string; pub: string }> {
  if (Date.now() > c.until) throw new NeuronError('NOT_PERMITTED', NO_LONGER_GOOD);   // the other device has given up: it would be a device nobody uses
  const l = readLink(c.code), { answer, username, pub } = await approveServer(s, l.pub, r.request).catch(async (e: NeuronError) => {
    if (e.code !== 'PIN_REQUIRED') await refuseDevice(s, c, notes).catch(() => {});
    throw e;
  });
  await notes.put(l, 'answer', answer);
  return { username, pub };
}
/** Tells the other device, which would else wait until the code is no longer good. */
export const refuseDevice = (s: Session, c: DeviceCode, notes = notesOf(s)): Promise<void> => notes.put(readLink(c.code), 'answer', REFUSED);

// ── On the new device ─────────────────────────────────────────────────────────

/** Whose account the code is for, and the names its devices have. Without `username`: no relay knows one. */
export async function whoseCode(s: Session, code: string, notes = notesOf(s)): Promise<{ pub: string; username?: string; taken: string[] }> {
  const l = readLink(code), { pub } = l, [names] = await Promise.all([notes.get(l, 'names').catch(() => undefined), s.node.resolveAccount(pub)]);
  const username = s.node.ledger.getAccountByPub(pub)?.username;
  let taken: unknown;
  try { taken = JSON.parse(names ?? '[]'); } catch { /* none said */ }
  return { pub, ...(username && username !== pub ? { username } : {}), taken: Array.isArray(taken) ? taken.filter((t): t is string => typeof t === 'string') : [] };
}

/** Asks, waits for the answer, and then has an account here. `onCode`: what both screens must show. */
export async function joinAccount(s: Session, o: { code: string; name: string; person: Pick<Person, 'newPin'>; onCode: (code: string) => void; signal?: AbortSignal }, notes = notesOf(s)): Promise<{ pub: string; username: string }> {
  const l = readLink(o.code), label = o.name.trim().toLowerCase();
  if (!isValidLabel(label)) throw new NeuronError('INVALID_INPUT', 'Device name: lowercase letters, digits and hyphens');
  if (!s.node.store.isStarted()) throw new NeuronError('NOT_STARTED', 'The node is not started');
  if (s.wallet.find(l.pub)) throw new NeuronError('NOT_PERMITTED', 'This account is on this device already');
  const { username: main, taken } = await whoseCode(s, o.code, notes);
  if (!main) throw new NeuronError('NOT_ENOUGH_RELAYS', 'No relay knows this account. Try again in a minute.');
  if (taken.includes(label)) throw new NeuronError('INVALID_INPUT', `${main} has, or had, a device named ${label}. Choose another name.`);
  const username = subAccountName(main, label);
  if (!username) throw new NeuronError('INVALID_INPUT', 'This name is too long. Choose a shorter one.');
  const pin = await o.person.newPin();
  if (!pin || o.signal?.aborted) throw cancelled();
  const keys = await generateKeyPair(), own = engineKeysFromAppPrivate(keys.priv), request = newJoinRequest(s.node.ledger.network, own.pub, label), until = Date.now() + LINK_MS;
  await notes.put(l, 'ask', encodeJoinRequest(request));
  o.onCode(joinFingerprint(own.pub));
  const text = await notes.wait(l, 'answer', until, o.signal);
  if (text === REFUSED) throw new NeuronError('USER_REJECTED', 'Your other device said no.');
  // Of the account whose name was shown here, not of another that saw the code.
  if (parseJoinAnswer(text).answer?.parent !== l.pub || !acceptJoinAnswer(text, request).delegation) throw new NeuronError('NOT_PERMITTED', 'The answer is not from the account this code is for. Show a new code.');
  const factor = await pinFactor(pin), pinVerifier = await encryptWithPinKey('PINOK', factor.key);
  if (o.signal?.aborted) throw cancelled();
  const { block, error } = s.node.ledger.openFromJoinAnswer(own, request, text);
  if (!block) throw refusal(error);
  // Kept BEFORE it is published, with its first block: a published device whose key is lost is a device nobody holds.
  await s.wallet.add({ ...buildAccount(username, own.pub, '', { pinSalt: factor.salt, pinVerifier }), keys, openBlock: block })
    .catch(e => { s.node.ledger.purgeAccount(own.pub); throw e; });
  s.pins.keep(own.pub, factor);
  await s.node.submitBlock(block);
  // It is this device's now, whatever the relays do; the node goes on telling them.
  await untilRelaysKnow(s.node, own.pub).catch((e: Error) => s.log(e.message, 'warn'));
  s.log(`This device joined as ${username}`, 'success');
  return { pub: own.pub, username };
}
