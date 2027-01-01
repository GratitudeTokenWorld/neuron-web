import type { DeviceKind } from '../../engine/content/presence';

/** What this is: a guess from what the browser says of itself. A node outside one is a server. */
export function deviceKind(nav: { userAgent?: string; userAgentData?: { mobile?: boolean } } | undefined = typeof window === 'undefined' ? undefined : navigator): DeviceKind {
  if (!nav) return 'server';
  return nav.userAgentData?.mobile || /Android|iPhone|iPad|Mobi/i.test(nav.userAgent ?? '') ? 'phone' : 'computer';
}
