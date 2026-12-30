/**
 * Can those who keep files make the fee rise for their own gain (docs/research/2026-12-30/network-fill.md §0)? The fee goes from 1 to `top` times between the
 * marks `from` and `to`. A group that keeps the share `held` of everything fills the network with files of its own, pays for them, gets its share of that back,
 * and earns more on what everybody else stores. In units of the plain fee for all the room there is; DERIVED, nothing here is measured.
 */
export interface Push {
  /** Of all that is kept, how much the group keeps. */
  held: number;
  /** How full the network is without them, and of the bytes others store, how many are paid for (not the free gigabyte). */
  fill: number; paidPart: number;
  from: number; to: number; top: number;
  /** Past this the relays take no more lines: the group cannot fill it further. */
  stop: number;
  /** Of what is earned beyond one's own storing, burned. */
  burn?: number;
  /** Of what the fee is above the plain one, burned too. */
  extraBurned?: number;
}

export const rateAt = (fill: number, { from, to, top }: Pick<Push, 'from' | 'to' | 'top'>): number => 1 + (top - 1) * Math.min(1, Math.max(0, (fill - from) / (to - from)));

/** The most the group gains over leaving it alone, a period, and how full it makes the network for that. Above 0: it pays. */
export function bestPush(p: Push): { gain: number; fill: number } {
  const burn = p.burn ?? 0.1, extra = p.extraBurned ?? 0;
  const earns = (rate: number, bytes: number) => p.held * bytes * (1 + (rate - 1) * (1 - extra)) * (1 - burn);
  const before = earns(rateAt(p.fill, p), p.fill * p.paidPart);
  let best = { gain: 0, fill: p.fill };
  for (let fill = p.fill; fill <= p.stop + 1e-9; fill += 0.005) {
    const rate = rateAt(fill, p), junk = fill - p.fill, gain = earns(rate, p.fill * p.paidPart + junk) - junk * rate - before;
    if (gain > best.gain + 1e-12) best = { gain, fill };
  }
  return best;
}

/** The smallest share of everything a group must keep for a push to pay, from the worst start for the network; 1: never. */
export function pushPaysFrom(p: Omit<Push, 'held' | 'fill'>): number {
  for (let held = 0.01; held < 1; held += 0.01) for (let fill = 0.5; fill < p.stop; fill += 0.02) if (bestPush({ ...p, held, fill }).gain > 0) return Math.round(held * 100) / 100;
  return 1;
}
