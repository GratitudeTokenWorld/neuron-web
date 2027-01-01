/**
 * The devices its person knows of: approved or added in this browser, or said to be theirs. Any other one was added elsewhere,
 * with the account's own key: by the person on another computer, or by somebody who has that key. So the app asks.
 */
export const KNOWN_DEVICES_KEY = 'neuronchain_known_devices';
/** Sixteen devices for each main account; the oldest go first, and are asked about once more. */
const MAX = 256;

const read = (): string[] => {
  try { const l: unknown = JSON.parse(localStorage.getItem(KNOWN_DEVICES_KEY) ?? '[]'); return Array.isArray(l) ? l.filter(p => typeof p === 'string') : []; } catch { return []; }
};
export const isKnownDevice = (pub: string): boolean => read().includes(pub);
export function knowDevice(pub: string): void {
  try { localStorage.setItem(KNOWN_DEVICES_KEY, JSON.stringify([...read().filter(p => p !== pub), pub].slice(-MAX))); } catch { /* full: asked again */ }
}

/** The devices to ask about: not cut off, no key here, and not known. */
export const unknownDevices = <D extends { pub: string; revoked: boolean }>(devices: readonly D[], isHere: (pub: string) => boolean): D[] =>
  devices.filter(d => !d.revoked && !isHere(d.pub) && !isKnownDevice(d.pub));
