# What the UI can do, and what the API needs to match it

**Decided 2026-12-29, being built** (DECISIONS.md, that day): C1, C2, C4, C5 and C15 are done and most of C14; the rest follows in the order below. The API as it is now: [API.md](API.md). It lists what has to change so that people can build their own interface or a dApp on
this network without the app in this repository, and without putting accounts at risk. For developers who want to build,
and for the project owner. Read from the code on 2026-12-29; no program was run for it except one check of the signing
library. Where something was not checked, it says so.

## 1. Summary

The UI has **77 actions**. Through `NeuronChainAPI` today:

| | Actions |
|---|---|
| Work | **37** |
| Exist, but incomplete | **3** |
| Code exists, no API method | **12** |
| Only a relay route | **2** |
| Nothing, or only in the UI | **23** |

By safety: 20 are safe as they are, 24 need a confirmation or a limit, 16 must stay in a trusted signer, and 17 do not belong in an API
(form fields, clipboard, removed stubs, the network reset). "Work" means from inside a clone of this repository, with the account's raw keys in the app's hands.

What has to change, in five lines:

1. **Repair what is there.** Done 2026-12-29: exact amounts, whole file operations, complete reads and events, fixed error codes, and keys given once instead of at every call (C1, C2, C4, C5).
2. **Take the app's logic out of the screens** and give it one complete, versioned API that the UI itself uses (C3 to C6).
3. **Keep the keys away from apps.** A *signer* holds the keys, shows what is asked and signs. Apps send requests, never keys (C7, C8, C11).
4. **Let an app have its own small account**: a sub-account with its own key, its own money and an off switch. The chain already has this (C9).
5. **Keep the face check, the PIN and recovery inside the signer**, and let apps only ask for them (C10).

None of these needs a chain-rule change or a network reset. Two optional extras would need one (§2, *Later*).

### How an app can reach the network today

| Way in | State |
|---|---|
| [`NeuronChainAPI`](../src/api/neuronchain-api.ts) | A class in the source. The Storage and Transfer tabs use it; the other tabs still call `node.*` directly |
| As a package | No. [`package.json`](../package.json) has no `exports` and no types, and `main` is the UI (`src/main.ts`). Vite builds the app only |
| On `window` | No. The globals are a few helpers for the page's own buttons |
| From a page on another origin | No. There is no `postMessage` bridge |
| By importing the source | Yes, inside a clone of this repository. It needs the build constants of [`vite.config.ts`](../vite.config.ts) and the patched `@sinclair/smoke` |
| In plain Node | The same node runs there ([`headless-node.ts`](../src/storage-node/headless-node.ts), `startServerNode`), for the storage server. `NeuronChainAPI` is not offered |
| Relay HTTP ([`relay/http.ts`](../relay/http.ts)) | Yes, for reads, from any origin. Listed in [SUPERNODE.md](SUPERNODE.md). Answers must be verified by the reader. No route takes a block: blocks travel by gossip only |

## 2. The changes

In build order. Sizes: **small** = one or two modules; **medium** = several modules or a new one with adversarial tests;
**large** = touches most of the app or creates a new trust boundary. All signatures are proposals.

| Change | Size | Needs | Chain rule or reset |
|---|---|---|---|
| **C1** Repair the API that exists | small | - | no |
| **C2** One operation to publish, replace and remove a file | medium | C1 | no |
| **C3** Take the app's logic out of the screens | large | C1, C2 | no |
| **C4** Complete the reads and the events | medium | C1 | no |
| **C5** Errors with fixed codes, and a version promise | small | C1 | no |
| **C6** A package that loads in a browser and in Node | medium | C3 to C5 | no |
| **C7** The signer: keys in one place, apps in another | large | C3, C5, C6 | no |
| **C8** Permissions and limits for each app | medium | C7 | no |
| **C9** An app with its own sub-account | medium | C3, C5 | no |
| **C10** Sign-up, recovery, PIN and face change as signer windows | medium | C3, C7 | no |
| **C11** The rest of the account's actions | medium | C3, C7, C8 | no |
| **C12** Playing large files | small | C6 | no |
| **C13** A local network and test accounts for developers | medium | C6, C7, C9 | no |
| **C14** Docs that cannot drift from the code | medium | C4, C5 | no |
| **C15** Remove what does nothing | small | - | no |

### C1. Repair the API that exists (small)

**Missing now**
- `send` always failed with the app's own key pair: it was handed on without being converted. **Repaired 2026-12-29**, with a test.
- `mintNft`, `transferNft` and `burnNft` wanted a different key shape (`SignerKeys`: hex `pub`, `priv`), and the API gave no way to make one.
- `parseUNIT('1,5')` gave 1 UNIT. The strict parser was only in the UI. `createSend` took a JavaScript number and rounded it.

**Change**
- In [`neuronchain-api.ts`](../src/api/neuronchain-api.ts): take `KeyPair` everywhere and convert inside with `engineKeysFromAppPrivate` ([`key-bridge.ts`](../src/ledger/key-bridge.ts)).
- Move `parseUnitAmount` to `src/core/`, export it, and make `parseUNIT` refuse what it cannot read.
- Amounts: accept `bigint` milli-UNIT; refuse fractions and unsafe numbers instead of rounding.

**Built 2026-12-29** ([`amount.ts`](../src/core/amount.ts), tests in [`neuronchain-api.test.ts`](../src/api/neuronchain-api.test.ts)). Found by the test: with another account's key a block entered
this device's copy of the chain, and every other node refused it and all after it (ARCHITECTURE §13 S78). Now no such block is made.

**Opens** A36, A41 to A43. **Safe because** a wrong amount or key is refused, never guessed. **Test:** two nodes in memory, one
send, mint, transfer and burn through the public class only; malformed amounts. **Depends on** nothing.

### C2. One operation to publish, replace and remove a file (medium)

**Missing now.** The UI makes three calls: store, `distributeContent`, then `node.storage.announceFile`. The third puts the
file in the owner's signed record and schedules the `storage-commit`. The API had only the first two, so a file
published through it was on no line and its holders treated it as a spare ([ARCHITECTURE.md](ARCHITECTURE.md) §9). **Repaired 2026-12-29:** `distributeContent` and
`replaceContent` of the API enter the file in the record. What is still missing is one call for the whole, the cost beforehand, and the list of one's files.

**Change**
```ts
publishFile(data: Uint8Array, o: { owner: string; mimeType: string; name?: string; visibility: 'private' | 'public' }): Promise<PublishedFile>
replaceFile(cid: string, data: Uint8Array, o: PublishOptions): Promise<PublishedFile>
removeFile(cid: string): Promise<void>
estimatePublish(sizeBytes: number, owner: string): { canPlace: boolean; burnedNow: bigint; feePer30Days: bigint }
waitUntilSafe(cid: string, timeoutMs?: number): Promise<{ safe: boolean; copies: number }>
listMyFiles(owner: string): PublishedFile[]
```
- Reuse `storeContent*`, `distributeContent`, `announceFile`, `replaceContent`, `awaitHandoff`, `holderCounts`, `getFileIndex`, `checkPublishFeasibility`. The file's inner CIDs stay inside; the caller sees one CID.
- Move the UI's three-call sequences ([`storage-publish.ts`](../src/ui/storage-publish.ts), [`storage-library.ts`](../src/ui/storage-library.ts)) onto it.
- `private` must be said or be the default. Never publish openly because an option was forgotten.

**Opens** A62, A63, A68, A70 to A72. **Safe because** the cost is known before anything is signed. **Test:** after `publishFile`
the file is in the signed record, a commit is scheduled and the owner's lines name it; after `replaceFile` only the new one is.
**Depends on** C1.

**Built 2026-12-29** ([`files.ts`](../src/app/files.ts)); the UI uses it. Private unless `visibility` says 'public'. The store, distribute and replace calls it replaces are gone from the API.

### C3. Take the app's logic out of the screens (large)

**Missing now.** Much of what makes an account work lives in `src/ui/` and touches the page. An app that calls `api.start()` misses:
- the rest of the start, in [`node-control.ts`](../src/ui/node-control.ts): leases, withdrawn files, unannounced files, the recovery-share repair, the lock against a second tab;
- the wallet: [`wallet.ts`](../src/ui/wallet.ts), [`device-seal.ts`](../src/ui/device-seal.ts), [`backup-key.ts`](../src/ui/backup-key.ts);
- sign-up and recovery: [`account-create.ts`](../src/ui/account-create.ts), [`recovery.ts`](../src/ui/recovery.ts), [`key-recovery.ts`](../src/ui/key-recovery.ts), [`update-pin.ts`](../src/ui/update-pin.ts), [`update-face.ts`](../src/ui/update-face.ts);
- devices and recall: [`devices.ts`](../src/ui/devices.ts), [`transfer.ts`](../src/ui/transfer.ts).

**Change**
- New `src/app/`, with no DOM: `session.ts` (start, stop, repair, network switch), `wallet.ts`, `signup.ts`, `recovery.ts`, `devices.ts`, `payments.ts`, `files.ts`. What needs a person is a callback: `askPin()`, `showCamera(stream)`, `confirm(summary)`.
- `NeuronChainAPI` becomes a thin class over these. **The UI becomes its first user**, one tab at a time, so a broken method breaks the app and is seen.
- Add a test that `src/ui/` imports only `src/api/` and view helpers.

**Opens** A1, A8, A16, A20, A21, A25; the base of C7 to C11. **Safe because** the rules move unchanged, with their tests. **Test:** the
existing browser suite, unchanged; the new modules in plain Node. **Depends on** C1, C2. Do it tab by tab.

### C4. Complete the reads and the events (medium)

**Missing now.** The internal calls exist but the API has no method for them.

| New method | Existing code |
|---|---|
| `getAccountView(pub): { known, balance, pending, username? }` | `knowsAccountBalance`, `getBalance`, `getPendingCredit`. Today an unknown account reads as 0 |
| `listWaitingSends(pub)`, `listIncoming(pub)` | `ownUnclaimedSends`, `getUnclaimedForAccount`, `getUnclaimedNftsForAccount` |
| `lookupBlock(hash)`, `getBlockStatus(hash)` | `node.fetchNetworkBlock`, `ledger.getBlockStatus` |
| `lookupFiles({ cid?, owner?, limit? })` | `node.lookupFiles` |
| `getStorageAccount(pub)`, `getStoragePay(pub)` | `storage.storageAccount`, `storage.payFigures` (needs the account's signature) |
| `listDevices(pub)`, `listRelays()` | `ledger.subAccountsOf`, `node.getKnownRelays` |

Events not passed on today, to add under stable names: `generation:reset` (**all local data was just wiped**; the UI reloads on it),
`generation:refused`, `account:equivocated` (**this account is frozen**), `relays:updated`, `storage:providers-updated`,
`file:index-updated`, `storage:staging`, `storage:handoff-complete`, `storage:publisher-released`.

- Type every payload in one `ApiEvents` map; return an unsubscribe function from `on`.
- Lists take `limit` and a cursor. Nothing may read the whole network ([ARCHITECTURE.md](ARCHITECTURE.md) §1.1).
- `checkAvailability` asks the relays first when a file is not here. Add `{ localOnly: true }` for a true local probe.

**Opens** A5, A13, A14, A23, A29, A35, A38, A40, A46, A50, A57, A59, A67. **Safe because** these change nothing; which *account* an app may read is a permission (C8). **Test:**
one per method; an "unknown" is never shown as 0; every event the node raises is either passed on or listed as internal. **Depends on** C1.

**Built 2026-12-29** ([`neuronchain-api.ts`](../src/api/neuronchain-api.ts), [`events.ts`](../src/api/events.ts)), as `getAccount` instead of a second `getAccountView`. Payments, NFTs and recall are in [`payments.ts`](../src/app/payments.ts); the Transfer tab uses them.
**Found on the way:** a device whose copy of its own chain was behind signed on the old head, which freezes the account for good. Now it takes in the newer blocks first; a relay that only claims there are some delays a payment by seconds and cannot stop it.

### C5. Errors with fixed codes, and a version promise (small)

**Missing now.** Failures come as `{ block?, error? }`, `{ ok?, error? }`, `{ success, error? }` or an exception, with free text.

**Change**
```ts
class NeuronError extends Error { code: ErrorCode; retryAfterMs?: number }
type ErrorCode = 'NOT_STARTED' | 'NOT_FOUND' | 'UNKNOWN_ACCOUNT' | 'INVALID_INPUT' | 'INSUFFICIENT_BALANCE' | 'NOT_ENOUGH_RELAYS'
  | 'NO_PROVIDERS' | 'USER_REJECTED' | 'NOT_PERMITTED' | 'LIMIT_REACHED' | 'BUSY' | 'ACCOUNT_FROZEN' | 'NETWORK_RESET' | 'INTERNAL'
```
- One rule: a method returns its result or throws `NeuronError`. The text may change; the code may not.
- `NeuronChainAPI.VERSION`. Stable: names, argument types, error codes, event names of the public API. Not stable: anything reached through `node`, block encoding, topics, relay routes marked internal.
- A method is announced as going away one release before it goes. A chain reset is announced apart from the API version.

**Opens** nothing alone; every other change needs it. **Safe because** an app can tell "refused" from "try again", and so does not send twice.
**Test:** each code is produced by one test; a snapshot of the exported types fails when the surface changes. **Depends on** C1.

**Built 2026-12-29** ([`errors.ts`](../src/app/errors.ts)). The snapshot is [API.md](API.md): a test fails when it is not what the code says.

### C6. A package that loads in a browser and in Node (medium)

**Missing now.** See the table in §1. Build constants (`__BOOTSTRAP_ADDRS__`, `__REQUIRED_ATTESTERS__`, …) are replaced at build time, so a normal import cannot work.

**Change**
- A second Vite build, `vite.lib.config.ts`, with entries `neuron/api` (browser), `neuron/node` (Node, reusing `installServerConstants`, `useNodeRecords`, `useContentStore`, `useServerTransport`) and `neuron/connect` (the small client of C7). Type files included, `exports` filled in, the patched smoke inside the bundle.
- Relays become an option: `new NeuronChainAPI({ network, relays? })`. **The trusted attester set, the quorum and the recall time do not.** Another value makes a client that disagrees with the network.
- The file is plain JavaScript with a published hash. Anybody can host it. A public registry is a convenience, never the only source.
- In Node, open the API over loopback for programs in other languages: a random token in a file only the user can read, an `Origin` and `Host` check, never on a public address.

**Opens** every "yes" action to apps outside this repository. **Safe because** consensus values stay baked, and no dev switch is in the build.
**Test:** build it, import it from an empty project in both places, read a balance on a local network; search the build for the dev switches as for `dist/`. **Depends on** C3 to C5.

### C7. The signer: keys in one place, apps in another (large)

**Missing now.** An app hands the raw keys to `registerKey`. An app that has them can do everything, for ever, and read all private files.
There is no confirmation outside the UI, and the UI's PIN prompt (`requirePin`, [`pin.ts`](../src/ui/pin.ts)) only guards a button: the keys are in memory once the wallet is open.

**Change**
- A page, `connect.html`, on its own origin, built from `src/app/`. It holds the wallet, runs the node that writes, and shows every confirmation.
- An app opens it as a **window**, not a frame. Browsers give a framed page separate storage, so it would not find the wallet, and a frame can be covered by the app. The page forbids framing.
- Messages over `postMessage`; the signer takes the app's identity from `event.origin`, never from the message:

```ts
// app → signer
{ v: 1, id: string, method: 'connect', params: { network, scopes: Scope[], appName: string } }
{ v: 1, id: string, method: 'request', params: Intent }
// signer → app
{ v: 1, id: string, result?: unknown, error?: { code: ErrorCode, message: string, retryAfterMs?: number } }
{ v: 1, event: string, data: unknown }

type Intent =
  | { type: 'send'; from: string; to: string; amountMilli: string }
  | { type: 'nft.mint' | 'nft.transfer' | 'nft.burn'; … } | { type: 'file.publish' | 'file.replace' | 'file.remove'; … }
  | { type: 'payment.recall'; … } | { type: 'storage.serve' | 'storage.stop'; … } | { type: 'device.add' | 'device.revoke'; … }
  | { type: 'login'; nonce: string; expiresAt: number }
```
- An app asks for an **intent**; the signer builds the block. There is no `sign(bytes)`: the engine's `sign` takes any text, so a raw one would sign a block, a delegation or a reset.
- `login` signs `neuron-app-login-v1`, network, app origin, nonce and expiry, length-prefixed as in [`judge-protocol.ts`](../src/core/judge-protocol.ts). It can never be read as anything else.
- **One writer per chain.** Two blocks at one index freeze the account for good. The signer queues writes per account (as `OwnWriteGate` in [`own-writes.ts`](../src/network/node/own-writes.ts)) and checks the head at the relays before its first write (as `headCheck`, used by the server). The tab lock ([`tab-lock.ts`](../src/core/tab-lock.ts)) stops a second tab of one origin only.
- A repeated request `id` returns the first result. A timeout never leads to a second payment.
- Nobody is required: every relay already serves the app, and anyone may host the page or keep a local copy. An app lets the user choose the signer's address. But one account must be open at one signer address at a time: the same key at two addresses is two writers, and the head check cannot stop two that write at the same moment. The signer says so when an account is added.

**Opens** A9, A45, A64, A66, and the way in for every action marked *Limit* or *Signer*. **Safe because** the app never holds a key and cannot choose the bytes. Limits: whoever serves the signer page
can change it, and a false signer page can ask for a PIN. The user must know their signer's address; a local copy or an extension removes the first risk.
**Test:** a hostile app page: false origin, framing, replayed `id`, two requests at once, a changed amount between display and signature, a flood of requests, a closed window. **Depends on** C3, C5, C6.

### C8. Permissions and limits for each app (medium)

**Missing now.** Nothing.

**Change**
- In the signer, one record per app origin: `{ origin, account, scopes, limits, grantedAt, lastUsed }`, with a page to see, change and remove them.
- Scopes: `account.read`, `payments.send`, `nft.write`, `files.publish`, `files.manage`, `storage.provide`, `devices.manage`.
- Limits, counted in the signer: UNIT for one payment and for a day; bytes and fee for publishing; requests a minute. Storage fees count as spending.
- **Always confirmed, whatever was granted:** burn or transfer an NFT, remove or replace a file the app did not publish, add or revoke a device, stop providing storage, recall, announce a relay, anything above a limit.
- An app sees only the account it was given and only its own files, unless the user allows more. Decrypted private files are handed over one by one, never the key.
- The confirmation shows app origin, action, amount with fee, and the recipient's name *and* key. The app's own text is shown as a quote.

**Opens** safe use without a question each time. **Safe because** the limit sits where the key is. **Test:** limits across restarts and midnight, many small sends, a revoked app, reading another app's file. **Depends on** C7.

### C9. An app with its own sub-account (medium)

**Missing now.** The parts exist and only the screens use them: `newJoinRequest`, `answerJoinRequest`, `acceptJoinAnswer` ([`join-request.ts`](../src/engine/core/join-request.ts)), `openFromJoinAnswer`, `subAccountsOf`, `node.revokeSub`.

**Change**
```ts
createAppAccount(label: string): Promise<{ pub: string; request: string }>   // in the app: new key, stays there
approveAppAccount(request: string, fundMilli: bigint): Promise<string>        // in the signer: shows app, name and code
activateAppAccount(answer: string): Promise<void>                             // in the app: writes its own first block
```
- The app then runs its own node with its own key and chain. No second writer, and no question for each action.
- **The limit is the money moved in.** Off switch: revoke the sub-account; the rest of its money returns to the main account.
- Best for games, bots, servers and small devices. It does not need C7 to work: the request and the answer can be copied by hand, as for a server today.

What it cannot do: no vote, no UBI, no private files of the main account. Limits of today: 16 sub-accounts for each person, *revoked ones
included* (`MAX_SUBS_PER_PARENT`), and each writes its own chain. What a stolen app key spends before the revocation stays spent.
**Opens** A26 to A30 for apps. **Safe because** the main key never leaves the signer. **Test:** the existing attacks in `sub-accounts.test.ts`, run through these methods; money above what was moved in cannot be spent. **Depends on** C3, C5 (C6 for apps outside the repository).

### C10. Sign-up, recovery, PIN and face change as signer windows (medium)

**Missing now.** No API at all.

**Change**
- `requestAccount(): Promise<{ pub, username }>` opens the signer; the person signs up, recovers, or picks an account there. The app gets the public key and the name only.
- `openSecurity('pin' | 'face' | 'backup')` opens the matching page and returns only done or cancelled.
- The API never returns camera frames, face data, the PIN, a recovery share, the sealed key blob's content or the backup key.
- The relays keep judging the live session and a second relay keeps checking it. No app may bring its own result.

**Opens** A15 to A22, A31 to A33. **Safe because** the camera and the PIN are only ever on the signer's page. **Test:** the existing sign-up and recovery browser tests through the window; an app page that searches every message for secrets. **Depends on** C3, C7.

### C11. The rest of the account's actions (medium)

**Missing now.** `node.revokeSub`, `node.announceRelay` and `store.clearCached` have no API method. (`recallPayment`, `claimNft`, `serveStorage` and `stopServing` came with C4.)
**Change.** `revokeDevice(pub)`, `announceRelay(address)`, `clearCache()`; these and the four above each an intent of C7 with the scope of C8. `forgetRelay(address)` for the app's own list.
**Also close a gap in today's UI:** the PIN is asked for payments, recall and devices, but not to transfer or burn an NFT, remove a file or stop providing. The signer asks for all of them.
**Opens** A4, A6, A39, A44, A54 to A56, A58. **Safe because** each is confirmed. **Test:** each once allowed, once refused, once over the limit. **Depends on** C3, C7, C8.

### C12. Playing large files (small)

**Missing now.** `/__nc_stream__/{cid}` works only after `initStreamSW` and `registerStreamURL` ([`stream-sw.ts`](../src/network/stream-sw.ts)); the API has neither. A service worker must also come from the app's own origin.
**Change.** `openStreamUrl(cid): Promise<{ url, close() }>`; ship `sw.js` with the package; without it, fall back to `retrieveStream`.
**Opens** A65. **Safe because** a URL is good only in the page that opened it. **Test:** seek in a large public and a large private file. **Depends on** C6; private files of the main account also need C7.

### C13. A local network and test accounts for developers (medium)

**Missing now.** `LOCAL_ONLY=1` and `TEST_FACE=1` start a network without a camera, but only from this repository's dev server.
**Change.** `npm run devnet`: one local relay, its own data directory, some funded test accounts, short clocks. Two example apps: one with its own sub-account, one through the signer.
**Safe because** its key is outside the trusted set, so the real network refuses its accounts; it listens on loopback only and is not in the package. **Test:** the examples run in the browser suite; the search of the build finds none of it. **Depends on** C6; the examples on C7 and C9.

### C14. Docs that cannot drift from the code (medium)

**Missing now.** The Docs tab is written by hand in [`index.html`](../index.html) and is wrong in the places listed in §5. No test reads it.
**Change**
- §5 is corrected by hand; what is missing there comes with the generated reference.
- Generate the API reference from the types and comments of `src/api/`, into the Docs tab and `docs/API.md`.
- Test: every public method, event and error code is documented; every example passes the type check; numbers such as the pay period come from their constants; every route in `relay/http.ts` is in SUPERNODE.md.

**Opens** A74. **Depends on** C4, C5.

**Built 2026-12-29:** `npm run api-docs` writes [API.md](API.md) and the Docs tab from the comments and the type-checked examples ([`examples.ts`](../src/api/examples.ts)); a test fails when they differ. Open: the relay routes against SUPERNODE.md, and numbers in the hand-written sections.

### C15. Remove what does nothing (small)

`deployContract`, `callContract`, `getContractState`, `listContracts` and `contract:*` were stubs that always failed or were empty. The Contracts tab was hidden, the token payment path could not be reached with a real token, `#btnCancelCreate` was never shown.
**Removed 2026-12-29** from the API, the UI and the ledger. **Covers** A37, A51 to A53. **Test:** type check and the smoke test. **Depends on** nothing; before C5 makes a promise about them.

### Later, only if wanted

| Extra | Why not now |
|---|---|
| Limits, expiry or an "app" mark on a sub-account, written on the chain | **Chain-rule change and network reset.** Moving in less money does the same for most apps |
| A free daily payment allowance enforced by the chain for a second key | **Chain-rule change and network reset.** Same reason |
| `POST /block` on relays, for very small devices without libp2p | Relay only, no reset. Needs the checks of the gossip path and a rate limit. The block still has to be signed by the device |
| Plain web links to public files through gateways anyone can run | Already specified and unbuilt ([ARCHITECTURE.md](ARCHITECTURE.md) §3.3) |

### The end state

Once C1 to C15 are done, every action of the UI that belongs to a person's account can be started from somebody else's interface, and no
such interface ever holds the person's key, PIN or face.

**The smallest first step that is useful by itself is C1**: with payments repaired, what is left of it is one key shape for all methods and amounts that are refused, never guessed.

## 3. Safety

### Where the keys are today

- The signing key and the content key are in the page's memory while it is open. On disk they are sealed with a device key kept beside them in the same `localStorage`. That stops a glance, not code on the same origin. **So no third-party app may ever be served from the wallet's origin.**
- The PIN prompt is a check in the UI, remembered for five minutes. It does not unlock the key.
- The backup key is both private keys in text form, shown once.

### What a hostile app could do

| If it has | It could | Answer |
|---|---|---|
| The raw keys (today's API) | Take everything, decrypt all private files, add its own device, freeze the account by writing two blocks at one index | C7: apps get no keys |
| An unlimited "sign this" call | Have a block, a delegation or a relay request signed as "a login" | C7: intents only, separate text for login |
| `send`, `transferNft`, `burnNft` | Take or destroy property, in many small steps | C8: limits; NFTs always confirmed |
| `publishFile` | Burn UNIT: added bytes cost three days of fee at once, then the monthly fee. Publish unlawful files in the user's name | C2 estimate, C8 limit |
| `removeFile`, `replaceFile` | Destroy the only copies of a file | C8: always confirmed for files that are not the app's |
| `serveStorage`, `stopServing` | Fill the disk, or end the person's income | C8: confirmed |
| Read access | Learn balances, contacts and files, and link them to a network address | C8: one account, own files only |
| The camera during sign-up | Use up the person's place for *its own* key, or keep the pictures | C10 |
| The camera and the PIN during recovery | Take over the account. The key blob is public, and the relays give their shares to the key named in the session | C10 |
| `clearAll` | Wipe the device; with an operator's key, reset the test network | Stays out |

### The four kinds of action

- **Safe:** may be exposed as it is.
- **Limit:** safe with a confirmation or a limit in the signer.
- **Signer:** must stay in the trusted signer; an app may only ask for it.
- **Out:** not part of an API, with the reason in the table.

### What cannot be prevented

A relay sees a live person, not which program shows the camera. Nothing checks the page's origin on the judge's routes, and a check would
not stop a program outside a browser. So somebody *can* build a wallet with its own face check, honest or not. That is the price of an
open network. What helps: a well-known signer that is easy to use, a clear sentence at sign-up ("only do this in a wallet you trust"),
and the relays' limits. The face check's result must always come from the relays, never from the app.

### Never exposed

Private keys, the backup key, the PIN, face data, camera frames, recovery shares, raw signing, the reset, and the values all clients must share (attester set, quorum, recall time).

## 4. Every action in the UI

**API today:** `yes` = a method of `NeuronChainAPI` does it. `part` = a method exists but is broken or does less than the UI.
`internal` = code exists behind the UI, no API method. `relay` = only a relay route. `no` = only in the UI.
**Kind** is from §3. **Key** is what signs: *account* = the account's signing key; *none* = nothing is signed.
Methods are from `NeuronChainAPI` unless a prefix says otherwise. No drag and drop, no passkeys and no warning on closing the page were found in the code.

### Node and app shell

| # | Action | What happens | Key | API today | Kind | Change |
|---|---|---|---|---|---|---|
| A1 | Node starts when the page opens | `start()`. The UI also runs repairs the API skips; asks relays, joins gossip | none | part | Safe | C3 |
| A2 | Stop the node | `stop()`. The UI starts it again within a minute | none | yes | Safe | - |
| A3 | See status, peers, uptime | `getStats()`, `network` | none | yes | Safe | - |
| A4 | Announce a relay | `node.announceRelay(addr, keys)`; gossip | account | internal | Limit | C11 |
| A5 | See known relays | `listRelays` | none | yes | Safe | - |
| A6 | Remove a relay from the list | `net.markRelayFailed` three times; local | none | internal | Safe | C11 |
| A7 | Change tab (also asks for a resync) | `node.requestResync` | none | internal | Out: moving around is each UI's own; the resync belongs to C3 | C3 |
| A8 | Return to the page | Republishes own data: `node.broadcastLocalState()` | none | internal | Safe | C3 |
| A9 | Only one open tab | `acquireTabLock`, per origin | none | no | Signer | C7 |
| A10 | Close or reload the page; keep the screen awake | Releases the lock; `POST /log-reload`. No warning about files not yet copied | none | no | Out: the app's own page; it can ask `waitUntilSafe` first | C2 |

### Chain and network

| # | Action | What happens | Key | API today | Kind | Change |
|---|---|---|---|---|---|---|
| A11 | Switch testnet / mainnet | Save, stop, reload. In the API: the constructor's argument | none | yes | Safe | - |
| A12 | Reset the test network, or wipe this device | `net.clearAll`; gossip; an operator's key resets everybody | account | internal | Out: an operator's tool; far too destructive for an app | - |
| A13 | Chain statistics and size | `getLedgerStats` (with `sizeBytes`) | none | yes | Safe | - |
| A14 | Recent blocks with their status | `getRecentBlocks`, `getBlockStatus` | none | yes | Safe | - |

### Accounts, face check and recovery

| # | Action | What happens | Key | API today | Kind | Change |
|---|---|---|---|---|---|---|
| A15 | Choose a username | `resolveAccount(name)` shows whether it is taken; the relay decides | none | part | Safe | C10 |
| A16 | Create an account | `signup-attempt.ts`: `/judge/ticket`, `/judge/session`, `/judge/spot`, `/recovery-share`, `/keyblob`; `open` block | account (new) | internal | Signer | C10 |
| A17 | Follow the camera steps, or close them | `face-verify.ts`; frames go to the judging relay only | none | no | Signer | C10 |
| A18 | Try again after a failed sign-up | Same new key is used again | account (new) | no | Signer | C10 |
| A19 | Copy the backup key (shown once) | `backup-key.ts`; nothing leaves the device | none | no | Signer | C10 |
| A20 | Recover with face and PIN | `recovery.ts`: `/keyblob`, judged session, released shares | a one-time key | relay | Signer | C10 |
| A21 | Recover with the backup key or older JSON | `key-recovery.ts`; the API can only `registerKey` | none | part | Signer | C10 |
| A22 | Add a PIN to an old account | `recovery.ts`; new sealed blob | account | no | Signer | C10 |
| A23 | List own accounts, balance and waiting credit | `getAccount`: balance and waiting credit, or unknown | none | yes | Limit | C8 |
| A24 | Copy a username or key | Clipboard | none | no | Out: each UI's own | - |
| A25 | Remove an account from this device | `account-tab.ts`; the API cannot forget a key | none | no | Signer | C3 |
| A26 | Add this device as a sub-account | `ledger.createSubAccount`; `sub-open` block; PIN | account and device | internal | Signer | C9 |
| A27 | Paste and check a server's request | `parseJoinRequest`, `joinFingerprint` | none | internal | Signer | C9 |
| A28 | Approve a server | `ledger.answerJoinRequest`; PIN | account | internal | Signer | C9 |
| A29 | List devices | `listDevices` | none | yes | Limit | C8 |
| A30 | Revoke a device | `node.revokeSub`; `/sub-cut`, `sub-revoke` block; PIN | account | internal | Signer | C9, C11 |
| A31 | Change the PIN | `update-pin.ts`; `/keyblob`, `/recovery-share` | account | no | Signer | C10 |
| A32 | Re-enroll the face | `update-face.ts`; judged session `rebind` | account | relay | Signer | C10 |
| A33 | Enter the PIN; wait after wrong ones | `pin.ts` | none | no | Signer | C10 |

### Transfer and NFTs

| # | Action | What happens | Key | API today | Kind | Change |
|---|---|---|---|---|---|---|
| A34 | Choose the paying account and asset | Selection only | none | no | Out: each UI's own; the signer shows the account again | - |
| A35 | Warning: this recipient was never seen | `resolveAccount`, `getAccount` (`known`), `getChain` | none | yes | Safe | - |
| A36 | Send UNIT | `send`; `/checkpoint` when due; `send` block by gossip; PIN | account | yes | Limit | C8 |
| A37 | Send another token | Removed; no token exists | none | no | Out: does nothing | - |
| A38 | List payments nobody has taken yet | `listWaitingSends` | none | yes | Limit | C8 |
| A39 | Take a payment back after 360 days | `recallPayment`; `/recall`; PIN | account | yes | Limit | C8 |
| A40 | List NFTs: owned, unproven, incoming | `listNfts`, `listPendingNfts`, `listIncoming` | none | yes | Limit | C8 |
| A41 | Mint an NFT | `mintNft`; `nft-mint` block; no PIN | account | yes | Limit | C8 |
| A42 | Transfer an NFT | `transferNft`; `nft-send` block; PIN | account | yes | Limit | C8 |
| A43 | Burn an NFT | `burnNft`; `nft-burn` block; PIN | account | yes | Limit | C8 |
| A44 | Claim an NFT by hand | `claimNft` | account | yes | Safe | - |
| A45 | Receive payments and NFTs by itself | `registerKey`, then `auto:received`, `nft:received` | account | yes | Safe | C7 for the key |

### Explorer

| # | Action | What happens | Key | API today | Kind | Change |
|---|---|---|---|---|---|---|
| A46 | Look up a block by hash | `lookupBlock`: held chains, then `/block` | none | yes | Safe | - |
| A47 | Look up an account and its chain | `resolveAccount`, `getAccount`, `getChain` | none | yes | Safe | - |
| A48 | Open an account from a block | The same calls | none | yes | Safe | - |
| A49 | Load more blocks | `getRecentBlocks(limit)` | none | yes | Safe | - |
| A50 | See whether a block is final | `getBlockStatus`; events `block:confirmed`, `block:final` | none | yes | Safe | - |

### Contracts (removed)

| # | Action | What happens | Key | API today | Kind | Change |
|---|---|---|---|---|---|---|
| A51 | Deploy a contract | Removed | none | no | Out: no contract machine, by design | - |
| A52 | Call a contract | Removed | none | no | Out: the same | - |
| A53 | Load a template | Removed | none | no | Out: the same | - |

### Storage and content

| # | Action | What happens | Key | API today | Kind | Change |
|---|---|---|---|---|---|---|
| A54 | Offer storage | `serveStorage`; `storage-register` block, `/presence` | account | yes | Limit | C8 |
| A55 | Change the offered space | `serveStorage` again | account | yes | Limit | C8 |
| A56 | Stop offering | `stopServing`; `storage-deregister` block; PIN | account | yes | Limit | C8 |
| A57 | See what the storage earned | `getStoragePay`; `/my-pay` | account | yes | Limit | C8 |
| A58 | Clear the cache | `store.clearCached()`; local | none | internal | Limit | C11 |
| A59 | See providers and network figures | `listStorageProviders`, `lookupFiles` | none | yes | Safe | - |
| A60 | Choose file, type, visibility, name; preview | Form only | none | no | Out: each UI's own | - |
| A61 | Check JSON text | Form only | none | no | Out: each UI's own | - |
| A62 | Publish a file | `publishFile`; `storage-commit` block; WebRTC to holders | account | yes | Limit | C8 |
| A63 | Warning: too few places for this file | `estimatePublish` | none | yes | Safe | - |
| A64 | Fetch a file by CID | `readFile`; `/files`, WebRTC | none; own private files need the content key | yes | Limit | C7 for private files |
| A65 | Play a large file | Service worker, `registerStreamURL` | the same | internal | Limit | C12 |
| A66 | Download a large file | `openFile` | the same | yes | Limit | C7 for private files |
| A67 | See own storage, fee, days covered | `getStorageAccount` | none | yes | Limit | C8 |
| A68 | List own files and their copies | `listMyFiles` | none | yes | Limit | C8 |
| A69 | Use a CID from the list | Fills a field | none | no | Out: each UI's own | - |
| A70 | Distribute again | `redistributeFile` | account | yes | Limit | C8 |
| A71 | Replace a file | `replaceFile`; PIN | account | yes | Limit | C8 |
| A72 | Remove a file | `removeFile`; signed request to holders and relays; PIN | account | yes | Limit | C8 |
| A73 | Clear the list (the files stay) | Local list | none | no | Out: each UI's own | - |

### Docs and log

| # | Action | What happens | Key | API today | Kind | Change |
|---|---|---|---|---|---|---|
| A74 | Read the Docs | Static page | none | no | Out: a document; it is generated in C14 | C14 |
| A75 | Open or close the log | Local | none | no | Out: each UI's own; an app gets events | - |
| A76 | Copy the log | Clipboard | none | no | Out: the log can name accounts; an app must not read it | - |
| A77 | Clear the log | Local | none | no | Out: each UI's own | - |

## 5. The Docs tab against the code

**Corrected 2026-12-29**, all but what is missing. 14 wrong statements were found in [`index.html`](../index.html) (`help-*` sections). Not every sentence of the design sections was checked.

| # | It says | The code | Correct text |
|---|---|---|---|
| D1 | API: `send(from, to, amount, keys)` works with the account's keys | It throws with them (C1) | Until C1: `keys` is the hex pair `{ pub, priv }` from `engineKeysFromAppPrivate(keys.priv)`, as for NFTs |
| D2 | "when you distribute a file, its announcement (CID, size, uploader) is signed" | `distributeContent` announces nothing; `node.storage.announceFile` does, and only the UI calls it | "Publishing has three steps: store, distribute, announce. The API does not have the third yet; without it the file is a spare that does not count" |
| D3 | `videoEl.src = '/__nc_stream__/' + cid` plays a file (three places) | Only after `initStreamSW` and `registerStreamURL`, which the API lacks | "Use `retrieveStream`. The stream URL works only inside this app" |
| D4 | Pay "not collected within about a year is gone" | 36 periods of 30 days (`COLLECT_PERIODS`, [`escrow.ts`](../src/engine/content/escrow.ts)). The Storage tab repeats the error: "pay nobody collects for a year expires" | "within about three years" |
| D5 | "A day that is not passed earns nothing; seven of them in a period cost that device the whole period" | Only *failed* days count (a wrong answer, or two shelf roots for one day): `FAILED_DAYS`. A missed day costs only that day | "Seven days with wrong answers in a period cost that device its pay for the period" |
| D6 | "and the person is given no new files for 30 days" | Another rule: there most of the day but not passed, on 7 of the last 30 days, and all relays say so. The person then goes to the end of the list (`MISSED_DAYS`, [`intake.ts`](../src/engine/content/intake.ts)) | "A device that is there but does not pass on seven of the last 30 days puts its person last in line for new files" |
| D7 | The API "provides a stable interface" | No version, no package, and nothing uses it | "An early interface; it can change. Import it inside a clone of this repository" |
| D8 | End-to-end example: distribute and delete `[cid]` | The page itself says to pass `contentCid` too. With `cid` alone, holders are not asked for the content block | `[handle.cid, handle.contentCid].filter(Boolean)` in both calls |
| D9 | `checkAvailability` is a "fast local probe" | It first asks the relays for a source when the file is not here, for up to 5 s | "Says whether the file is on this device. May take some seconds, because it asks the relays for sources first" |
| D10 | "Start Node: Node tab → Start Node" | There is no such button. The node starts with the page | "The node starts by itself when the page opens" |
| D11 | "Update PIN / Face → Update Face" | The button is "Re-enroll Face" | Use the button's name |
| D12 | "Both networks … have zero fees" | Storing beyond the free gigabyte costs a fee | "Payments are free; storage beyond the first gigabyte is not" |
| D13 | Usernames may contain a dot | `validateUsername` accepts it, but the sub-account rules forbid it (`isValidRootName`): such an account cannot add a device | "a–z and 0–9". The code needs the fix too, see below |
| D14 | "All GossipSub topics" start with `neuronchain/v1/`, so a fork cannot affect this network | The connection-signal topic is `neuronchain/<net>/ws/<peerId>`, without the version ([`hubs.ts`](../src/network/smoke/hubs.ts)) | "All topics for blocks and records …" |

**Missing from the Docs**
- `generation:reset` and `account:equivocated`: an app cannot hear that its data was wiped or its account frozen.
- That errors sometimes come as an exception and sometimes as `{ error }`.
- That a person has at most 16 sub-accounts, revoked ones included.
- That a key must never be used in two places at once.

**Removed 2026-12-29 (C15):** the four contract methods and the `contract:*` events.

**A defect found on the way (D13), fixed 2026-12-29.** Neither the sign-up form nor the relay's name rule ([`attest.ts`](../relay/attest.ts)) refused a dot, so somebody
could register `home.maria` as a person's name and look like a device of `maria`. [ARCHITECTURE.md](ARCHITECTURE.md) §10.7 says this must be impossible. Now both
refuse it, and a relay lists a name with a dot only for the device of that person that has that label ([`accounts.ts`](../relay/accounts.ts), `mayBear`).

## 6. Questions for the project owner

**All ten answered as recommended, 2026-12-29** (DECISIONS.md).

1. **Where does the signer live?** (a) A page that every relay serves and anyone may host; (b) a browser extension; (c) a program on the computer. *Recommended: (a) first.* It works on phones and needs no shop's approval. The others can speak the same messages later.
2. **What is the normal way for an app to pay?** (a) Its own sub-account with a little money; (b) the main account through the signer, with limits; (c) both. *Recommended: (c)*, with (a) advised for anything automatic.
3. **May other wallets do the face check?** (a) Say it is allowed, with a warning; (b) allow it only for listed wallets. *Recommended: (a).* A list would be a party everybody must pass, and it cannot be enforced.
4. **Which limits apply when a user just presses "allow"?** (a) Ask for every payment; (b) a small daily sum; (c) the user must type a sum. *Recommended: (a)*, and offer (c) when an app asks often.
5. **The 16 sub-accounts for each person.** (a) Keep it; (b) stop counting revoked ones; (c) a separate number for apps. *Recommended: (a) now.* It bounds what one person costs the relays. Look again when somebody reaches it. It is a relay rule, not a chain rule.
6. **Limits and expiry on the chain?** (a) No; (b) yes, with a reset. *Recommended: (a).* If a reset happens for another reason, ask again then.
7. **PIN for NFTs, removing files and stopping storage, in today's UI too?** (a) Yes, now; (b) only in the signer. *Recommended: (a).* It is a small change.
8. **Remove the contract stubs and the hidden tab?** (a) Remove; (b) keep. *Recommended: (a)*, before a version promise includes them.
9. **What is promised, and from when?** (a) A stable API from the first package; (b) "may change" until the network leaves development. *Recommended: (b)*, with fixed error codes from the start.
10. **The package's name, and where it is published.** (a) Files with hashes in the repository's releases and on the relays; (b) also a public registry. *Recommended: both*, with (a) as the source.

## 7. Not checked

- Nothing was run in a browser or against a relay.
- Whether smoke, libp2p and the workers bundle into one library file as they are.
- How long a browser lets a signer window in the background work; this decides whether it can stay open for a long session.
- The design sections of the Docs tab, sentence by sentence.
