# One person, several devices: what is missing, and how others do it

> **Status 2027-01-01: decided that evening: private files stay on their device, the rest is not taken up (DECISIONS).** Answers "multi-device custody: how do others do it?" (DECISIONS 2026-12-20, evening) and R12.
> Gaps were found by reading the code at `45706ca`; nothing was run. Every number is marked MEASURED, ASSUMED or DERIVED.

**In short.** Adding and cutting off a device works. Three things do not: a device's private files open only on that device, and are lost with it; the main key cannot be changed if it is stolen; a person's devices look like separate people with separate money. Build a shared file key first, then a way to keep the main key off the phone.

Words used: the **main key** is the key of the account made at sign-up. A **device** has its own key and chain, approved once by the main key. **Cut off** means revoked.

## 1. What is missing today

Example: Ana signed up on her phone, then added a laptop and a server.

| # | Gap | Where |
|---|---|---|
| 1 | **Private files open only on the device that stored them.** The file key is made from that device's own private key. | `src/core/crypto.ts:161`, `src/network/smoke-store.ts:766` |
| 2 | **A lost laptop loses its private files for good.** Sealed keys for recovery are saved only for the main account (sign-up, recovery, PIN or face change); adding a device saves none. Cutting it off brings back money and NFTs, not files. | `src/app/signup.ts:91`, `recovery.ts:75`, `security.ts:35`; none in `device-link.ts:133-165` |
| 3 | **The other devices do not even list those files.** A device asks for, and accepts, only file records of keys it holds. | `src/network/storage/own-files.ts:87`, `:130` |
| 4 | **A stolen, unlocked phone with the main key is the whole account, for ever.** The key is sealed under another key stored beside it. The PIN is a question the app asks, so changed software skips it. The account *is* its key, so recovery brings the same key back and the thief keeps a copy. | `src/app/device-seal.ts:18-35`, `src/app/recovery.ts:62`, `src/engine/core/keys.ts` |
| 5 | **Only the main key may add or cut off.** This is right, but if the phone with it is lost, Ana must first recover it on the laptop (face, PIN, two relays). The laptop then learns of all devices and can cut them off. | `src/app/devices.ts:27`, `src/network/node/own-devices.ts` |
| 6 | **No single balance.** Each device spends only its own; the list shows each one, never a total. | `src/app/payments.ts:21`, `src/ui/devices.ts:22` |
| 7 | **Not shown as one person.** A payment from the laptop shows `laptop.ana`. There are no messages between people in the app yet. | `src/ui/names.ts:35` |
| 8 | **Sixteen devices in a lifetime.** Cut-off ones, and apps with their own account, count too, and nothing removes them. | `relay/engine-blocks.ts:120`, `join-request.ts:89` |
| 9 | **The free gigabyte is per key**, so 17 per person (DERIVED: main + 16). "Per person" is already the plan ([more-space.md](more-space.md) §2). | `src/engine/core/checkpoint.ts:595` |
| 10 | **No notice when a device is added.** It only appears in the list. | `src/ui/devices.ts` |

**Already solved.** Copies on Ana's own devices count as one (`src/network/storage/domains.ts:99`). Pay and votes are per person. Cutting off is refereed by the relays (`src/engine/core/sub-cut.ts`).

**R12, the anonymous group tag, has lost its purpose.** Each device's first block names its main account in public (`sub-accounts.ts:255-259`), and pay is counted per person through that name. A tag would hide nothing now.

## 2. How others do it

| System | How | What went wrong, and the lesson |
|---|---|---|
| **Signal** | The phone scans a code shown by the new device. | In 2025 Russian-aligned groups hid linking codes in fake group invites. Victims linked the attacker's device, and it read along unnoticed. Captured phones were linked too ([Google](https://cloud.google.com/blog/topics/threat-intelligence/russia-targeting-signal-messenger)). *Say what is being approved, and tell every device.* |
| **WhatsApp** | Each device has its own key; phone and device sign each other ([white paper](https://www.whatsapp.com/security/WhatsApp-Security-Whitepaper.pdf)). The phone sends recent history, encrypted ([Meta](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/)). A public log of keys lets outsiders check the server ([Meta](https://engineering.fb.com/2023/04/13/security/whatsapp-key-transparency/)), perhaps not of linked devices (not confirmed). | "GhostPairing", late 2025: a fake page made people type the attacker's pairing code ([Malwarebytes](https://www.malwarebytes.com/blog/news/2025/12/the-ghosts-of-whatsapp-how-ghostpairing-hijacks-accounts)). *A code somebody sends you is the danger.* Our chain already is a public log of devices. |
| **Matrix** | A person's master key signs their devices. | A software mix-up of device names and keys let a hostile server break the check ([Matrix, 2022](https://matrix.org/blog/2022/09/28/upgrade-now-to-address-encryption-vulns-in-matrix-sdks-and-clients)). Element announced shutting out unsigned devices from April 2026 ([Element](https://element.io/blog/verifying-your-devices-is-becoming-mandatory-2/); not confirmed that it happened). *Refuse, do not warn.* |
| **Keybase** | One key per person, sealed to each device. Cutting one off makes a new key for the rest; the new key opens the old one ([docs](https://book.keybase.io/docs/teams/puk)). | What the lost device could read, it may have copied. *The closest model for gaps 1 to 3.* |
| **iCloud Keychain** | A device already in the circle admits the new one; other devices get items only they can open ([Apple](https://support.apple.com/guide/security/secure-keychain-syncing-sec0a319b35f/web)). | Against thieves who know the passcode, Apple added face-only steps and a one-hour wait away from home ([Apple](https://support.apple.com/en-us/120340)). *A PIN on the stolen phone is not enough.* |
| **Bluesky** | Ranked keys; a higher one can undo a lower one's change for 72 hours ([spec](https://web.plc.directory/spec/v0.1/did-plc)). | By default the host holds the only such key ([guide](https://atproto.com/guides/account-recovery)), and one directory orders the changes. *Rank helps only if the top key is not in daily use.* |
| **Farcaster** | A main wallet adds and removes everyday keys ([docs](https://docs.farcaster.xyz/reference/contracts/reference/key-registry)). | Removing a key deletes its messages. *Never tie a person's data to one device's key: our gap 2.* |
| **Smart wallets** | Limited keys with a spending cap and an end date ([ERC-7715, draft](https://eips.ethereum.org/EIPS/eip-7715)). | One tricked signature can hand over the whole account ([paper, 2025](https://arxiv.org/abs/2512.12174)). *A limit must be real, not a promise.* Ours is: a device can lose only what it holds. |

The best parts together: **a key per device, a rarely used key above them, and a shared secret for data that changes when a device leaves.** We have the first.

**Our QR code runs the other way.** The owner *shows* it and the new device scans, so the Signal trick does not add a stranger to Ana's account. Two ways remain:
- **A pasted request.** "Add a server" and the window for apps (`src/connect/signer.ts:325`) accept a request made elsewhere. A caller can send one, and read out the matching code. Today this wins them a device with no money. With shared files it would win the files.
- **The wrong account.** Ana scans a stranger's code, and her device joins *their* account. They can cut it off and take what it holds. The screen warns (`src/ui/device-link.ts`, `joinHtml`).

## 3. Three designs

### A. A shared file key ("key ring"), for gaps 1, 2, 3

The main key makes a random secret, seals it to itself and to each chosen device, signs the list and leaves it on the relays beside the sealed keys they already keep. Private files are encrypted with that secret. Cutting off a device makes a new secret for the others; the new one opens the previous one. A device that cannot find the list stores nothing private.

- The join request carries one more public key, for sealing. **The code compared on both screens must cover it too**, or someone who saw the QR could swap it.
- Each device lists its siblings' files: one question per person, since relays know whose device it is (`relay/files.ts:130`). Each record is still checked against the device's signature, and the device against the main's.
- Stated limits: only the device that stored a file can delete it or pay for it. After a cut, files past the free gigabyte lapse unless another device stores them again.

**Cost (DERIVED).** Header 143 bytes; 93 a recipient (key 33, sealed secret 60); 60 per earlier secret. Three recipients: **422 bytes**. Largest under today's cap of 16: 1,724 bytes. **Chain blocks: 0.** Removed by the next list, or with the account. Old files are not encrypted again: 1 GB would mean sending about 10 GB, one for each of ten copies.

| Attack | Result |
|---|---|
| Stolen device | Reads what it could read until cut off; nothing stored after. |
| Cut-off device with old keys | Opens old files if it can still fetch them. Cannot be undone; the app must say so. |
| Hostile relay | Cannot read or add a device. It can show an old list; devices ask all relays, take the newest, and refuse one that names a device they see cut off. If **all** relays hide the cut, new files stay readable to the old device. |
| Phished request | The real risk. So: pasted requests and apps get **no** files unless chosen on a second screen. |

*Security:* no more lost files, but a stolen device opens all shared ones. *Performance:* one small read at start. *Decentralisation:* any one relay with the list is enough; devices put it back where it is missing.

### B. The main key put away, for gaps 4 and 5

After a second device exists, the phone gets a device key of its own like the others. The main key and its saved recovery share are then **removed** from the phone. To add a device, cut one off or collect money, Ana brings it back with face and PIN, as in recovery today; it leaves again after some minutes.

**Cost (DERIVED).** One first block for the phone, about **310 bytes, once** (about 75 for the header fields, 104 for approval and name, 128 for the closing hashes and signature), plus one payment to fill its pocket. Cutting off: one block as today, about 610 bytes.

| Attack | Result |
|---|---|
| Stolen phone | Loses its pocket and its readable files, not the account. Ana cuts it off from the laptop. |
| Phone stolen in the minutes the key is back | The account is lost, as today. |
| Hostile relays | Two that work together hold enough parts of the third factor, as today. Today all relays are one operator (ARCHITECTURE §10.5), so this weakness matters more once people rely on it. |
| Relays gone | The main key cannot come back without its backup key. |
| Phished person | Can still be talked into it. The screen must name the act. |

*Security:* the biggest gain here. *Performance:* a face check for each act; money and pay sent to the main wait until then (payments can be taken back after 360 days). Files past the free gigabyte should belong to devices, whose fee needs no main key. *Decentralisation:* weaker, since two relays are needed for rare acts. So **offer it, never force it**, and only when the relays are permanent, the parts are on at least three, and Ana has saved her backup key.

**Not now: a new main key for the same person.** It would truly end gap 4, but needs a new block type and lets relays move accounts. One operator must not have that power.

### C. One balance to look at, a pocket to spend, for gaps 6 and 7

Show the total, and "on this phone: 200". Show `ana` with a small mark for the laptop, only after checking the main's signature, never from the name alone. If the pocket is too small, ask to top it up from the device with the main key.

**Cost.** Showing: 0 blocks. One top-up: a payment (258 bytes, MEASURED in ARCHITECTURE §4.1.1) and its receipt (about 286, DERIVED): **2 blocks, about 544 bytes**. Automatic weekly top-ups would be 104 blocks a year for each device (DERIVED), so only when asked.

*Security:* the pocket is the spending limit; a stolen phone loses that much. After a cut its payments count for nothing. A relay's false name fails the signature check; a phished device starts empty. *Performance:* nothing new. *Decentralisation:* no new party. **Rejected:** devices spending straight from the main balance. Two at once would freeze the account, or a referee would be needed for each payment.

## 4. Recommendation, in this order

1. **Small and safe first:** a notice on every device when one is added or cut off; the total; one name; a plainer warning on pasted requests ("Did somebody send you this? Say no").
2. **A, the key ring.** People lose files without it. Until it is there, the app should say: "Private files on this device open only here."
3. **B, the main key put away**, when relays are permanent and have separate operators.
4. **Top-ups by request** (rest of C).

Before A ships, test: a swapped sealing key, an old list shown again, a cut during an upload, a list naming a cut-off device.

## 5. Questions for the owner

1. **Should private files open on all of a person's devices?** *Recommended: yes for a phone or computer added by QR code; no for servers and apps unless chosen.* A pasted request is the easiest to fake.
2. **Should the main key leave the phone once there is a second device?** *Recommended: offer it, never force it, and only after the relays are permanent.* It is the one defence against a stolen phone, but rare acts then need two relays.
3. **Is "one total to see, a pocket on each device to spend" good enough?** *Recommended: yes.* It costs no blocks to show, and limits what a thief gets.
4. **May everybody see which devices belong to one person?** It is so today. *Recommended: yes, and close R12.* Hiding it would break pay per person and the rule on copies. The app should suggest plain names ("phone"), for names stay public for ever.
5. **Should the limit of 16 count only devices in use?** *Recommended: yes: 16 in use, 64 ever (both ASSUMED).* Otherwise a person who changes phones and uses apps runs out one day. The second number bounds what relays hold; the largest key ring is then about 4.6 KB (DERIVED: 143 + 17 × 93 + 48 × 60).
