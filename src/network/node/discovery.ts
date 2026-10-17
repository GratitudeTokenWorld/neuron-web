/**
 * Provider-discovery cadence: how often the archives are re-asked which
 * storage providers exist, and the early retries while relays come up.
 */
import { pollIntervalMs } from '../../engine/content/custody';

/**
 * Base interval for re-asking the archives which storage providers exist —
 * not the 4 h storage tick, so a newly registered provider is seen promptly.
 * Cheap: the answer is capped at 50 records. Scaled by `pollIntervalMs`.
 */
export const PROVIDER_DISCOVERY_BASE_MS = 10 * 60 * 1000;

/** Early retry delays while the relay connections are still coming up. */
export const PROVIDER_DISCOVERY_RETRIES_MS = [15_000, 30_000, 60_000];

/**
 * The delay before the next start-up retry, or undefined to stop: stop once
 * anything was found or the retries are spent.
 */
export function discoveryRetryDelay(found: number, attempt: number): number | undefined {
  if (found > 0 || attempt >= PROVIDER_DISCOVERY_RETRIES_MS.length) return undefined;
  return PROVIDER_DISCOVERY_RETRIES_MS[attempt]!;
}

/**
 * The steady-state poll: population-scaled and jittered, because `P` clients
 * on a fixed timer hit the archives at `P/T` (ARCHITECTURE.md §11, principle 5).
 * Population is estimated from the providers we know of.
 */
export function discoveryPollMs(knownProviders: number): number {
  return pollIntervalMs(PROVIDER_DISCOVERY_BASE_MS, knownProviders);
}
