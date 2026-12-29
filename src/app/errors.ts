/**
 * What the API throws. An app decides by the code ("refused" or "try again"), so it never sends twice; the text is for
 * people and may change, the codes may not (docs/UI-ACTIONS-AND-API.md C5).
 */
export type ErrorCode =
  | 'NOT_STARTED' | 'NOT_FOUND' | 'UNKNOWN_ACCOUNT' | 'INVALID_INPUT' | 'INSUFFICIENT_BALANCE' | 'NOT_ENOUGH_RELAYS'
  | 'NO_PROVIDERS' | 'USER_REJECTED' | 'NOT_PERMITTED' | 'LIMIT_REACHED' | 'BUSY' | 'ACCOUNT_FROZEN' | 'NETWORK_RESET' | 'INTERNAL';

export class NeuronError extends Error {
  readonly name = 'NeuronError';
  constructor(readonly code: ErrorCode, message: string, readonly retryAfterMs?: number) { super(message); }
}
