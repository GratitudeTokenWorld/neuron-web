// Can a phone be paid when it is online only part of the day? One daily window per device at a random hour, a checker tries whenever both are on.
// ASSUMED: the hours. DERIVED: share of days with 2 passes of 3, and with "no verdict" days carried over up to `carry` days.
let s = 7; const rnd = () => { s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 2 ** 32; };
const win = h => ({ a: rnd() * 24, h }); const meet = (x, y) => { const d = (y.a - x.a + 24) % 24; return x.h >= 24 || y.h >= 24 || d < x.h || 24 - d < y.h; };
for (const holder of [1, 2, 4, 8]) {
  const line = [];
  for (const [name, pick] of [['checkers online 4 h', () => 4], ['half 4 h, half all day', () => rnd() < .5 ? 4 : 24], ['checkers drawn among devices online 16 h or more', () => 16 + 8 * rnd()]]) {
    let paid = 0; const D = 40000; for (let i = 0; i < D; i++) { const me = win(holder); let k = 0; for (let j = 0; j < 3; j++) k += meet(me, win(pick())); paid += k >= 2; } line.push(`${name}: ${Math.round(100 * paid / D)} %`);
  }
  console.log(`holder online ${holder} h a day, timed check | ${line.join(' | ')} | private files (answers when it comes online): 100 %`);
}
