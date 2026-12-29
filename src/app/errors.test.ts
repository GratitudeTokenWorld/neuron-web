import { describe, it, expect } from 'vitest';
import ledger from '../ledger/engine-ledger.ts?raw';
import node from '../network/node.ts?raw';
import checkpoints from '../network/node/checkpoints.ts?raw';
import recall from '../network/node/recall.ts?raw';
import { ERROR_CODES, refusal } from './errors';

/** What the calls behind the API answer in words. Those of blocks from others never reach an app: addBlock and below. */
const own = ledger.slice(0, ledger.indexOf('// ── Applying remote blocks'));
const texts = [own, node, checkpoints, recall].flatMap(src => [...src.matchAll(/(?:error: [^,;{}']*|\?\? )'((?:[^'\\]|\\.)*)'/g)].map(m => m[1]!.replace(/\\'/g, "'")).filter(Boolean));
/** About a second device's join or cut, or a relay's answer that does not fit together: nothing an app can act on by code. */
const INTERNAL = /another device key|cut block|windows? share|over our head|publish$|not accepted|submit failed|depth one|not enough referees|not a sub-account|missing|sequential/;

describe('the codes an app decides by', () => {
  it('every refusal the ledger and the node word has one', () => {
    expect(texts.length).toBeGreaterThan(35);   // the search still finds them
    expect(texts).toContain('Insufficient balance');
    expect(texts).toContain('the recipient already claimed it');
    expect([...new Set(texts)].filter(t => refusal(t).code === 'INTERNAL' && !INTERNAL.test(t))).toEqual([]);
  });

  it.each([
    ['Insufficient balance', 'INSUFFICIENT_BALANCE'], ['Not enough UNIT for the added storage', 'INSUFFICIENT_BALANCE'],
    ['Account not opened', 'UNKNOWN_ACCOUNT'], ['Account frozen', 'ACCOUNT_FROZEN'], ['Recipient not found', 'NOT_FOUND'],
    ['capacityGB must be a positive number', 'INVALID_INPUT'], ['contentRef required', 'INVALID_INPUT'],
    ['the last block is not on enough relays yet: try again shortly', 'NOT_ENOUGH_RELAYS'], ['no cosigner answered', 'NOT_ENOUGH_RELAYS'],
    ['This NFT cannot be sent on yet: no cosigner answered', 'BUSY'],
    ['the recipient already claimed it', 'NOT_PERMITTED'], ["recall horizon not reached on this referee's clock", 'NOT_PERMITTED'],
    ['This device was revoked: its main account collects its NFTs', 'NOT_PERMITTED'], ['something new', 'INTERNAL'], [undefined, 'INTERNAL'],
  ] as const)('%s → %s', (text, code) => {
    expect(refusal(text).code).toBe(code);
    expect(ERROR_CODES).toContain(code);
  });

  it('keeps the words, and the wait where there is one', () => {
    const e = refusal('recall horizon not reached', 5_000);
    expect([e.message, e.retryAfterMs, e instanceof Error]).toEqual(['recall horizon not reached', 5_000, true]);
  });
});
