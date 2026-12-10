# Privacy and data

A sheet for the data protection officer (DPO) or privacy officer of the organization that runs the assistant, whether a public administration or a private company. It describes what the software does with personal data and which choices are left to you.

> **This is information to support your own assessment, not legal advice.** It describes the software as delivered (version 1.0.46). Your installation may differ in where it runs, which providers it uses and how long backups are kept: technical support can confirm the details.

Contents: [At a glance](#at-a-glance) · [What data is processed](#what-data-is-processed) · [Automatic masking](#automatic-masking-and-its-limits) · [Where data is stored](#where-data-is-stored) · [Who receives data](#who-receives-data) · [Retention](#retention) · [Requests from the people concerned](#requests-from-the-people-concerned) · [Access control and audit log](#access-control-and-audit-log) · [Security measures](#security-measures) · [In the visitor's browser](#in-the-visitors-browser) · [AI transparency](#ai-transparency) · [Checklist for the DPO](#checklist-for-the-dpo) · [Decisions for the organization](#what-the-organization-must-decide) · [Privacy notice template](#privacy-notice-template)

## At a glance

| Question | Short answer |
| --- | --- |
| Who is the controller? | Usually the organization that puts the assistant on its website. The hosting provider, the AI model provider and any supplier who runs the service are usually processors. |
| What is processed? | What visitors type, the answers, the address of the page they are on, a random visitor id (or the user id given by your site), attachments if allowed. |
| Where is it stored? | In the database of the server that runs the service, chosen by you or your supplier. |
| Who else receives text? | The AI model provider you connect, to write the answers. With a model on your own servers, nothing leaves them. Other recipients only if you configure them. |
| How long is it kept? | As many days as you set; deletion is automatic and permanent. |
| Cookies? | None. A few small items in the browser's storage, listed under [In the visitor's browser](#in-the-visitors-browser). |
| Can a person's data be erased? | Yes, from the console, in one step. |

## What data is processed

| Data | What it contains | Notes |
| --- | --- | --- |
| **Questions and answers** | What the visitor writes, the assistant's answers with their sources, ratings and comments, the reason given when asking for a person, a summary of the conversation for whoever takes over, replies written by your staff | Whatever visitors choose to type, including personal data |
| **Page context** | The address of the page the visitor is on, **without the query string** (the part after `?`) or fragment; the page title; language; browser time zone; labels your site may add | The path of the address is kept: avoid personal data in page paths. The site can turn this off |
| **Visitor id** | Anonymous visitors: a random id created in the browser (`anon:…`). Signed-in users: the id your site gives them (`user:…`) | The anonymous id says nothing about the person. Your site may add a display name, e-mail or groups to the sign-in token, for use during the session |
| **Attachments** (only if enabled for the widget) | Images and files (PDF, Word, text) the visitor adds, and the text read from them | With masking on, the text read from a file is masked before it is stored; images and the files themselves are kept as sent. Off by default |
| **Long-term memory** (only if enabled, only signed-in users) | Short facts users share, such as preferred language | Visible to the user, who can delete it. Off by default |
| **Searches** | Words typed in the help search, with the number of results, for statistics | No visitor id |
| **Topic reports** | Groups of similar questions with a few examples | Follow the retention period |
| **Staff data** | Console users' name, e-mail, role and sign-ins (with IP address and browser); for password sign-ins, the password as a one-way hash and the two-step verification data (authenticator secret encrypted, passkeys with their names, recovery codes as one-way codes); the audit log with each person's changes and IP address | Data of your staff |
| **Technical counters** | Limits per visitor and per IP address are counted under a one-way code, not the address itself | Kept at most 2 days |
| **Usage totals** | Per widget and day: the model tokens used and the number of answers | Numbers only: no text, no visitor id. They stay when a conversation is deleted, so the daily token budget and the usage figures still count it |
| **Usage export** (**Overview → Export**) | Counts, tokens and estimated cost per period and per assistant, widget or model | Numbers only: no text, no visitor id |
| **Server logs** | Technical logs of the server, which may contain IP addresses | Kept as decided by whoever runs the server |

Not collected: no cookies, no tracking across sites, no advertising profiles. IP addresses are not stored with conversations.

## Automatic masking and its limits

Each assistant has the option **Mask personal data: e-mails, phone numbers, tax codes, VAT numbers, card numbers and IBANs** (in **Assistants → Edit → Behavior**; off by default). When it is on, the following are replaced by a marker **before** the text is stored and before it is sent to the AI model:

- e-mail addresses;
- phone numbers (8 to 15 digits, including Italian mobile and landline formats, with or without +39);
- payment card numbers (checked with their check digit);
- IBANs (checked with their check digit);
- Italian tax codes (*codice fiscale*) and VAT numbers (*partita IVA*).

It applies to questions, messages to staff, rating comments, searches, memory and the text read from files. The AI model also gets your staff's replies, the page context (address, title, labels), file names and what tools on your page send back masked. Visitors see "[hidden]" in their language in place of the masked data; the console shows the kind of data, for example "[e-mail hidden]". Data written with spaces, dashes or dots between its characters, glued to its label or to a short word such as "al" ("al3331234567") or split over two lines (a card number too) is masked too. A bare number of 8 to 15 digits counts as a phone number, except right after a word for a reference (file, protocol, invoice or order numbers and the like, as in "pratica n. 12345678") or for a technical identifier (serial, part, lot, asset, firmware, version or model numbers, as in "S/N 12345678"): these stay readable, unless shaped like an Italian phone number (also after a short number, as in "modello 730 3479876543") or closer to a word such as "tel" or "mio numero" (codes such as "CIG ZA03123456" always stay); after "numero" or "n.", a foreign number starting with 00 is hidden too; a number that passes the card check is always hidden. Dates, years (2025-2026), opening hours, amounts (1.234.567, or 12.500 next to € or euro), IP addresses, version numbers, book and product codes and references such as 2024/0012345 are left alone; in page addresses and titles, a number counts as a phone number only when written like one (with +39 or in groups) or after a word such as "tel".

The AI never sees the hidden data, so it cannot pass it on: if it tries to send a marker to your other systems or to the page (to fill in a form, say), the call is refused and the AI points the visitor to the official form or channel. This still applies after masking is turned off, while the conversation, the page, the files or memory contain markers.

**Limits.** Masking works by recognizing patterns. It is a safety net, not a guarantee:

- names, postal addresses, dates of birth, ID document numbers, health information and free descriptions are **not** recognized;
- data written in unusual ways (for example an e-mail as "mario at example dot com" or "mario @ example.com", a phone number in words or as 347.123.456) may pass, and some other long numbers may be hidden (account numbers, dates such as 01011980 or an INPS matricola that looks like a landline as phone numbers, serial numbers that pass the card check as card numbers);
- **images are not masked**; the files themselves, their names and your staff's replies are stored as they were sent (the AI model gets the names and replies masked: it cannot repeat contact details your staff wrote, while the visitor sees them);
- what your other systems return (actions, MCP servers) reaches the AI model as it is, not masked;
- the option is **off** on a blank assistant (some templates turn it on).

So the chat should also tell visitors not to enter personal data they do not need to (see the [template](#privacy-notice-template)), and operators should not ask for it.

## Where data is stored

- **In one database** on the server that runs the service, plus its backups. The server belongs to your organization or to the supplier who runs it for you; the country and data center are those of that hosting. Nothing is stored in the software vendor's systems.
- **Encryption.** Traffic is encrypted (HTTPS). Keys and passwords of connected services are stored encrypted (AES-256-GCM); admin keys are stored only as hashes. **The text of conversations is not encrypted by the application**: ask your hosting to encrypt the disk or the database at rest.
- **Backups.** Data deleted from the database stays in backups until they expire. How long depends on the installation (in the standard single-server setup: 14 days on the server, 35 days off site). Ask technical support.

## Who receives data

Data leaves the server only towards the services that are configured.

| Recipient | What it receives | When |
| --- | --- | --- |
| **The AI model provider you connect** (for example Anthropic, OpenAI or another OpenAI-compatible service) | The assistant's instructions, the conversation, the passages found in your knowledge, page address and title, date and time, attachments (images, text of files), memory facts | For every answer, and for helper tasks: understanding follow-up questions, suggestions, summaries for operators, checks on blocked topics, topic analysis, operator drafts, quality tests |
| **A model on your own servers** ("local model") | The same, but it stays on your infrastructure | As above. **Nothing leaves your servers** |
| *Quotes only* mode (no model) | Nothing | — |

Only if technical support has configured them:

| Recipient | What it receives |
| --- | --- |
| Search service for "meaning-based" search (embeddings) or reordering (reranker), if separate from the above | Passages of your knowledge, questions and searches. It can also run locally. Your knowledge goes to the embeddings service every time sources are synced, also for assistants that keep the data in-house: those protect visitors' questions, not your knowledge. If the knowledge itself must not leave, have this service run on your servers |
| Webhooks (for example your help desk) | Events you choose; requests for a person include the conversation |
| Actions and MCP servers (your other systems) | The data the assistant fills in to call them (for example an order number) |
| Single sign-on provider | Staff console sign-ins |
| Off-site backup storage | Full copies of the database |
| Tracing (monitoring) | Ids, model names, timings; no message text |

**Voice input** (off by default): if the widget offers the microphone, speech is recognized by the visitor's browser; Chrome and Edge send the audio to their maker's online service. The server receives only the resulting text.

To see which model provider answers: **AI models** in the console, table **Which model answers**. Models marked "server configuration" are set by technical support, who can tell you the provider and region. Each model shows where it processes the data (**EU**, **outside the EU**, **region not known**): read from its address, or set by an administrator from the provider's contract.

## Retention

| Data | Kept | Where it is set |
| --- | --- | --- |
| Conversations, messages, attachments | The number of days you choose, counted from the last message. Empty: kept until deleted (or the server default, if technical support set one) | **Settings → Delete conversations after (days)** (an **Owner** changes it) |
| Long-term memory | The same period, counted from the fact's last use | As above |
| Searches and topic reports | The same period | As above |
| Usage totals | The same period, in whole days | As above |
| Attachments uploaded but never sent | 24 hours | Fixed |
| Pieces of an answer kept while it is being written | 1 hour after the answer ends | Fixed |
| Audit log | 400 days by default | Server setting |
| Technical counters | 2 days | Fixed |
| Backups and server logs | Depends on the installation | Technical support |

Expired data is deleted permanently by a job that runs every hour; it is not hidden. 90 to 180 days is a common choice for conversations.

## Requests from the people concerned

| Request | How |
| --- | --- |
| **Access, portability** (GDPR Art. 15, 20) | Technical support exports the person's conversations in a machine-readable file through the admin interface (`GET /v1/admin/conversations/export?subjectId=…`), each with when and which version of the privacy notice the person confirmed having read, and what the assistant remembers (`GET /v1/admin/subjects/{id}/memories`). The console offers only an export of all conversations of the last 30 days. Signed-in users can see their memory in the chat themselves |
| **Erasure** (Art. 17) | **Settings → Erase a visitor's data**: deletes all the person's conversations, attachments and memory in one step. Visitors can also delete a conversation themselves in the chat, and signed-in users can erase their memory |
| **Rectification** (Art. 16) | Users correct a remembered fact by telling the assistant, or delete it. The conversation history is a record and is not edited |
| **Objection, restriction** (Art. 21, 18) | Erase the data; for signed-in users, the site can stop identifying them |

**Finding the person.** A signed-in user is `user:` followed by the id your site uses for them. An anonymous visitor is `anon:` followed by a random code that only their browser knows: ask for the date and time of the conversation and a few words of it, then look in **Conversations**. Copies sent elsewhere (help desk, exports, e-mails) must be handled there too. Every export and erasure is recorded in the audit log.

## Access control and audit log

- Staff sign in with **personal accounts**: with e-mail and password, where owners and admins must also use two-step verification (an authenticator app or a passkey, with one-time recovery codes), or through your organization's single sign-on, which relies on your identity provider for multi-factor authentication. Each person has one role (owner, admin, editor, analyst, agent, viewer) that gives only what that person needs; the viewer sees statistics, never what visitors wrote. Changing a role or disabling someone ends their sessions at once.
- **Admin keys** (for installation and integrations) have every right; they are shown once and stored only as hashes. Keep them few and revoke unused ones.
- The **audit log** records every change of configuration, every export and erasure, every sign-in and refused sign-in, with who, when and from which IP address. Entries cannot be changed or deleted; they are kept 400 days by default and can be forwarded to a security monitoring system. Reading a conversation is not recorded.

## Security measures

- Encrypted connections (HTTPS); keys of connected services encrypted; admin keys hashed.
- Each widget works only on the websites listed for it.
- Restricted knowledge is filtered in the database, before the AI model sees any text, so a visitor never gets passages they may not read.
- Sign-in tokens from your site are signed and last at most one hour; chat sessions are short-lived.
- Limits per visitor and per IP address, and a daily budget per widget, against abuse and runaway costs.
- Optional guardrails: blocked topics and terms, refusal of harmful requests and of attempts to manipulate the assistant.
- Answers are displayed safely (no code from the model runs in the page); uploads are type-checked, size-limited and never executed; the server refuses to fetch addresses on private networks unless allowed.
- No cookies; the chat is isolated from the host page.

Technical details: [security](../../security.md) and [privacy (technical)](../../privacy.md).

## In the visitor's browser

The chat sets **no cookies**. In the browser's local storage, under keys that start with `m-ai-a:` and the widget id (items kept under the project's former name before version 1.0.45 are moved to these once), it keeps:

- a random visitor id, and a session token that lasts a few hours (not for signed-in users: their access comes from your site);
- a short tag saying whose items these are (anonymous, signed in, signed out), so the next person on a shared computer does not see the previous one's conversation;
- the id of the open conversation, and the notices shown in the last 5 conversations (such as the confirmation of a request for a person);
- while a request for a person is open, which conversation it is and how many replies are unread (forgotten 24 hours after the last activity);
- if the widget asks visitors to confirm they have read the privacy notice, which version they confirmed and when;
- the language the visitor chose in the chat's menu, if they chose one;
- which steps of an answer this browser already handled, so that reloading the page does not repeat them (deleted the first time the chat loads after they are an hour old, so they can stay longer);
- in the open tab only, whether the hint message next to the button was already shown.

None of them holds what the visitor wrote. The names of the items and how long each is kept: [privacy (technical)](../../privacy.md#in-the-visitors-browser).

They are needed for the service the visitor asks for (finding their conversation again, following a request for a person), so most sites list them as strictly necessary in their cookie policy rather than asking for consent. Rules on cookies also cover local storage: decide it according to your own policy. If the widget is set to **Only in the open tab**, these items are deleted when the tab is closed (advisable on shared computers); only the record of the steps already handled stays, until the chat loads again after an hour.

## AI transparency

Visitors must know they are talking to an AI system: the EU AI Act (Regulation (EU) 2024/1689, Art. 50) requires it for systems that interact with people, unless it is obvious.

- Each assistant has a **Disclaimer**, shown at the bottom of the chat. Left empty, the chat shows its own notice in the visitor's language (in English: "AI answers can be wrong. Check important information."); write your own if your policy asks for more.
- The chat always shows **AI** in the visitor's language (IA, KI…) under every answer of the assistant ("Virtual assistant · AI · 11:39"); screen readers read "Assistant powered by artificial intelligence", also when the chat opens. The header has no tag, because a person on your team may be the one answering. It cannot be turned off. Replies written by people on your team show their name, without the tag.
- The chat's title is the assistant's name: a name such as "Virtual assistant" helps.
- **Privacy notice** (**Widgets → Edit**) adds a link to your notice at the bottom of the chat.
- **Ask visitors to confirm they have read the privacy notice** (same place, off by default) shows a short text with the link and an **I have read** button before the first question: once per visitor and widget, again from every visitor when the notice address or any text (in any language) changes, or after a number of days you choose. Until then, questions, files, requests for a person and messages to them are refused and not stored. Searches and new conversations wait for it only if you tick them under **Also ask before** (both off by default; your DPO decides): otherwise the words searched are kept for statistics and go to the search service, like any search (see [What data is processed](#what-data-is-processed) and [Who receives data](#who-receives-data)). Each conversation records when it started with the acknowledgement; the moment the visitor first gave it in their browser is not stored on the server. It is an acknowledgement, not a consent, and no legal basis for processing. The default text is "I have read the privacy notice" in the visitor's language; you can write your own per language, with links to more pages, or a variant for minors that your DPO approves. The AI notice stays visible outside it.
- Answers show their sources, and those based on answers checked by your team are marked "Verified by the team".

## Checklist for the DPO

- [ ] **Roles**: controller identified; processors (hosting, AI model provider, any supplier running the service) appointed under GDPR Art. 28.
- [ ] **Legal basis** decided. For a public administration it is usually a task carried out in the public interest (Art. 6(1)(e)); for a company often legitimate interest (Art. 6(1)(f), with a balancing test) or a contract (Art. 6(1)(b)). The assistant is not meant for special categories of data (Art. 9): say so to visitors.
- [ ] **Data processing agreement** with the AI model provider: purposes, sub-processors, no use of your data to train models, deletion of what the provider keeps.
- [ ] **Transfers outside the EEA**: where the provider processes data; adequacy decision or standard contractual clauses; prefer EU regions or a model on your own servers when possible.
- [ ] **Record of processing activities** (Art. 30) updated.
- [ ] **Vendor details** filled in (**Settings → Vendor details**: who supplies and runs the installation, contacts, support period, hosting provider and country), for the record of processing and tenders.
- [ ] **Retention** decided and set in **Settings**; backup retention known.
- [ ] **Privacy notice** updated (see the template below) and linked in the widget.
- [ ] **AI transparency**: the default disclaimer, or your own, in every assistant.
- [ ] **Masking** turned on; choices made on attachments, voice input and memory.
- [ ] **Data protection impact assessment** (Art. 35): assess whether it is needed. Points to weigh: new technology (AI), the number of people concerned, signed-in services handling personal data, possibly vulnerable people, the national authority's list of processing that requires one.
- [ ] **Access**: personal accounts (password with two-step verification, or single sign-on with multi-factor authentication at your identity provider), smallest role for each person, periodic review; audit log checks of exports and erasures.
- [ ] **Procedure for requests** from the people concerned: who receives them, who erases or exports, within which time.
- [ ] **Data breach procedure** that includes this service and its technical support.
- [ ] **Operators instructed** not to ask for personal data they do not need ([operator guide](operator-guide.md)).
- [ ] **Cookie policy** lists the chat's local storage items.

## What the organization must decide

| Decision | Options | Where |
| --- | --- | --- |
| AI model provider and region, or a model on your own servers | Cloud provider with a DPA; local model; quotes only | **AI models**, with technical support |
| How long conversations are kept | Number of days | **Settings** |
| Masking of personal data | On / off per assistant | **Assistants → Edit** |
| Who can use the assistant | Everyone / only people signed in to the site | **Widgets → Edit** |
| Attachments, voice input | On / off per widget | **Widgets → Edit** |
| Long-term memory | On / off per assistant (signed-in users only) | **Assistants → Edit** |
| Shared computers | Keep the conversation in the browser, or only in the open tab | **Widgets → Edit** |
| Talking to a person, and where transcripts go | Console Inbox; help desk via webhooks | **Assistants**, **Webhooks** |
| Disclaimer and privacy notice link | Text and address | **Assistants**, **Widgets** |
| Confirmation of the privacy notice, and whether a new conversation or a search waits for it too | Off / on; **Also ask before**: a new conversation, a search (both off by default) | **Widgets → Edit** |
| Who has which role in the console | Owner, admin, editor, analyst, agent, viewer | **Team and sign-in** |
| Which knowledge is public and which reserved | Access tags per source | **Knowledge** |
| Server location, disk encryption, backups, logs | Per hosting | Technical support |

## Privacy notice template

A starting point for the section of your privacy notice about the assistant. Replace the parts in square brackets and adapt it with your DPO.

> **Virtual assistant**
>
> On this site you can use a virtual assistant based on artificial intelligence, which answers using the content published on the site. Its answers are generated automatically and may contain errors: check important information on the pages it cites.
>
> **Data processed.** The text of your questions and of the answers, the address of the page you are writing from, and a random identifier saved in your browser [if you are signed in: your user identifier]. [If enabled: the files and images you attach.] Do not enter personal data you do not need, and in particular no health information, passwords or payment details. Some data, such as e-mail addresses and phone numbers, is hidden automatically.
>
> **Purpose and legal basis.** To answer your questions and improve the service [legal basis, for example: performance of a task in the public interest / our legitimate interest in offering an information service].
>
> **Recipients.** Your questions are processed by [AI model provider], which acts as a processor on our behalf [where it processes data; for transfers outside the European Economic Area, the safeguards in place]. [If you ask to talk to a person: our staff read the conversation.]
>
> **Retention.** Conversations are kept for [number] days and then deleted automatically.
>
> **Your browser.** The assistant uses no cookies. It keeps in your browser's local storage a random identifier, the reference to your conversation and a few settings needed for it to work (for example the language you chose and whether you confirmed reading this notice). [On shared computers they are deleted when you close the tab.]
>
> **Your rights.** You can delete a conversation from the assistant at any time. To access or erase your data, or for any other right under the GDPR, contact [controller's contact] or our data protection officer at [DPO contact]. You can also lodge a complaint with [supervisory authority].
