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

### announceRelay

```ts
announceRelay(o: { address: string; by: string }): Promise<void>
```

Tells the network of a relay, signed by an account registered here. `address`: a multiaddr that ends in /p2p/ and its peer id.

### forgetRelay

```ts
forgetRelay(address: string): Promise<void>
```

Takes an address off this device's list. It comes back if the relay is announced again.

### resync

```ts
resync(): void
```

Asks again for what the accounts here may have missed. The node does this by itself; an app may when a person looks.

### republish

```ts
republish(): Promise<void>
```

Says again what this device holds, for an app that was asleep: a phone stops a hidden page's timers.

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

### createDeviceKey

```ts
createDeviceKey(label: string): Promise<{ keys: KeyPair; request: string; code: string; madeAt: number }>
```

A key for an account of this app's own, under a person's: it spends what they send to it and nothing else, and they can cut it off. Keep all of it before anything else. The person approves the request in their signer (`device.approve`) or under Account, Devices, if `code` is the same there; `joinAsDevice` takes the answer. `label`: lowercase letters, digits and hyphens.

### joinAsDevice

```ts
joinAsDevice(o: { keys: KeyPair; request: string; madeAt: number; answer: string }): Promise<string>
```

Writes that account's first block and registers its key. Returns its public key once a relay can look it up, since nobody can pay an account no relay knows; NOT_ENOUGH_RELAYS when none can within half a minute. Safe to call again.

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

Payments of this account that nobody has taken yet, as far as this device knows, with the time from which each can be recalled.

### checkWaitingSends

```ts
checkWaitingSends(pub: string): Promise<WaitingSend[]>
```

The same list, once the relays were asked which of them were taken (at most once a minute).

### recallAfterMs

```ts
recallAfterMs: number
```

How long a payment waits before it can be recalled.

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
listPendingNfts(owner: string): (Partial<Nft> & { tokenId: string })[]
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

### dropLocalCopy

```ts
dropLocalCopy(cid: string): Promise<void>
```

Deletes only what this device has of a file: its holders keep theirs. For a file whose owner's key is no longer here.

### redistributeFile

```ts
redistributeFile(cid: string, owner?: string): Promise<{ sentTo: number; warning?: string }>
```

Gives an own file to its holders again.

### getStorageSpace

```ts
getStorageSpace(): SpaceNow
```

Is there space for new files, as the devices this one knows say? `short`: others may keep what is free for an account (`freeBytes` of its storage), or as much as its person keeps for them; `full`: no new files. `publishFile` then throws NO_PROVIDERS and stores nothing.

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

### getMyFile

```ts
getMyFile(cid: string): OwnFile | undefined
```

One of them. Undefined: it is not a file of an account registered here.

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

### openStreamUrl

```ts
openStreamUrl(cid: string, o: { owner?: string } = {}): Promise<{ url: string; close(): void }>
```

An address for the `src` of a video or audio element, which can seek in it: only what is played is read. Close it when done. Browser only; `sw.js` of this package must be served at `/sw.js` of the page's own address.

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

### countFiles

```ts
countFiles(): Promise<number | null>
```

How many files the relays hold records of: the most any one of them says. Null: none answered.

## Labels

### getLabels

```ts
getLabels(subjects: readonly LabelSubject[]): Promise<(LabelCount[] | null)[]>
```

What people say of accounts (`{ account: publicKey }`) and public files (`{ file: cid }`), as the relays counted it this day, in the order asked. Each entry has the `label` (pornography, violence, spam, scam or fake), `people` (1 stands for fewer than five, for the relays say no more), `lately` (how many of them in the last seven days, told the same way) and `self` (the account, or who published the file, says so). It is what people say, not a fact, and no label does not mean safe. Null: too few relays answered. Of a file, `checkFile` must have shown that it is public.

## Offering storage

### getDeviceSpace

```ts
getDeviceSpace(): Promise<DeviceSpace>
```

What the browser says of the space on this device, how much to offer, and whether it has run out of room. What a browser says it allows is often no more than a polite number, so nothing here is a promise. Outside a browser the operator sets the limit, and there is nothing to say.

### askToKeepStorage

```ts
askToKeepStorage(): Promise<boolean>
```

Asks the browser not to delete what is stored here when the disk gets tight. Best from a click: some ask the person. True: it will keep it.

### serveStorage

```ts
serveStorage(o: { account: string; capacityGB: number; growToGB?: number }): Promise<void>
```

Offers space on this device to others under `account`, or changes how much. Paid from the storers' fees for each day the checks are passed. Also asks the browser to keep what is stored (`askToKeepStorage`). Offer what the device has: one that runs out takes in no more. `growToGB`: when four fifths of it are in use it doubles by itself, up to this. Without it, it stays as it is, whatever was said before; it also ends when the disk turns out to be full.

### announceStorage

```ts
announceStorage(account: string): Promise<void>
```

Tells the network where this device is, so it can be asked for files. The node does it by itself, soon after `serveStorage` too.

### leaveStorage

```ts
leaveStorage(account: string, leaving = true): void
```

Announces that this device will stop, so that others copy its files first. Until then it takes in nothing new, and still serves and is paid; `getStorageCounted` says when no file counts on it, and `stopServing` ends it. `false` takes it back.

### getStorageCounted

```ts
getStorageCounted(account: string): Promise<{ people: number; bytes: number } | null>
```

Whose files are paid for on this account's space, and how much that is, asked of the relays. Null: they did not all answer.

### stopServing

```ts
stopServing(account: string): Promise<void>
```

Stops offering it at once: files that counted on this device are a copy short until others have them. See `leaveStorage`.

### getStorageOffer

```ts
getStorageOffer(account: string): StorageOffer | null
```

What an account offers. Null: nothing, as far as this device knows.

### listStorageProviders

```ts
listStorageProviders(o: { live?: boolean; limit?: number } = {}): Provider[]
```

Providers this device knows, best first. `live`: only those seen serving now, the ones that count as copies.

### lookupStorageProviders

```ts
lookupStorageProviders(): Promise<number>
```

Asks the relays for providers this device does not know yet; `listStorageProviders` then has them. Returns how many they named.

### clearCache

```ts
clearCache(): Promise<number>
```

Deletes the files of others from this device: those it keeps for them and those it read. Returns how many. Own files stay.

### storageClock

```ts
storageClock: StorageClock
```

How long the storage network's steps take.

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
| `storage:deleted` | `{ ownerPub: string; cids: string[] }` | This device, as a holder, dropped files their owner removed, or put another version in place of. |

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
| `USER_REJECTED` | The person said no, or closed the window. |
| `PIN_REQUIRED` | The PIN of this account must be entered first; it then counts for five minutes. |
| `WRONG_PIN` | Not the PIN of this account. With `retryAfterMs`, none is taken for that long. |
| `FACE_CHECK_FAILED` | The face check did not pass, or it is not the face of this account. |
| `NAME_TAKEN` | Another account has that username. |
| `NOT_PERMITTED` | The network's rules do not allow it, or not yet: then `retryAfterMs` says how long. |
| `LIMIT_REACHED` | More than this app may do. |
| `BUSY` | Something must happen first that happens by itself; try again. |
| `ACCOUNT_FROZEN` | The account signed two blocks for one place in its chain. Nothing can be done with it any more. |
| `UNCERTAIN` | It was begun, and nobody knows how it ended. Look first; asking again under the same id is safe, under another it is not. |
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

interface FileCheck {
  here: boolean;
  mimeType?: string;
  size?: number;
  name?: string;
  visibility?: Visibility;
  /** In how many pieces a large file is kept: read it with NeuronChainAPI.openFile. Absent for one that is not. */
  pieces?: number;
}

interface Device {
  pub: string;
  label: string;
  balance: number;
  revoked: boolean;
  /** Its last block that counts, once it is revoked. */
  cutAt?: number;
}

interface Relay {
  address: string;
  /** The machine behind it; one relay may have several addresses. */
  peerId: string;
  lastSeen: number;
  failures: number;
  /** Is there a direct connection now? Without one it is still reached over https. */
  connected: boolean;
}

interface Provider extends StorageProvider {
  /** Seen serving within the last lease, so its copies count. */
  live: boolean;
  /** Has this device read from it? If not, latency and pass rate are not measurements. */
  measured: boolean;
}

interface StorageOffer extends Provider {
  /** Does the account serve from this device? Its space is of one device; the others only show it. */
  onThisDevice: boolean;
  /** Set by NeuronChainAPI.leaveStorage: it still serves and is paid, but takes in nothing new. */
  leaving: boolean;
  /** How large it may grow by itself, in GB. Null: it stays as it is. Known to the device that serves. */
  growToGB: number | null;
  /** GB of it that are empty and filled, to show others that the space is there; it goes when files need the room. Null: not this device's, or it cannot be filled. */
  filledGB: number | null;
}

interface StorageClock {
  /** 'normal', or a faster one in development; all devices must have the same. */
  name: string;
  tickMs: number;
  epochMs: number;
  leaseMs: number;
}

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
  /** Holders that ever showed it, those gone since included. Not copies. */
  copiesEver?: number;
}

interface PublishedFile extends OwnFile {
  name?: string;
  visibility: Visibility;
  /** Holders it was sent to; 0 without a warning: it is still being prepared, and goes out by itself. Being sent is not being kept: waitUntilSafe. */
  sentTo: number;
  /** True if the account had this very file already: the same bytes, name, type and visibility are the same file. */
  again: boolean;
  /** Why it could not be sent to all it should; it is stored here and goes out later. Of a replacement also why the old version may still be there; removing that one again is safe, and NOT_FOUND then says that it is gone. */
  warning?: string;
}

interface PublishEstimate {
  /** Is there room for it on at least two devices now? If not, `warning` says what is missing. With room, a warning says that the account cannot pay for keeping it. */
  canPlace: boolean;
  /** True: publishing it now would throw NO_PROVIDERS, for space is short in the network; `warning` says what helps. */
  refused?: true;
  warning?: string;
  /** Milli-UNIT burned when it is published, and paid for each 30 days it is kept. Both 0 while others keep no more for the account than is free: 10 GB (1 GB of files in ten copies, nearly 2 GB in slices) for a person who offers 12.5 GB of space and shows it, 1 GB for others. */
  burnedNow: bigint;
  feePer30Days: bigint;
}
```

# WalletAPI

For programs a person trusts with their keys: a wallet, or an interface of your own for this network. It keeps the accounts of a device, sealed, and has everything only their owner may do. Its `api` is the class above, already knowing those accounts. Any other app should take that class alone and never ask for a PIN or a face. `person` is what only the person can do, as your interface shows it: open the camera, enter a PIN.

## This device

### load

```ts
load(): Promise<void>
```

Reads the accounts kept on this device, without connecting. `start` does it too.

### start

```ts
start(): Promise<void>
```

Connects with every account kept here. Instead of `api.start()`, which knows none of them.

### stop

```ts
stop(): Promise<void>
```

Leaves the network. The accounts stay.

### listAccounts

```ts
listAccounts(): OwnAccount[]
```

The accounts kept on this device.

### removeAccount

```ts
removeAccount(pub: string): Promise<void>
```

Takes an account off this device; it still exists. Without its face and PIN or its backup key it is lost.

### reset

```ts
reset(): Promise<boolean>
```

Clears this device: accounts, chains, files. Only on the test network. If the first account here is one of the network's operators, the whole test network is reset, and the result is true.

### wipe

```ts
wipe(): Promise<void>
```

After the event `generation:reset`: clears what belonged to the old network.

## The PIN

### pinState

```ts
pinState(pub: string): Promise<PinState>
```

Must the PIN be asked for?

### unlock

```ts
unlock(pub: string, pin: string): Promise<void>
```

The PIN then counts for five minutes. After a few wrong ones none is taken for a while, longer each time.

### lock

```ts
lock(pub?: string): void
```

Forgets that the PIN was entered.

## Accounts

### signUp

```ts
signUp(username: string, person: Person): Promise<NewAccount>
```

A new account: a face check by the relays, then a PIN. One person, one account.

### recover

```ts
recover(username: string, person: Person): Promise<string>
```

Brings an account back by its PIN and face. Returns its public key.

### importBackupKey

```ts
importBackupKey(username: string, backupKey: string): Promise<string>
```

Brings an account back by its backup key. Returns its public key.

### exportBackupKey

```ts
exportBackupKey(pub: string): Promise<string>
```

The two private keys as one text. Needs the PIN. Whoever has it has the account.

### changePin

```ts
changePin(pub: string, person: Person): Promise<void>
```

Another PIN. Needs the present one.

### changeFace

```ts
changeFace(pub: string, person: Person): Promise<void>
```

The face as it is now, beside the one the relays have. Needs the PIN.

### signIn

```ts
signIn(pub: string, o: { origin: string; nonce: string }): Promise<LoginProof>
```

Proves to the server of an app who this is, for `verifyLogin` of `neuron-web/connect`. `origin`: the app's address as the browser states it, never as the app does. `nonce`: from that server, used once.

## Devices

### addDevice

```ts
addDevice(pub: string, label: string): Promise<{ pub: string; username: string }>
```

An account of its own for a device, named `label.username`, whose key is made here. Needs the PIN.

### newDeviceCode

```ts
newDeviceCode(pub: string): Promise<DeviceCode>
```

To add another phone or computer: a code it must be shown, as a picture or inside a link. Good for ten minutes. Needs the PIN. Then `awaitDevice`, compare the codes, and `approveDevice` or `refuseDevice`.

### awaitDevice

```ts
awaitDevice(c: DeviceCode, signal?: AbortSignal): Promise<DeviceRequest>
```

What the other device asks for, once it has read the code. Approve only if `code` is on its screen too.

### approveDevice

```ts
approveDevice(c: DeviceCode, r: DeviceRequest): Promise<{ username: string; pub: string }>
```

Lets it join. Needs the PIN. Where it cannot, the other device is told no. `pub`: the device's key.

### refuseDevice

```ts
refuseDevice(c: DeviceCode): Promise<void>
```

Tells it no.

### whoseCode

```ts
whoseCode(code: string): Promise<{ pub: string; username?: string; taken: string[] }>
```

On the new device: whose account a code is for, and the names its devices have (`taken`). Without `username`, no relay knows a name for it.

### joinAccount

```ts
joinAccount(o: { code: string; name: string; person: Pick<Person, 'newPin'>; onCode: (code: string) => void; signal?: AbortSignal }): Promise<{ pub: string; username: string }>
```

On the new device: joins that account under `name` (lowercase letters, digits and hyphens), with a key made here and a new PIN. `onCode` is given what this screen must show while the person approves it on the other one. USER_REJECTED if they say no.

### readServerRequest

```ts
readServerRequest(request: string): ServerRequest
```

What a server's join request says, before anything is signed.

### approveServer

```ts
approveServer(pub: string, request: string): Promise<{ answer: string; username: string; pub: string }>
```

Lets a server join as a device; the answer goes to that server. Needs the PIN. In the result, `pub` is the server's key.

### revokeDevice

```ts
revokeDevice(pub: string, device: string): Promise<{ cutAt: number }>
```

Cuts a device off for good; what it holds goes to the account. Needs the PIN. `cutAt`: its last block that counts.

## Votes on new versions

### votes

```ts
votes(): Promise<VoteOverview>
```

What is being voted on, what waits for people to back it, and what has ended, as more than half of the relays say. A vote is open for 30 days. It passes with Yes from more than half of everybody who used the software on 10 of them or voted; who did neither does not count.

### onVotes

```ts
onVotes(f: (v: VoteOverview) => void): () => void
```

Called when the relays were asked again, every few hours. Returns what ends it.

### vote

```ts
vote(pub: string, id: string, yes: boolean): Promise<void>
```

An account's answer, after `votes`. It may be changed while the vote is open.

### howCounted

```ts
howCounted(pub: string, id: string): Promise<HowCounted>
```

How an account was counted in a vote that is over, as the relay that counted it proves; for 30 days after the end. Nobody else is told.

### proposeVersion

```ts
proposeVersion(pub: string, q: { name: string; text: string; release: string }): Promise<string>
```

Proposes a version to everybody. `release`: its git commit or SHA-256. It is voted on once enough people back it. Returns its id.

### backProposal

```ts
backProposal(pub: string, id: string): Promise<void>
```

Stands behind a proposal: one at a time. If it fails, the next one must wait 60 days, and twice as long each time.

## Labels

### label

```ts
label(pub: string, subject: LabelSubject, label: Label, on = true): Promise<void>
```

Says that an account or a public file shows something: pornography, violence, spam, scam or fake; with `on` false, takes it back. It counts from the next day and ends after 180 days unless it is said again. One person counts once, whichever device they use. Names are not public, but who runs a relay can see them.

### myLabels

```ts
myLabels(pub: string): Promise<OwnLabel[]>
```

What this account's person has said and not taken back, from any of their devices, and when each ends.

### labelFilter

```ts
labelFilter(): LabelFilter
```

What this person wants blurred or hidden, kept on this device: for each label from how many people on, what a publisher says of itself, and accounts hidden whatever anybody says. Until it is changed only the publisher's own word blurs. `labelAction` of this package says what it means for an account or file.

### setLabelFilter

```ts
setLabelFilter(f: LabelFilter): void
```

Changes it. What cannot be read in it is as it was at the beginning.

### refuseFile

```ts
refuseFile(cid: string, on = true): Promise<void>
```

Keeps a file of somebody else off this device: what is here of it is served to nobody from now on and gone within a day, and it is not taken in again. Other people's copies stay, and nobody is told why. With `on` false it may be placed here again. The same content published anew has another address.

### refusedFiles

```ts
refusedFiles(): string[]
```

The addresses of the files this device refuses.

## Its types

```ts
interface OwnAccount { pub: string; username: string; createdAt: number; /** A device of another account of the same person. */ isDevice: boolean }

interface ServerRequest { name: string; code: string }

interface WalletOptions {
  /** Where the sealed accounts are kept; the browser's localStorage unless given. */
  store?: KV;
  /** Lines for whoever looks into a problem. Never a key, PIN or face. */
  log?: Log;
}

interface NewAccount {
  pub: string;
  username: string;
  /** Its two private keys as one text: a second way back in, for its owner alone. */
  backupKey: string;
  faceMapHash: string;
}

type PinState = { is: 'none' | 'open' | 'needed' } | { is: 'locked'; retryAfterMs: number };

type FaceFailure =
  // Out of frame or underexposed past the allowance, tracked across the whole run.
  | { kind: 'presence' }
  | { kind: 'setup'; reason: 'flat' | 'multi-face' | 'timeout' | 'no-face' }
  | { kind: 'challenge'; action: string }
  | { kind: 'capture' }
  | { kind: 'quality' }
  // Judged sessions only (D14): what the relay decided.
  | { kind: 'multi' }
  | { kind: 'static' }
  | { kind: 'identity' }
  | { kind: 'spot'; reason?: string }
  | { kind: 'judge'; error: string }
  // After a judged pass: the step on this device (ui/post-judge.ts).
  | { kind: 'template'; reason: 'timeout' | 'error'; detail?: string };

interface CameraRun {
  /** `p`, or USER_REJECTED the moment the person closes the camera. */
  unlessClosed<T>(p: Promise<T>): Promise<T>;
  /** Judged by the relays, for a new account under `username`. */
  judged(t: JudgeTickets, username: string): Promise<JudgedCapture>;
  /** Judged by the relays, which then release their shares. */
  recovery(t: JudgeTickets): Promise<JudgedRecovery>;
  /** Judged by the relays, which then add this face to the one they hold for the account. */
  rebind(t: JudgeTickets): Promise<JudgedRebind>;
  /** Checked on this device only: enough where it already holds the account's share. */
  local(): Promise<{ faceMap: FaceMap } | Refused>;
  close(): void;
}

type Step = 'connecting' | 'pin' | 'saving' | 'calculating' | 'creating' | 'checking' | 'recovering' | 'preparing';

type PinAnswer = 'ok' | 'wrong' | { lockedMs: number };

interface Person {
  /** Opens the camera, ready to run. */
  camera(): Promise<CameraRun>;
  /** A new four-digit PIN, entered twice; null if the person gives up. */
  newPin(): Promise<string | null>;
  /** Asks until `check` says 'ok'; anything else is shown, and asked again. Null if the person gives up. */
  pin(check: (pin: string) => Promise<PinAnswer>): Promise<string | null>;
  progress(step: Step): void;
}
```
