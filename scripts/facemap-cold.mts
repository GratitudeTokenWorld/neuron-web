/**
 * Measures the browser's face-template step (core/face-verify.ts
 * faceMapFromFrames) the way a judged session hits it: models loaded (and,
 * since 2026-12-20, warmed by loadModels), then three sample JPEGs.
 * TESTPLAN T1 2026-12-20: a phone sat on "Captured" through this step.
 *
 *   npm run dev            (a dev server on :5173; no TEST_FACE seed in the profile)
 *   npx tsx scripts/facemap-cold.mts <cpuThrottle> <frame.jpg> [<frame.jpg> …]
 *
 * <cpuThrottle>: CDP Emulation.setCPUThrottlingRate (1 = none, 4–6 ≈ a mid
 * phone's CPU). It slows the main thread only — WebGL shader compile runs in
 * the GPU process and is NOT throttled, so a phone GPU is not modelled: the
 * cold numbers are a lower bound for a phone. Single-face JPEGs: e.g.
 * node_modules/@vladmandic/face-api/demo/sample2.jpg (the other samples are
 * group photos and stop at the one-face gate).
 */
import { chromium } from '@playwright/test';
import { readFileSync } from 'node:fs';

const rate = Number(process.argv[2] ?? 1);
const imgs = process.argv.slice(3).map(p => Array.from(readFileSync(p)));
if (!imgs.length) { console.error('usage: facemap-cold.mts <cpuThrottle> <frame.jpg> …'); process.exit(2); }
const browser = await chromium.launch({ channel: process.env.E2E_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage();
await page.goto(process.env.E2E_BASE_URL || 'http://localhost:5173/');
await page.waitForTimeout(3000);
const cdp = await page.context().newCDPSession(page);
await cdp.send('Emulation.setCPUThrottlingRate', { rate });
const out = await page.evaluate(async ({ imgs }) => {
  const fv = await import('/src/core/face-verify.ts' as string) as typeof import('../src/core/face-verify');
  const t: Record<string, number | string> = {};
  let s = performance.now();
  await fv.loadModels();
  t.loadModelsMs = Math.round(performance.now() - s);
  const frames = imgs.map(a => ({ bytes: new Uint8Array(a), inputSize: 320 }));
  s = performance.now();
  const r1 = await fv.faceMapFromFrames(frames);
  t.firstMs = Math.round(performance.now() - s);
  t.firstResult = typeof r1 === 'object' && r1 ? 'facemap' : String(r1);
  s = performance.now();
  await fv.faceMapFromFrames(frames);
  t.secondMs = Math.round(performance.now() - s);
  return t;
}, { imgs });
console.log(JSON.stringify({ rate, ...out }));
await browser.close();
