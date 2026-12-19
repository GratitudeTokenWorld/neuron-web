/**
 * UNIT constants and formatters for the app layer. (The legacy `AccountBlock`
 * shape that gave this file its name is gone; the engine's `Block`,
 * src/engine/core/block.ts, is the only block.) Nothing here is consensus.
 */
import { MINT_AMOUNT } from '../engine/core/block';

export const UNIT_DECIMALS = 3;
export const UNIT_FACTOR = 1000;
/** The signup grant, milli-UNIT (1M UNIT); defined once in the engine. */
export const VERIFICATION_MINT_AMOUNT = Number(MINT_AMOUNT);

export function formatUNIT(milliUnits: number | bigint): string {
  // Engine blocks carry bigint amounts; coerce so the same formatter works for both.
  if (typeof milliUnits === 'bigint') milliUnits = Number(milliUnits);
  if (!Number.isFinite(milliUnits)) return '—';   // never render an unmeasured value as a number
  const sign = milliUnits < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(milliUnits));
  // Fixed 'en-US' grouping: the decimal point is always '.', so a locale that
  // groups with '.' made 1234.567 read as "1.234.567".
  const whole = Math.floor(abs / UNIT_FACTOR).toLocaleString('en-US');
  const frac = abs % UNIT_FACTOR;
  if (frac === 0) return `${sign}${whole}`;
  const fracStr = frac.toString().padStart(UNIT_DECIMALS, '0').replace(/0+$/, '');
  return `${sign}${whole}.${fracStr}`;
}

export function parseUNIT(input: string): number {
  const parts = input.trim().split('.');
  const whole = parseInt(parts[0] || '0', 10) || 0;
  let frac = 0;
  if (parts[1]) {
    const fracStr = parts[1].slice(0, UNIT_DECIMALS).padEnd(UNIT_DECIMALS, '0');
    frac = parseInt(fracStr, 10) || 0;
  }
  return whole * UNIT_FACTOR + frac;
}
