# Labels for moderation: people say what they saw, everybody filters for themselves

> **Status 2027-01-01: decided that evening (DECISIONS), with scam and fake added to the three labels.** Asked for in DECISIONS 2026-12-20 (evening); it answers ARCHITECTURE §14.4 and R11.
> MEASURED = counted by somebody, source linked. ASSUMED = our guess. DERIVED = calculated from the two.

## 0. In short

1. A person signs "this account (or file) shows pornography". Relays keep these statements **off the chain**, for 180 days.
2. The app shows a **number of people**, never names and never a verdict. Each person's own filter, on their own device, decides what is blurred or hidden.
3. One human counts once. This stops fake accounts. It does **not** stop 500 real people who agree to attack somebody.
4. So labels describe **content, never people**, from a short fixed list, and no number hides anything unless the reader chose that.
5. Labels cannot answer a court, and must never be used for child abuse material: a public label there is a signpost to it.

Today the app has no feed of strangers' posts. Labels could be shown in two places: an account's page, and a file before it is opened.

## 1. How others do it, and what went wrong

| System | How it works | What went wrong |
|---|---|---|
| **Bluesky** | Services called labelers sign labels; users choose labelers and set ignore, warn or hide for each label. A label has a source, a subject, a value, a "taken back" mark and an end date ([spec](https://atproto.com/specs/label)) | In 2024, 62 labelers had been announced and 36 had ever labelled. One made 73 % of the community's labels, and there were 196 different values with no common list (MEASURED, [study](https://arxiv.org/html/2408.12449v2)). The company's own service was right in 84 % of its labels but found only 22 % of the harm (MEASURED, [2025 audit](https://arxiv.org/abs/2609.11373)) |
| **Mastodon / Fediverse** | Server operators share lists of servers to block | Personal dislikes entered shared lists, reasons were vague, appeals informal ([overview](https://privacy.thenexus.today/blocklists-in-the-fediverse/)) |
| **Nostr** | Anyone signs a label ([NIP-32](https://github.com/nostr-protocol/nips/blob/master/32.md)) or report ([NIP-56](https://github.com/nostr-protocol/nips/blob/master/56.md)) | NIP-56 warns relays not to act on reports automatically: they "can be easily gamed". It suggests counting **friends'** reports |
| **X Community Notes** | A note is shown only if people who usually disagree both find it helpful | About 10 % of notes are ever shown ([study](https://arxiv.org/html/2510.00650)). In a simulation 5–20 % bad raters could suppress good notes ([study](https://arxiv.org/html/2511.02615v1)) |
| **Steam** | Counts reviews. Since 2019 bursts of off-topic reviews are left out of the score by default, still visible, and the user can count them again ([report](https://www.pcgamer.com/valve-takes-steps-against-steam-review-bombs)) | Honest reviews of those days are left out too, and staff decide; we have no staff |
| **Mass reporting** (Facebook, Instagram) | Many reports lead to a block | Sold as a service. One group charged $10 for its tool and had about 400 targets in 40 countries, among them religious minorities, LGBTQ+ advocates and journalists (MEASURED, [investigation](https://algorithmwatch.org/en/facebook-instagram-mass-report/)) |
| **Matrix** | Ban lists are published in rooms; whoever wants subscribes ([spec text](https://git.sudo.is/matrix/matrix-doc/src/branch/old_master/content/client-server-api/modules/moderation_policies.md)) | The only advice a list can give is "ban". The text warns that a subscription shows the subscriber's views |
| **Web of trust** | Judgements count by how close the judge is to you | The best-known formula's promised protection was [disputed](https://www.squarefree.com/?p=263). A newcomer knows nobody, so sees nothing |

(Reddit was not researched.) **Lessons:** harm came when a count *did* something by itself; free-text labels become a mess; few people do most of the labelling; who labels is sensitive; labels miss most harm, so "no label" must never be shown as "safe".

## 2. Attacks

| Attack | What one-human-one-account changes | What is left, and the defence |
|---|---|---|
| Fake accounts | Almost everything: each vote costs a real person. A person's devices count once (`personOf`, as in the vote) | As strong as the face check, no stronger |
| **Brigading** by real people | Nothing | Show "N people, M of them in the last 7 days"; nothing hidden by default because of strangers; the reader may count only people they chose |
| **Paid labelling** | The price rises with each person | Still possible. Labels end after 180 days, so it must be paid again |
| **Defamation** | Nothing | No free text. No "criminal" or "fraud" in the first list. Below 5 people the app says "fewer than 5" (ASSUMED limit) |
| **Marking a minority** | Nothing. Numbers make it worse: a majority is many real people | A fixed list about content. Never religion, origin, health, politics, sexuality or gender. "Pornography" will still be misused against LGBTQ+ people; that is why a count alone hides nothing |
| **Label spam** | Bounded per human | 100 live labels and 20 new ones a day for each person (ASSUMED) |
| **A relay hides or invents labels** | Inventing needs invented people or signatures | Ask all relays, take the middle number, show when they differ. All relays together could still lie, as with the vote |
| **Revenge on labellers** | Worse: one account for life, so a name leads to a person | No public names. Counts change once a day, so nobody sees whose label came when. Relay operators **can** see names, and the app must say so |

## 3. Designs

### The shape that exists already

`relay/votes.ts` keeps signed statements of people off the chain, shares them between relays only, counts each person once, and gives the app a signed answer. `relay/open-log.ts` lets a person check that they were counted. `file-index.ts` keeps the newest record per signer and subject, with withdrawals that themselves end. Labels need no more than this.

### Design A: lists of people you choose

A labeller publishes a signed list as an **ordinary file**. Readers choose up to 20 lists (ASSUMED) and see "2 of your 6 lists say: pornography".

- **Signed by** the labeller, in public. **Stored** as any published file. The type must stand inside the signed list, because a file record's `mimeType` is not signed today.
- **Cost:** 1,000 entries × about 80 bytes = 80 kB a list; 20 lists = 1.6 MB on the reader's device (DERIVED). One question a day for each list. Relays store nothing new.
- **Removed:** when the reader drops the list, or the labeller replaces it.

**Security:** best against crowds, but labellers are public and can be attacked. **Performance:** exactly `O(followed)`. **Decentralisation:** best, unless everybody chooses the same list; never preselect one.

It gives no public count, which the owner asked for, and a newcomer sees nothing.

### Design B: one person, one label, counted by relays

`{subject, label, by, at, on, sig}`. `subject` is an account or the address of a public file; `on: false` takes the label back. It is 318 bytes as JSON with a date in place of `at` and without `on` (MEASURED on a made-up record); the real one is a little larger.

- **Signed by** the person's main account. The newest per (subject, label, person) counts; of two with the same time, the one taken back. `at` orders only that person's own records. A date more than two days ahead is refused, or the label would never end.
- **Accepted only** for an account with an attested open, or a file with a live public record. The addresses of private files must never reach a relay this way.
- **Counted** once a day. The answer is `{subject, day, counts, last 7 days, relay, signature}`, about 365 bytes (MEASURED on a made-up record, without the 7-day numbers). The app asks all relays, 50 subjects at a time, and takes the middle number; with two answers, the lower; with one, "not known".
- **Removed:** 180 days after `at`, taken back or not. The app renews silently only if the person still wants it.
- **When full:** the people with most rows lose their oldest first (`trimFairest`, used for file records).

**Cost today, every relay keeping everything**

| | |
|---|---|
| People; live labels each | 20,000 (the limit in `votes.ts`); 5 (ASSUMED) |
| On each relay | 100,000 labels, 32 MB (DERIVED); memory in use will be higher, not measured |
| Hard limit | 200,000 rows, 64 MB (DERIVED) |
| A reader who meets 100 subjects a day (ASSUMED) | 6 requests, 110 kB a day, from 3 relays (DERIVED) |

**Cost at 10¹⁰ people.** One relay with everything would hold 16 TB: this breaks the rule. So each subject needs **3 named keepers**, drawn from the subject's id. With 100,000 relays (ASSUMED), all DERIVED:

| For each relay | |
|---|---|
| Stored | 5 × 10¹⁰ labels × 318 B × 3 ÷ 100,000 = **477 MB** |
| New and renewed labels | 3,215 a second in the whole network, about 0.1 a second here. At the 3 ms a signature noted in `votes.ts`: 0.03 % of one processor |
| Answers | 10¹² subject readings a day × 3 = about 350 a second, 127 kB a second |
| A very famous account | At most 4,096 labels kept for each subject and label (ASSUMED) = 1.3 MB; the app then says "more than 4,000". Keep those with the lowest hash, so all keepers keep the same ones |

A reader then needs up to 300 small requests a day, since each subject has other keepers; any relay may pass on a keeper's signed answer and save most of them.

**Not solved at that size:** the limit of 100 labels a person. With named keepers no relay sees all of a person's labels. The large form is a plan; the small one fits today's relays.

**Security:** passes **only** if counts hide nothing by default; its main weakness is that operators see who labelled what. **Performance:** bounded in what a node holds and what it answers. **Decentralisation:** any two relays are enough; without them only the numbers are missing.

### Design C: the publisher's own label

The same record, signed by the account it is about, or by the file's publisher: "my files are for adults". It is shown apart ("says so itself"), and is the one label that may blur by default.

**Security:** nobody can be attacked with it; liars simply do not use it. **Performance and decentralisation:** nothing beyond B.

### Rejected

- **Labels on the chain:** more blocks for something that ends after 180 days.
- **Bridging as on X, or a "trust score":** needs all ratings in one place, `O(everybody)`.
- **Percentages:** we do not know how many people looked. "300 people" is a fact; "80 % say" is not.

## 4. What the law expects that labels cannot do

Open questions for a lawyer, **not legal advice**; to be answered before the network is public.

1. **Who is a "hosting provider"** under the EU Digital Services Act: a relay operator, a storage holder in a browser, both?
2. **Notices.** A host must offer a way to report illegal content ([Art. 16](https://www.eu-digital-services-act.com/Digital_Services_Act_Article_16.html)). It keeps its protection only if, once it knows, it acts quickly to remove or block it ([Art. 6](https://www.eu-digital-services-act.com/Digital_Services_Act_Article_6.html)). Is a high label count "knowledge"? If yes, counting creates a duty.
3. **Small operators.** The exemption for small firms covers only its own section ([Art. 19](https://www.eu-digital-services-act.com/Digital_Services_Act_Article_19.html)). Articles 16–18 seem to be outside it. Does this hold for a volunteer?
4. **Orders and serious crimes.** An operator must report what it did about an authority's order ([Art. 9](https://www.eu-digital-services-act.com/Digital_Services_Act_Article_9.html)) and inform the police of suspected crimes that threaten life or safety ([Art. 18](https://www.eu-digital-services-act.com/Digital_Services_Act_Article_18.html)).
5. **Child abuse material.** Researchers found 112 known items among 325,000 Mastodon posts in two days (MEASURED, [report](https://www.euronews.com/next/2023/07/25/mastodon-has-child-sexual-abuse-content-problem-researchers-say)). It needs a private report to an operator or hotline, and a way to stop keeping one file. Can a small free project use the lists of known material at all? We do not know.
6. **Personal data.** The EU's top court held that data which only *indirectly* shows sexual orientation is specially protected ([case C-184/20](https://www.insideprivacy.com/eu-data-protection/special-category-data-by-inference-cjeu-significantly-expands-the-scope-of-article-9-gdpr/)). Can a count on a person's account do that? Who must correct or delete it?

**What can be done without a central power:** each operator and each holder refuses single files **on their own machine**. No command goes out, and the other copies are not touched.

## 5. Recommendation

**Build B and C together as one small record; add A afterwards.** B is what the owner asked for, and its pieces exist. A is the real answer to crowds, and uses B's label list and filter.

**First step, in this order:**

1. Label record and rules (pure code, with tests for copied, future-dated and taken-back labels, and for two devices of one person).
2. A relay module in the shape of `votes.ts`: take, share, count once a day, answer.
3. Shown on the account page and before a file is opened, always with "no label does not mean safe".
4. The filter, on the device: for each label *show, blur or hide*, and "from how many people". Plus "hide this account", which needs no relay.

**Not before the network is public:** a private report button and "do not keep this file" for operators and holders (§4).

**What would prove this wrong:** if after 90 days fewer than 1 in 100 active people has labelled anything (ASSUMED limit), counts are too thin to filter by, and A should come first.

## 6. Questions for the owner

| | Question | Recommended | Why |
|---|---|---|---|
| 1 | Which labels first? | Three: **pornography, graphic violence, spam**. New ones by a new version, never free text | They describe content. "Scam" is an accusation: later, if at all |
| 2 | May strangers' counts hide something before the user has chosen a filter? | **No.** Only the publisher's own label blurs by default | Otherwise a crowd can silence a person, as elsewhere |
| 3 | Are the names of labellers public? | **No.** Only the count; the app says that relay operators can see them | Protects against revenge. Price: outsiders cannot recount; the relays check one another, and a person can check their own label |
| 4 | Do labels end? | **Yes, after 180 days**, unless renewed | People change, attacks get dearer, and nothing grows for ever |
| 5 | May an operator or holder refuse a file on their own machine? | **Yes**, only there, never as a command to others | Without it they may have to choose between the law and leaving |
