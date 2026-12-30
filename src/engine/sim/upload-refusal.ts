/**
 * What happens when people want to store more than there is room for (docs/research/2026-12-30/network-fill.md)? A file is ten copies on ten people's
 * devices; devices come and go; each month more is asked for than fits. Compared: how full a device may be when it still takes NEW files. Past that it
 * only takes copies of files that lost one. `newUntil` 1 is no reserve: a new file and a lost copy compete for the same room.
 */

/** One run is one history: a network of 200 people had a run with 13 % short where 300 had none in eight. Compare several seeds. */
export const COPIES = 10;
/** People an app looks at: a page of those the relays list. */
const SAMPLE = 50;

export interface RefusalSetting {
  people: number;
  /** A device takes new files until this much of its offer is used; 1: until it is full. */
  newUntil: number;
  /** And nobody takes any once the device in the middle is this full, each app asking `SAMPLE` people it knows; 1: not looked at. */
  middleUntil?: number;
  /** Of the people, how many say they are empty, take files all the same while they have room, and are believed. */
  liars?: number;
  /** Of the people, how many leave each month, and how many empty ones come for each that left. */
  churn: number; replaced: number;
  /** New files wanted a month, over what the network could keep in all. */
  wanted: number;
  months: number;
  /** In the last month but six, this share of the people leaves at once and nobody comes for them. */
  shock: number;
  /** Repair looks every so often: rounds a month in which departures, repairs and uploads mix. */
  rounds?: number;
}

export interface RefusalReading {
  /** Of the files that were taken: lost for good; short of ten copies at the end; the fewest copies any has. */
  lost: number; short: number; fewest: number;
  /** Copies used of all the room there is, at the end; of the files wanted, how many were refused. */
  fill: number; refused: number;
}

interface Dev { room: number; files: Set<number>; liar: boolean }

export function runRefusal(s: RefusalSetting, random: () => number): RefusalReading {
  const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  // ASSUMED: room in files; half the people have under 60, a few twenty times that.
  const born = (): Dev => ({ room: Math.round(Math.min(1_200, Math.max(6, 60 * Math.exp(normal())))), files: new Set(), liar: random() < (s.liars ?? 0) });
  let devs = Array.from({ length: s.people }, born);
  const holders = new Map<number, Set<Dev>>();
  let next = 0, lost = 0, refused = 0, wanted = 0;
  const rounds = s.rounds ?? 10;

  /** Drawn by free space under `until`, as the app draws (network/storage/selection.ts), never two on one device. */
  const place = (id: number, count: number, until: number): Dev[] => {
    const out: Dev[] = [], has = holders.get(id) ?? new Set<Dev>();
    for (let tries = 0; out.length < count && tries < 60 * count; tries++) {
      const d = devs[Math.floor(random() * devs.length)]!, free = until * d.room - d.files.size;
      if (free < 1 || has.has(d) || out.includes(d) || random() > free / Math.min(1_200, 6 * 60)) continue;
      out.push(d);
    }
    // Rare room is not found by drawing: look at everybody once.
    if (out.length < count) for (const d of devs) if (out.length < count && until * d.room - d.files.size >= 1 && !has.has(d) && !out.includes(d)) out.push(d);
    return out;
  };
  const give = (id: number, to: Dev[]) => { const has = holders.get(id) ?? new Set<Dev>(); for (const d of to) { d.files.add(id); has.add(d); } holders.set(id, has); };
  const leave = (n: number) => {
    for (; n > 0 && devs.length > 0; n--) {
      const [gone] = devs.splice(Math.floor(random() * devs.length), 1);
      for (const f of gone!.files) { const h = holders.get(f)!; h.delete(gone!); if (h.size === 0) { holders.delete(f); lost++; } }
    }
  };

  const middle = (): number => {
    const seen = Array.from({ length: SAMPLE }, () => devs[Math.floor(random() * devs.length)]!).map(d => (d.liar ? 0 : d.files.size / d.room)).sort((a, b) => a - b);
    return seen[SAMPLE / 2]!;
  };

  let whole = devs.reduce((n, d) => n + d.room, 0) / COPIES, owedLeave = 0, owedCome = 0;
  for (let round = 0; round < s.months * rounds; round++) {
    if (round === (s.months - 6) * rounds) leave(Math.round(s.shock * devs.length));
    owedLeave += s.churn * devs.length / rounds;
    const n = Math.floor(owedLeave); owedLeave -= n; leave(n);
    owedCome += n * s.replaced;
    for (; owedCome >= 1; owedCome--) devs.push(born());
    whole = devs.reduce((m, d) => m + d.room, 0) / COPIES;
    // Lost copies and new files reach the devices in no order between them.
    const jobs: number[] = [...holders].filter(([, h]) => h.size < COPIES).map(([id]) => id);
    for (let i = Math.round(s.wanted * whole / rounds); i > 0; i--) jobs.push(-1);
    for (let i = jobs.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [jobs[i], jobs[j]] = [jobs[j]!, jobs[i]!]; }
    for (const id of jobs) {
      if (id >= 0) { give(id, place(id, COPIES - holders.get(id)!.size, 1)); continue; }
      wanted++;
      if ((s.middleUntil ?? 1) < 1 && middle() >= s.middleUntil!) { refused++; continue; }
      const to = place(-1, COPIES, s.newUntil);
      // Without a reserve nothing is refused today: whoever finds one holder is told it is stored.
      if (to.length < (s.newUntil < 1 ? COPIES : 1)) refused++; else give(next++, to);
    }
  }
  const sizes = [...holders.values()].map(h => h.size), taken = Math.max(1, sizes.length + lost);
  return {
    lost: lost / taken, short: sizes.filter(n => n < COPIES).length / Math.max(1, sizes.length), fewest: Math.min(COPIES, ...sizes),
    fill: sizes.reduce((a, b) => a + b, 0) / (COPIES * whole), refused: refused / Math.max(1, wanted),
  };
}
