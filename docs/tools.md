# Tools, handoff and webhooks

An assistant can do more than answer from documents. It can call your HTTP endpoints, run functions in the visitor's page, hand the conversation to a person, and tell your systems what happened. Everything here is plain HTTP, JSON Schema and HMAC, so it works with any backend language.

## How a run uses tools

Each run is a short agent loop (at most 6 model steps). On every step the model may answer or call tools:

| Tool | Where it runs | Enabled by |
|---|---|---|
| `search_knowledge` | Server (hybrid search over the assistant's sources) | Assistant setting *agentic search* |
| HTTP actions | Your API, called by the server | Attaching actions to the assistant (`actionIds`) |
| Page tools | The visitor's browser | `MAiA.registerTool(...)` and the assistant setting *page tools* |
| `handoff_to_human` | Server (records the request, sends the webhook) | Assistant setting *handoff* |
| `open_playbook` | Server (returns a playbook's steps) | Attaching playbooks to the assistant (`playbookIds`), see [Playbooks](#playbooks) |
| `remember`, `forget` | Server (the signed-in user's memory) | Assistant setting *memory*, see [identity.md](identity.md#long-term-memory) |
| Remote MCP tools (`<server>__<tool>`) | A remote MCP server | Attaching MCP servers to the assistant (`mcpServerIds`); each tool only once an owner or admin, signed in to the console, approved it as the server lists it (*MCP servers → Tools*), see [mcp.md](mcp.md#approving-tools) |

Tool arguments are validated against the tool's JSON Schema before anything runs; invalid calls go back to the model as errors. Tool calls appear in the event stream (`tool.started`, `tool.completed`) so any UI can show progress. Tool calling works with Claude and with any OpenAI-compatible model that supports function calling. The offline extractive mode never calls tools.

## Playbooks

A playbook is a procedure written in plain language: how to handle a refund,
reset a password, troubleshoot a device, qualify a sales lead. It has a
`name` (what the model uses, e.g. `refund_request`), a `description` (when to
use it) and the steps (`instructions`, Markdown, up to 20,000 characters).

```bash
curl -X POST $BASE/v1/admin/playbooks -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "name": "refund_request", "title": "Refunds",
  "description": "When a customer asks for their money back for an order.",
  "instructions": "1. Ask for the order number if you do not have it.\n2. Look it up with get_order_status.\n3. Delivered more than 30 days ago: explain the policy and offer store credit.\n4. Otherwise call create_refund and confirm the amount.\n5. Upset customer or more than 500 EUR: hand off to a person."
}'
curl -X PATCH $BASE/v1/admin/assistants/ast_... -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"playbookIds": ["pbk_..."]}'
```

Only the names and descriptions of an assistant's playbooks are in its
system prompt. When a request matches one, the model calls `open_playbook`
and gets the steps, then follows them: asking for missing details, calling
the actions they name, handing off when they say so. So an assistant can
carry dozens of playbooks without slowing down every answer, and the steps
can be long. Playbooks are written by the site owner and take precedence
over the model's habits, but never over the safety rules; they cannot enable
a tool the assistant does not have.

Playbooks are versioned with the assistant (`playbookIds`), run in
evaluations (cases can test that a procedure is followed, including over
several turns, see [quality.md](quality.md)), and show up in the answer
inspector as `open_playbook` calls. Disabled playbooks are not offered;
deleting one detaches it from every assistant.

## HTTP actions

Create actions in the console (*Actions*) or with `POST /v1/admin/actions`:

```json
{
  "name": "get_order_status",
  "title": "Checking your order",
  "description": "Look up the shipping status of an order by its id.",
  "method": "GET",
  "url": "https://api.example.com/orders/{orderId}",
  "parameters": {
    "type": "object",
    "properties": { "orderId": { "type": "string", "description": "Order id, e.g. A-42" } },
    "required": ["orderId"]
  },
  "headers": { "Authorization": "Bearer …" },
  "confirm": false,
  "requireUser": true,
  "timeoutMs": 10000
}
```

- `{param}` placeholders in the URL are filled from the arguments (URL-encoded). Other arguments go in the query string for `GET`/`DELETE` and in a JSON body otherwise.
- `headers` are encrypted at rest and never returned by the API (only their names). They are sent only to the origin of the action's `url`: changing `url` to another origin needs them again (`400`, `details[].reason: secret_origin_changed`, 1.0.45).
- `{placeholder}`s may stand in the path and the query only. An address whose scheme, host or port is one (also after extra slashes, `https:///{host}/…`, which a URL parser skips, or behind a percent-encoded character the host drops) cannot be saved (`400`, `details[].reason: placeholder_in_host` at `url`): the model fills placeholders, so a visitor who steers it would choose where the action calls. An action saved so before 1.0.45 is not called (`code: "placeholder_in_host"`) until its address names the site.
- `confirm: true` makes the widget ask the visitor before the call ("Allow" / "Deny"). Use it for anything that changes data.
- `requireUser: true` hides the action from anonymous visitors and forwards the signed-in user to your API.
- Responses are given to the model as text (JSON is compacted, at most 16 KB). HTTP status ≥ 400 is reported to the model as an error.
- When the assistant masks personal data, or text given to the model (messages, page, files, memory) still holds a placeholder from when it did, a call whose arguments contain a placeholder for a masked detail (`[email]`, `[phone]`…, also written another way, see [masking](privacy.md)) is never sent, to actions, MCP tools or page tools alike: the model is told the value was hidden for privacy and points the visitor to the official form or channel. Otherwise such text is ordinary data and the call is sent.
- The trade-off: an argument with a data name in square brackets meant as a label (`[CF]`, `[tel]`) is refused too, because a missed placeholder would reach a real service; `{cf}`, `<tel>` and Markdown links are not.
- With masking on, what a page tool returns is masked before the model sees it (the page runs in the visitor's browser). Action and MCP results are given as they are.
- Requests go through the same SSRF-safe client as the crawler: private and loopback addresses are blocked unless `OUTBOUND_ALLOW_PRIVATE_NETWORKS=true`, and non-`GET` requests never follow redirects.
- `POST /v1/admin/actions/{id}/test` calls the action with sample arguments, so you can check it before attaching it.

### Verifying requests

Every action request carries:

| Header | |
|---|---|
| `GA-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256>` |
| `GA-Conversation-Id` | The conversation that triggered the call |
| `GA-User-Id`, `GA-User-Email`, `GA-User-Name` (URL-encoded), `GA-User-Groups` (comma-separated) | Only with `requireUser`, for signed-in users |

Until 1.0.48 at the earliest each of these headers also comes under its name before 1.0.45 (`EA-Signature`, `EA-Conversation-Id`, `EA-User-Id`...), with the same value: a backend that checks the old names keeps working; switch it to the `GA-` names.

The HMAC key is the widget's **identity secret** (the one your backend already uses to sign user tokens). The signed string is:

```
<t>.<METHOD>.<full URL>.<GA-User-Id or empty>.<raw body or empty>
```

Reject requests whose `t` is more than 5 minutes old. Example in Node.js; any language with HMAC-SHA256 works the same way:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(req, rawBody, secret) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(req.headers["ga-signature"] ?? "");
  if (!m || Math.abs(Date.now() / 1000 - Number(m[1])) > 300) return false;
  const url = `https://api.example.com${req.url}`; // the exact URL configured in the action
  const signed = `${m[1]}.${req.method}.${url}.${req.headers["ga-user-id"] ?? ""}.${rawBody}`;
  const expected = createHmac("sha256", secret).update(signed).digest();
  return timingSafeEqual(expected, Buffer.from(m[2], "hex"));
}
```

## Page tools

Page tools run in the visitor's browser, with the page's own session and data. They are the generic way to let the assistant read the cart, open a screen, prefill a form or start a tour, without exposing a new API:

```js
MAiA.registerTool({
  name: "get_cart",
  description: "Items currently in the visitor's shopping cart.",
  parameters: { type: "object", properties: {} },
  handler: async () => window.store.cart.items(),
});

MAiA.registerTool({
  name: "open_page",
  description: "Navigate the app to one of its pages.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  handler: ({ path }) => { router.push(path); return "opened"; },
});
```

- The handler's return value (string or JSON) goes back to the model; a thrown error is reported as a tool error. Handlers have 60 seconds.
- A handler runs at most once per call, in one page: the page that asked the question, while it follows the answer. Once that page is closed, reloaded or has left the conversation (on sites of several pages, a link clicked while the answer is written), one other page following the answer, or the reloaded page, runs the calls no page has started. A call a page started is never run again (the model is told its outcome is unknown, once), and a call the server has already answered is not run. A page the browser keeps in its back/forward cache counts as closed (it stops waiting to take over too); shown again, it follows the answer as after a reload, and a tool it was still running sends its own result. This needs Web Locks (current browsers); elsewhere only the page that asked runs page tools, and the server answers for it after its 2-minute wait once it is gone. Tool events the page already received are not sent to `onEvent` again.
- Registration returns a function that unregisters the tool; `MAiA.unregisterTool(name)` works too.
- At most 20 page tools are sent with a run. Names must match `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`.
- Page tools are declared by the page, so treat them like any client input: never expose something through a page tool that the visitor could not already do in your UI.

Custom UIs (not using the widget) can offer the same thing over HTTP: send `clientTools` with `POST /v1/conversations/{id}/runs`, wait for the `tool.input_required` event with `kind: "client"`, then `POST /v1/runs/{runId}/tool-results` with `{ callId, output, isError? }`. Confirmations use the same endpoint with `{ callId, approved: true | false }`. Unanswered requests time out after 2 minutes.

## Human handoff

Turn on *handoff* in an assistant to give visitors a "talk to a person" button in the header, and to let the model offer it when it cannot help (`handoff_to_human` tool). Settings: the message shown to the visitor, the same message in other languages (`messages`, see below), an optional URL (your contact form, ticket page or live-chat tool), a button label and the team name visitors see when the person answering has no name of their own (`agentName`, e.g. "Customer service"; see [the name visitors see](#the-name-visitors-see)), and (1.0.47) whether to ask the visitor first, the limit on a wait and the office's phone and e-mail ([below](#asking-first-the-wait-limit-and-cancelling)).

**The message in the visitor's language.** `handoff.messages` holds the message in other languages, by language code: the language alone, lowercase (`{ "en": "…", "zh": "…", "pt": "…" }`; at most 30, each up to 1000 characters; `pt-BR` or `ZH` are refused). A visitor gets the one for the language of their latest messages (the newest of their last three that shows one, so an "ok" after a question in Chinese counts as Chinese), also a language the server has no texts of its own for (such as Portuguese). The language of the page, the session or the widget (`pt-BR` as `pt`) counts only when they have written nothing with words yet (the button pressed before writing) or what they wrote could be in it. Otherwise they get `message` (no version for that language, or nothing that shows one: "ok" alone, a language the server does not tell apart): the built-in text in their language, any other text as written. A text clearly in another language than theirs (by its own words, else by the assistant's `mainLanguage`) stays as written too, since it may say what to do, after one line in their language when the server has texts for it (`it`, `en`, `zh`, `es`, `fr`, `de`, `ja`, `pt`): the request was passed to the team, and its message follows in its original language (1.0.46). In another language the text stays as written, and the model's tool result asks it to say once, in the visitor's language, only that the team has been notified. The handoff box, the `handoff.requested` event, the model's tool result and one-off answers all use the same text; the event and the button's answer also give its parts (the line and each part's language, see [api.md](api.md#texts-in-other-languages)), and the widget shows the line small and grey above the text. An update without `messages` keeps the saved ones; `{}` removes them. In the console: the **Message shown to the visitor** field in each language's tab of **Texts for visitors**.

A handoff:

1. marks the conversation (visible in the console and the API as `handoffRequestedAt`),
2. shows the message and link in the widget (the model is told that the visitor sees them, so it does not repeat them and writes only what else the visitor asked, in the question's language; when its answer still says the message, it is shown once: the box keeps only the link, and an answer that says nothing else has no copy or rating buttons) and fires the `handoff` event on the page:
   ```js
   MAiA.on("handoff", ({ conversationId, url }) => liveChat.open({ ref: conversationId }));
   ```
3. sends the `handoff.requested` webhook with the transcript and a short summary, so a help desk can open a ticket with full context.

One-off answers (console preview, quality tests, MCP `ask`) only record the handoff and have no box: there an answer left empty is the message (and the link).

Asking again while the request is still open keeps its time and reason (the visitor keeps their place in the inbox queue) and sends the webhook again at most every 10 minutes after the last one; while a person handles the conversation, nothing changes. After a hand-back, asking again keeps the visitor's place (from the hand-back) and the first reason, and always sends the webhook. After the request was resolved, asking again is a new request: it waits from then, with the new reason, and always sends the webhook. API: `POST /v1/conversations/{id}/handoff` with `{ reason? }`.

When the answer comes from the extractive mode (no language model for the assistant, the daily token budget used up, or every model failed), nothing can call the tool: a visitor who types a short request for a person ("I want to talk to a human", "operatore", "转人工"…) is handed over all the same, with an empty answer and the `handoff.requested` event (1.0.42). Questions that only mention people are answered as usual.

A message that does nothing but ask for a person ("vorrei parlare con un operatore", "operator please", "转人工") is handled at once, in every mode (1.0.47): no safety check, knowledge search or model is called, and the visitor gets what the tool gives: the confirmation card with *ask first* on (the default, below), else the same `handoff.requested` event and message. Next to the request may stand only words of wanting or being able to, yes, greetings, excuse me, please and thanks, articles and prepositions, "real" or "human", "now", and the office or team asked for ("una persona dell'ufficio"), in the languages the server has texts for (Italian, English, Spanish, French, German and Portuguese by word lists, Chinese and Japanese by pattern). Anything else sends the message to the model as before, so what else it asks is answered: a question, a topic, a place or a visit in person ("allo sportello", "di persona", "in person"), a negation, a number, a word of another language, attached files, a blocked term (refused as usual), or a handoff message that is in another language than the visitor's. The answer has no text and no `mode`, `answerMode` is `null`, and the run has no deployment and no search; its tokens are those of the summary written for the team, if any (none for the card). Insights count it as a handoff, not as a question without an answer (the card alone: neither a question nor an answer). One-off answers (console preview, quality tests, MCP `ask`) still ask the model.

### Asking first, the wait limit and cancelling

Three handoff settings (1.0.47; an assistant saved before reads as the defaults, an update without them keeps them):

| Setting | Default | |
|---|---|---|
| `confirm` | `true` | Ask the visitor before passing them to a person. |
| `waitMinutes` | `3` | How long a request waits for a person (1 to 60 minutes) before the server ends it. |
| `afterWait` | `contacts` | What the visitor gets then: the contact page (`url`) and, new, the office's `phone` and `email` (each optional; a phone such as `+39 06 1234 5678`, else a `400`). |

**Asking first.** With `confirm` on, the person button, a typed request for a person and the model's `handoff_to_human` tool all lead to one card: «Vuoi parlare con un operatore?», with the line «La richiesta arriva al personale dell'ufficio.» and the buttons «Sì, parla con un operatore» and «No, continua con l'assistente» (in the visitor's language: `languages[L].handoff` of the public config, and the `handoff.proposed` run event). Nothing reaches the team and no request is made before «Sì»: the button shows the card from the config; a typed request gets it with no model call and no search (0 tokens); the model's tool only offers (its tool result tells the model that nothing was sent and not to ask the question itself), and the model may still answer what else was asked. «Sì» is `POST /v1/conversations/{id}/handoff` (with `proposalId`, the card's message, when it came from an answer: the request then takes the visitor's words, or the model's reason, and the webhook's `trigger` is `assistant`); «No» sends nothing. The card's message is not an answer: it has `handoffProposed: true`, the console shows it as an offer (no «Correggi questa risposta»), the model never sees an empty one in the history, and Insights count an answer that is only the card neither as a question nor as an answer (one with text from the model counts as usual). A visitor who already waits is not asked again: typing a request then keeps their place and reminds the team, as with `confirm` off. That is decided when the answer hands over, on the conversation as it is then: a visitor who pressed the person button while the answer was written is reminded too, and if their request ended meanwhile (cancelled, at the limit, closed), nothing reaches the team and they get the card instead. With `confirm` off, everything works as in 1.0.46 (the button and the tool hand over at once, `handoff.requested`). One-off answers (console preview, quality tests, MCP `ask`) do not ask first: nobody could accept a card there, so they answer as in 1.0.46, with the handoff message and the link.

**The wait limit.** A new request (or one back in the queue after a hand-back) waits `waitMinutes`; asking again while it is open keeps its limit. The server ends it at the limit, not the browser: every server checks every `HANDOFF_EXPIRY_INTERVAL_MS` (5 s) and ends each wait past its limit once, under the conversation's row lock, so a person who joins first wins and two servers never end the same wait. Then the conversation's `handoffEnded` is `expired`, every open tab gets `conversation.updated`, the request leaves the Inbox's waiting list (it is listed as closed), the `handoff.expired` webhook is sent once, and the person button works again; the widget shows «In questo momento gli operatori sono tutti occupati. Puoi continuare a scrivere qui all'assistente.» and the contacts. A person can still join and write afterwards; the visitor sees it while the chat is open. A request recorded outside the operator hours has no limit, and neither have requests already waiting when the server was upgraded to 1.0.47, nor requests a 1.0.46 server records during a rolling update (a limit left for an earlier request does not apply to them). The minutes waited are the same in every tab, on the server's clock: `handoffWaitingSince`, `handoffAskedAt`, `handoffExpiresAt` and, once it ended, `handoffEndedAt` on the conversation ([api.md](api.md)); after a hand-back the visitor waits from asking again, while the Inbox keeps the hand-back time for the queue. The Inbox has `handoffWaitedSeconds` once a wait ended.

**Cancelling.** `POST /v1/conversations/{id}/handoff/cancel` (the visitor's session) ends a waiting request as `cancelled` («Annulla la richiesta» in the widget): `conversation.updated` to every tab and the `handoff.cancelled` webhook. Without a waiting request (none, ended, or a person joined) nothing changes; it answers with the conversation either way.

### Live takeover from the console (or your helpdesk)

Handed-off conversations wait in the console's **Inbox**. A person with the `agent` role (or higher) opens one and takes over, or simply replies, which takes over automatically:

- The conversation switches to `human` mode. The AI stops answering (an answer in progress is cancelled).
- The visitor sees "Maria joined the conversation" and the reply immediately; their messages go to the person.
- *Hand back to assistant* returns the conversation to the AI, which then sees what the person wrote; the request goes back to the waiting queue. *Resolve* closes it and removes it from the inbox; a new handoff request puts it back.
- Either way, even when nobody had written yet, the widget tells the visitor in their language: the request was closed (resolve: no longer waiting), or the assistant answers again while the request stays in the queue and a person can still reply there (hand back: still "Waiting for an operator"). The conversation's `handoffEnded` (`resolved` or `released`) says which.
- While waiting, after about 2 minutes without a person the widget adds one line: the visitor can keep asking the assistant, and a person's reply will appear in the chat. A reply that arrives while the chat is closed, or after the visitor moved to another page of the site, shows a red badge with the number of new messages on the chat button (read out by screen readers); it goes once the chat is opened. The request, the "[name] joined" notices and the handoff box stay in place after a reload; pages stop following the request 24 hours after its last message or change (page views do not count), or once the server says the conversation is gone or not this visitor's (a network error or a page the server refuses does not end it). Where the visitor must be identified first (a widget for signed-in users only, or a request kept for a signed-in user) they wait for `identify()`; the badge shows once the session confirms the request is this visitor's.
- While the widget is [paused](api.md#pausing-a-widget), conversations a person handles go on (also one the team takes over during the pause: the visitor sees it instead of the paused screen), and a request for a person in a conversation already started still reaches the team, without the AI summary (`summary: null` in `handoff.requested`).

Everything goes through the API, so a helpdesk or chat tool can carry the conversation instead of the console, with an `admin` API key:

| Step | API |
|---|---|
| Find waiting conversations | `GET /v1/admin/conversations?handoff=waiting` (or the `handoff.requested` webhook); add `sort=waiting_oldest` for the longest waiting first. Each one has `waitingSince`: the last hand-back after the request (`handoffReleasedAt`), else the request (`handoffRequestedAt`) |
| Take over | `POST /v1/admin/conversations/{id}/assign` `{ displayName?, force? }` (409 `already_handled` when someone else is handling it; `force: true` takes it from them) |
| Reply | `POST /v1/admin/conversations/{id}/reply` `{ content, displayName? }` (takes over when nobody handles it; 409 `already_handled` when someone else does: take over first) |
| Receive the visitor's messages | `message.received` webhook |
| Hand back or resolve | `POST /v1/admin/conversations/{id}/release` `{ resolve }` |

Widgets and custom UIs follow `GET /v1/conversations/{id}/events` (Server-Sent Events: `conversation.updated`, `message.created`) and, in `human` mode, send messages with `POST /v1/conversations/{id}/messages` instead of starting runs (`POST /runs` returns `409` with `details.reason = "human_mode"` and `details.mode = "human"`). Messages written by people carry `author: { type: "human", name }`.

#### The name visitors see

The person answering appears in the widget's header ("You're talking to …"), under their messages and in the input box. The name is, in this order:

1. the `displayName` sent with *Take over* or the reply: the console sends the one typed under *Your name for visitors* (kept in that browser, per account);
2. for a console user, their own name (never their e-mail address);
3. the assistant's team name (`handoff.agentName`, *Team name shown to visitors* in the console), e.g. "Customer service";
4. a default in the visitor's language: "Support team", *Operatore*, *Equipo de atención*, *Équipe d'assistance*, *Support-Team*, 人工客服 (English for other languages). The language is read from the visitor's latest messages, then the page's locale, then the widget's default locale.

The label of an API key is never shown to visitors. Without `displayName`, a take-over or reply by whoever already handles the conversation keeps the name it showed, even if the team name or the visitor's language changed since. Who is handling a conversation does not depend on that name: a console user is identified by their account, an API key by the key. One key is one handler: a helpdesk bridge may answer as another person (`displayName`), which changes the name visitors see from then on, while another key, or another console user, gets 409 `already_handled`. So two bridges without a `displayName` are two handlers even though visitors see the same team name; a bridge that carries several people who must not answer each other's conversations needs a key per person. Take-overs, replies and hand-backs of one conversation happen one at a time: of two simultaneous take-overs one wins, and a reply never lands after a hand-back it did not see. Take-overs made by 1.0.41 (before the upgrade, or during a rollback) do not record the key and are recognised by name only: there every key, the one that took over included, must send the same `displayName` with each reply, or take over again; a bridge that sends `displayName` only when taking over gets 409 on them. A take-over without `displayName`, where 1.0.41 stored the key's label, goes back to that key on its next reply. In the input box a name of up to 20 characters is shown in full ("Message Maria Rossi…"); a longer one, usually an office, gives "Write to the support team…" in the visitor's language.

## Webhooks

Webhooks follow the [Standard Webhooks](https://www.standardwebhooks.com/) specification, so existing verification libraries for most languages work unchanged.

| Event | Data |
|---|---|
| `conversation.created` | `{ conversation, subject }` |
| `message.completed` | `{ conversationId, widgetId, assistantId, runId, subject, question, answer, tools, sourceCount, deploymentId, usage, guardrail }` (`guardrail` is null unless a [guardrail](quality.md) refused or replaced the answer) |
| `insights.digest` | `{ reportId, period: { from, to, days }, summary: { conversations, questions, resolutionRate, satisfaction, handoffs }, topics: [{ name, questions, problemRate, examples, suggestion, private? }], url }`: the [weekly digest](quality.md#topics-and-the-weekly-digest) (tenants with `weeklyDigest`). A topic with questions asked under the `private` alias comes with `private: true`, `name: ""`, `examples: []` and `suggestion: null`: only its counts leave the server. |
| `guardrail.triggered` | `{ conversationId, widgetId, assistantId, runId, subject, rule, detail, question }`: a [guardrail](quality.md) refused a question (`term`, `topic`, `harmful`, `injection`) or replaced an answer (`answer_term`) |
| `feedback.submitted` | `{ conversationId, messageId, rating, comment }` |
| `handoff.requested` | `{ conversation, subject, trigger, reason, summary, pageContext, transcript, requestedAt }` |
| `handoff.expired` | `{ conversation: { id, widgetId, assistantId, title }, reason, requestedAt, endedAt, waitedSeconds }`: nobody joined within the assistant's `waitMinutes`, the server ended the request (1.0.47). `requestedAt` is the request's time as in `handoff.requested`; `waitedSeconds` counts from when the visitor asked (after a hand-back: from asking again) |
| `handoff.cancelled` | Same data: the visitor cancelled their waiting request (1.0.47) |
| `message.received` | `{ conversationId, message, assignee, subject }`: the visitor wrote while a person handles the conversation |
| `source.synced` | `{ sourceId, status, pages?, failures?, skipped?, error?, acceptedShorterList? }` (`skipped`: linked pages of a website crawl that are gone or need a sign-in; `acceptedShorterList`: `{ accepted, items, lastComplete, removed }` when an admin [accepted a shorter list](knowledge.md#accepting-a-shorter-list) and this sync applied it, 1.0.45) |
| `audit.recorded` | An [audit log](api.md#audit-log) entry: `{ id, at, actor, action, target, changes, … }` |

Body: `{ "type": "<event>", "timestamp": "<ISO 8601>", "data": { … } }`. The payload is fixed when the event happens, so retries send identical bytes.

Headers: `webhook-id` (stable across retries; use it to deduplicate), `webhook-timestamp` (unix seconds), `webhook-signature` (`v1,<base64 HMAC-SHA256>`). The key is the base64 part of the `whsec_…` secret and the signed string is `<webhook-id>.<webhook-timestamp>.<body>`.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verifyWebhook(headers, rawBody, secret /* "whsec_…" */) {
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const signed = `${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${rawBody}`;
  const expected = createHmac("sha256", key).update(signed).digest();
  return headers["webhook-signature"].split(" ").some((s) => {
    const sig = Buffer.from(s.replace(/^v1,/, ""), "base64");
    return sig.length === expected.length && timingSafeEqual(sig, expected);
  });
}
```

Delivery: any `2xx` within 15 seconds counts as received. Otherwise it is retried with exponential backoff (about 15 s up to 1 h, 9 attempts in total). Recent deliveries, with status and response code, are listed in the console and at `GET /v1/admin/webhooks/{id}/deliveries`. Secrets can be rotated, and `POST /v1/admin/webhooks/{id}/test` sends a signed test event right away. A failed delivery keeps only the status and its standard phrase (`HTTP 500 Internal Server Error`), never what the receiver answered, which goes to the server logs (1.0.45).
