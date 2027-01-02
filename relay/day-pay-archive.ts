/** What this relay's archive says to the daily pay (day-pay.ts): whose device a key is, what a storer has reserved, what its lock pays for a day. */
import { closedOn, paidOn, paysFor } from '../src/engine/content/escrow.js';
import { GIVES_GB } from '../src/engine/content/gives.js';
import { GB_BYTES } from '../src/engine/content/storage-price.js';
import type { Storer } from '../src/engine/content/day-pay.js';
import type { Hex } from '../src/engine/core/hash.js';
import { dayOf, isFreeDay, SLOTS_NEEDED } from '../src/engine/content/checker-draw.js';
import { anchorBefore } from '../src/engine/core/checkpoint.js';
import { lockOn } from '../src/engine/core/storage-lock.js';
import { heardOn, humansOn, isRevoked, numberOf, personsOf, refereesOf } from './attendance.js';
import { cosignerLedger } from './checkpoints.js';
import { dayPayTick, emptyShown, fullNow, namedHere, shownNow, type Archive, type Closing } from './day-pay.js';
import { givesTick, lessFrom, smallOf, type GivesDeps } from './gives.js';
import { dayChecksTick, dayFailed, dayPassed } from './day-checks.js';
import { unseenLocks } from './unseen-locks.js';

type Network = 'testnet' | 'mainnet';
const onePerson = (network: string, pub: Hex): Hex | undefined => { const p = personsOf(network, pub); return p.length === 1 ? p[0] : undefined; };

export const archiveOf = (network: string): Archive => ({
  personOf: pub => (isRevoked(network, pub) ? undefined : onePerson(network, pub)),
  humanOf: pub => onePerson(network, pub),
  paysOn: (owner, day) => { const l = lockOn(cosignerLedger(network as Network).getAccountChain(owner), day); return !!l && paidOn(l, day) > 0n; },
  freeDay: (holder, day) => { const number = numberOf(network, day); return number === undefined ? undefined : isFreeDay(number, holder); },
  collected: person => anchorBefore(cosignerLedger(network as Network).getAccountChain(person), Infinity)?.paidThrough,
  reservedOn: (owner, day) => { const l = lockOn(cosignerLedger(network as Network).getAccountChain(owner), day); return l ? paysFor(l, day) : 0; },
  lessFrom: person => lessFrom(network, person, (offeredNow(network).get(person) ?? 0) >= GIVES_GB * GB_BYTES),
  offeredBy: holder => (cosignerLedger(network as Network).storageProviders.get(holder)?.capacityGB ?? 0) * GB_BYTES,
  // From the last checkpoint alone: what `storageLockOf` works out besides reads every block since for each of them.
  reservedOf: owner => { const a = anchorBefore(cosignerLedger(network as Network).getAccountChain(owner), Infinity); return a ? paysFor(a.lock, dayOf(Date.now())) : 0; },
});

/**
 * Every account with a lock that pays for `day`. A revoked device's too: nobody holds for it any more, so what its lock still has goes back day by day to its
 * human, whose other device could not take it out. Its chain counts to the cut only.
 */
export function storersOn(network: string, day: number): Storer[] {
  const ledger = cosignerLedger(network as Network), out: Storer[] = [];
  for (const pub of ledger.heldAccounts()) {
    const whole = ledger.getAccountChain(pub), cut = ledger.cutOffOf(pub), chain = cut ? whole.filter(b => b.index <= cut.index) : whole;
    const lock = lockOn(chain, day), person = lock && lock.locked > 0n && !ledger.isEquivocated(pub) ? onePerson(network, pub) : undefined;
    const fee = person ? closedOn(lock!, unseenLocks(network, pub, whole[whole.length - 1]!.index), day) : 0n;
    if (fee > 0n) out.push({ owner: pub, person: person!, fee, reserved: lock!.bytes });
  }
  return out;
}

/** What each person offers on all devices together, worked out at most once a minute: it reads every offer there is. */
const offered = new Map<string, { at: number; of: ReadonlyMap<Hex, number> }>();
function offeredNow(network: string, now = Date.now()): ReadonlyMap<Hex, number> {
  const had = offered.get(network);
  if (had && now - had.at < 60_000 && now >= had.at) return had.of;
  const of = new Map<Hex, number>();
  for (const { person, bytes } of givesDepsOf(network).offers(dayOf(now))) of.set(person, (of.get(person) ?? 0) + bytes);
  offered.set(network, { at: now, of });
  return of;
}

export const givesDepsOf = (network: string): GivesDeps => ({
  offers: function* (day) {
    const a = archiveOf(network), heard = heardOn(network, day);
    for (const [pub, p] of cosignerLedger(network as Network).storageProviders) { const person = p.capacityGB > 0 ? a.personOf(pub) : undefined; if (person) yield { person, bytes: p.capacityGB * GB_BYTES, heard: heard.has(pub) }; }
  },
  shown: (day) => {
    const a = archiveOf(network), { shown: empty, lied } = emptyShown(network, a, day), shown = new Map(shownNow(network, a));
    for (const [person, bytes] of empty) shown.set(person, (shown.get(person) ?? 0) + bytes);
    return { shown, lied };
  },
  named: namedHere(network),
  full: () => fullNow(network),
});

export const closingOf = (network: string, me: Closing['me'], ask: Closing['ask']): Closing => ({
  ...archiveOf(network), me, ask, referees: refereesOf(network), passed: (day, holder, root) => dayPassed(network, day, holder, root, humansOn(network, day)),
  failed: (day, holder) => dayFailed(network, day, holder), there: (day, holder) => (heardOn(network, day).get(holder)?.n ?? 0) >= SLOTS_NEEDED, storers: day => storersOn(network, day),
  small: (day, people) => smallOf(network, people, givesDepsOf(network), day),
});

/**
 * Every minute, what is done with the day that is over: the checks are counted, the passes written down, then who gives enough, which reads both. Late in a day all three
 * fall into one minute; each does its part before it first waits, so they only have to begin in this order.
 */
export async function dayOverTick(network: string, pay: Closing, gives: GivesDeps, now = Date.now()): Promise<void> {
  await Promise.all([
    dayChecksTick(network, now).catch(e => console.error('[Relay] the drawn checks are not persisted:', e)),
    dayPayTick(network, { ...pay, now }).catch(e => console.error(`[Pay] ${network}: this step failed, tried again in a minute:`, e)),
    givesTick(network, gives, now).then(said => { if (said) console.log(said); }).catch(e => console.error(`[Gives] ${network}: what people give is not persisted:`, e)),
  ]);
}
