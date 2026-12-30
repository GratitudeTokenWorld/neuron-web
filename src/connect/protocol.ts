/**
 * What an app and the signer say to each other (docs/UI-ACTIONS-AND-API.md C7). An app asks for an INTENT; the signer builds what
 * is signed. There is no way to ask for a signature over given bytes: the engine's `sign` takes any text, so one would sign a
 * block, a device or a reset. Pure: both sides and the tests use it.
 */
import { lengthPrefixed } from '../engine/core/attestation';
import { hashHex, utf8ToBytes } from '../engine/core/hash';
import { sign, verify } from '../engine/core/keys';
import type { ErrorCode } from '../app/errors';

export const PROTOCOL = 1;

/** What a person can allow an app. */
export const SCOPES = {
  'account.read': 'See your name, public key and balance, and sign you in',
  'payments.send': 'Ask you for payments',
  'nft.write': 'Ask you to make, give or destroy NFTs',
  'files.publish': 'Ask you to publish files',
  'files.manage': 'See the list of all your files, and ask you to open, replace or remove them',
  'storage.provide': 'Ask you to offer space on this device, or to stop',
  'devices.manage': 'Ask you to add or cut off devices of your account',
} as const;
export type Scope = keyof typeof SCOPES;

export type Intent =
  | { type: 'account.get' }
  /** Proves to the app's server who this is: {@link verifyLogin}. `nonce`: from that server, used once. */
  | { type: 'login'; nonce: string }
  | { type: 'send'; to: string; amountMilli: string }
  | { type: 'payment.recall'; sendHash: string }
  | { type: 'nft.mint'; contentRef: string; meta: Record<string, string> }
  | { type: 'nft.transfer'; tokenId: string; to: string }
  | { type: 'nft.burn'; tokenId: string }
  | { type: 'nft.claim'; tokenId: string }
  | { type: 'file.publish'; data: Uint8Array; mimeType: string; name?: string; visibility: 'private' | 'public' }
  | { type: 'file.replace'; cid: string; data: Uint8Array; mimeType?: string; name?: string }
  | { type: 'file.remove'; cid: string }
  | { type: 'file.read'; cid: string }
  | { type: 'file.list'; limit?: number; before?: number }
  | { type: 'storage.serve'; capacityGB: number }
  | { type: 'storage.stop' }
  | { type: 'device.approve'; request: string }
  | { type: 'device.revoke'; device: string }
  | { type: 'relay.announce'; address: string };
export type IntentType = Intent['type'];

export const SCOPE_OF: Readonly<Record<IntentType, Scope>> = {
  'account.get': 'account.read', login: 'account.read',
  send: 'payments.send', 'payment.recall': 'payments.send',
  'nft.mint': 'nft.write', 'nft.transfer': 'nft.write', 'nft.burn': 'nft.write', 'nft.claim': 'nft.write',
  'file.publish': 'files.publish', 'file.replace': 'files.publish', 'file.remove': 'files.publish', 'file.read': 'files.publish', 'file.list': 'files.publish',
  'storage.serve': 'storage.provide', 'storage.stop': 'storage.provide',
  'device.approve': 'devices.manage', 'device.revoke': 'devices.manage', 'relay.announce': 'devices.manage',
};
/** They change nothing: asked twice, they are answered twice. */
export const READS: ReadonlySet<IntentType> = new Set(['account.get', 'login', 'file.read', 'file.list']);

export type Request =
  | { id: string; method: 'connect'; network: string; scopes: Scope[]; appName: string }
  | { id: string; method: 'request'; intent: Intent }
  /** The page where the person does it themselves; the app learns only whether they did. */
  | { id: string; method: 'open'; what: 'pin' | 'face' };

export interface ReplyError { code: ErrorCode; message: string; retryAfterMs?: number }
export type Reply = { v: 1; id: string; result: unknown } | { v: 1; id: string; error: ReplyError };
/**
 * `ready`: the signer listens, also after it was loaded again: what is not answered yet is sent again. `doing`: from here on it may be
 * done. `asking`: it waits for the person, so a window that closes now has said no.
 */
export type Notice = { v: 1; event: 'ready' } | { v: 1; event: 'doing' | 'asking'; id: string };
export type Outgoing = Reply | Notice;

/** What `connect` gives the app. */
export interface Connected { pub: string; username: string; scopes: Scope[] }

const ID = /^[\w-]{8,64}$/, HASH = /^[0-9a-f]{64}$/, CID = /^[A-Za-z0-9]{20,128}$/, PUB = /^0[23][0-9a-f]{64}$/, MIME = /^[\w.+-]{1,64}\/[\w.+-]{1,64}(;[ \w=.+"-]{0,64})?$/;
/** A file handed over in one message; it is in memory on both sides. */
export const FILE_MAX = 256 * 1024 * 1024;

const text = (max: number, min = 1) => (x: unknown): x is string => typeof x === 'string' && x.length >= min && x.length <= max;
const like = (re: RegExp) => (x: unknown): x is string => typeof x === 'string' && re.test(x);
const count = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const bytes = (x: unknown): x is Uint8Array => x instanceof Uint8Array && x.length <= FILE_MAX;
const details = (x: unknown): x is Record<string, string> => plain(x) && Object.keys(x).length <= 32
  && Object.entries(x).every(([k, v]) => text(64)(k) && text(1024, 0)(v));
const plain = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x) && !(x instanceof Uint8Array);

type Check = (x: unknown) => boolean;
/** Each field of each intent; one in square brackets may be absent. Nothing else may be there: it would not be shown. */
const FIELDS: Readonly<Record<IntentType, Record<string, Check>>> = {
  'account.get': {},
  login: { nonce: like(/^[\w.~+/=-]{16,200}$/) },
  send: { to: text(130), amountMilli: like(/^[1-9]\d{0,15}$/) },
  'payment.recall': { sendHash: like(HASH) },
  'nft.mint': { contentRef: text(1024), meta: details },
  'nft.transfer': { tokenId: like(HASH), to: text(130) },
  'nft.burn': { tokenId: like(HASH) },
  'nft.claim': { tokenId: like(HASH) },
  'file.publish': { data: bytes, mimeType: like(MIME), '[name]': text(255), visibility: x => x === 'private' || x === 'public' },
  'file.replace': { cid: like(CID), data: bytes, '[mimeType]': like(MIME), '[name]': text(255) },
  'file.remove': { cid: like(CID) },
  'file.read': { cid: like(CID) },
  'file.list': { '[limit]': count, '[before]': count },
  'storage.serve': { capacityGB: x => typeof x === 'number' && Number.isFinite(x) && x > 0 && x <= 1_000_000 },
  'storage.stop': {},
  'device.approve': { request: text(400) },
  'device.revoke': { device: like(PUB) },
  'relay.announce': { address: text(400) },
};

/** The intent as a new object with the known fields and no others, or what is wrong with it. */
export function parseIntent(x: unknown): Intent | string {
  if (!plain(x) || typeof x.type !== 'string' || !Object.hasOwn(FIELDS, x.type)) return 'there is no such request';
  const fields = FIELDS[x.type as IntentType], out: Record<string, unknown> = { type: x.type };
  for (const [field, ok] of Object.entries(fields)) {
    const optional = field.startsWith('['), name = optional ? field.slice(1, -1) : field, v = x[name];
    if (v === undefined && optional) continue;
    if (!ok(v)) return `${x.type}: ${name} is missing or not what it must be`;
    out[name] = plain(v) ? { ...v } : v;
  }
  const extra = Object.keys(x).find(k => !(k in out) && x[k] !== undefined);
  return extra ? `${x.type}: ${extra.slice(0, 40)} is not known` : out as Intent;
}

/** A message of an app. A text: what is wrong with it, for an answer to `id` if it has one. */
export function parseRequest(x: unknown): Request | { id?: string; wrong: string } {
  if (!plain(x) || x.v !== PROTOCOL || !like(ID)(x.id)) return { wrong: 'not a request' };
  const { id, method, params: p } = x, wrong = (why: string) => ({ id, wrong: why });
  if (!plain(p)) return wrong('params are missing');
  if (method === 'request') {
    const intent = parseIntent(p);
    return typeof intent === 'string' ? wrong(intent) : { id, method, intent };
  }
  if (method === 'open') return p.what === 'pin' || p.what === 'face' ? { id, method, what: p.what } : wrong('there is no such page');
  if (method !== 'connect') return wrong('there is no such method');
  if (!text(32)(p.network) || !text(80)(p.appName)) return wrong('network and appName are needed');
  if (!Array.isArray(p.scopes) || !p.scopes.length || !p.scopes.every((s): s is Scope => typeof s === 'string' && Object.hasOwn(SCOPES, s))) return wrong('scopes: one or more of those there are');
  return { id, method, network: p.network, appName: p.appName, scopes: [...new Set(p.scopes)].sort() };
}

/** What was asked, so that one id can never stand for two things. */
export function digestOf(i: Intent): string {
  return hashHex(utf8ToBytes(JSON.stringify(Object.entries(i).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, v instanceof Uint8Array ? hashHex(v) : plain(v) ? Object.entries(v).sort() : v]))));
}

// ── Signing in ──────────────────────────────────────────────────────────────

const LOGIN = 'neuron-app-login-v1';
export const LOGIN_FOR_MS = 5 * 60_000;

/** For the app's server, which checks it with {@link verifyLogin}. */
export interface LoginProof { network: string; origin: string; pub: string; username: string; nonce: string; expiresAt: number; signature: string }
type LoginFields = Omit<LoginProof, 'signature'>;

/** Its first field is this protocol's alone, and each field's length comes before it: it reads as nothing else that is ever signed. */
const loginPayload = (p: LoginFields): Uint8Array => lengthPrefixed([LOGIN, p.network, p.origin, p.pub, p.username, p.nonce, String(p.expiresAt)]);

export const signLogin = (f: LoginFields, priv: string): LoginProof => ({ ...f, signature: sign(loginPayload(f), priv) });

/**
 * True if the holder of `proof.pub` signed in to THIS app, for THIS nonce, just now. `origin`: your own address as a browser writes it
 * (`https://shop.example`). Take each nonce once. The name is the signer's word: look an account up by `pub`.
 */
export function verifyLogin(proof: unknown, expect: { origin: string; nonce: string; network?: string; now?: number }): proof is LoginProof {
  if (!plain(proof)) return false;
  const { network, origin, pub, username, nonce, expiresAt, signature } = proof as unknown as LoginProof, now = expect.now ?? Date.now();
  if (![network, origin, username, nonce, signature].every(x => typeof x === 'string') || !like(PUB)(pub) || !count(expiresAt)) return false;
  if (network !== (expect.network ?? 'testnet') || origin !== expect.origin || nonce !== expect.nonce) return false;
  // The clocks of two machines differ by a minute more often than somebody steals a proof and has a use for it.
  if (expiresAt < now - 60_000 || expiresAt > now + LOGIN_FOR_MS + 60_000) return false;
  return verify(signature, loginPayload({ network, origin, pub, username, nonce, expiresAt }), pub);
}

/** The pages the signer talks to. Over plain http anybody on the way could be the app, so only a page on this machine may. */
export function isAppOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return u.origin === origin && (u.protocol === 'https:' || (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\]|[\w-]+\.localhost)$/.test(u.hostname)));
  } catch { return false; }
}
