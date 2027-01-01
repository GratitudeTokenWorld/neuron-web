/**
 * Votes on new versions. While one is open the app asks each person here and waits for their answer (DECISIONS 2026-12-24: the turnout); under Accounts they can change it, back a
 * proposal, make one, and see how votes ended. What others wrote is shown as text only.
 */
import type { EndedVote, OpenVote, OwnAccount, VoteOverview, VoteQuestion, WaitingProposal } from '../api/wallet-api';
import { $, escHtml, toast } from './dom';
import { appState, wallet } from './state';

let now: VoteOverview = { open: [], waiting: [], ended: [] };
const day = (ms: number): string => new Date(ms).toLocaleDateString();
const people = (): OwnAccount[] => appState.localAccounts.filter(a => !a.isDevice);

/** Answers no relay took: asked again at the next start, for nobody may be kept out because the relays are away or do not know them. */
const later = new Set<string>();
/** The first question somebody here has not answered. */
export function unanswered(open: readonly OpenVote[], accounts: readonly Pick<OwnAccount, 'pub' | 'username'>[], put: ReadonlySet<string> = later): { v: OpenVote; who: Pick<OwnAccount, 'pub' | 'username'> } | undefined {
  for (const v of open) for (const who of accounts) if (v.answers[who.pub] === undefined && !put.has(`${v.id} ${who.pub}`)) return { v, who };
  return undefined;
}

const question = (q: VoteQuestion): string => `
  <div class="vote-name">${escHtml(q.name)}</div>
  <p class="vote-text">${escHtml(q.text)}</p>
  <p class="vote-release">Version <span class="hash">${escHtml(q.release)}</span></p>
  ${q.kind === 'attesters' ? '<p class="vote-text"><strong>This version changes who checks faces.</strong> It needs two thirds of the votes.</p>' : ''}`;
const answerButtons = (id: string, pub: string, mine?: boolean): string => [true, false].map(yes =>
  `<button class="btn ${mine === yes ? 'btn-primary' : 'btn-outline'}" data-vote="${escHtml(id)}" data-pub="${escHtml(pub)}" data-yes="${yes}">${yes ? 'Yes' : 'No'}</button>`).join('');

export const gateHtml = (v: OpenVote, username: string, several: boolean): string => `
  <div class="card-title">Should this be the next version?</div>
  ${several ? `<p class="vote-text">For the account <strong>${escHtml(username)}</strong></p>` : ''}
  ${question(v)}
  <p class="vote-text">Everybody is asked, and every person counts once. Please answer to go on. You can change your answer under Accounts until ${day(v.until)}.</p>`;

export const openHtml = (v: OpenVote, pub: string): string => `<div class="vote-item">${question(v)}<p class="vote-text">Open until ${day(v.until)}. Your answer:</p><div class="btn-group">${answerButtons(v.id, pub, v.answers[pub])}</div></div>`;
export const waitingHtml = (w: WaitingProposal, pub: string): string => `<div class="vote-item">${question(w)}
  <p class="vote-text">${w.backers} of the ${w.needed} people needed stand behind it.</p>
  <button class="btn btn-outline" data-back="${escHtml(w.id)}" data-pub="${escHtml(pub)}">Stand behind it</button></div>`;
/** As long as the relays can still show it. */
const CAN_LOOK_MS = 30 * 86_400_000;
export const endedHtml = (e: EndedVote, pub: string, at = Date.now()): string => `<div class="vote-item">${question(e)}<p class="vote-text">${e.result
  ? `<strong>${e.result.passed ? 'Accepted' : 'Not accepted'}</strong> on ${day(e.endedAt)}: ${e.result.yes} yes, ${e.result.no} no, ${e.result.group - e.result.yes - e.result.no} did not answer.`
  : `Ended on ${day(e.endedAt)}. Not every relay has counted.`}${e.disputed ? ' <strong>The relays do not agree on this count.</strong>' : ''}</p>
  ${e.result && at < e.endedAt + CAN_LOOK_MS ? `<button class="btn btn-outline" data-look="${escHtml(e.id)}" data-pub="${escHtml(pub)}">How was I counted?</button>` : ''}</div>`;
const COUNTED = { yes: 'You were counted as Yes.', no: 'You were counted as No.', 'no answer': 'You used the software and did not answer. That counts as No.', 'not counted': 'No relay counted you. Who did not vote and used the software on fewer than 10 of the 30 days is not counted.' };

const shown = new Map<string, string>();
/** Nothing is drawn again that is the same: this runs on every event, and a button must not vanish under a finger. */
function put(sel: string, html: string): void { if (shown.get(sel) !== html) { shown.set(sel, html); $(sel).innerHTML = html; } }

/** From what the relays last said; also when an account came or went. */
export function refreshVotes(): void {
  const mains = people(), sel = $<HTMLSelectElement>('#voteAccount'), had = sel.value;
  put('#voteAccount', mains.map(a => `<option value="${escHtml(a.pub)}">${escHtml(a.username)}</option>`).join(''));
  if (mains.some(a => a.pub === had)) sel.value = had;
  const pub = sel.value, part = (title: string, items: string[]): string => (items.length > 0 ? `<div class="vote-head">${title}</div>${items.join('')}` : '');
  $('#votesCard').style.display = mains.length > 0 ? '' : 'none';
  $('#voteWho').style.display = mains.length > 1 ? '' : 'none';
  put('#voteLists', part('Being voted on', now.open.map(v => openHtml(v, pub))) + part('Proposed', now.waiting.map(w => waitingHtml(w, pub))) + part('Ended', now.ended.map(e => endedHtml(e, pub)))
    || '<p class="vote-text">Nothing is being voted on.</p>');
  // Never over a face check or a recovery.
  const next = appState.isRecovering || $('#cameraModal').classList.contains('active') ? undefined : unanswered(now.open, mains);
  if (next) { put('#voteQuestion', gateHtml(next.v, next.who.username, mains.length > 1)); put('#voteButtons', answerButtons(next.v.id, next.who.pub)); }
  $('#voteModal').classList.toggle('active', !!next);
}

async function act(button: HTMLButtonElement, what: () => Promise<unknown>, done: string, failed: (why: string) => void): Promise<void> {
  const all = [...button.parentElement!.querySelectorAll('button')];
  all.forEach(b => { b.disabled = true; });
  $('#votesStatus').textContent = '';
  try { await what(); toast(done, 'success'); now = await wallet.votes(); }
  catch (e) { failed((e as Error).message); }
  finally { all.forEach(b => { b.disabled = false; }); refreshVotes(); }
}

export function wireVotes(): void {
  wallet.onVotes(v => { now = v; refreshVotes(); });
  const inCard = (why: string): void => { $('#votesStatus').textContent = why; };
  const pressed = (e: Event): void => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-pub]');
    if (!b) return;
    const { vote, back, look, pub, yes } = b.dataset;
    const asked = !!b.closest('#voteModal');
    if (vote) void act(b, () => wallet.vote(pub!, vote, yes === 'true'), 'Your answer was sent', why => { if (asked) { later.add(`${vote} ${pub!}`); toast(`Your answer was not taken: ${why} You will be asked again.`, 'error'); } else inCard(why); });
    else if (look) void wallet.howCounted(pub!, look).then(c => toast(COUNTED[c], 'info'), (e: Error) => inCard(e.message));
    else if (back) void act(b, () => wallet.backProposal(pub!, back), 'You stand behind it', inCard);
  };
  $('#voteModal').addEventListener('click', pressed);
  $('#voteLists').addEventListener('click', pressed);
  $('#voteAccount').addEventListener('change', refreshVotes);
  $('#btnPropose').addEventListener('click', e => {
    const of = (id: string): string => $<HTMLInputElement>(id).value;
    void act(e.currentTarget as HTMLButtonElement, async () => {
      await wallet.proposeVersion(of('#voteAccount'), { name: of('#proposeName'), text: of('#proposeText'), release: of('#proposeRelease') });
      for (const id of ['#proposeName', '#proposeText', '#proposeRelease']) $<HTMLInputElement>(id).value = '';
    }, 'Your proposal was sent', inCard);
  });
}
