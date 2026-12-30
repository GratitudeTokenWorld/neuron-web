/** Another PIN or another face for an account. What happens is app/security.ts; this shows it. */
import { refreshAccount } from './account-tab';
import { $, toast } from './dom';
import { personAt, showRefusal } from './person';
import { requirePin } from './pin';
import { api, wallet } from './state';
import { didFor } from './visit-bar';

function wire(button: string, change: 'changePin' | 'changeFace', done: string): void {
  $(button).addEventListener('click', async () => {
    const pub = $<HTMLSelectElement>('#updateSecurityAccount').value, statusEl = $('#updateSecurityStatus');
    statusEl.innerHTML = '';
    if (!pub || !await requirePin({ pub })) return;
    try {
      await wallet[change](pub, personAt(statusEl));
      statusEl.innerHTML = `<span style="color:var(--success)">${done} successfully.</span>`;
      toast(done, 'success');
      didFor(change === 'changePin' ? 'pin' : 'face', pub);
      refreshAccount();
    } catch (e) { showRefusal(statusEl, e, api.network); }
  });
}

export function wireUpdateSecurity(): void {
  wire('#btnUpdatePin', 'changePin', 'PIN updated');
  wire('#btnUpdateFace', 'changeFace', 'Face updated');
}
