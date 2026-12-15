/**
 * Device-local hints a node reads about itself: a stable device id and a
 * region hint. Both are SELF-ASSERTED — they may inform placement, never
 * authorise anything.
 */

import { MAX_REGION_HINT_LENGTH } from '../../engine/content/presence';

/**
 * A stable per-device ID in localStorage (survives reloads, unlike the peerId).
 * ⚠ A HINT only — self-asserted, so it may merge failure domains, never split them.
 */
export function getDeviceId(): string {
  try {
    let id = localStorage.getItem('neuronchain_device_id');
    if (!id) { id = crypto.randomUUID(); localStorage.setItem('neuronchain_device_id', id); }
    return id;
  } catch { return ''; }
}

// Longest region hint we will put on the wire (rides the beacon's `countryCode`):
// the bound receivers enforce, one owner.
export { MAX_REGION_HINT_LENGTH };

/**
 * The bounds check behind getRegionHint, pure: a non-empty string of at most
 * MAX_REGION_HINT_LENGTH characters, or undefined. The value is local today,
 * but it leaves the device, so it is bounded like any outbound field.
 */
export function regionHintFrom(tz: unknown): string | undefined {
  return typeof tz === 'string' && tz.length > 0 && tz.length <= MAX_REGION_HINT_LENGTH ? tz : undefined;
}

/**
 * A self-reported region hint for replica diversity: the device's IANA time
 * zone (e.g. 'Europe/Bucharest'), read locally. It used to be a country code
 * from a third-party IP lookup, which sent every client's IP to that service at
 * startup. Rides the beacon's `countryCode` field; undefined when unavailable.
 */
export function getRegionHint(): string | undefined {
  try {
    return regionHintFrom(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch { return undefined; }
}
