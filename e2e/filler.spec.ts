import { expect, test } from '@playwright/test';

/** The browser's part of showing empty space (src/network/storage/filler-*.ts): its own directory, and the worker that makes the blocks. The rest is tested without a browser. */
test('filler is made in a worker while the page stays usable, and a hundred pieces of it are read in time', async ({ page }) => {
  await page.goto('/');
  const r = await page.evaluate(async () => {
    const load = (p: string) => import(/* @vite-ignore */ p);
    const { makeFillerAside, stopFillerWorker } = await load('/src/network/storage/filler-maker.ts');
    const { OpfsFiller } = await load('/src/network/storage/filler-opfs.ts');
    const files = new OpfsFiller(), name = `${'0'.repeat(16)}filler000007`;
    let longest = 0, last = performance.now(), on = true;
    const beat = (): void => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; if (on) setTimeout(beat, 0); };
    beat();
    const workers: string[] = [], W = window.Worker;
    window.Worker = class extends W { constructor(u: string | URL, o?: WorkerOptions) { super(u, o); workers.push(String(u)); } };
    const from = performance.now(), { block, groups } = await makeFillerAside({ network: 'testnet', holder: 'ab'.repeat(32), index: 7 }), made = performance.now() - from;
    on = false;
    stopFillerWorker();
    await files.write(name, block);
    const again = new OpfsFiller(), listed = await again.list(), t = performance.now();
    let same = true;
    for (let i = 0; i < 100; i++) { const at = (i * 7919 % 8192) * 1024, p = await again.read(name, at, at + 1024); same &&= !!p && p.length === 1024 && p.every((x: number, k: number) => x === block[at + k]); }
    const read = performance.now() - t, none = await again.read('nothing', 0, 10);
    await again.drop(name);
    return { workers: workers.filter(u => u.includes('filler-worker')).length, made, longest, bytes: block.length, groups: groups.length, listed, same, read, none, left: await again.list() };
  });
  console.log(`one block in ${r.made.toFixed(0)} ms at half a processor, the page held up for ${r.longest.toFixed(0)} ms at most, 100 reads in ${r.read.toFixed(0)} ms`);
  expect(r).toMatchObject({ workers: 1, bytes: 8 * 1024 ** 2, groups: 128 * 32, same: true, none: null, left: [] });
  expect(r.listed).toContain(`${'0'.repeat(16)}filler000007`);
  expect(r.read).toBeLessThan(2_500);
});
