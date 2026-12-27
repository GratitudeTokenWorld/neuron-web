import { describe, it, expect } from 'vitest';
import { generateKeyPair, sign, verify } from './keys.js';
import { AccountAccumulator } from './accumulator.js';
import {
  acceptJoinAnswer, answerJoinRequest, encodeJoinRequest, joinFingerprint, newJoinRequest, parseJoinAnswer, parseJoinRequest,
} from './join-request.js';
import { createSubOpenFromDelegation, delegationPayload, MAX_SUBS_PER_PARENT, subOpenError } from './sub-accounts.js';

const NET = 'testnet';
const main = generateKeyPair();
const server = generateKeyPair();
type Device = { pub: string; label: string };
const owner = (over: Partial<{ network: string; devices: Device[] }> = {}) => ({ network: NET, parent: main, devices: [] as Device[], ...over });
const named = (...labels: string[]): Device[] => labels.map(label => ({ pub: generateKeyPair().pub, label }));
const devices = (n: number) => named(...Array.from({ length: n }, (_, i) => `d${i}`));

function join(label = 'rack1') {
  const request = newJoinRequest(NET, server.pub, label);
  const text = encodeJoinRequest(request);
  return { request, text };
}

describe('joining a device without moving a private key', () => {
  it('request → answer → sub-open: valid by the unchanged rule, and only the server key and the delegation were used', () => {
    const { request, text } = join();
    expect(text).not.toContain(server.priv);
    const a = answerJoinRequest(text, owner());
    expect(a.error).toBeUndefined();
    expect(a.answer).not.toContain(main.priv);
    const d = acceptJoinAnswer(a.answer!, request);
    expect(d.error).toBeUndefined();
    const block = createSubOpenFromDelegation(
      { network: NET, child: server, parent: d.parent!, label: request.label, delegation: d.delegation!, timestamp: 1 }, new AccountAccumulator());
    expect(subOpenError(block, NET)).toBeUndefined();
    expect(block).toMatchObject({ type: 'sub-open', parent: main.pub, accountId: server.pub, label: 'rack1', balance: 0n });
  });

  it('the main key signs a delegation and nothing else: never the request text', () => {
    const { request, text } = join();
    const { delegation } = parseJoinAnswer(answerJoinRequest(text, owner()).answer!).answer!;
    expect(verify(delegation, delegationPayload(NET, main.pub, server.pub, request.label), main.pub)).toBe(true);
    expect(verify(delegation, text, main.pub)).toBe(false);
  });

  it('has exactly one encoding: nothing trimmed, re-cased or re-spaced is read', () => {
    const { text } = join();
    expect(parseJoinRequest(text).request).toBeDefined();
    for (const bad of [
      ` ${text}`, `${text}\n`, `${text} `, text.replace(/ /g, '  '), text.replace(/ /g, '\t'), text.toUpperCase(),
      text.replace('neuron-join-request-v1', 'neuron-join-request-v2'), `${text} extra`, text.split(' ').slice(0, 4).join(' '),
    ]) expect(parseJoinRequest(bad).request, JSON.stringify(bad)).toBeUndefined();
    // The code is fixed-length hex: a shorter, longer or upper-case one is another text.
    const f = text.split(' ');
    for (const code of [f[4]!.slice(1), `${f[4]}0`, f[4]!.toUpperCase().replace(/^./, 'A')]) {
      expect(parseJoinRequest([...f.slice(0, 4), code].join(' ')).request).toBeUndefined();
    }
  });

  it('refuses a field that could smuggle a separator or newline into the signed payload', () => {
    const { request } = join();
    for (const over of [{ label: 'a\nb' }, { label: 'Rack' }, { label: 'a.b' }, { network: 'test\nnet' }, { network: 'test net' }, { child: server.pub.toUpperCase() }]) {
      expect(() => encodeJoinRequest({ ...request, ...over }), JSON.stringify(over)).toThrow();
      const raw = ['neuron-join-request-v1', over.network ?? NET, over.child ?? server.pub, over.label ?? request.label, request.code].join(' ');
      expect(answerJoinRequest(raw, owner()).answer, JSON.stringify(over)).toBeUndefined();
    }
  });

  it('the owner refuses another network, its own key and a seventeenth device', () => {
    const { text } = join();
    expect(answerJoinRequest(text, owner({ network: 'mainnet' })).error).toMatch(/testnet/);
    expect(answerJoinRequest(encodeJoinRequest({ ...join().request, child: main.pub }), owner()).error).toMatch(/itself/);
    expect(answerJoinRequest(text, owner({ devices: devices(MAX_SUBS_PER_PARENT - 1) })).answer).toBeDefined();
    expect(answerJoinRequest(text, owner({ devices: devices(MAX_SUBS_PER_PARENT) })).error).toMatch(/at most 16/);
  });

  it('the owner refuses a name one of its devices already has: `label.main` would resolve by arrival order', () => {
    const { text } = join('home');
    expect(answerJoinRequest(text, owner({ devices: named('home') })).error).toMatch(/already has a device named home/);
    expect(answerJoinRequest(text, owner({ devices: named('homes', 'hom') })).answer).toBeDefined();
  });

  it('the device refuses an answer to another request, network, key or name, or one the named main did not sign', () => {
    const { request, text } = join();
    const answer = answerJoinRequest(text, owner()).answer!;
    const other = join();
    expect(acceptJoinAnswer(answer, other.request).error).toMatch(/another request/);
    expect(acceptJoinAnswer(answer, { ...request, network: 'mainnet' }).error).toMatch(/network/);
    expect(acceptJoinAnswer(answer, { ...request, child: generateKeyPair().pub }).error).toMatch(/device key/);
    expect(acceptJoinAnswer(answer, { ...request, label: 'rack2' }).error).toMatch(/device name/);
    // Re-pointed at another main, or a field edited after signing: the signature no longer verifies.
    const f = answer.split(' ');
    expect(acceptJoinAnswer([...f.slice(0, 2), generateKeyPair().pub, ...f.slice(3)].join(' '), request).error).toMatch(/not signed/);
    const relabelled = answerJoinRequest(encodeJoinRequest({ ...request, label: 'rack2' }), owner()).answer!;
    expect(acceptJoinAnswer(relabelled, request).error).toMatch(/device name/);
    // A request text is not an answer, nor an answer with trailing whitespace.
    expect(acceptJoinAnswer(text, request).error).toBeDefined();
    expect(acceptJoinAnswer(`${answer}\n`, request).error).toBeDefined();
  });

  it('an answer has one encoding too: no re-cased key or signature, no extra or missing field', () => {
    const { request, text } = join();
    const answer = answerJoinRequest(text, owner()).answer!;
    expect(acceptJoinAnswer(answer, request).error).toBeUndefined();
    const f = answer.split(' ');
    const at = (i: number, v: string) => f.map((x, j) => (j === i ? v : x)).join(' ');
    for (const bad of [
      at(2, f[2]!.toUpperCase()), at(6, f[6]!.toUpperCase()), at(6, f[6]!.slice(2)), at(6, `${f[6]}00`),
      `${answer} extra`, f.slice(0, 6).join(' '),
    ]) {
      expect(parseJoinAnswer(bad).answer, bad).toBeUndefined();
      expect(acceptJoinAnswer(bad, request).error, bad).toBeDefined();
    }
  });

  it('the device refuses a delegation of a key to itself, even one that verifies', () => {
    const { request } = join();
    const self = sign(delegationPayload(NET, server.pub, server.pub, request.label), server.priv);
    const text = ['neuron-join-answer-v1', NET, server.pub, server.pub, request.label, request.code, self].join(' ');
    expect(acceptJoinAnswer(text, request).error).toMatch(/itself/);
  });

  it('a sub-open built from a bad delegation throws before it is signed', () => {
    const { request } = join();
    const acc = new AccountAccumulator();
    expect(() => createSubOpenFromDelegation(
      { network: NET, child: server, parent: main.pub, label: request.label, delegation: '00'.repeat(64), timestamp: 1 }, acc)).toThrow(/not signed/);
    expect(acc.size).toBe(0);
  });

  it('fingerprints differ per key and keep the same shape', () => {
    expect(joinFingerprint(server.pub)).toMatch(/^[0-9a-f]{4}(-[0-9a-f]{4}){4}$/);
    expect(joinFingerprint(server.pub)).not.toBe(joinFingerprint(main.pub));
  });
});
