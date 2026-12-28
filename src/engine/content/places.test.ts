import { describe, it, expect } from 'vitest';
import { kmApart, placeOf, UNKNOWN_KM } from './places';
import { km, PLACES } from '../sim/placement';

describe('places', () => {
  it('knows every zone this runtime can report, old names included', () => {
    const zones = (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf('timeZone').filter(z => z.includes('/') && !z.startsWith('Etc/'));
    expect(zones.length).toBeGreaterThan(300);
    expect(zones.filter(z => !placeOf(z))).toEqual([]);
    expect(placeOf('Asia/Calcutta')).toEqual(placeOf('Asia/Kolkata'));
  });

  it('agrees with the places of the simulation, to the size of a time zone', () => {
    for (const p of PLACES) {
      const at = placeOf(p.zone)!;
      expect(km(at, p), p.zone).toBeLessThan(1_000);
    }
    expect(kmApart('Europe/Bucharest', 'America/New_York')).toBeGreaterThan(7_400);
    expect(kmApart('Europe/Bucharest', 'America/New_York')).toBeLessThan(7_900);
    expect(kmApart('Pacific/Auckland', 'America/Los_Angeles')).toBeLessThan(11_000);   // across the date line, not around the world
  });

  it('a zone nobody knows is somewhere else, but not far', () => {
    expect(kmApart(undefined, undefined)).toBe(0);
    expect(kmApart('Nowhere/Land', 'Nowhere/Land')).toBe(0);
    expect(kmApart('Europe/Paris', undefined)).toBe(UNKNOWN_KM);
    expect(kmApart('Europe/Paris', 'constructor')).toBe(UNKNOWN_KM);
  });
});
