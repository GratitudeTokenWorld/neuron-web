/**
 * S42 (ARCHITECTURE §13), the holder's side: a receive that reached this node
 * when its source was already past the recall horizon stays pending until k
 * referees answer `claim` for that send. This asks them — one bounded, signed
 * `GET /outcome` per such send per referee, never a chain pull — hands the
 * answers to the ledger (which verifies them), and re-gossips a receive no
 * referee has seen, so withholding it from the referees buys nothing.
 *
 * Owns one bounded structure: the next time each asked send may be asked
 * again. An entry leaves when the evidence is shown, when it is asked again
 * (replaced), or once it is an hour past due without being asked (its receive
 * stopped waiting: released, voided or purged); the map is capped besides.
 */
import type { Block } from '../../engine/core/block';
import type { EngineLedger } from '../../ledger/engine-ledger';
import { fetchOutcomeAnswers } from './recall';

/** Sends asked about per sweep (one round trip per referee each). */
export const CLAIM_EVIDENCE_BATCH = 8;
/** First retry after this long, doubling to the cap: a referee that says `recall` is not asked every sweep. */
export const CLAIM_EVIDENCE_RETRY_MS = 20_000;
export const CLAIM_EVIDENCE_RETRY_MAX_MS = 60 * 60_000;
/** Backed-off sends remembered at most; past it the oldest is forgotten (it is then simply asked again). */
export const CLAIM_EVIDENCE_MAX_TRACKED = 1024;

export interface ClaimEvidenceDeps {
  ledger: Pick<EngineLedger, 'receivesAwaitingClaimEvidence' | 'noteClaimEvidence' | 'network'> & {
    checkpointPolicy: Pick<EngineLedger['checkpointPolicy'], 'cosigners'>;
  };
  bases(): string[];
  /** Remember the evidence beside the stored receive, so a reload does not ask again. */
  markShown(receiveHash: string): Promise<void>;
  /** Re-gossip a receive the referees have not archived. */
  republish(receive: Block): void;
  fetchFn?: typeof fetch;
}

export class ClaimEvidence {
  /** send hash → { when it may be asked again, tries so far }. */
  private readonly next = new Map<string, { at: number; tries: number }>();

  constructor(private readonly deps: ClaimEvidenceDeps) {}

  /** Sends currently backed off (tests, diagnostics). */
  get tracked(): number { return this.next.size; }

  async sweep(now = Date.now()): Promise<{ asked: number; shown: number }> {
    const { ledger } = this.deps;
    for (const [h, n] of this.next) if (now - n.at > CLAIM_EVIDENCE_RETRY_MAX_MS) this.next.delete(h);
    // Backed-off sends are skipped while collecting, so a refused one never starves the sends behind it.
    const waiting = ledger.receivesAwaitingClaimEvidence(CLAIM_EVIDENCE_BATCH, (h) => now < (this.next.get(h)?.at ?? 0));
    let asked = 0, shown = 0;
    for (const w of waiting) {
      const n = this.next.get(w.sendHash);
      asked++;
      const answers = await fetchOutcomeAnswers(this.deps.bases(), ledger.network, w.sendHash, ledger.checkpointPolicy, this.deps.fetchFn);
      if (ledger.noteClaimEvidence(w.sendHash, answers)) {
        shown++;
        this.next.delete(w.sendHash);
        await this.deps.markShown(w.receive.hash);
        continue;
      }
      // Not (yet) claimed there. A referee that answered `none` has not archived the receive: show it.
      if (answers.some(a => a.kind === 'none')) this.deps.republish(w.receive);
      const tries = (n?.tries ?? 0) + 1;
      this.next.delete(w.sendHash);   // re-inserted last: Map order is then least recently asked first
      this.next.set(w.sendHash, { tries, at: now + Math.min(CLAIM_EVIDENCE_RETRY_MAX_MS, CLAIM_EVIDENCE_RETRY_MS * 2 ** (tries - 1)) });
      if (this.next.size > CLAIM_EVIDENCE_MAX_TRACKED) this.next.delete(this.next.keys().next().value!);
    }
    return { asked, shown };
  }
}
