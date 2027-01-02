/** What this relay's archive says to the daily pay (day-pay.ts): whose device a key is, what a storer has reserved, what its lock pays for a day. */
import { closedOn, paidOn, paysFor } from '../src/engine/content/escrow.js';
import { GB_BYTES } from '../src/engine/content/storage-price.js';
import type { Storer } from '../src/engine/content/day-pay.js';
import type { Hex } from '../src/engine/core/hash.js';
import { dayOf, isFreeDay, SLOTS_NEEDED } from '../src/engine/content/checker-draw.js';
import { anchorBefore } from '../src/engine/core/checkpoint.js';
import { lockOn } from '../src/engine/core/storage-lock.js';
import { heardOn, humansOn, isRevoked, numberOf, personsOf, refereesOf } from './attendance.js';
import { cosignerLedger } from './checkpoints.js';
import { emptyShown, fullNow, shownNow, type Archive, type Closing } from './day-pay.js';
import { lessFrom, smallOf, type GivesDeps } from './gives.js';
import { dayFailed, dayPassed } from './day-checks.js';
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
  lessFrom: (person, offersNow) => lessFrom(network, person, offersNow),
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
  full: () => fullNow(network),
});

export const closingOf = (network: string, me: Closing['me'], ask: Closing['ask']): Closing => ({
  ...archiveOf(network), me, ask, referees: refereesOf(network), passed: (day, holder, root) => dayPassed(network, day, holder, root, humansOn(network, day)),
  failed: (day, holder) => dayFailed(network, day, holder), there: (day, holder) => (heardOn(network, day).get(holder)?.n ?? 0) >= SLOTS_NEEDED, storers: day => storersOn(network, day),
  small: (day, people) => smallOf(network, people, givesDepsOf(network).offers, day),
});
