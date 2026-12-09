# Security model

| Threat | Mitigation |
|---|---|
| Another site embeds your widget | Per-widget origin allowlist, checked on config, session and every chat request. Empty list = blocked. Each entry is one site (`https://www.example.com`, compared without case, default port or trailing slash), `*` for any site, or a wildcard host such as `https://*.example.com` for every subdomain at any depth (same scheme and port; not `example.com` itself, nor look-alikes such as `evil-example.com`). Other uses of `*` are refused, and so is a wildcard on a public suffix (`https://*.co.uk`, `https://*.github.io`: checked against the Public Suffix List, private suffixes included), where anyone can have a site; such an entry saved earlier lets no site in and is shown as an alert. Ports must be 1–65535. A request without an `Origin` header is not a browser on another site, so the allowlist does not apply to it; anonymous sessions need an `Origin` anyway in production (`ANONYMOUS_SESSIONS_WITHOUT_ORIGIN`), so scripts cannot mint new visitors freely, while server-to-server calls with a user token keep working. Every request remains bound by the rate limits, caps and budgets below. |
| Data of a private assistant leaving your network | An assistant on the `private` alias gets answers only from models on your network or explicitly trusted with private data (`*_PRIVATE=true`, `"private": true`, or a console connection marked trusted, which is audited). Where a model is, the server judges by its address with fixed rules: it cannot see that a gateway on your network forwards outside, so mark such a gateway as outside (`*_PRIVATE=false`) and do not trust it in the console. Without such a model it answers with quotes only. Helper calls, the quality-test judge, topic analysis, the embeddings model and the reranker are held to the first model that answers `private`, or are skipped. Only `private` makes this promise. See [the private alias](configuration.md#the-private-alias). |
| Forged identity | User tokens are HS256 JWTs signed by your backend with a per-widget secret; lifetime capped at 1 h; algorithm pinned. Secrets are stored AES-256-GCM encrypted and can be rotated. |
| Reading someone else's chats | Conversations are scoped to tenant + widget + subject in every query. Anonymous ids are 128-bit random values. |
| Restricted knowledge leaking | Access tags are filtered in SQL before ranking; the model never receives passages the session cannot read. |
| Prompt injection via documents or page context | Retrieved text and page context go in delimited blocks, closing delimiters are stripped, and the system prompt marks them as untrusted data. Tools are opt-in per assistant, their arguments are validated against JSON Schema, actions that change data can require the visitor's confirmation, and user-only actions are hidden from anonymous visitors, so injected text cannot do more than the visitor could. |
| Visitors jailbreaking the assistant or asking for content you do not want it to produce | Optional per-assistant [guardrails](quality.md): blocked terms and topics, moderation and prompt-injection detection before the model answers, and a streaming answer check that stops an answer before a blocked term is sent. Refusals are recorded and sent to the `guardrail.triggered` webhook. [Evaluation suites](quality.md#evaluations) can assert that such questions stay refused after every change. |
| XSS through model output | The widget renders Markdown by building DOM nodes; it never assigns model text to `innerHTML`. Links are limited to http(s) and mailto and open with `noopener noreferrer`. |
| SSRF through crawling | URLs are resolved and every IP is checked against private, loopback, link-local, IPv4-in-IPv6 (`::/96`, 6to4, Teredo) and metadata ranges at connect time (DNS rebinding safe), redirects are re-validated, bodies are size and time limited. Cloud metadata services (169.254.169.254, fd00:ec2::254 and the like) are refused even with `INGEST_ALLOW_PRIVATE_NETWORKS` or `OUTBOUND_ALLOW_PRIVATE_NETWORKS`. Errors name the host asked for, never the address it resolved to. JSON from `api` sources deeper than 64 levels is refused before it is parsed. |
| Credentials of `api` sources | Request headers are write-only and encrypted. They are sent only to the source's own origin: testing settings with a source's stored headers works only for an address on that origin, and moving a source to another origin drops them. Creating, changing and testing `api` sources needs `config:write` (owners and admins), as for actions, MCP servers and webhooks; editors keep the other source types. |
| Forged action calls or webhooks | Action requests carry a `GA-Signature` HMAC over time, method, URL, forwarded user id and body; webhooks are signed per [Standard Webhooks](https://www.standardwebhooks.com/). Secret action headers are encrypted at rest and never returned. |
| MCP access | `/mcp` needs an API key with the `mcp` (or `admin`) scope; its access tags filter knowledge in SQL like a visitor's groups; browser requests from other origins are rejected (DNS-rebinding protection); per-key rate limits. Remote MCP tools are offered only once a person signed in to the console approves each one (not an API key; audited), and a tool the server changes is off until a person approves the change; invisible format characters are removed from their texts before anyone reviews them; they ask the visitor before each call unless a person set a tool not to (the server's read-only hint is not trusted), can be limited to an allowlist, and their headers are encrypted. |
| SSRF through actions, MCP servers, webhooks and models connected in the console | Same connect-time IP checks as crawling; non-GET requests never follow redirects (model calls never follow any). API keys of connected models are encrypted at rest and never returned. Test results, stored errors and run traces give a stable code and a short message; what the remote server answered (which may echo a secret) goes to the server logs only, with key-like strings (`Bearer …`, `sk-…`, keys in addresses and fields such as `api_key`) hidden. |
| Personal data in transcripts | Optional masking of e-mails, Italian tax codes and VAT numbers, phone, card (Luhn) and IBAN (mod-97) numbers before storage; page addresses kept without query string or fragment; rate-limit counters keyed by an HMAC, not by IP address; retention policy; permanent deletion by visitors and per-subject erasure by admins. |
| Personal data in long-term memory | Off by default and only for signed-in users; facts are visible to and erasable by the user, masked like transcripts, capped per user, included in subject erasure and expired by the retention policy; given to the model as delimited data, not instructions. |
| Voice input | Off by default per widget. Speech is recognized by the browser (Chrome and Edge use their vendor's online service); the server only receives the text the visitor sends. |
| Malicious uploads (images and files) | Off by default per widget. The type is detected from the bytes and the file name (images: PNG, JPEG, GIF, WebP; files: PDF, Word `.docx`, plain text, Markdown, CSV; SVG, HTML and anything else refused), 3.75 MiB per image and 10 MiB per file, 4 per question, 12 pending per conversation, 30 uploads per visitor per hour. Files are parsed once on upload by the same readers as knowledge files. PDF and Word parsing (for knowledge files and crawled PDFs too) runs in a short-lived worker thread with a time limit, a JavaScript heap limit and a page cap, so a slow or broken file does not block the server's event loop. Visitors' files have a queue of their own (one at a time, 256 MiB of heap, 16 waiting) apart from knowledge uploads and crawls (two at a time, 512 MiB, 32 waiting), so neither can hold up the other; an upload whose visitor goes away leaves the queue (or stops its reader) at once, and past the waiting limit a visitor's upload is answered 429 with `Retry-After` (worker limits do not cover memory outside the heap, such as buffers: for a hard memory ceiling, run the server in a container with a memory limit, as the Docker and Helm setups allow); a Word file is first measured, inside the worker, by actually unpacking it with a hard cap (64 MiB for visitors), so ZIP bombs and lying size fields are refused before it is opened. Only the text reaches the model, cut at about 60,000 characters and to about a third of the model's context window when one is configured (`contextTokens`). Uploads are stored in Postgres, readable only by the conversation's owner and admins, and served with the detected type, `nosniff` and a sandboxing CSP: images inline, files always as downloads (`Content-Disposition: attachment`). Text inside images and files is marked to the model as content the visitor shows, not instructions, and text that looks like the markers of its own prompt is escaped, in files as in knowledge and page context. With personal-data masking on, a file's text is masked before it is stored or reaches the model (images are not changed); unsent uploads are deleted after a day and the rest with their conversation. |
| Cost abuse | Rate limits per visitor and per IP, per-widget daily token budgets (past them, answers come from the extractive mode, which costs nothing), input length limits, one active run per conversation, answers in progress capped per process and per IP with a bounded queue (429 past it), open event streams capped per visitor and per IP, uploads capped per IP, per visitor per day and (optionally) per tenant. Per-IP limits count an IPv6 client by its /64, since one subscriber holds a whole /64 and could change address on every request, and an IPv4-mapped address as plain IPv4. Behind a reverse proxy, set `TRUST_PROXY` (and `TRUST_PROXY_HOPS`): without it every visitor has the proxy's address and shares one set of per-IP limits; in production the server warns every 10 minutes while that seems to be the case. |
| Undetected misuse of admin access | Append-only audit log of every admin change and export (actor, IP, request and trace id, redacted request body), viewable in the console, streamable to a SIEM via the `audit.recorded` webhook, and kept for `AUDIT_RETENTION_DAYS`. |
| Shared admin keys, leavers keeping access | People sign in with your identity provider (OpenID Connect with PKCE, nonce and state; ID tokens verified against the provider's keys) or with a password of the console's own and a second factor ([below](#console-accounts)), and get a role with least privilege; disabling someone or changing their role ends their sessions at once. Invitations are linked by verified e-mail only, then by issuer and subject. |
| Admin key theft | Keys are scoped (`admin` or `mcp`), stored as SHA-256 hashes, shown once, sent only as bearer tokens; admin API has no CORS. A wrong, revoked or malformed key gets one answer (`401 invalid_key`), which says nothing about which. Only owners create, rename or revoke `admin`-scope keys. The console keeps the key in tab storage only and ships with a strict CSP. |

## Console accounts

How the console's own passwords and second factors ([access.md](access.md)) hold up:

| Threat | Mitigation |
|---|---|
| Password guessing and credential stuffing | Passwords of 15 to 128 characters, refused when common or containing the e-mail or organization name, stored as argon2id ([ADR 0007](adr/0007-console-accounts.md)). Attempts are counted per e-mail and client address before anything is checked, so requests sent at the same moment cannot get past the count; 10 attempts without a completed sign-in hold that address for 15 minutes. Owners and admins need a second factor. |
| Finding out who has an account | Every failed sign-in gets the same answer in the same time: an e-mail without an account is counted, held and hashed like one with an account. Forgot password answers `202` at once and does the lookup and the mail afterwards. |
| Locking someone out on purpose | Holds are per account **and** address, so an attacker's address does not hold the person's own. Over 100 attempts an hour for one e-mail slow every address to one try a minute, never a lock. Owners can **Unlock**; admin keys and the `console-access` command are the last way in. Notices are e-mailed at most once a day. |
| Guessing second-factor codes | 5 wrong codes end a sign-in (which lasts 5 minutes); code holds double up to 24 hours; after 20 wrong codes for one account from any addresses, the code step waits for that account (counted per account, so an account with the same e-mail in another organization can neither hold nor reset it). Only someone who knows the password gets that far. |
| Replayed codes and passkey answers | An authenticator code works once (the accepted time step is stored and must grow). Each passkey challenge is cleared before the answer is checked and works once; one made in **My account** belongs to that session and lasts 5 minutes. |
| Cloned passkeys and passkeys from elsewhere | The relying party and origin come from `PUBLIC_BASE_URL`, never from the request. A passkey counts only for the person it was registered to, and only for the host it was made for; its signature counter must grow (saved in one conditional update) and never goes back to 0. |
| One admin taking over another | Set-password links and second-factor resets for an owner or admin are for owners only, checked again under the person's row lock. When someone becomes an owner or admin, their open links end and a password set through a link from someone who is not an owner is cleared with its factors. Owners and admins cannot remove their last second factor. |
| Being locked out by single sign-on | Passwords turn off only after an enabled owner has signed in with the current configuration; while they are off, single sign-on cannot be removed, switched off, moved to another issuer or limited to domains that leave out every such owner, and the last such owner cannot be demoted, disabled or removed. |
| A copy of the database | Passwords are argon2id hashes; recovery codes, held e-mails and client addresses are keyed HMACs whose keys are derived from `SECRET_KEY`, which is not in the database; authenticator secrets are encrypted with it; links, pending sign-ins and sessions are stored as SHA-256 of random 32-byte tokens. |
| Cross-site requests | The session token is a bearer token in tab storage, never a cookie ([ADR 0007](adr/0007-console-accounts.md)). Public sign-in endpoints accept JSON only and refuse another site's `Origin`. |
| Undetected misuse | Sign-ins with their method and factor, refused sign-ins, held attempts, links, resets, unlocks, password and factor changes and runs of `console-access` are in the audit log; passwords, codes and passkey answers never are. The person is e-mailed about held attempts, wrong codes and changes to their password and factors. |

**Recovery codes and NIST SP 800-63B.** §5.1.2.2 asks that look-up secrets with less than 112 bits of entropy be stored with a salted, slow hash. Ours are 60-bit random codes (12 Crockford base32 characters) stored as an HMAC-SHA-256 over the user id and the code, with a key derived from `SECRET_KEY`, which is kept outside the database. A copy of the database alone cannot test a single guess, and the user id keeps one guess from being tried against everyone's codes. The codes are random, not chosen by people, and online guessing is capped by the code limits above. A slow hash would add little and cost a hash per code tried. The independent security review judged this sufficient on the condition that it is documented here. If a policy requires the NIST wording, the codes can move to argon2id per code.

**Known residuals.**

- An e-mail with a password in several organizations on one server is checked against each of them (at most 5), one argon2 hash each, so its answer can take longer than for other e-mails and can show that it has a password in more than one organization. Accepted: it needs the e-mail, says nothing about any password, and the per-address limits still apply.
- While passwords are off, an owner can still change the single sign-on client id and secret, since secrets must be rotated. A wrong one stops single sign-on until it is fixed with an admin key or `console-access passwords-on` ([operations](operations.md#console-access)); the console says to try a change in a private window before signing out.
- Sign-in records keep the person's IP address and browser for `AUDIT_RETENTION_DAYS` (400 days by default), as single sign-on records already did. Whether that suits your staff privacy notice is for your data protection officer to decide; lower the setting if needed.
- People who sign in with single sign-on get no second factor from the console: require multi-factor authentication at your identity provider.

## Host pages and Content Security Policy

### What a page's CSP must allow

With the assistant at `https://assistant.example.com`:

```text
script-src  'self' https://assistant.example.com
connect-src 'self' https://assistant.example.com
img-src     'self' blob: https://www.example.com
style-src   'self'
```

- `script-src`: `loader.js` and the chat UI it loads on first use (`assistant.<hash>.js`), both from the assistant
  server. With nonces instead of hosts, put the nonce on the loader's `<script>`: the loader gives it to the script
  it adds (with `'strict-dynamic'` that script is trusted anyway). An inline `window.MAiAConfig = …`
  needs the nonce too, or use `data-*` attributes.
- `connect-src`: the API and the streamed answers (`fetch`, no WebSocket), and the widget's texts in the visitor's
  language (`i18n/<code>.json`, next to `loader.js`). Blocked, the widget's own texts show in English.
- `img-src`: `blob:` for images the visitor attaches (and attachments shown again), plus the host of the widget's
  own icon (`iconUrl`), if it has one: the assistant server itself when the icon is the organization's logo
  (`GET /v1/widgets/{id}/logo`). Built-in icons are inline SVG; a blocked image falls back to one.
- `style-src`: nothing for the widget, see below. No `font-src` (the widget downloads no fonts), no `frame-src`.

### Is `'unsafe-inline'` needed for styles?

No, in current browsers. The widget writes all its CSS as constructed stylesheets (`adoptedStyleSheets` with
`CSSStyleSheet.replaceSync`) inside its Shadow DOM, and sets single properties through the CSSOM
(`element.style.…`); CSP `style-src` applies to neither. Tested in Edge 158 (Chromium) with the policy above
(`style-src 'self'`): launcher and panel fully styled, no CSP violation.

Browsers without constructed stylesheets (before Chrome/Edge 73, Firefox 101, Safari 16.4) get `<style>`
elements instead, which `style-src` does check. For them, allow either a nonce, `style-src 'self' 'nonce-…'` with
the same nonce on the loader's `<script>` (or in `data-nonce`), or `'unsafe-inline'`. Tested by turning off
constructed stylesheets in Edge: with the nonce, styled and no violation; without it, blocked (a grey, unstyled
button).

### Hostile pages

The loader assumes the page may be hostile or broken (user content in a CMS, third-party scripts):

| Risk | What the widget does |
|---|---|
| DOM clobbering: `<a id="MAiAConfig" name="apiBase" href="https://evil…">`, `<div id="MAiA">`, `<img name="currentScript" src="https://evil…">` | `MAiAConfig` counts only if it is a plain object, and only its own string, number or boolean values; the API counts as installed only if `MAiA.open` is a function and `version` a string; the loader's own tag must be a real `<script>`. Otherwise the page's HTML could choose where the widget sends visitors' messages or loads its code from. |
| Page CSS leaking in, e.g. `[data-m-ai-a]{letter-spacing:2px!important}` | The host element's inline style is `all: initial !important`; everything else is inside the Shadow DOM. CSS custom properties are not reset by `all`, so token overrides keep working. |
| Page keyboard shortcuts firing while the visitor types | `keydown`, `keyup` and `keypress` stop at the widget's host element (the widget's own keys, such as Esc, are handled inside). |
| Printing the page | The whole widget is hidden in print. |
| Shared computers (libraries, public offices) | `features.storage = "session"` (or `data-storage="session"`): the visitor's id, session and conversation live in `sessionStorage` and end with the tab; what the widget had kept in `localStorage` is deleted, except the ids of page tools started (no personal data, gone after an hour), so a duplicated tab does not run one again. Storage that throws (blocked, private mode) is tolerated. |
| Calls made before the loader runs | `window.MAiA = window.MAiA \|\| []`, then `MAiA.push(["open"])`: queued calls are replayed once the API is installed, and `push` keeps working after. Only the API's own methods run. |

Report vulnerabilities privately as described in [SECURITY.md](../SECURITY.md).

Data inventory, processors, retention and data subject requests: [privacy.md](privacy.md).
