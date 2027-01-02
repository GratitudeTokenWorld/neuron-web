/**
 * Storage provider actions: serve, adjust capacity, stop, clear cache.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { $, escHtml, toast } from './dom';
import { addLog } from './log';
import { requirePin } from './pin';
import { api, appState } from './state';
import { refreshDeviceSpace, refreshLeaving, refreshStorage, servingOffer } from './storage-tab';
import { visiting } from './visit-bar';

/** A second number, if the person gave one. */
const growTo = (field: string): { growToGB?: number } => { const gb = parseFloat($<HTMLInputElement>(field).value); return gb > 0 ? { growToGB: gb } : {}; };

/**
 * Asked once, under a new account: the network needs about ten times the space that its people fill, and few find the Storage tab. Not a window in the
 * way: the backup key is on the screen and has to be saved first. Not for who came from another app, or whose device has no room to give.
 */
export async function offerAfterSignUp(el: HTMLElement, pub: string): Promise<void> {
  const space = await api.getDeviceSpace().catch(() => null);
  if (!space?.suggestedGB || visiting() || servingOffer()) return;
  const box = document.createElement('div');
  box.id = 'offerAfterSignUp';
  box.style.cssText = 'margin-top:14px;padding:12px 14px;border:1px solid var(--border);border-radius:8px;background:var(--surface2);';
  box.innerHTML = `<strong>Keep files for others, and be paid for it</strong>
    <p style="font-size:12px;color:var(--text-dim);margin:6px 0 10px;line-height:1.6;">Everybody's files are kept on the devices of people like you. Offer some space on this one: you are paid for each day it keeps files of people who pay. With 12.5 GB or more, 1 GB of your own files is kept for free, once the space was seen here for a week if you have files already; with less, 100 MB. Offer only what is really free, and keep this page open often. You can change or stop it under Storage.</p>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <input type="number" class="form-input" id="offerSpaceGB" aria-label="Space to offer, in GB" min="1" max="10000" value="${space.suggestedGB}" style="width:110px;" /> GB, and when that is nearly full up to
      <input type="number" class="form-input" id="offerGrowToGB" aria-label="The most it may grow to by itself, in GB" min="1" max="10000" placeholder="no more" style="width:110px;" /> GB
      <button class="btn btn-primary" id="btnOfferSpace">Offer Space</button>
      <button class="btn btn-outline" id="btnOfferSpaceNo">Not Now</button>
    </div>`;
  el.append(box);
  $('#btnOfferSpaceNo').addEventListener('click', () => box.remove());
  const yes = $<HTMLButtonElement>('#btnOfferSpace');
  yes.addEventListener('click', async () => {
    const capacityGB = parseFloat($<HTMLInputElement>('#offerSpaceGB').value);
    if (!(capacityGB > 0)) { toast('Enter a valid capacity in GB', 'error'); return; }
    yes.disabled = true;
    try {
      await api.serveStorage({ account: pub, capacityGB, ...growTo('#offerGrowToGB') });
      box.textContent = `Thank you: this device now offers ${capacityGB} GB. You find it under Storage.`;
      refreshStorage();
    } catch (e) { toast(`Error: ${(e as Error).message}`, 'error'); yes.disabled = false; }
  });
}

export function wireStorageProvider(): void {
  $('#btnKeepStorage').addEventListener('click', async () => {
    const kept = await api.askToKeepStorage();
    toast(kept ? 'Your browser will keep the files' : 'Your browser did not agree. It may later, once you have used this page more often.', kept ? 'success' : 'info');
    void refreshDeviceSpace();
  });
  $('#btnServeStorage')?.addEventListener('click', async () => {
    const pub = $<HTMLSelectElement>('#storageProviderAccount').value;
    const capacityGB = parseFloat($<HTMLInputElement>('#storageCapacityGB').value);

    if (!pub) { toast('Select an account', 'error'); return; }
    if (!capacityGB || capacityGB <= 0) { toast('Enter a valid capacity in GB', 'error'); return; }

    const acc = appState.localAccounts.find(a => a.pub === pub);
    if (!acc) { toast('Account not found', 'error'); return; }

    try {
      await api.serveStorage({ account: pub, capacityGB, ...growTo('#storageGrowToGB') });
      toast(`Registered as storage provider: ${capacityGB} GB`, 'success');
      addLog(`Storage registered: ${capacityGB} GB for ${acc.username}`, 'success');
      refreshStorage();
      void refreshDeviceSpace();

      // Announce presence after a short delay so the register block has time to
      // propagate to peers before the smoke address is announced.
      const statusEl = document.getElementById('serveStorageStatus');
      const DELAY = 8;
      let remaining = DELAY;
      if (statusEl) statusEl.innerHTML = `<span class="spinner"></span> Announcing presence in ${remaining}s…`;
      const ticker = setInterval(() => {
        remaining--;
        if (remaining > 0) {
          if (statusEl) statusEl.innerHTML = `<span class="spinner"></span> Announcing presence in ${remaining}s…`;
        } else {
          clearInterval(ticker);
          api.announceStorage(pub).then(() => {
            if (statusEl) statusEl.innerHTML =
              `<span style="color:var(--success)">&#10003; Announced — you are now discoverable to peers.</span>`;
            addLog(`Presence announced for ${acc.username}`, 'success');
            setTimeout(() => { if (statusEl) statusEl.innerHTML = ''; }, 5000);
          }).catch((e: unknown) => {
            if (statusEl) statusEl.innerHTML =
              `<span style="color:var(--warning)">Announcement failed: ${escHtml(String(e))}</span>`;
          });
        }
      }, 1000);
    } catch (e) { toast(`Error: ${(e as Error).message}`, 'error'); }
  });

  $('#btnAdjustCapacity')?.addEventListener('click', async () => {
    const offer = servingOffer();
    if (!offer) { toast('Not currently serving storage', 'error'); return; }

    // Only the second number given: the offer itself stays.
    const newGB = parseInt($<HTMLInputElement>('#adjustCapacityGB').value, 10) || offer.capacityGB;
    if (!newGB || newGB <= 0) { toast('Enter a valid capacity in GB', 'error'); return; }

    try { await api.serveStorage({ account: offer.pub, capacityGB: newGB, ...growTo('#adjustGrowToGB') }); toast(`Capacity updated to ${newGB} GB`, 'success'); refreshStorage(); }
    catch (e) { toast(`Error: ${(e as Error).message}`, 'error'); }
  });

  $('#btnLeaveStorage')?.addEventListener('click', () => {
    const offer = servingOffer();
    if (!offer) { toast('Not currently serving storage', 'error'); return; }
    try { api.leaveStorage(offer.pub, !offer.leaving); refreshStorage(); void refreshLeaving(); }
    catch (e) { toast(`Error: ${(e as Error).message}`, 'error'); }
  });

  $('#btnStopServing')?.addEventListener('click', async () => {
    const offer = servingOffer();
    if (!offer) { toast('Not currently serving storage', 'error'); return; }
    if (!await requirePin(offer)) return;

    try { await api.stopServing(offer.pub); toast('Deregistered from storage network', 'info'); refreshStorage(); }
    catch (e) { toast(`Error: ${(e as Error).message}`, 'error'); }
  });

  $('#btnClearCache')?.addEventListener('click', () => {
    $('#clearCacheDialog').classList.add('active');
  });
  $('#btnClearCacheCancel')?.addEventListener('click', () => {
    $('#clearCacheDialog').classList.remove('active');
  });
  $('#btnClearCacheConfirm')?.addEventListener('click', async () => {
    $('#clearCacheDialog').classList.remove('active');
    const btn = $<HTMLButtonElement>('#btnClearCache');
    btn.disabled = true;
    try {
      const count = await api.clearCache();
      toast(`Cleared ${count} cached file${count !== 1 ? 's' : ''}`, 'success');
    } catch (e) { toast((e as Error).message, 'error'); }
    btn.disabled = false;
    refreshStorage();
  });
}
