# NeuronChainAPI

<!-- Written by `npm run api-docs` from src/api/ and src/app/. Change the comments there, not this file. -->

An app names an account by its public key; the key pair is given once, to `registerKey`. A method returns its result or throws a `NeuronError`: decide by its `code`, the text may change. Amounts are whole milli-UNIT (1 UNIT = 1,000). What this device cannot know is left out, never shown as 0. While the network is in development the API may still change (`NeuronChainAPI.VERSION`).

One warning before all others: **the same key must never be used in two places at once.** Two blocks for one place in a chain freeze the account for good.

## Examples

### Start, and hand over an account

```ts
const api = new NeuronChainAPI('testnet');
await api.start();
const me = api.registerKey(keys);          // the account's public key; its private key is not needed again
console.log(api.getAccount(me));           // { pub, known, username?, balance?, pending?, frozen }
```

### Pay, and tell "refused" from "try again"

```ts
try {
  const block = await api.send({ from: me, to: 'maria', amount: parseUNIT('1.5') });
  console.log('sent', block.hash);
} catch (e) {
  if (!(e instanceof NeuronError)) throw e;
  if (e.code === 'NOT_ENOUGH_RELAYS' || e.code === 'BUSY') console.log('Nothing was sent. Try again in', e.retryAfterMs ?? 5_000, 'ms');
  else console.log('Refused:', e.message);
}
```

### Publish a file, wait until it is safe, replace it, remove it

```ts
const bytes = new Uint8Array(await input.arrayBuffer());
const cost = api.estimatePublish(bytes.length, me);     // what it burns now, and the fee for each 30 days
if (!cost.canPlace) return;
const file = await api.publishFile(bytes, { owner: me, mimeType: input.type, name: input.name, visibility: 'public' });
const { safe } = await api.waitUntilSafe(file.cid);     // until then, keep this page open
console.log(file.cid, safe);

const next = await api.replaceFile(file.cid, new TextEncoder().encode('a new version'), { mimeType: 'text/plain' });
await api.removeFile(next.cid);                         // for good
```

### Read a file

```ts
const { data, mimeType } = await api.readFile(cid, { owner: me });   // `owner` only for a private file
img.src = URL.createObjectURL(new Blob([data.slice()], { type: mimeType }));

const large = await api.openFile(cid);                               // piece by piece, never whole in memory
for (let reader = large.stream.getReader(), r = await reader.read(); !r.done; r = await reader.read()) console.log(r.value.length);
```

### Mint an NFT and give it away

```ts
const { tokenId } = await api.mintNft({ owner: me, contentRef: cid, meta: { name: 'Cover art' } });
await api.transferNft({ from: me, tokenId, to: 'maria' });
```

### Listen

```ts
const stop = api.on('auto:received', ({ from, to, amount }) => console.log(`${to} received ${amount} milli-UNIT from ${from}`));
api.on('generation:reset', () => console.log('The test network was reset: everything on this device is gone, start again'));
api.on('account:equivocated', ({ pub }) => console.log(`${pub} is frozen`));
// later:
stop();
```

## The node

### start

```ts
start(): Promise<void>
```

Connects to the network and catches up with the accounts registered here.

### stop

```ts
stop(): Promise<void>
```

Leaves the network. Nothing is received or served until the next start.

### network

```ts
network: NetworkType
```

'testnet' or 'mainnet'.

### getStats

```ts
getStats(): NodeStats
```

Status, connected peers and running time of this node.

### getLedgerStats

```ts
getLedgerStats(): LedgerCounts
```

Counts over the chains this device holds: its own and those it follows, not the network's.

### listRelays

```ts
listRelays(): Relay[]
```

The relays this device knows, with when each was last reached.

### on

```ts
on<E extends keyof ApiEvents>(event: E, listener: (data: ApiEvents[E]) => void): () => void
```

Calls `listener` for each such event; returns what ends that.

## Accounts

### registerKey

```ts
registerKey(keys: KeyPair): string
```

Hands over an account's key: from then on this node signs for it when asked, and takes in what is sent to it. Returns its public key. ⚠ The same key must never be used in two places at once: two blocks for one place in the chain freeze the account for good.

### getAccount

```ts
getAccount(pub: string): AccountView
```

Balance, name and state of an account, as far as this device knows them.

### resolveAccount

```ts
resolveAccount(nameOrKey: string): Promise<string | null>
```

The public key behind a username or key, asked of the relays and verified if this device does not know it. Null: no relay knows it.

### listDevices

```ts
listDevices(pub: string): Device[]
```

The devices and servers under an account, revoked ones included.

## Payments

### send

```ts
send(o: { from: string; to: string; amount: number | bigint }): Promise<Block>
```

`amount`: whole milli-UNIT, never rounded (parseUNIT converts what a person typed). `to`: a username or public key.

### listWaitingSends

```ts
listWaitingSends(pub: string): WaitingSend[]
```

Payments of this account that nobody has taken yet, with the time from which each can be recalled.

### recallPayment

```ts
recallPayment(o: { from: string; sendHash: string }): Promise<Block>
```

Takes back such a payment. Too early is NOT_PERMITTED, with the wait in `retryAfterMs`.

### listIncoming

```ts
listIncoming(pub: string): Incoming
```

What was sent to this account and not taken in yet; the node does that by itself.

## NFTs

### mintNft

```ts
mintNft(o: { owner: string; contentRef: string; meta?: Record<string, string> }): Promise<{ tokenId: string }>
```

`contentRef`: usually a file's CID, but any text may be it.

### transferNft

```ts
transferNft(o: { from: string; tokenId: string; to: string }): Promise<Block>
```

Gives it to a username or public key; the receiver's node takes it in by itself.

### burnNft

```ts
burnNft(o: { owner: string; tokenId: string }): Promise<Block>
```

Destroys it for good.

### claimNft

```ts
claimNft(o: { owner: string; tokenId: string }): Promise<Block>
```

Takes in an NFT of `listIncoming` at once instead of waiting for the node.

### listNfts

```ts
listNfts(owner: string): Nft[]
```

The NFTs an account owns, as far as this device holds the chains.

### listPendingNfts

```ts
listPendingNfts(owner: string): { tokenId: string }[]
```

Received, but its transfer is not shown to this device yet: not owned, and not movable, until it is.

## Files

### publishFile

```ts
publishFile(data: Uint8Array, o: PublishOptions): Promise<PublishedFile>
```

Stores a file, gives it to its holders and enters it in its owner's record. Private unless `visibility` is 'public'.

### replaceFile

```ts
replaceFile(cid: string, data: Uint8Array, o?: Partial<PublishOptions>): Promise<PublishedFile>
```

Puts a new version in place of an own file; the holders drop the old one. It keeps the old one's visibility, name and type unless told otherwise.

### removeFile

```ts
removeFile(cid: string, owner?: string): Promise<void>
```

Deletes an own file here, at its holders and at the relays. Cannot be undone.

### redistributeFile

```ts
redistributeFile(cid: string, owner?: string): Promise<{ sentTo: number; warning?: string }>
```

Gives an own file to its holders again.

### estimatePublish

```ts
estimatePublish(size: number, owner: string): PublishEstimate
```

What publishing a file of this size costs, before anything is signed.

### waitUntilSafe

```ts
waitUntilSafe(cid: string, timeoutMs?: number): Promise<{ safe: boolean; copies: number }>
```

Waits until enough holders have shown that they keep the file, so this device may be switched off.

### listMyFiles

```ts
listMyFiles(owner: string, page: Page = {}): OwnFile[]
```

An account's own files, newest first. `before`: the `publishedAt` of the last one of the page before.

### readFile

```ts
readFile(cid: string, o: { owner?: string } = {}): Promise<FileContent>
```

Reads a whole file. A private one needs `owner`, an account registered here. For a large one, `openFile`.

### openFile

```ts
openFile(cid: string, o: { owner?: string } = {}): Promise<FileStream>
```

Reads a file piece by piece, so that a large one is never in memory as a whole.

### checkFile

```ts
checkFile(cid: string, o: { owner?: string; localOnly?: boolean } = {}): Promise<FileCheck>
```

Is the file on this device, and what does it say of itself? Asks the network for the description if it is not here, for some seconds; with `localOnly` it asks nobody.

### lookupFiles

```ts
lookupFiles(o: { cid?: string; owner?: string; limit?: number } = {}): Promise<FileRecord[]>
```

Files announced in the network, asked of the relays and verified: by CID, by owner, or the newest.

## Offering storage

### serveStorage

```ts
serveStorage(o: { account: string; capacityGB: number }): Promise<void>
```

Offers space on this device to others under `account`, or changes how much. Paid from the storers' fees for each day the checks are passed.

### stopServing

```ts
stopServing(account: string): Promise<void>
```

Stops offering it.

### listStorageProviders

```ts
listStorageProviders(o: { live?: boolean; limit?: number } = {}): StorageProvider[]
```

Providers this device knows, best first. `live`: only those seen serving now, the ones that count as copies.

### getStorageAccount

```ts
getStorageAccount(pub: string): StorageAccount | null
```

What an account stores, what it pays and until when that is covered. Null: this device does not hold its chain.

### getStoragePay

```ts
getStoragePay(pub: string): Promise<StoragePay | null>
```

What an account registered here has earned by keeping files. Null: the relays did not all say.

## Blocks

### getBlock

```ts
getBlock(hash: string): Block | undefined
```

A block of a chain this device holds.

### lookupBlock

```ts
lookupBlock(hash: string): Promise<Block | null>
```

Any block, asked of the relays if it is not here; its hash and signature are checked. Null: no relay has it.

### getBlockStatus

```ts
getBlockStatus(hash: string): BlockStatus
```

'unknown' for a block this device does not hold.

### getChain

```ts
getChain(pub: string, { limit, before = Infinity }: Page = {}): Block[]
```

An account's blocks as far as this device holds them, newest first. `before`: the index of the last one of the page before.

### getRecentBlocks

```ts
getRecentBlocks(limit = 50): Block[]
```

Blocks of the chains this device holds, newest first.

## Events

`on(event, listener)` returns the function that takes the listener off again.

| Event | Payload | Meaning |
|---|---|---|
| `node:started` | `{}` | The node runs. |
| `node:stopped` | `{}` | The node was stopped. |
| `peer:connected` | `{ peerId: string }` | A connection to a relay or another device opened. |
| `peer:disconnected` | `{ peerId: string }` | A connection closed. |
| `relays:updated` | `{}` | The list of known relays changed. |
| `generation:reset` | `{}` | The network was reset and all data on this device wiped; its registered keys are gone too. |
| `generation:refused` | `{ generation: number }` | A reset was offered and refused: not signed by those who may, or not newer. |
| `block:added` | `Block` | A block joined a chain this device holds. |
| `block:confirmed` | `Block` | Accepted by this device; `block:final` is stronger. |
| `block:final` | `{ hash: string }` | A committee of the network has agreed on it. |
| `block:rejected` | `{ hash: string }` | A committee decided against it. |
| `account:synced` | `{ pub: string; username?: string }` | Something new is known of an account. |
| `account:equivocated` | `{ pub: string }` | It signed two blocks for one place in its chain: frozen for good. |
| `resync` | `{ newAccounts: number; newBlocks: number }` | Blocks or accounts arrived that were missed while away. |
| `inbox:signal` | `{ from: string; amount: number }` | Something is on its way to an account registered here. `amount` is 0 for an NFT. |
| `auto:received` | `{ from: string; to: string; amount: number }` | A payment was taken in. |
| `nft:received` | `{ from: string; to: string; tokenId: string }` | An NFT was taken in. |
| `file:index-updated` | `{}` | The list of an account's own files changed. |
| `storage:staging` | `{ cid: string; copies: number }` | A file given out has too few proven copies so far: keep this device on. |
| `storage:handoff-complete` | `{ cid: string; copies: number }` | It has enough: this device may be switched off. |
| `storage:publisher-released` | `{ cid: string; copies: number }` | Its copies no longer need this device's own. |
| `storage:registered` | `{ pub: string; capacityGB: number }` | An account offers storage, or changed how much. |
| `storage:deregistered` | `{ pub: string }` | An account stopped offering storage. |
| `storage:providers-updated` | `{}` | The known providers, or the copies of a file, changed. |
| `storage:cached` | `{ pub: string; cid: string }` | This device took a file to keep for its owner. |
| `storage:replaced` | `{ pub: string; oldCid: string; newCid: string }` | This device, as a holder, changed a file for its new version. |
| `storage:deleted` | `{ ownerPub: string; cids: string[] }` | This device, as a holder, dropped files their owner removed. |

## Error codes

| Code | Meaning |
|---|---|
| `NOT_STARTED` | The node is not started, or was stopped. |
| `NOT_FOUND` | No such account, file, NFT or payment, or nobody who has it answered. |
| `UNKNOWN_ACCOUNT` | This device does not have the key of that account, or does not hold its chain. |
| `INVALID_INPUT` | An argument is not what the method takes. Trying again cannot help. |
| `INSUFFICIENT_BALANCE` | Less can be spent than that. What was received but is not shown to this device yet does not count. |
| `NOT_ENOUGH_RELAYS` | Too few relays answered or agreed. Nothing was done; try again. |
| `NO_PROVIDERS` | No device can take the file now. |
| `USER_REJECTED` | The person said no. |
| `NOT_PERMITTED` | The network's rules do not allow it, or not yet: then `retryAfterMs` says how long. |
| `LIMIT_REACHED` | More than this app may do. |
| `BUSY` | Something must happen first that happens by itself; try again. |
| `ACCOUNT_FROZEN` | The account signed two blocks for one place in its chain. Nothing can be done with it any more. |
| `NETWORK_RESET` | The test network was reset; everything on this device is gone. |
| `INTERNAL` | Anything else. The text says what. |

## Types

```ts
interface AccountView {
  pub: string;
  /** Does this device hold the account's chain? If not, what follows is absent: unknown, not zero. */
  known: boolean;
  username?: string;
  /** Milli-UNIT that can be spent. */
  balance?: number;
  /** Milli-UNIT received whose payment is not shown to this device yet: not spendable. */
  pending?: number;
  /** It signed two blocks for one place in its chain, and is frozen for good. */
  frozen: boolean;
}

interface FileContent {
  data: Uint8Array;
  mimeType: string;
  size: number;
  name?: string;
  visibility: Visibility;
}

interface FileStream {
  /** Decrypted pieces, each fetched when it is asked for. */
  stream: ReadableStream<Uint8Array>;
  mimeType: string;
  size: number;
  name?: string;
  visibility: Visibility;
}

interface Nft { tokenId: string; contentRef: string; meta: Record<string, string>; minter: string }

type BlockStatus = ReturnType<NeuronNode['ledger']['getBlockStatus']>;

type LedgerCounts = ReturnType<NeuronNode['ledger']['getStats']> & { sizeBytes: number };

type StorageAccount = NonNullable<ReturnType<NeuronNode['storage']['storageAccount']>>;

type StoragePay = NonNullable<Awaited<ReturnType<NeuronNode['storage']['payFigures']>>>;

interface WaitingSend {
  sendHash: string;
  to: string;
  amount: number;
  sentAt: number;
  /** From then on NeuronChainAPI.recallPayment may take it back, in ms since 1970. */
  recallableAt: number;
}

interface Incoming { payments: { from: string; amount: number }[]; nfts: { from: string; tokenId: string }[] }

interface FileCheck { here: boolean; mimeType?: string; size?: number; name?: string }

interface Device { pub: string; label: string; balance: number; revoked: boolean }

interface Relay { address: string; lastSeen: number; failures: number }

interface Page { limit?: number; before?: number }

type Visibility = 'private' | 'public';

interface PublishOptions {
  /** The account it belongs to; its key must be registered here. */
  owner: string;
  mimeType: string;
  name?: string;
  /** Who can read it: its owner, or anybody who has the CID. Private unless it says 'public'. */
  visibility?: Visibility;
}

interface OwnFile {
  cid: string;
  owner: string;
  size: number;
  mimeType?: string;
  /** Absent if another device published it, so that this one cannot tell. */
  visibility?: Visibility;
  publishedAt: number;
  /** Copies whose holders this device knows to be there now. Absent if another device looks after the file. */
  copies?: number;
}

interface PublishedFile extends OwnFile {
  name?: string;
  visibility: Visibility;
  /** Holders it was sent to. Being sent is not being kept: waitUntilSafe. */
  sentTo: number;
  /** Why it could not be sent to all it should; it is stored here and goes out later. */
  warning?: string;
}

interface PublishEstimate {
  /** Is there room for it on at least two devices now? */
  canPlace: boolean;
  /** Milli-UNIT burned when it is published, and paid for each 30 days it is kept. Both 0 within the free gigabyte. */
  burnedNow: bigint;
  feePer30Days: bigint;
}
```
