/**
 * UNIT amounts from people and apps → milli-UNIT, strictly. Pure; pinned by amount.test.ts.
 *
 * What cannot be represented exactly is refused, never rounded or guessed: a lenient parser read "1,5" (a
 * comma-decimal locale) as 1 and sent 1 UNIT, "1e3" sent 1, and a long digit string sent a number nobody typed.
 */
import { UNIT_DECIMALS, UNIT_FACTOR } from './dag-block';

const UNIT_INPUT = /^\s*(\d*)(?:\.(\d*))?\s*$/;

/** The milli-UNIT the input denotes, zero included, or undefined if it is not an exact amount. */
function readUnit(input: string): number | undefined {
  const m = UNIT_INPUT.exec(input);
  if (!m) return undefined;
  const whole = m[1] ?? '';
  const frac = m[2] ?? '';
  if (!whole && !frac) return undefined;
  // Digits past the milli-UNIT are allowed only when they are zeros: "1.5000"
  // is exact, "1.0005" would be truncated without telling the sender.
  if (!/^0*$/.test(frac.slice(UNIT_DECIMALS))) return undefined;
  const amount = Number(whole || '0') * UNIT_FACTOR + Number(frac.slice(0, UNIT_DECIMALS).padEnd(UNIT_DECIMALS, '0'));
  return Number.isSafeInteger(amount) ? amount : undefined;
}

/** The milli-UNIT amount the input denotes, or undefined if it is not an exact positive amount. */
export function parseUnitAmount(input: string): number | undefined {
  return readUnit(input) || undefined;
}

/** "1.5" → 1500 milli-UNIT. Throws on anything that is not an exact amount ("1,5", "1e3", "-1", "0.0005"). */
export function parseUNIT(input: string): number {
  const amount = readUnit(input);
  if (amount === undefined) throw new RangeError(`Not an amount in UNIT: ${JSON.stringify(input)}`);
  return amount;
}

/** A caller's milli-UNIT as the chain's bigint, or undefined if it is not a whole positive number that a `number` holds exactly. */
export function milliUnits(amount: number | bigint): bigint | undefined {
  if (typeof amount === 'number' && !Number.isSafeInteger(amount)) return undefined;
  if (typeof amount !== 'number' && typeof amount !== 'bigint') return undefined;
  return amount > 0 ? BigInt(amount) : undefined;
}
