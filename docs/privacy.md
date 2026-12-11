# Privacy and data protection

What m-ai-a stores, where personal data goes, how long it is kept and
how to answer requests from the people it is about. Written for the team that
runs it and for the privacy, security or procurement review of a customer.
Under the GDPR the organization that deploys m-ai-a is usually the
controller; the hosting and model providers it configures are its processors.
This page describes the software; it is not legal advice.

## What is stored

Everything lives in the one Postgres database (and its backups). Nothing is
written to local disk besides logs and backups.

| Data | Contents | Personal data |
| --- | --- | --- |
| Conversations and messages | Questions, answers, citations, tool calls, feedback and comments, handoff reason and summary, page context (the page's address without its query string or fragment, title, locale, the browser time zone, attributes the site passes) | Whatever visitors type; the subject id (`anon:<random>` or `user:<your id>`) |
| Attachments | Images and files (PDF, Word, text) visitors attach when a widget allows it, and the text read from the files | Whatever the image or file contains |
| Answer events | What was streamed while each answer was written (its text in pieces, the sources found, tool calls, how it ended), so a stream can resume; and per answer its timings and the model used | The answer's text, which the message also holds; timings hold no text |
| Long-term memory | Short facts about signed-in users (off by default) | Yes, by design; visible to and erasable by the user |
| Searches | Text of `POST /v1/search` and help center search queries and result counts, for Insights | Query text only; no subject id |
| Topic reports | Groups of similar questions with a few example questions | Example question text |
| Knowledge | Documents, passages and their vectors | Only what your sources contain |
| Console users and audit log | Name, e-mail, role, when the person last signed in, and with single sign-on the identity the provider gave (issuer and subject). With the console's own passwords: the password as an argon2id hash (with who issued the link that set it), and the two-step verification data: the authenticator secret (encrypted with `SECRET_KEY`), passkeys (public key, the name the person gave it, when it was last used) and recovery codes (a keyed hash, marked when used), each kept until it is replaced or removed, the second factor is reset or the account is deleted. Set-password and invitation links (a hash of the link's token, who created it, when it expires: 30 minutes, an invitation 72 hours), deleted by the hourly clean-up once used or expired. Sign-ins between the password and the second factor (a hash of their token, the address as an HMAC, the number of wrong codes), which expire after 5 minutes and are then deleted by the hourly clean-up. Open sessions with IP address and browser, until sign-out or until they expire (`CONSOLE_SESSION_HOURS`, 12 hours by default) and the hourly clean-up runs. Sign-ins and admin changes in the audit log, with IP, user agent and a redacted request body (`AUDIT_RETENTION_DAYS`, 400 days by default). Failed sign-in counters keyed by an HMAC of the e-mail and of the address (never either itself), removed 7 days after the last attempt | Staff data |
| Rate-limit counters | Counters keyed by an HMAC (keyed from `SECRET_KEY`) of the subject id or IP address | No plain IP addresses; the keyed hashes are kept at most 2 days |
| Usage ledger | Per tenant, widget and UTC day: model tokens in and out and the number of answers | No identifier: no text, no conversation or message id, no subject id |

**The usage ledger survives deleting a conversation.** Deleting a conversation (the visitor in the widget, the
console, an erasure request or the retention period) deletes its messages, answers and events, but not the day's
totals it added to the usage ledger: a widget's daily token budget and the usage figures count tokens that were
spent, and a visitor deleting their conversations must not get the budget back. The ledger holds only those numbers
per widget and day: no identifier of a visitor and nothing of what was asked. On a day when a single visitor uses a
widget, that day's totals are their use, so someone who knows from other records who it was can link the numbers
to them.

**Masking.** With *Mask personal data* on (per assistant, under *Behavior*; off by default), e-mail addresses
(also with accented letters or other alphabets), Italian tax codes (*codice
fiscale*, also with letters in place of digits), Italian VAT numbers
(*partita IVA*, 11 digits with a valid check digit, optionally after `IT`),
phone numbers (8 to 15 digits, including Italian mobiles and landlines with
`+39`, `39`, `0039` or no prefix), card numbers (Luhn-checked) and IBANs
(mod-97, with their country's length) are replaced before a question, feedback
comment, search or memory is stored, and in the text of a file attached while
masking is on. A detail also counts when joined to other text by `_`, `-`, `.`
or `/` (`RSSMRA80A01H501U_doc.pdf`), glued to its label (`tel3331234567`,
`IBANIT60…`) or, if shaped like a phone number, to `al`, `allo`, `alla`, `n`,
`nr`, `num` or `WA` (`al3331234567`, also with a year or another number after
it: `al3331234567/2024`; unless a reference or technical word comes before;
a code glued to one stays, and a number after it counts on its own:
`nr12345678 3331234567`; an IBAN to any word: `contoIT60…`), written with no-break or thin spaces, Unicode dashes or full-width characters, spaced or
boxed (`R S S M R A…`, `R|S|S|…`), or split by one line break (a card number
too); the text around it is kept as it was.
A run of more than 15 digits is split at spaces, `/` and `-` into numbers
(`3331234567/0612345678` is two phone numbers). A card number is found
anywhere in a run of digit groups (13 to 19 digits, 15 to 19 in one group),
unless the groups form a phone number. A bare number of 8 to 15 digits counts
as a phone number, except as below.

**What stays visible.** A number right after a reference word or a technical
word, unless a phone word (`tel`, `cellulare`, `WhatsApp`…) is nearer to it:
the nearest word decides, and the words before the first number of a list
count for the whole list (`pratiche 12345678, 87654321`). A number shaped like
an Italian mobile or landline (`333…`, `06…`) is a phone number there too
(`S/N 3331234567`), also among short numbers split by spaces, `-`, `/` or `.`
(`modello 730 3479876543`, `modello 730/3479876543` and
`versione 2 3479876543 3` become `modello 730 [phone]`, `modello 730/[phone]`
and `versione 2 [phone] 3`). After a plain `numero` or `n.`, an
international number with `00` is one too (`n. 0041791234567`); `mio numero`
and `al numero` are phone words. After `matricola` only the first number is
the matricola: a number after it counts on its own
(`matricola 12345678 87654321` becomes `matricola 12345678 [phone]`; a
matricola shaped like a phone number, or in groups with the number after it,
is still masked; `matricole` names a list).
Codes with letters glued to digits stay
(`CIG ZA03123456`, `AB0612345678`). The full lists are in `src/lib/pii.ts`:

- references: `pratica n. 12345678`, `protocollo`, `fattura`, `ordine`, `CIG`,
  `ticket`, `case`, `order`, `Aktenzeichen`, `matricola`… (plurals too);
- technical identifiers, for IT and industry: serial numbers (`seriale`,
  `numero di serie`, `serial`, `S/N`, `SN`, `Seriennummer`), part numbers
  (`P/N`, `part number`, `codice articolo`, `SKU`), lots (`lotto`, `lot`,
  `lote`, `batch`), assets (`asset`, `cespite`, `inventario`, `inventory`),
  firmware and versions (`firmware`, `FW`, `build`, `versione`, `version`,
  `release`, `rev.`), models (`modello`, `model`) and incidents (`incident`,
  `issue`), also written in groups or with dots (`S/N 1234-5678-9012`). A
  number that passes the card check is still masked as a card
  (`S/N 4111111111111111` becomes `S/N [card]`). `IP`, `porta` and `port` are
  not in the list: ports are too short to be taken for phone numbers.

Also left alone: years and their ranges (`2025-2026`), dates and date ranges,
times (`08.30-12.30`), amounts (`1.234.567`; `12.500` with `€` or `euro` next
to it or joined to another amount, `1.000-2.000`), IPv4 addresses
(`192.168.1.1`, `10.0.0.0/24`), version numbers like `10.0.26300.1234` or
`Chrome 120.0.6099.109` (others after a word such as `versione` or `build`),
references with a year (`2024/0012345`, `123/2024`; `3331234567/2024` is a
phone number), ISBN or EAN codes and image names such as `logo@2x.png`.

It is pattern based: a safety net, not a guarantee. Images are not changed.
Known gaps: a phone number in groups of three with dots (`347.123.456`), after
a year and `/` (`2024/3331234567`), inside 16 or more digits with no separator
(`0612345678901234`), glued to any other word (`Mario3331234567`), or foreign
without `+` right after a reference or technical word (also with `00`, except
after `numero` or `n.`) stays, and so does an e-mail with spaces around `@`
(`mario @ comune.it`).
Some other numbers are masked: of 8 to 15 digits as phone numbers (account
numbers, PINs, dates written as `01011980`, an 11-digit number that is no
valid partita IVA, a reference after a phone word such as `al n. 12345678 del…`
or `il mio numero cliente 12345678`, a reference padded with zeros to 11 or
more digits after `n.`: `n. 00123456789`, a matricola shaped like a phone
number: `matricola INPS 0612345678`, a second number after a matricola:
`matricola 12345678 87654321`), the digit after a landline or a `+` number
among short numbers (`versione 2 06 12345678 3` becomes `versione 2 [phone]`),
and serial or part numbers that pass the card check as card numbers, also
after their word.

Every prompt is masked the same way when the assistant masks: answers in the
widget, previews in the console, evaluations, the MCP `ask` tool, query
rewriting, follow-up suggestions, handoff summaries and reply drafts. This
covers the visitor's messages, replies written by people on the team (they
often repeat the visitor's details), the page context (address, title,
attributes), memory facts, attached files (names, and the text that fits in
the prompt) and what page tools return, also those saved before masking was turned on (memory is per
user, shared by all assistants). The assistant's own earlier answers, the
sources and the results of actions and MCP tools are given as they are. As
team replies are masked for the model, it cannot repeat contact details a
team member wrote; the visitor sees them as written. The model is told about
placeholders when masking ran, or when text given to it holds one exactly as
the masker writes it (`[email]`…), left from when masking was on.

In both cases an action, MCP tool or page tool called with a placeholder in
its arguments is not run. Square brackets count, and there catching every
placeholder comes first: the placeholder names, their English and Italian
synonyms and short forms (`[e-mail]`, `[mail]`, `[PEC]`, `[tax id]`, `[CF]`,
`[P. IVA]`, `[phone number]`, `[tel]`, `[cellulare]`, `[carta]`, `[conto]`), in
any case or spacing, with `_`, Unicode dashes or invisible characters,
full-width or other brackets, HTML entities (`&#91;email&#93;`) or
URL-encoding (also repeated); with an owner, a number or a note (`[your
email]`, `[email del cittadino]`, `[EMAIL_1]`, `[email hidden]`, `[telefono per
privacy]`, `[REDACTED: email]`, `[e-mail omessa]`); the entity names of
common masking tools (`[IT_FISCAL_CODE]`, `[CREDIT_CARD]`); one of two
names (`[telefono/cellulare]`, `[email o telefono]`); and `[redacted]`,
`[hidden]`, `[omesso]`, `[oscurato]`, `[PII]` alone. So a label such as
`[CF]` in a tool argument is refused too. Markdown counts only where Markdown
puts it: link text before `](` and an address, `#` or `/`
(`[Email](mailto:…)`), before `][` and a numeric or defined reference id
(`[email][1]`, also that id itself), and a reference definition with an
address at the start of a line (`[pec]: mailto:…`); before any other `:`,
`(` or `[` it is a placeholder (`[email]: x`). `<email>`, `{email}`,
`{{email}}` and XML tags are ordinary text. The model is told the detail was
hidden for privacy and points the visitor to the official form or channel.
Otherwise such text is ordinary data and the call runs.

**Page addresses.** The widget may send the address of the page the visitor
is on. The server keeps only its origin and path: the query string and the
fragment are dropped before the address is stored or given to the model,
because on many portals they carry record ids or tokens
(`servizio.php?pratica=123&token=…`). The path is stored as sent, like the
page title and attributes (they also go to the `handoff.requested` webhook);
with masking on a model sees them masked, also a detail URL-encoded in the
path, once or more (`mario%40example.com`, `mario%2540example.com`).
Addresses and titles are full of ids, so there a number is masked as a phone
number only when written like one (after `+`, after `00` and a country code
with 11 digits or more, or in groups split by spaces, dots or brackets) or
after a phone word (`tel 0612345678`); zero-padded ids (`/pratiche/00012345`)
stay. Still avoid personal data in paths.

**Encryption.** Secrets (provider keys, tool and webhook secrets) are encrypted
with AES-256-GCM; admin keys are stored as hashes. Conversation text is not
encrypted by the application: use encryption at rest of the disk or the
managed database. All traffic to the server is HTTPS (Caddy or your ingress).

## In the visitor's browser

The widget sets no cookies and uses no other browser storage than `localStorage` and `sessionStorage`. Its items are
named `m-ai-a:<widget id>:<name>`, except the hint's. "The widget's storage" below is `localStorage`, or
`sessionStorage` (gone when the tab closes) when the widget keeps the conversation only in the open tab
(*Widgets → Edit*, `features.storage: "session"`, or `data-storage="session"` on the page); switching to it deletes
what the widget kept in `localStorage`, except the two `mark:` items. Where the browser blocks storage or refuses
to write (for example when it is full), the widget keeps what it needs in memory for the page only.

| Item | Where | What it holds, and why | How long |
| --- | --- | --- | --- |
| `anon` | The widget's storage | A random anonymous id (the visitor's subject id is `anon:` followed by it), so the visitor finds their conversations again | Until the visitor clears the site's data; removed when the page identifies a signed-in user and when it signs the visitor out |
| `session` | The widget's storage | The anonymous session token, with its expiry, subject and language, so a new page does not start a new session | Valid for `SESSION_TTL_SECONDS` (12 hours by default), then replaced at the next use; removed when the server refuses it and at sign-out. Never stored for signed-in users: their tokens come from your site |
| `who` | The widget's storage | Whose items these are: `a` (anonymous) or `u` (signed in) followed by a short tag computed from the subject id (not the id itself), `r…` after a refused sign-in, `x` after a sign-out, so the next person on a shared browser never sees the previous one's conversation | Until the visitor clears the site's data; replaced when someone else uses the widget in this browser |
| `conversation` | The widget's storage | The id of the open conversation | Until the visitor starts a new chat or deletes it, or someone else uses the widget in this browser |
| `handoff` | The widget's storage | An open request for a person: the conversation id, the last event seen, the number of unread replies and when it was last active, so the next pages keep following the replies (the unread badge) | Removed when the request is over; forgotten 24 hours after its last activity |
| `notices` | The widget's storage | The notices the chat showed in the last 5 conversations (at most 20 each) that are not stored with the messages, such as the confirmation of a request for a person: the notice's text and the message it follows | Kept for the last 5 conversations; removed when someone else uses the widget in this browser |
| `privacyAck` | The widget's storage | Only when the widget asks for the acknowledgement of the privacy notice: the version acknowledged and when (`<version>,<time>`) | Until the visitor clears the site's data; asked for again after the days set and when the notice changes; removed when someone else uses the widget in this browser |
| `lang` | The widget's storage | The language the visitor chose in the chat's menu (only when they choose one) | Until the visitor clears the site's data; removed when someone else uses the widget in this browser |
| `mark:<answer id>` | The widget's storage, and `sessionStorage` for this tab | The last event of an answer this browser, and this tab, has handled (`<number>,<time>`), so a reload neither shows nor runs it twice | Once an hour old, deleted the next time the chat loads on a page of the site |
| `mark:<answer id>:<call id>` | `localStorage`, whatever the setting | That a tool of your page, called by an answer, was started or answered in this browser (`r` or `a`, and the time), so a reload or another tab never runs it twice | Once an hour old, deleted the next time the chat loads on a page of the site |
| `m-ai-a:teaser:<widget id>` | `sessionStorage` | `1` once the hint message next to the button was shown or the chat was opened, so the hint shows once per tab. Written when the chat opens even if the widget has no hint message. A rotating hint (1.0.47) writes it when the visitor closes it, clicks it or opens the chat: it then stops for the tab, and the button's moving image with it; a hint shown once (also a suggested question alone) writes it when it shows, one shown on hover does not. A paused widget shows no hint and writes it only when the chat opens | Until the tab closes |

Items a version before 1.0.45 kept under the project's former name are moved to these names once, when the page loads (until 1.0.48).

None of them holds what the visitor wrote. They are needed for the service the visitor asks for (keeping their
conversation, following a request for a person, not running a step twice), which is why most sites list them as
strictly necessary rather than asking for consent; check with your own policy.

## Where data goes

Data leaves the server only to the services you configure.

| Recipient | What it receives | When |
| --- | --- | --- |
| Model providers (Anthropic, or any OpenAI-compatible API: OpenAI, Azure OpenAI, OpenRouter, a local model) | Assistant instructions, the conversation, retrieved passages, page context, the current date and time, attached images and the text of attached files, tool results, memory facts | Every answer; questions to the fast model for guardrails and query rewriting when those are on; questions to group them into topics when Insights topics run |
| Embeddings provider (`EMBEDDINGS_*`) | Knowledge passages; visitor questions and searches | Indexing and each search. With `LOCAL_EMBEDDINGS=1` the model runs on the same server and nothing leaves it |
| Reranker (`RERANK_*`) | The question and candidate passages | Each search, when configured |
| Your HTTP actions and MCP servers | The arguments the model fills in for a tool call | When the assistant calls that tool |
| Your webhooks | Event payloads; `message.completed` and `handoff.requested` include the question, answer or transcript | On each event you subscribed to |
| OpenID Connect provider | Standard sign-in requests for console users | Console sign-in |
| OpenTelemetry collector (`OTEL_EXPORTER_OTLP_ENDPOINT`) | Ids, model names, token counts and timings; no message text | When tracing is on |
| Off-site backup storage | Full database dumps | Daily, when configured |

Choose providers and regions to match your data residency needs; every model
setting accepts a base URL, so EU endpoints or self-hosted models work without
code changes. Each model, the embeddings and the reranker carry a `region`
(`eu`, `non_eu`, `unknown`): the default for their address, or what the
operator set ([configuration](configuration.md#where-a-model-processes-the-data)).
The vendor settings (*Settings → Vendor details*) record who supplies and runs
the installation and the hosting country, where models on your network process
the data ([API](api.md#vendor-settings)). The usage export (*Overview → Export*,
[API](api.md#usage-export)) holds counts, tokens and costs per period and per
assistant, widget or model, and no visitor text. Most model APIs do not train on API traffic by default; confirm
the terms of the providers you use.

The list of processors for your deployment is these rows, filled in with the
providers you configured: hosting (for example the cloud running the server
and the database), each model provider, the embeddings and rerank providers if
they are separate, and the backup storage.

## How long it is kept

| Data | Kept |
| --- | --- |
| Conversations, messages, attachments, live events | The tenant's *retention days* (`PATCH /v1/admin/settings` `retentionDays`, or *Settings* in the console; owners only), else `DEFAULT_RETENTION_DAYS`; `0` keeps them. Counted from the last message |
| Streamed pieces of an answer's text | 1 hour after the answer ended (the message keeps the full text; only how many pieces there were stays, for the run inspector). The answer's other events follow the conversation |
| Long-term memory | The same period, counted from the fact's last use |
| Searches and topic reports | The same period |
| Usage ledger | The same period, in whole UTC days (a day goes once it ended before the period); `0` keeps it. Kept when a conversation or a widget is deleted, deleted with its tenant |
| Attachments uploaded but never sent | 24 hours |
| Audit log | `AUDIT_RETENTION_DAYS` (default 400) |
| Rate-limit counters | 2 days |
| Finished background jobs | 30 days |
| Backups (single-server install) | 14 days on the server; 35 days in Oracle Object Storage with the off-site script (`KEEP_DAYS`) |

Expired data is deleted permanently by an hourly job, not hidden. Data deleted
from the database stays in backups until those expire.

## Requests from visitors and users

| Request | How |
| --- | --- |
| Access or portability (Art. 15, 20) | `GET /v1/admin/conversations/export?subjectId=user:123` returns every conversation of that subject as NDJSON, with when and which version of the widget's privacy notice they acknowledged in it (`privacyAcknowledgedAt`, `privacyAckVersion`); `GET /v1/admin/subjects/{subjectId}/memories` returns what assistants remember. Signed-in users can see their memory in the widget |
| Erasure (Art. 17) | `DELETE /v1/admin/subjects/{subjectId}` deletes all their conversations (with messages, attachments and events) and memories. Visitors can delete a conversation themselves in the widget, and users can erase their memory |
| Rectification (Art. 16) | Users correct a remembered fact by telling the assistant, or delete it; conversation history is a record and is not edited |
| Objection or restriction | Delete the subject's data, or stop sending their identity token so they chat anonymously |

For anonymous visitors the subject id is the random id in their browser
(`anon:…`), visible in the console's conversation view; ask them for a
conversation link or the time of the conversation to find it. Copies already
sent to webhooks, tools or your help desk are not reachable from here: erase
them there too. Every export and erasure is recorded in the audit log.

## Checklist before going live

- Pick retention days for each tenant; the default keeps conversations.
- Turn on *Mask personal data* (assistant settings, *Behavior*) for assistants where visitors may type such data.
- Mention the assistant, the model providers and the retention in your privacy notice, and label the assistant as AI (the widget's disclaimer text is configurable; without one, the widget shows its own short notice in the visitor's language, e.g. "AI answers can be wrong. Check important information."). Under every answer, after the assistant's name, the widget always shows a small fixed "AI" tag in the visitor's language (not configurable); replies by people on the team carry their name instead.
- If your notice should be read before the first question, switch on the acknowledgement (widget settings, next to *Privacy notice*; `theme.privacyAck`, [api.md](api.md#privacy-acknowledgement)). Visitors see a short text with the link and an "I have read" button, once per visitor and widget, and again from every visitor when the notice address or any text, in any language, changes (also a fix of a typo; optionally after a number of days). Until then the server stores none of the visitor's questions, requests for a person (with their reason), messages to the person handling the conversation or files they upload (before 1.0.46 a file was stored, and deleted unsent after 24 hours): they get the same refusal (`428 privacy_ack_required`). Searches (`/v1/search`, and the help center's, `/v1/help/articles?q=`) and new conversations wait for it only where the widget is set so (*Also ask before*, `theme.privacyAck.alsoBefore`; both off by default: your DPO decides). A server rolled back to 1.0.45 does not know this setting: there searches and new conversations do not wait, and saving the widget there, in its console or through the API, removes the setting, so set it again after upgrading. Left off, a search is handled as without the acknowledgement: its text is kept for Insights (masked when the assistant masks personal data) and, when they are configured, sent to the embeddings provider and the reranker, as in the tables above; and the `title` an API client may give a new conversation (`POST /v1/conversations`) is stored as sent. The widget sends no title, and starts a conversation only with the first question or request for a person, after the acknowledgement. It is an acknowledgement, not a consent: it is no legal basis for processing. Each conversation records the time the server received the acknowledgement for it (`privacyAcknowledgedAt`): the widget sends the acknowledgement kept in the browser when it starts each conversation, so this is when the conversation started with it, not when the visitor read the notice. The moment a visitor first gives it in their browser is not stored on the server, and a time sent by the browser is never used. The text can be written per language and can link more pages; a variant for minors is a text the admin pastes, as approved by the DPO. The AI notice stays visible under the input box.
- List the processors above in your records and sign their data processing terms.
- Have your DPO review the notice and this processing, then confirm it in the widget's readiness check. A change to a setting that changes the processing opens the review again ([operations.md](operations.md#readiness-check) lists them), including another website the widget runs on and switching feedback comments (free text kept with the message) on or off: a safe default until your DPO decides these need no new review.
- Keep `OUTBOUND_ALLOW_PRIVATE_NETWORKS` off unless tools must reach internal hosts.
- Give console roles that only read what each person needs (see [access.md](access.md)), and review the audit log of exports and erasures.
- Turn on off-site backups with a lifecycle rule, and test a restore ([operations.md](operations.md#backups-and-restore)).

See also [security.md](security.md) for the threat model and controls.
