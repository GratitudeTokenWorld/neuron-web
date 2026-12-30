/**
 * From the window of an app to the app of this network and back: signing up, recovering, another PIN or face are done there, where the
 * camera and the PIN already are, and nothing of them passes through the app that asked (docs/UI-ACTIONS-AND-API.md C10). Same window, same
 * origin; what is remembered is this window's alone.
 */
const KEY = 'neuronchain_visit';
export type What = 'account' | 'pin' | 'face';
/** `pub`: the account the app is connected to; another one's PIN is not what it asked for. */
interface Visit { app: string; id: string; what: What; pub?: string; done: boolean }

const read = (): Visit | null => { try { return JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Visit | null; } catch { return null; } };

export function goTo(app: string, id: string, what: What, pub?: string): void {
  sessionStorage.setItem(KEY, JSON.stringify({ app, id, what, pub, done: false } satisfies Visit));
  location.href = './';
}

/** Once: did the person do what the request `id` sent them for? Null: it did not send them. */
export function backFrom(id: string): boolean | null {
  const v = read();
  if (v?.id !== id) return null;
  sessionStorage.removeItem(KEY);
  return v.done;
}

export const visit = (): Visit | null => read();
export function visitDone(what: What, pub?: string): void { const v = read(); if (v?.what === what && (!v.pub || v.pub === pub)) sessionStorage.setItem(KEY, JSON.stringify({ ...v, done: true })); }
export function goBack(): void { location.href = 'connect.html'; }
