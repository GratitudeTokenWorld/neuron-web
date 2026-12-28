import { beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { holderListPayload, partsHash } from '../../engine/content/holder-list';
import { signStorageMsg } from '../storage-signing';
import { storageSignal } from '../smoke/storage-channel';
import { listIsSigned, parseCall } from './stand-in';
import { callPayload, MISSING_NAMED, type StandInCall } from './watch';

/** A call on the wire, with real signatures. What a stand-in does with one: watch.test.ts. */

let owner: KeyPair, holder: KeyPair, call: StandInCall;
const signed = (c: Omit<StandInCall, 'sig'>, keys = holder, network = 'testnet'): StandInCall =>
  ({ ...c, sig: signStorageMsg(callPayload(network, c), keys) });
beforeAll(async () => {
  [owner, holder] = await Promise.all([generateKeyPair(), generateKeyPair()]);
  const from = engineAccountId(holder.priv);
  const l = { cid: 'root', owner: engineAccountId(owner.priv), timestamp: 5, holders: [from], standIns: ['02' + '1'.repeat(64)], parts: partsHash(['p1', 'p2']) };
  const list = { ...l, signature: signStorageMsg(holderListPayload(l, 'testnet'), owner) };
  call = signed({ list, parts: ['p1', 'p2'], missing: ['p2'], from, addr: 'a', to: l.standIns[0]!, ts: 9 });
});

describe('a call to a stand-in', () => {
  it('comes through the wire as it was signed', () => {
    expect(parseCall(JSON.parse(JSON.stringify(call)), 'testnet')).toEqual(call);
    expect(listIsSigned(call.list, 'testnet')).toBe(true);
    expect(listIsSigned(call.list, 'mainnet')).toBe(false);
  });

  it('is refused with anything changed, or for another network', () => {
    const { sig: _, ...c } = call;
    for (const over of [{ from: 'x' }, { addr: 'b' }, { to: 'x' }, { ts: 10 }, { missing: [] }, { missing: ['p1'] }]) {
      expect(parseCall({ ...call, ...over }, 'testnet'), JSON.stringify(over)).toBeNull();
    }
    expect(parseCall(call, 'mainnet')).toBeNull();
    expect(parseCall(signed(c, owner), 'testnet')).toBeNull();
  });

  it('is refused malformed or without bound', () => {
    const { sig: _, ...c } = call, many = Array.from({ length: MISSING_NAMED + 1 }, (_, i) => `q${i}`);
    const bad: unknown[] = [null, {}, 'x', { ...call, list: null }, signed({ ...c, missing: ['other'] }), signed({ ...c, parts: many, missing: many }),
      { ...call, parts: 'p1' }, { ...call, parts: [1] }, { ...call, ts: 'x' }, { ...call, from: 7 }, { ...call, addr: 'a'.repeat(513) }];
    for (const [i, raw] of bad.entries()) expect(parseCall(raw, 'testnet'), String(i)).toBeNull();
  });

  it('fits one message for a file of 4 GB', () => {
    const cid = (i: number) => 'bafkrei' + String(i).padStart(52, 'a');
    expect(storageSignal('stand-in', { ...call, parts: Array.from({ length: 512 }, (_, i) => cid(i)) })).not.toBeNull();
  });
});
