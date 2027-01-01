/** Above the page while a person is here for an app that asked them something (connect/visit.ts): what for, and the way back. */
import { goBack, visit, visitDone, type What } from '../connect/visit';
import { $ } from './dom';

const WHY: Record<What, string> = { account: 'Create an account here, or recover yours', pin: 'Change your PIN here', face: 'Update your face here' };
let label: HTMLElement | undefined;

export function showVisit(): void {
  const v = visit();
  if (!v) return;
  const bar = document.createElement('div'), back = document.createElement('button');
  bar.id = 'visitBar';
  bar.style.cssText = 'position:sticky;top:0;z-index:900;display:flex;gap:12px;align-items:center;justify-content:space-between;padding:10px 16px;background:var(--surface2);border-bottom:1px solid var(--border);font-size:13px;';
  label = document.createElement('span');
  label.textContent = `${v.app} sent you. ${WHY[v.what]}, then go back.`;
  back.className = 'btn btn-outline';
  back.textContent = 'Back to the app';
  back.addEventListener('click', goBack);
  bar.append(label, back);
  document.body.prepend(bar);
}

/** Under Account, once the node runs and that tab can be opened. */
export function openForVisit(): void { if (visit()) $('.tab-btn[data-tab="account"]')?.click(); }

/** Is the person here only for what an app asked of them? */
export const visiting = (): boolean => !!visit();

/** They did it. */
export function didFor(what: What, pub?: string): void {
  visitDone(what, pub);
  if (label && visit()?.done) label.textContent = 'Done. You can go back now.';
}
