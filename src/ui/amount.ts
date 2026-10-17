/**
 * UNIT amount input → milli-UNIT, strictly. Pure; pinned by amount.test.ts.
 *
 * `parseUNIT` (core/dag-block) is lenient by design — parseInt semantics — and
 * that is wrong for the money path: "1,5" (a comma-decimal locale) parsed as 1
 * and sent 1 UNIT, "1.2.3" sent 1.2, "1e3" sent 1, "0.0005" silently became 0,
 * and a long digit string sent a float that is not the number typed. The send
 * button must refuse what it cannot represent exactly, not round it.
 */
import { UNIT_DECIMALS, parseUNIT } from '../core/dag-block';

const UNIT_INPUT = /^\s*(\d*)(?:\.(\d*))?\s*$/;

/** The milli-UNIT amount the input denotes, or undefined if it is not an exact positive amount. */
export function parseUnitAmount(input: string): number | undefined {
  const m = UNIT_INPUT.exec(input);
  if (!m) return undefined;
  const whole = m[1] ?? '';
  const frac = m[2] ?? '';
  if (!whole && !frac) return undefined;
  // Digits past the milli-UNIT are allowed only when they are zeros: "1.5000"
  // is exact, "1.0005" would be truncated without telling the sender.
  if (!/^0*$/.test(frac.slice(UNIT_DECIMALS))) return undefined;
  const amount = parseUNIT(input);
  if (!Number.isSafeInteger(amount) || amount <= 0) return undefined;
  return amount;
}
