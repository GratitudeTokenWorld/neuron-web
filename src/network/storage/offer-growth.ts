/**
 * An offer that grows by itself, up to a limit its person set on this device (D36.3). The network then finds room that is there already, before anybody has to be asked.
 *
 * It grows when what is kept here fills it, which this device measures itself: no stranger's word about the network moves anything onto its disk. Each step is a block
 * on the chain, so it doubles: from 15 GB to 1 TB are seven. It ends for good when the disk turns out to be full (room.ts → diskFull), for the limit was then wrong.
 */
import { SHORT_AT } from './upload-room';

const KEY = 'neuronchain_offer_grows';
/** A last step smaller than this part of the limit is not worth a block of its own. ASSUMED. */
const LAST_STEP = 1 / 4;

/** What to offer next, in GB, or undefined: it stays as it is. */
export function nextOffer(offeredGB: number, usedGB: number, limitGB: number): number | undefined {
  if (!(offeredGB > 0) || !(limitGB > offeredGB) || !(usedGB >= SHORT_AT * offeredGB)) return undefined;
  const next = Math.ceil(2 * offeredGB);
  return limitGB - next < LAST_STEP * limitGB ? limitGB : next;
}

/** The limit, for one account: a device serves under one. */
export class OfferGrowth {
  constructor(private readonly memory: () => { get(key: string): string | null; set(key: string, value: string): void }) {}

  limitOf(pub: string | undefined): number | undefined {
    try {
      const [who, gb] = (this.memory().get(KEY) ?? '').split(' ');
      return pub && who === pub && Number(gb) > 0 && Number.isFinite(Number(gb)) ? Number(gb) : undefined;
    } catch { return undefined; }
  }
  /** Undefined: it stays as large as it is. */
  set(pub: string, limitGB: number | undefined): void {
    if (limitGB === undefined && this.limitOf(pub) === undefined) return;   // another account's is not touched
    this.memory().set(KEY, limitGB === undefined ? '' : `${pub} ${limitGB}`);
  }
}
