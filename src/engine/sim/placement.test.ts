import { describe, it, expect } from 'vitest';
import { farthest, fillNetwork, heatCopies, km, least, line, mostFree, network, queued, ringCapture, rng, serve, spread, today } from './placement';

const run = (rule: Parameters<typeof fillNetwork>[0]) => fillNetwork(rule, { devices: 1000, target: 0.3 });

describe('where copies go', () => {
  it('measures distance on the globe', () => {
    expect(km({ lat: 51.5, lon: -0.1 }, { lat: 40.7, lon: -74 })).toBeGreaterThan(5500);
    expect(km({ lat: 51.5, lon: -0.1 }, { lat: 40.7, lon: -74 })).toBeLessThan(5650);
  });

  it('spread(8): as even as geography alone within 15 %, and every device size fills alike', () => {
    const both = run(spread(8)), geo = run(farthest);
    expect(both.placed).toBe(1);
    expect(both.apartKm).toBeGreaterThan(0.85 * geo.apartKm);
    expect(both.oneContinent).toBeLessThan(0.01);
    expect(Math.abs(both.fillSmall - both.fillServer)).toBeLessThan(0.08);
  });

  it('beats today on spread, on distance to a reader and on filling the devices that offer most', () => {
    const both = run(spread(8)), now = run(today);
    expect(both.apartKm).toBeGreaterThan(now.apartKm);
    expect(both.readerKm).toBeLessThan(now.readerKm);
    expect(now.fillSmall).toBeGreaterThan(2 * now.fillServer);
  });

  it('the most free space first, with no geography, puts many files mostly on one continent and starves small devices', () => {
    const r = run(mostFree);
    expect(r.oneContinent).toBeGreaterThan(0.1);
    expect(r.fillSmall).toBeLessThan(0.01);
  });

  it('first in, first out under spread and free space: as even as spread(8), and every device size fills alike', () => {
    const fifo = run(queued()), now = run(spread(8));
    expect(fifo.placed).toBe(1);
    expect(fifo.apartKm).toBeGreaterThan(0.95 * now.apartKm);
    expect(fifo.oneContinent).toBeLessThan(0.01);
    expect(Math.abs(fifo.fillSmall - fifo.fillServer)).toBeLessThan(0.08);
    expect(fifo.fillMostArea).toBeLessThan(now.fillMostArea);
  });

  it('the line before the spread, or waiting without the space, breaks what comes first', () => {
    expect(run(line()).oneContinent).toBeGreaterThan(0.1);
    const plain = run(queued(16, 0.5, false));
    expect(plain.fillSmall).toBeGreaterThan(2 * plain.fillServer);
  });

  it('a group that joins the line together gets no file whole, but its share by the space it states', () => {
    const r = ringCapture(queued(), { ring: 50, files: 600 });
    expect(r.all).toBe(0);
    expect(r.copies).toBeGreaterThan(0.15);   // 5 % of the devices: why stated space must be capped and proven
  });

  it('a device\'s own word on how long it waited cannot be used: a group that lies about it gets most copies', () => {
    const o = { ring: 50, files: 600 };
    const none = ringCapture(spread(16), o), honest = ringCapture(queued(), o), lie = ringCapture(queued(), { ...o, lie: true });
    expect(none.copies).toBeLessThan(0.45);
    expect(honest.copies).toBeLessThan(0.45);
    expect(lie.copies).toBeGreaterThan(0.6);
    expect(lie.half).toBeGreaterThan(0.85);
  });

  it('the line as built, kept by others: as even as without it, regions fill more alike, and hiding what one got brings little', () => {
    const now = run(spread(16)), fifo = run(least());
    expect(fifo.placed).toBe(1);
    expect(fifo.apartKm).toBeGreaterThan(0.9 * now.apartKm);
    expect(fifo.oneContinent).toBeLessThan(0.01);
    expect(Math.abs(fifo.fillSmall - fifo.fillServer)).toBeLessThan(0.08);
    expect(fifo.fillMostArea).toBeLessThan(0.8 * now.fillMostArea);
    const o = { ring: 50, files: 400 }, joined = ringCapture(least(), o), hides = ringCapture(least(), { ...o, lie: true });
    expect(joined.copies).toBeLessThan(0.4);
    expect(hides.copies).toBeLessThan(0.45);
    expect(hides.all).toBe(0);
  });

  it('extra copies by heat keep the busiest copy near the mean wherever the readers are, and keep the first ten', () => {
    for (const hot of ['Asia/Kolkata', 'America/Sao_Paulo', 'Australia/Sydney']) {
      const rand = rng(3), ds = network(3000, rand), h = { hot, share: 0.6, copies: 100 };
      const base = spread(8)(ds, 10, 1, rand), hotter = heatCopies(ds, base, h, rand);
      expect(hotter.slice(0, 10)).toEqual(base);
      expect(new Set(hotter).size).toBe(100);
      expect(serve(hotter, h, 5000, rand).busiest).toBeLessThan(3);
      expect(serve(spread(8)(ds, 100, 1, rand), h, 5000, rand).busiest).toBeGreaterThan(6);
    }
  });
});
