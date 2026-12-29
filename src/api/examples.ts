/** The examples of the documentation. They are type-checked here and copied from here (scripts/api-reference.ts); nothing imports them. */
import { NeuronChainAPI, NeuronError, parseUNIT, type KeyPair } from './neuronchain-api';

export async function start(keys: KeyPair) {
  // #region Start, and hand over an account
  const api = new NeuronChainAPI('testnet');
  await api.start();
  const me = api.registerKey(keys);          // the account's public key; its private key is not needed again
  console.log(api.getAccount(me));           // { pub, known, username?, balance?, pending?, frozen }
  // #endregion
  return { api, me };
}

export async function pay(api: NeuronChainAPI, me: string) {
  // #region Pay, and tell "refused" from "try again"
  try {
    const block = await api.send({ from: me, to: 'maria', amount: parseUNIT('1.5') });
    console.log('sent', block.hash);
  } catch (e) {
    if (!(e instanceof NeuronError)) throw e;
    if (e.code === 'NOT_ENOUGH_RELAYS' || e.code === 'BUSY') console.log('Nothing was sent. Try again in', e.retryAfterMs ?? 5_000, 'ms');
    else console.log('Refused:', e.message);
  }
  // #endregion
}

export async function publish(api: NeuronChainAPI, me: string, input: File) {
  // #region Publish a file, wait until it is safe, replace it, remove it
  const bytes = new Uint8Array(await input.arrayBuffer());
  const cost = api.estimatePublish(bytes.length, me);     // what it burns now, and the fee for each 30 days
  if (!cost.canPlace) return;
  const file = await api.publishFile(bytes, { owner: me, mimeType: input.type, name: input.name, visibility: 'public' });
  const { safe } = await api.waitUntilSafe(file.cid);     // until then, keep this page open
  console.log(file.cid, safe);

  const next = await api.replaceFile(file.cid, new TextEncoder().encode('a new version'), { mimeType: 'text/plain' });
  await api.removeFile(next.cid);                         // for good
  // #endregion
}

export async function read(api: NeuronChainAPI, me: string, cid: string, img: HTMLImageElement) {
  // #region Read a file
  const { data, mimeType } = await api.readFile(cid, { owner: me });   // `owner` only for a private file
  img.src = URL.createObjectURL(new Blob([data.slice()], { type: mimeType }));

  const large = await api.openFile(cid);                               // piece by piece, never whole in memory
  for (let reader = large.stream.getReader(), r = await reader.read(); !r.done; r = await reader.read()) console.log(r.value.length);
  // #endregion
}

export async function nft(api: NeuronChainAPI, me: string, cid: string) {
  // #region Mint an NFT and give it away
  const { tokenId } = await api.mintNft({ owner: me, contentRef: cid, meta: { name: 'Cover art' } });
  await api.transferNft({ from: me, tokenId, to: 'maria' });
  // #endregion
}

export function listen(api: NeuronChainAPI) {
  // #region Listen
  const stop = api.on('auto:received', ({ from, to, amount }) => console.log(`${to} received ${amount} milli-UNIT from ${from}`));
  api.on('generation:reset', () => console.log('The test network was reset: everything on this device is gone, start again'));
  api.on('account:equivocated', ({ pub }) => console.log(`${pub} is frozen`));
  // later:
  stop();
  // #endregion
}
