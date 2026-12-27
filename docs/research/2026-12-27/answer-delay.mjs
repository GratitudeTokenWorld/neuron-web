// Honest devices make every small random read wait `w` ms unless it comes from one of today's checkers. The questions
// form a chain, so a borrower pays the wait each time, however many holders or accounts it spreads over. ASSUMED: 20 ms to the checker, 0.13 ms per own piece (MEASURED on one PC). DERIVED: the share of the shelf it must keep.
const tail = (n, p, k) => { let s = 0, c = 1; for (let i = 0; i <= n; i++) { if (i > 0) c = c * (n - i + 1) / i; if (i > k) s += c * p ** i * (1 - p) ** (n - i); } return s; };
for (const D of [1.4, 2.5]) for (const w of [0, 50, 100, 200]) for (const rtt of [2, 10, 40]) {
  const borrow = Math.floor((D - 0.02 - 0.013) / ((rtt + w) / 1000));
  let keep = 0; while (keep < 1 && 1 - tail(100, 1 - keep, borrow) < 0.99) keep += 0.01;
  console.log(`limit ${D} s, wait ${w} ms, source ${rtt} ms away: borrows ${Math.min(100, borrow)} of 100, must keep ${Math.round(keep * 100)} %`);
}
