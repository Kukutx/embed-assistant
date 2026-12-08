# Channels beyond the widget

A **channel** puts the assistant on a messaging service: people write to your organisation's WhatsApp number or Telegram bot, the assistant answers there, and a request for a person reaches the same **Inbox** as the website's. A channel is a widget of kind `channel`: its assistant, language, daily budget, retention and the Insights widget filter work as for a website widget, and its conversations are ordinary conversations.

Nothing more is installed: the adapters are part of the server, and a channel exists only once someone creates a channel widget and switches its connection on (it is off by default). The server needs the public HTTPS address the widget already needs (`PUBLIC_BASE_URL`, with a certificate from a public authority) and outgoing HTTPS to the provider. It works the same whether you or the customer runs the server.

- [How it works](#how-it-works)
- [Connect a channel](#connect-a-channel): [WhatsApp](#whatsapp), [Telegram](#telegram), [the simulator](#the-simulator)
- [What a person sees](#what-a-person-sees)
- [Handoff to the team](#handoff-to-the-team)
- [Privacy and data](#privacy-and-data)
- [API](#api)
- [Add a provider](#add-a-provider)
- [What is not in this version](#what-is-not-in-this-version)

## How it works

```text
provider ──call──▶ /v1/channels/{widgetId}/webhook ──verify, store──▶ 200
                                                        │
                    channel worker (every server process, one thread at a time)
                    ├─ asks the waiting messages as one question (same code as the widget)
                    ├─ turns what the conversation stores into outgoing texts
                    └─ sends them in order, with retries and the provider's limits ──▶ provider API
```

- **Store, answer the provider, then work.** Each call is checked first (a signature or a secret token: 401 when it does not match, before anything is stored), every message becomes a row unique by the provider's message id (a repeated call is dropped; rows stay 8 days, longer than providers repeat calls), and only then the provider gets its 200.
- **Never lose, rarely repeat.** Every incoming message and every outgoing text is a row before anything is done with it. The worker reads what is stored; a signal (a call, a finished answer, a conversation event) wakes it at once, and a sweep every minute catches what a signal missed. A crash between sending and recording "sent" can send one text twice; nothing is lost.
- **Several server processes** share the work: each thread (one person on one channel) is worked on by one process at a time under a lease.
- **The core names no provider.** An adapter (`apps/server/src/channels/adapters/`) is the only part that knows one: it checks calls (`verify`), reads them (`parse`), sends one text (`send`) and says what the channel carries (`capabilities`: longest text, markup, reply window, buttons, rate). See [Add a provider](#add-a-provider).

The waiting times are named constants in `apps/server/src/channels/timing.ts`:

| Rule | Value |
| --- | --- |
| Several short messages are one question: asked after this much quiet, or this long after the first | 2 s, 6 s |
| A conversation ends after this much silence (unless a handoff is open); the next message starts a new one | 24 hours |
| A handoff with no message from either side returns to the assistant by itself (recorded in the audit log as `conversations.release` by the system actor `channels`) | 72 hours |
| A question the server refuses (busy, restarting) is asked again; after this long one line asks to try later | 1 minute |
| A failed send is tried again after 10 s, doubling up to 1 hour; after 12 tries it fails | |

## Connect a channel

In the console: **Channels → New channel** (name, assistant, language, channel), then **Set up**. The same through the API: `POST /v1/admin/widgets` with `kind: "channel"`, then `PUT /v1/admin/widgets/{id}/channel`. The form is drawn from the adapter's field list (`GET /v1/admin/channels/adapters`), so every adapter gets the same page.

- Secrets (tokens, app secrets) are write-only: the API says only whether each is set, the audit log redacts them, and they are stored encrypted with `SECRET_KEY` (rotated by `rotate-secrets` like every other secret).
- A channel cannot be switched on while a required field is missing (409 `missing_fields`).
- **Address to paste at the provider** is `PUBLIC_BASE_URL/v1/channels/{widgetId}/webhook`; it must be the server's public HTTPS address.
- **Check connection** asks the provider whether the settings reach it; **Send a test message** sends one text to an address now.
- The connection shows the last message in and out, the last error, the messages sent this month (providers may bill past a free number) and the texts waiting for the person to write again.
- A channel widget is for everyone: nobody signs in to the site on a messaging service, so `access: "signed-in"` is refused (400 `channel_access`). Its allowed websites, look and start screen are not used.
- **Readiness check.** A channel widget's [readiness check](operations.md#readiness-check) has a `channel` item instead of allowed websites: `not_connected`, `secrets_unreadable`, `missing_fields` (`params.fields`), `not_https` (`PUBLIC_BASE_URL` is not https) or `off`. The other items apply as for a website (privacy notice, retention, handoff with someone in the Inbox, the AI notice…), and the data-protection review covers the channel's provider: connecting one, or changing it, opens the review again.

### WhatsApp

The adapter speaks Meta's **WhatsApp Cloud API** format, so it serves a company's own Meta app, a partner gateway that speaks the same format, or a Tech Provider set-up: the provider's address, the API version, the send path, the token's header and the way calls are checked are settings.

| Field | What to enter |
| --- | --- |
| Phone number ID | The number's ID in WhatsApp Manager (not the phone number) |
| Access token | A system user's permanent token with `whatsapp_business_messaging`, or the gateway's API key |
| App secret | The Meta app's secret: Meta signs each call with it (`X-Hub-Signature-256`) |
| Verify token | Made by the server: paste it at Meta with the callback address |
| How calls are checked | `signature` (Meta) or `header` (a gateway that sends the verify token in a header you name) |
| Provider address, API version, send path, token header | Defaults: `https://graph.facebook.com`, `v24.0` [U: use a version Meta lists as current; Meta retires versions], `{version}/{phoneNumberId}/messages`, `Authorization` (sent as `Bearer <token>`; another name sends the token as it is) |

At Meta: in the app's **WhatsApp → Configuration**, set **Callback URL** to the address above and **Verify token** to the server's, press **Verify and save** (Meta calls the address with `hub.challenge`; the server answers it only with the right token), and subscribe to the **messages** field. Several numbers in one Meta app call the same app-level address: give each number its own channel and set a per-number callback override at Meta [U: check the current Meta option], or the server reads only the messages of the number the channel names.

Limits and facts (the adapter's capabilities; [U] marks what was not verified on a real account):

- 4,096 characters per text; bold and italic as `*…*` and `_…_` [U]; links stay as addresses, previews off.
- **Reply window:** 24 hours from the person's last message. A reply after it (Meta error 131047) is kept and sent when the person next writes; the inbox says "waiting for the person to write again". Paid notifications that reopen a chat are not in this version.
- About 60 messages per second per connection and one per second per chat [U: the throughput depends on the number's tier]; Meta's rate errors are tried again later.
- Price in Italy from 1 October 2026 [U: rates change every quarter]: each number has 1,000 free service replies a month, then about €0.0248 each; without a payment method delivery stops past the free replies.

### Telegram

| Field | What to enter |
| --- | --- |
| Bot token | From **@BotFather** (`/newbot`). Paste it in the console only, never in a chat or an e-mail |
| Webhook secret | Made by the server and never shown: Telegram sends it back in `X-Telegram-Bot-Api-Secret-Token` with every call; calls without it are refused |
| Bot API address | `https://api.telegram.org`, or your own Bot API server |
| Answer in groups | Off by default: private chats only. On: in groups the bot reads only messages that mention it or reply to it (keep the bot's privacy mode on at BotFather) |

Press **Register at the provider**: the server reads the bot's name (`getMe`) and sets its own address with `setWebhook` (the secret token, `allowed_updates: message, callback_query`, one call at a time so a chat's messages arrive in order). Never long polling on a shared server.

- Texts up to 4,096 characters, split between paragraphs; formatting with `parse_mode` HTML (`<b>`, `<i>`, `<s>`, `<code>`, `<pre>`, `<a href>`), everything else escaped; link previews off.
- `/start` (the chat's start button) and `/help` get the greeting with the assistant's suggested questions as buttons; a button carries an opaque id (`c_…`), never the person's words, and is answered in the webhook's own answer (`answerCallbackQuery`).
- Repeated updates are dropped by `update_id`.
- Telegram documents about 30 messages per second per bot and one per second per chat [U: check the current figures]; the worker keeps both, and on a 429 waits for `retry_after`.
- No reply window: replies are sent whenever they are ready. A person who blocks the bot (403) receives nothing more until they write again.
- Telegram's servers and their location are Telegram's [U]: Telegram is a sub-processor of the channel (see [Privacy and data](#privacy-and-data)). For public bodies it is one option among others, not a default.

The Telegram adapter carries over the owner's Telegram bot (gram-tg): the constant-time secret check, `setWebhook` with `allowed_updates` and one connection, link previews off, the outbox ordered per chat with 10 s × 2ⁿ backoff up to an hour and 12 tries, 400/401/403 as permanent failures and 429 waiting for `retry_after`.

### The simulator

A channel with no outside account, for demos and tests: **Try it** in the console writes as from a phone (`POST /v1/admin/widgets/{id}/channel/simulate`) and shows what the assistant sent back. Its settings play any channel's capabilities (markup, longest text, reply window, buttons). A test can also call the webhook itself: `POST /v1/channels/{widgetId}/webhook` with `X-Simulator-Signature: sha256=<hex HMAC-SHA256 of the body with the channel's signing secret>` and `{"messages":[{"id":"…","from":"+39…","name":null,"text":"…","kind":"text"}]}` (`kind`: `text`, `start`, `choice`, or a kind it does not read: `image`, `audio`, `video`, `file`, `location`, `contact`, `sticker`, `other`).

## What a person sees

Each visitor-facing feature as text (direction rule 7, "what a text-only client shows"):

| Feature | On a channel |
| --- | --- |
| AI notice | The first answer of each conversation starts with the assistant's notice (or the built-in one) and, under it, the widget's privacy notice address. The greeting is not sent when the person wrote first |
| Answer | Whole, when complete (no streaming); one message whenever it fits, split between paragraphs otherwise. Markdown becomes the channel's markup; tables become lines (`• heading: value · heading: value`) |
| Sources | Under the answer, in the same message: at most three lines `n. title: address` (a link on Telegram); a source without an address shows its title. The `[n]` marks stay. Off when the widget's **Show sources** is off |
| Suggested questions | On a start (`/start`): buttons with opaque ids; without buttons, a numbered list and "Reply with the number of your choice" |
| Follow-up suggestions, feedback, page tools | Not on channels |
| Action asking for confirmation | Declined at once (no two-minute wait); one line says the step can be completed on the website |
| Handoff | The handoff message, in the same message as the answer |
| Failed answer, restart in the middle | One line: the answer failed, write again |
| Server busy or restarting | The question waits and is asked again; after a minute one line asks to try later |
| Over the daily budget, no model | Quotes from the sources, as in the widget |
| Image, voice note, file, position, contact | One polite line per conversation for each kind (in the person's language when the conversation shows it, else the widget's) |
| "STOP" (or the language's word) | One line confirms; nothing more is sent until the person writes again |

## Handoff to the team

- A request for a person (the assistant's handoff tool, or a person in the Inbox replying first) works as in the widget: the conversation shows in **Inbox**, marked with the channel in place of "anonymous".
- A person's reply starts with their display name (`Giulia: …`). While a person handles the conversation, the person's messages go to them, without an AI answer.
- When the conversation returns to the assistant (hand back, resolve, or 72 hours with no message from either side), one line says so.
- The Inbox shows the person's number to those who may reply (`conversations:reply`), the state of each outgoing text (`waiting`, `sent`, `failed`, `kept` until the person writes again), and "waiting for the person to write again" when the reply window closed. **Channels → Find a person** searches by number.

## Privacy and data

- **Where the number is.** The person's address at the provider (phone number, chat id) and display name are stored in one table (`channel_threads`). Their conversations' subject is `channel:<thread id>` of kind `anonymous` with access `public`: webhooks, exports, actions, MCP servers and Insights never carry the number. Actions for signed-in users are never offered on a channel.
- **Retention.** Conversations follow the tenant's retention; outgoing texts go with their conversation; incoming rows keep only the provider's message id once their text is in the conversation and are deleted after 8 days; a person's thread (their number) goes once their conversations have and nothing happened for the retention period.
- **Erasure.** `DELETE /v1/admin/subjects/channel:<thread id>` (or **Channels → Find a person → Erase**) deletes the conversations, the number and every incoming and outgoing row.
- **Sub-processors.** The provider (Meta for WhatsApp, Telegram) receives every message both ways and keeps them by its own terms (Meta: up to 30 days [U], storage selectable in Germany per number). Name it in the privacy notice and the list of processors before switching a channel on; that is for your data protection officer, as is whether an impact assessment is needed.
- **Text for the privacy notice** (to adapt with your DPO): "If you write to us on WhatsApp/Telegram, your number (or account id), display name and messages are processed to answer you, by our assistant and, if you ask, by our staff. Messages pass through [Meta Platforms Ireland / Telegram], which processes them under its own terms. We keep conversations for [N] days. You can ask us to erase them at any time; write STOP to receive nothing more."

## API

All under the admin API (see [API](api.md)); every channel feature is an API, so another console can use it.

| Endpoint | What it does | Permission |
| --- | --- | --- |
| `GET /v1/admin/channels` | Every channel widget with its connection (`null`: not connected yet), in one answer | `config:read` |
| `GET /v1/admin/channels/adapters` | Adapters, their fields (`advanced` marks those rarely changed) and capabilities (`register`, `simulate`…) | `config:read` |
| `GET /v1/admin/widgets/{id}/channel` | The connection: settings, which secrets are set, generated values to copy, address to paste, missing fields, status | `config:read` |
| `PUT /v1/admin/widgets/{id}/channel` | Create or change it (`provider`, `enabled`, `settings`, `secrets`: a value replaces, `null` clears, left out keeps) | `config:write` |
| `POST /v1/admin/widgets/{id}/channel/register` | Set the server's address at the provider (Telegram) | `config:write` |
| `POST /v1/admin/widgets/{id}/channel/check` | Whether the provider is reachable with these settings | `config:write` |
| `POST /v1/admin/widgets/{id}/channel/test` | Send one text now (`to`, `text`) | `config:write` |
| `POST /v1/admin/widgets/{id}/channel/simulate` | Play an incoming message (simulator only) | `config:write` |
| `GET /v1/admin/channels/threads?address=` | Find a person by number or chat id (exact or last digits) | `conversations:reply` |
| `GET /v1/admin/conversations/{id}/channel?limit=&cursor=` | The person, `waitingForContact` and `failed` for the whole conversation, and a page of the outgoing texts with their state (`items`, `nextCursor`; oldest first); the number only for `conversations:reply` | `conversations:read` |
| `DELETE /v1/admin/subjects/channel:{threadId}` | Erase the person (adds `deletedChannelThreads`) | `conversations:delete` |
| `GET`/`POST /v1/channels/{widgetId}/webhook` | The provider's handshake and calls (no admin auth; checked by the adapter) | — |

`Widget` and `WidgetInput` add `kind` (`website`, default, or `channel`; set at creation); `GET /v1/admin/widgets?kind=` lists one kind. `AdminConversation` adds `channel: { provider, threadId }`. The public widget API (`/v1/widgets/{id}/config`, `/v1/sessions`) does not know channel widgets (404).

Errors carry a stable code for the console to translate: 409 `not_a_channel` (a website widget), `missing_fields` (`details.fields`), `secret_unreadable` (secrets saved under another `SECRET_KEY`: enter them again), `unknown_provider`, `not_simulator`; 400 with `details[].reason` `channel_setting`, `channel_secret`, `channel_provider`, `channel_access`; the provider actions answer `ok` with a `code` (`not_supported`, `not_https`, `unreachable`, `refused`, `window_closed`, `opted_out`, `missing_fields`) and the provider's own words in `detail`; the provider's call gets 401 (signature or token), 404 (unknown or disabled channel) or 503 (secrets unreadable: the provider tries again later).

## Add a provider

One file in `apps/server/src/channels/adapters/` that exports a `ChannelAdapter` (`channels/adapter.ts`), and one line in `adapters/index.ts`:

- `fields`: the connection's fields (`text`, `secret`, `url`, `number`, `boolean`, `choice`, `generated` made by the server, `readonly` learned at the provider); the console draws its form from them.
- `capabilities(conn)`: `maxText`, `markup` (`plain`, `stars`, `html`), `replyWindowHours`, `buttons`, `perSecond`, `perChatPerSecond`, `register`.
- `verify(req, conn)`: true only for a real call from the provider, compared in constant time; runs before anything is stored.
- `parse(req, conn)`: incoming messages with the provider's message id (for dedupe), the reply address, a display name, a kind (`text`, `start`, `choice`, or a kind it does not read) and the provider's time; optionally an answer for the provider's call.
- `send(conn, { address, text, choices })`: the provider's id, or an error that says whether to try again (`retry`, `retryAfterMs`), whether the reply window closed (`windowClosed`) or the person blocked the channel (`optedOut`).
- Optional: `handshake` (a GET check), `register` (set the address at the provider), `check` (reachability), `requiredFor` (fields required with some settings).

Test it with recorded payloads in the provider's documented format (`apps/server/test/fixtures/channels/`) and a local stand-in of its API (`apps/server/test/channelAdapters.test.ts`); never the real service.

## What is not in this version

Messages the organisation sends first and paid notifications after the window; images, voice notes, files, positions and contacts (one line says they are not read); follow-up suggestions, feedback and confirmations on a channel; WhatsApp interactive buttons; a signed HTTP channel for a third party's own client (level 5, when someone needs it). What was tried on a real phone: nothing yet: every capability above was tested against the simulator and recorded payloads only.
