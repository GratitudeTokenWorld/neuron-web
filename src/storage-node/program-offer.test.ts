import { describe, expect, it } from 'vitest';
import { keepOffer, type OfferDeps, type Outcome } from './program-offer';

/** A chain and relays in memory: `register` writes the block; the relays hold it once `held` says so. */
function world(o: { declared?: number; registerSays?: Outcome[]; heldAfterAsks?: number } = {}) {
  let declared = o.declared;
  let block: { hash: string } | undefined = declared ? { hash: 'h0' } : undefined;
  const says = [...o.registerSays ?? [{ ok: true as const }]];
  let asks = 0, stopped = false;
  const log: string[] = [], resent: string[] = [], states: boolean[] = [], registered: number[] = [];
  const d: OfferDeps = {
    declared: () => declared,
    register: async (gb) => { registered.push(gb); declared = gb; block = { hash: `h${registered.length}` }; return says.shift() ?? { ok: true }; },
    registerBlock: () => block,
    onQuorum: async () => ++asks > (o.heldAfterAsks ?? 0),
    resend: (h) => { resent.push(h); },
    onRelays: (h) => { states.push(h); },
    log: (m) => { log.push(m); },
    sleep: async () => { if (log.length > 50) stopped = true; },
    stopped: () => stopped,
  };
  return { d, log, resent, states, registered, asks: () => asks };
}

describe('keeping the offer registered', () => {
  it('registers once, and an unchanged offer writes nothing at the next start', async () => {
    const w = world();
    await keepOffer(2, w.d);
    expect(w.registered).toEqual([2]);
    expect(w.states).toEqual([true]);
    const again = world({ declared: 2 });
    await keepOffer(2, again.d);
    expect(again.registered).toEqual([]);
    expect(again.states).toEqual([true]);
  });

  it('a changed offer registers again', async () => {
    const w = world({ declared: 1 });
    await keepOffer(2, w.d);
    expect(w.registered).toEqual([2]);
    expect(w.log.at(-1)).toMatch(/offer changed: registered again with 2 GB/);
  });

  it('written but not on the quorum: does not stop there; sends it again and asks until the relays hold it', async () => {
    const w = world({ registerSays: [{ ok: false, error: 'written, but fewer than 2 relay(s) hold it yet' }], heldAfterAsks: 2 });
    await keepOffer(2, w.d);
    expect(w.registered).toEqual([2]);                // one register block, never a second
    expect(w.resent).toEqual(['h1', 'h1']);
    expect(w.asks()).toBe(3);
    expect(w.states).toEqual([false, false, false, true]);
    expect(w.log[0]).toMatch(/registered with 2 GB on this chain, but not held by the relays yet/);
    expect(w.log.at(-1)).toMatch(/the relays now hold the register block/);
  });

  it('a refusal before anything was written tries the register again', async () => {
    const w = world();
    // The refused register wrote nothing: the fake leaves declared as it was.
    const reg = w.d.register;
    let first = true;
    w.d.register = async (gb) => { if (first) { first = false; return { ok: false, error: 'not yet' }; } return reg(gb); };
    await keepOffer(2, w.d);
    expect(w.log[0]).toMatch(/not registered yet \(not yet\); trying again/);
    expect(w.states).toEqual([true]);
  });

  it('stops asking once the program stops', async () => {
    const w = world({ declared: 2, heldAfterAsks: 1e9 });
    await keepOffer(2, w.d);
    expect(w.states.at(-1)).toBe(false);
    expect(w.registered).toEqual([]);
  });
});
