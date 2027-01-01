import { test, expect } from '@playwright/test';
import { CAMERA_STATUS } from '../src/core/camera-status-text';
import { actionPrompt, noFaceMessage, CHALLENGE_EXPRESSIONS, ONE_FACE, TURN_BACK, TURN_IN_PLACE, FLAT_IMAGE, DIM_OR_UNSTEADY } from '../src/core/face/cues';

/**
 * Every progress status and capture cue the camera header (#cameraStatus) can
 * show fits on ONE line on a phone. Lucian's phone wrapped the first status
 * and a post-judge one onto two (T1, 2026-12-20). A logical assertion, not a
 * screenshot: the header's height with each string equals its height with a
 * one-word string of the same form (spinner status, or uppercase cue label).
 * Failure messages are out of scope: they explain what to do and may wrap.
 */

/** Progress statuses (spinner + text), with the largest numbers they carry. */
const STATUSES: string[] = [
  ...Object.values(CAMERA_STATUS).map((s) => (typeof s === 'function' ? s(999) : s)),
];

/** Cue labels (uppercased by .cue-label): the judge's and the device-local checks'. */
const CUES: string[] = [
  ...CHALLENGE_EXPRESSIONS.map(actionPrompt), actionPrompt('look-left'), actionPrompt('look-right'),
  'Move closer', 'Move back', 'Hold still', 'Hold still 3/3', 'Good', 'Relax your face', 'Captured',
  'Show your face', 'Look at the camera', 'Out of view', 'Waiting for camera…', noFaceMessage(0, ''),
  ONE_FACE, 'Timed out — try again', 'Blink detected', 'Turn detected', 'Smile detected',
  'Mouth open detected', 'Eyebrows detected', 'Eyes closed detected',
  TURN_BACK, TURN_IN_PLACE, FLAT_IMAGE, DIM_OR_UNSTEADY,
];

// The installed Chrome, as every spec here (playwright.config.ts: no bundled browser).
test.use({ channel: 'chrome' });

for (const width of [360, 375, 390]) {
  test(`every camera status and cue fits on one line at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 780 });
    await page.goto('/');
    await page.evaluate(() => document.fonts.ready); // a reference measured before the font swaps in is a different height
    await page.evaluate(() => document.getElementById('cameraModal')!.classList.add('active'));
    const heightOf = (html: string) => page.evaluate((h) => {
      const el = document.getElementById('cameraStatus')!;
      el.innerHTML = h;
      return el.offsetHeight; // layout height: getBoundingClientRect includes the modal's opening transform
    }, html);
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const status = (s: string) => `<span class="spinner"></span> ${esc(s)}`;
    const cue = (s: string) => `<span class="cue-label">${esc(s)}</span>`;

    const oneStatus = await heightOf(status('Starting'));
    const oneCue = await heightOf(cue('Good'));
    const wrapped: string[] = [];
    for (const s of STATUSES) if (await heightOf(status(s)) > oneStatus) wrapped.push(`status: ${s}`);
    for (const s of CUES) if (await heightOf(cue(s)) > oneCue) wrapped.push(`cue: ${s}`);
    expect(wrapped, `wraps at ${width} px`).toEqual([]);
  });
}

/** The window covers the whole page, header and menus included; a parent with its own stacking layer would undo any z-index. Only the log button floats beside it. */
for (const [width, height] of [[375, 780], [1280, 800]] as const) {
  test(`nothing covers the camera window at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    // A page that scrolled has the header at its most covering.
    await page.evaluate(() => { document.getElementById('cameraModal')!.classList.add('active'); window.scrollTo(0, 400); });
    const over = await page.evaluate(() => {
      const modal = document.getElementById('cameraModal')!, box = modal.querySelector('.camera-modal-inner')!.getBoundingClientRect(), out = new Set<string>();
      for (let x = 5; x < innerWidth; x += innerWidth / 12) for (let y = 5; y < innerHeight; y += innerHeight / 24) {
        const top = document.elementFromPoint(x, y);
        const inBox = x > box.left && x < box.right && y > box.top && y < box.bottom;
        if (!top || (!modal.contains(top) && (inBox || top.id !== 'logFab'))) out.add(top ? `${top.tagName}#${top.id}.${top.className}` : 'nothing');
      }
      return [...out];
    });
    expect(over).toEqual([]);
  });
}
