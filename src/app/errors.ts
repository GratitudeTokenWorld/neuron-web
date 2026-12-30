/**
 * What the API throws. An app decides by the code ("refused" or "try again"), so it never sends twice; the text is for
 * people and may change, the codes may not (docs/UI-ACTIONS-AND-API.md C5).
 */
export const ERRORS = {
  NOT_STARTED: 'The node is not started, or was stopped.',
  NOT_FOUND: 'No such account, file, NFT or payment, or nobody who has it answered.',
  UNKNOWN_ACCOUNT: 'This device does not have the key of that account, or does not hold its chain.',
  INVALID_INPUT: 'An argument is not what the method takes. Trying again cannot help.',
  INSUFFICIENT_BALANCE: 'Less can be spent than that. What was received but is not shown to this device yet does not count.',
  NOT_ENOUGH_RELAYS: 'Too few relays answered or agreed. Nothing was done; try again.',
  NO_PROVIDERS: 'No device can take the file now.',
  USER_REJECTED: 'The person said no, or closed the window.',
  PIN_REQUIRED: 'The PIN of this account must be entered first; it then counts for five minutes.',
  WRONG_PIN: 'Not the PIN of this account. With `retryAfterMs`, none is taken for that long.',
  FACE_CHECK_FAILED: 'The face check did not pass, or it is not the face of this account.',
  NAME_TAKEN: 'Another account has that username.',
  NOT_PERMITTED: 'The network\'s rules do not allow it, or not yet: then `retryAfterMs` says how long.',
  LIMIT_REACHED: 'More than this app may do.',
  BUSY: 'Something must happen first that happens by itself; try again.',
  ACCOUNT_FROZEN: 'The account signed two blocks for one place in its chain. Nothing can be done with it any more.',
  UNCERTAIN: 'It was begun, and nobody knows how it ended. Look first; asking again under the same id is safe, under another it is not.',
  NETWORK_RESET: 'The test network was reset; everything on this device is gone.',
  INTERNAL: 'Anything else. The text says what.',
} as const;
export type ErrorCode = keyof typeof ERRORS;
export const ERROR_CODES = Object.keys(ERRORS) as readonly ErrorCode[];

export class NeuronError extends Error {
  readonly name = 'NeuronError';
  constructor(readonly code: ErrorCode, message: string, readonly retryAfterMs?: number) { super(message); }
}

/** The ledger and the node say in words why they refuse; an app needs the code. The first that matches; errors.test.ts keeps the words in step. */
const REFUSALS: ReadonlyArray<readonly [RegExp, ErrorCode]> = [
  [/^Account frozen|equivocated/, 'ACCOUNT_FROZEN'],
  [/not shown yet|cannot be sent on yet/, 'BUSY'],
  [/^Insufficient balance|^Not enough UNIT/, 'INSUFFICIENT_BALANCE'],
  [/^Account not opened/, 'UNKNOWN_ACCOUNT'],
  [/not found|not a send of this account|^You do not own|not owned|^Not a registered/i, 'NOT_FOUND'],
  [/must be|required|^No updates/, 'INVALID_INPUT'],
  [/on enough relays yet|cosign|referee unreachable|unreachable/, 'NOT_ENOUGH_RELAYS'],
  [/^No storage providers/, 'NO_PROVIDERS'],
  [/revoked|already claimed|recalled|already pooled|already settled|recall horizon|not addressed|does not belong|claim window|already used/, 'NOT_PERMITTED'],
];

export function refusal(why: string | undefined, retryAfterMs?: number): NeuronError {
  const text = why || 'Refused without a reason';
  return new NeuronError(REFUSALS.find(([re]) => re.test(text))?.[1] ?? 'INTERNAL', text, retryAfterMs);
}
