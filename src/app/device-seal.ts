/**
 * At-rest sealing of this device's secrets in localStorage: AES-GCM under a
 * device key that lives beside it. It hides the wallet from a casual read of
 * storage, not from code running in this origin — the custody that matters is
 * the face + PIN + share blob (face-store.ts). Everything that keeps a private
 * key on this device uses this one seal, so none is held more weakly.
 */

/** The slice of `Storage` used here (tests pass a Map-backed one). */
export interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

const SESSION_KEY_NAME = 'neuronchain_session_key';

async function deviceKey(store: KV): Promise<CryptoKey> {
  // localStorage, not sessionStorage: mobile browsers (iOS Safari) clear the
  // latter on reload, which silently wiped every account after a reload.
  const saved = store.getItem(SESSION_KEY_NAME);
  if (saved) {
    const raw = Uint8Array.from(atob(saved), c => c.charCodeAt(0));
    return crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
  }
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const exported = await crypto.subtle.exportKey('raw', key);
  store.setItem(SESSION_KEY_NAME, btoa(String.fromCharCode(...new Uint8Array(exported))));
  return key;
}

export async function sealForDevice(plain: string, store: KV = localStorage): Promise<string> {
  const key = await deviceKey(store);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  let s = '';
  for (const b of out) s += String.fromCharCode(b);
  return btoa(s);
}

/** Throws if `sealed` was not sealed under this device's key. */
export async function openForDevice(sealed: string, store: KV = localStorage): Promise<string> {
  const key = await deviceKey(store);
  const all = Uint8Array.from(atob(sealed), c => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, key, all.slice(12));
  return new TextDecoder().decode(plain);
}
