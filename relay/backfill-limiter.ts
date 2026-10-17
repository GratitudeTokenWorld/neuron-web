/**
 * The relay's ONE backfill limiter. A leaf module so both the requesters
 * (backfill.ts) and the archive that settles on data arriving
 * (engine-blocks.ts) can reach it without importing each other.
 *
 * Archive backfill: on a MISS, ask peers — never sync-on-rejoin, which is
 * O(archive) (ARCHITECTURE.md §6.3). The limiter stops a URL scan becoming
 * federation-wide gossip.
 */

import { BackfillLimiter } from '../src/engine/net/archive-backfill.js';

export const backfill = new BackfillLimiter();
