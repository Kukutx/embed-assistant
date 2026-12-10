# Console access: people, roles and sign-in

Three kinds of callers use the admin API and console:

- **API keys** (`ga_admin_…`) for automation, CI and break-glass access. They hold every permission and act as an owner, except approving the tools of MCP servers, which only a person does ([mcp.md](mcp.md#approving-tools)). Create them in *Settings*. On the sign-in page the key is under **Other ways to sign in**; on a new installation, where no account has a password and no single sign-on is set up, the key form comes first.
- **People who sign in with single sign-on**: your identity provider, through OpenID Connect.
- **People who sign in with a password of the console's own**, where their organization allows it, with two-step verification (an authenticator app or a passkey) for owners and admins.

Each person has one role, whichever way they sign in.

## Roles

| Role | Can |
|---|---|
| `owner` | Everything, including adding, changing and removing other owners, and the owner-only actions below. |
| `admin` | Everything except managing owners, API keys with the `admin` scope (they hold every permission, like an owner) and the owner-only actions below. |
| `editor` | Maintain knowledge (sources, documents, uploads, syncs). Read configuration, conversations and insights. |
| `analyst` | Read configuration, conversations and insights; export conversations. |
| `agent` | Read conversations and answer handed-off chats. |
| `viewer` | Statistics only: read insights and configuration. No conversations, and none of the lists that quote visitors. |

Permissions behind the roles: `config:read`, `config:write`, `knowledge:write`, `conversations:read`, `conversations:export`, `conversations:reply`, `conversations:delete`, `analytics:read`, `security:manage` (API keys, settings, people, single sign-on, audit log). Every admin endpoint lists the permission it needs in the OpenAPI document (`x-permission`). Endpoints added in future versions need `config:write` unless they say otherwise, so read-only roles never gain access by accident; a new read needs `config:read`, and a server test lists every route the `viewer` role may call, so a new one is checked for visitors' words before a viewer reads it.

| Permission | owner | admin | editor | analyst | agent | viewer |
|---|---|---|---|---|---|---|
| `config:read` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `config:write` | ✓ | ✓ | | | | |
| `knowledge:write` | ✓ | ✓ | ✓ | | | |
| `conversations:read` | ✓ | ✓ | ✓ | ✓ | ✓ | |
| `conversations:export` | ✓ | ✓ | | ✓ | | |
| `conversations:reply` | ✓ | ✓ | | | ✓ | |
| `conversations:delete` | ✓ | ✓ | | | | |
| `analytics:read` | ✓ | ✓ | ✓ | ✓ | | ✓ |
| `security:manage` | ✓ | ✓ | | | | |

A refused request answers `403` with `details: { permission, role }`, so a client can say what is missing. Starting a topic analysis needs `knowledge:write`.

**Owner-only actions.** Some actions delete many conversations at once, decide how long they are kept or who signs in as whom, so only owners (and API keys with the `admin` scope, which act as owners) take them, whatever the other permissions: changing the retention period (`retentionDays` in `PATCH /v1/admin/settings`; another role may send the saved value unchanged with the other settings), deleting an assistant and deleting a widget (their conversations go with them), any change to single sign-on (`PUT /v1/admin/sso`, `DELETE /v1/admin/sso`): setting up, changing or removing the provider (`sso.issuer`: whoever controls it can sign in as any invited person, an owner included), switching it off (`sso.disable`: people who sign in only through it would be locked out) and changing any other value (`sso.settings`: the client id or secret, the allowed e-mail domains, accounts created on first sign-in, switching it on; a wrong one locks everyone out of signing in with it). Another role may send the saved values unchanged (domains in any order, without `clientSecret`: any secret it sends is refused, even the stored one, so the answer cannot confirm a guess); the check runs again under the tenant's lock when saving, so an owner's change made meanwhile is not undone. And managing API keys with the `admin` scope. Turning the organization's own passwords on or off (`localPasswords` in `PATCH /v1/admin/settings`, `settings.local-passwords`; another role may send the saved value). Sending a set-password link to an owner or admin, or resetting their second factor (`users.sign-in-reset`): whoever sets another admin's password could take that account over, so admins do these for lower roles only. Others get `403` with `details: { role, reason: "owner_only", action }` (`settings.retention`, `assistants.delete`, `widgets.delete`, `sso.issuer`, `sso.disable`, `sso.settings`, `keys.admin`, `settings.local-passwords`, `users.sign-in-reset`). In the OpenAPI document, routes that are always owner-only carry `x-owner-only`; the description of the others (settings, single sign-on, keys) says when they refuse. Deleting one conversation and erasing one person's data (`DELETE /v1/admin/subjects/{subjectId}`, a legal request with a deadline) stay with `conversations:delete`, so admins keep them.

**Visitors' own words.** Without `conversations:read`, `GET /v1/admin/insights` leaves out the lists that quote visitors (`topQuestions`, `knowledgeGaps`, `downvoted` with its comments, `searches.gaps`) and topic analyses leave out each topic's `examples`, the `error` of an analysis, and the `name` and `suggestion` of a topic whose name is its most frequent question (`namedBy: "question"`, grouped by shared words; also every topic of analyses made before 1.0.43, which do not say); both answer `quotesWithheld: true`. Counts, and the names and suggestions a model wrote, stay.

A viewer still reads what staff saved in the configuration: verified answers, documents, test questions and test runs. A question copied from a visitor (**Write the answer**, **Add to a test set**, **Correct this answer**) is saved with personal data masked (e-mail addresses, tax codes, IBAN, VAT, card and phone numbers: `fromVisitor: true` on `PUT /v1/admin/sources/{id}/answers` and on each case of `POST /v1/admin/evals/{id}/cases`), but the rest of its wording is kept, and text staff type themselves is saved as written.

**Addresses that may hold a credential** (1.0.45). A webhook's address is often the secret itself (Slack, Teams), and an action, MCP server, AI model server or `api` or suggestions source may carry a key in its path or query. Only roles with `config:write` see these whole; the others get only the origin (`https://hooks.example.com`) in every list and detail (`url` of `GET /webhooks`, `/actions`, `/mcp-servers`, `/sources` and their `{id}`, the source returned by `POST /sources/{id}/sync`, `baseUrl` of `GET /model-connections`), and the console shows that. The `list_sources` tool of `/mcp` gives the origin of `api` and suggestions sources too. Crawled sources (`website`, `url`, `sitemap`, llms.txt) show their whole address to every role: the pages they lead to are cited to visitors, so a secret must never be put in such an address.

People cannot change or remove themselves, so nobody locks themselves out by mistake. Changing someone's role or disabling them ends their sessions immediately. When someone becomes an owner or admin, their open set-password links end, and a password they set through a link from someone who is not an owner (an admin, who could have used the link) is cleared together with their second factors: an owner sends them a new link.

## Set up single sign-on

1. In your identity provider, create a **web application** (OpenID Connect, authorization code flow) with the redirect URI shown in the console under *Team and sign-in*: `https://<your server>/auth/oidc/callback`.
2. In the console, enter the **issuer URL**, **client id** and **client secret**, then save. The server checks the issuer's discovery document before saving.
3. Invite people by e-mail and pick their role. They choose *Sign in with single sign-on* on the console's sign-in page.
4. An owner signs in with it once. From then on the organization's own passwords are off ([below](#passwords-and-single-sign-on)).

| Provider | Issuer URL |
|---|---|
| Microsoft Entra ID | `https://login.microsoftonline.com/<directory-id>/v2.0` (single-tenant app) |
| Google Workspace | `https://accounts.google.com` |
| Okta | `https://<org>.okta.com` (or a custom authorization server URL) |
| Auth0 | `https://<tenant>.<region>.auth0.com/` |
| Keycloak | `https://<host>/realms/<realm>` |
| Authentik, Zitadel, Ping, OneLogin, … | The provider's issuer URL |

Options:

- **Allowed e-mail domains**: only these domains may sign in.
- **Create accounts on first sign-in**: off by default (invited people only). When on, anyone from an allowed domain gets an account with the chosen role (never `owner`).

**Require multi-factor authentication at your identity provider.** The console asks for no second factor after single sign-on: it relies on the provider, as for every other application your staff use through it. This is the default; whether the console should also check how the provider signed the person in (`amr`) is open for the product owner to decide.

## Passwords of the console's own

Every organization allows passwords until an owner first signs in with its single sign-on ([below](#passwords-and-single-sign-on)).

**Inviting.** Invite the person under *Team and sign-in*: where passwords are allowed, **Invite** also issues their set-password link (`POST /v1/admin/users/{id}/password-link`). With mail set up on the server (`SMTP_URL` and `MAIL_FROM`, [configuration](configuration.md#data)) the link is e-mailed; without it the console shows it once, to copy and hand over yourself. Do not send another right after: a new link ends the older ones. Later, the person's row has **Send set-password link** (with mail) or, without mail, **Copy link** (no password yet) or **New password** (a reset). An invitation link lasts 72 hours, a reset link 30 minutes; each works once. Whoever may manage a person may send it, except to themselves; for an owner or admin, only an owner (an admin who invites one is told that an owner sends the link).

**Passwords** are 15 to 128 characters (a sentence works well), compared after Unicode normalization (NFKC), and refused when they are a known common password or contain the person's e-mail or the organization's name. They are stored as argon2id hashes ([ADR 0007](adr/0007-console-accounts.md)).

**Signing in.** E-mail and password on the sign-in page. When the same e-mail and password work in several organizations on one server, the page asks for the organization id. Then, if the person has a second factor, it asks for it; an owner or admin without one sets it up first. Every failure gets the same answer (unknown e-mail, wrong password, attempts held, a disabled account with a wrong password), so the page never tells whether an account exists. The one exception (1.0.46): a person whose account is disabled and who enters the right password, when no enabled account of that e-mail takes that password, is told before any second factor that their access was deactivated and to ask an owner or admin, so only someone who knows the password learns it.

**Wrong passwords.** Attempts are counted per e-mail and client address, before anything is checked:

- after 10 attempts from one address without a completed sign-in, that address waits 15 minutes (the right password included);
- over 100 attempts in an hour for one e-mail, from all addresses, each address may try once a minute. This slows an attack down without locking the person out: their own address keeps its own count;
- the person gets an e-mail about it, at most once a day;
- **Unlock** in *Team and sign-in* (`POST /v1/admin/users/{id}/unlock`) lets their attempts through again at once. For an e-mail that also has an account in another organization on the server, it ends the person's own wait after wrong codes, but not the holds of the e-mail, which count for both organizations and end on their own; the answer, and the **sign-in held** mark in the list, are the same either way, so neither tells whether such an account exists. A sign-in to the other organization's account takes back only the attempts it counted itself from the address it completes from (its password, its code checks): it does not reset the wrong guesses counted against this one.

Per client address there are also limits on sign-ins (30 per 15 minutes), forgot-password requests (10 an hour), set-password links (30 an hour) and second-factor steps (30 per 15 minutes). Behind a proxy, set `TRUST_PROXY`, or every person shares the proxy's address ([configuration](configuration.md#core)).

**Forgot password?** Shown on the sign-in page only when the server can send e-mail. It e-mails a 30-minute reset link to each account with that e-mail that has a password, is enabled and whose organization allows passwords, at most 3 an hour per account. The page answers the same, at once, whether or not an account exists.

<a name="second-factor"></a>

## Two-step verification

**Who must use one.** Owners and admins who sign in with a password. A new owner or admin sets it up at their first sign-in. Someone promoted to owner or admin without one may choose **Later** for 7 days, then must. Other roles may add one in **My account**, and are then asked for it at every password sign-in. Single sign-on asks for none (see above).

**Kinds.**

- **Authenticator app** (TOTP: 6 digits, 30 seconds; a code from one step before or after is accepted, and each code works once).
- **Passkey**: this device or a security key, with fingerprint, face or PIN (WebAuthn). Passkeys work only when the console is on `https://` (or `localhost`). They belong to the console's address, the host of `PUBLIC_BASE_URL`: after the console moves to another address, people sign in with a code or a recovery code and add their passkey again.
- **Recovery codes**: 10 one-time codes (`xxxx-xxxx-xxxx`), shown once after the first factor is set up, to copy, download or print. They are a way back in when the factor is lost, not a factor of their own. **Make new recovery codes** replaces the set.

**At sign-in** the person has 5 minutes and 5 wrong codes per attempt; after that they start again. Wrong codes also count like wrong passwords, and after 20 wrong codes for one account from any addresses since its last completed sign-in, the code step waits for the whole account (counted per account: an account with the same e-mail in another organization neither adds to the count nor clears it) (15 minutes, doubling each time up to 24 hours). The person is told by e-mail, at most once a day.

**Reset verification** in *Team and sign-in* (`DELETE /v1/admin/users/{id}/second-factors`) removes a person's two-step verification (authenticator app, passkeys and recovery codes) and signs them out; owners and admins set it up again at their next sign-in. For an owner or admin, only an owner may do it. The person is told by e-mail.

## My account

In the account menu, every person who signs in with a password can:

- change the password (with the current one); their other sessions end;
- add, replace or remove the authenticator app, add, rename or remove passkeys, and make new recovery codes, each after confirming with the current password or a code;
- see their sessions and sign out the others.

Owners and admins cannot remove their last second factor. Adding or removing a factor ends the person's other sessions. The person is told by e-mail of each change to their password or factors.

## Passwords and single sign-on

Each organization has its own switch: **Allow passwords in this organization** (*Team and sign-in → Passwords*, shown once single sign-on is saved or while passwords are off; `localPasswords` in `PATCH /v1/admin/settings`).

- **Turned off by single sign-on.** When an enabled owner first signs in with the organization's single sign-on, its passwords are turned off. This happens once per set-up: if an owner turns passwords back on, they stay on; a new issuer, or removing single sign-on and setting it up again, is a new set-up. Saving the settings alone never turns them off, so a mistyped client, secret or domain cannot lock everyone out. It is audited as a `settings.update` by `system`, and the owners are told by e-mail. Organizations that used single sign-on before 1.0.44 start with passwords off. This default was approved for the product; an owner can change it.
- **Turned off or on by an owner.** Off needs single sign-on enabled (`409 sso_required`) and an enabled owner who has signed in with it since its issuer, client, secret or e-mail domains last changed (`409 sso_owner_required`; `ownerLinked` in `GET /v1/admin/sso` says whether one has). Turning them on again lists the people who still have a password from before: their passwords are cleared unless the owner ticks **Keep their passwords** (`keepPasswords: true`), because a password unused since single sign-on took over may be old or known to others. Second factors stay.
- **While passwords are off**, nothing a password opens works: password sign-in, forgot password, set-password links (issuing, checking and using them: `409 passwords_off`), sign-ins waiting for a second factor, and password sessions (refused at their next request). Turning passwords off ends all of these at once. Single sign-on sessions and admin keys keep working.
- **Single sign-on stays usable while passwords are off.** Removing it, switching it off or moving it to another issuer is refused (`409 passwords_off`: turn passwords on first). So are e-mail domains that leave out every owner who signs in with it, and demoting, disabling or removing the last enabled owner who does (`409 last_sso_owner`). The client id and secret can still be changed, since secrets must be rotated: after saving one, try it in a private window before you sign out.

## When someone is locked out

- **A person forgot their password**: **Forgot password?**, or an admin sends a new link (an owner, for an owner or admin).
- **A person lost their authenticator app or passkey**: a recovery code, or **Reset verification** by an admin (an owner, for an owner or admin).
- **Attempts are held**: wait, or **Unlock**.
- **Nobody can sign in to the console** (the only owner lost their factor, or single sign-on stopped working while passwords are off): an admin API key still works and acts as owner (on the sign-in page, **Other ways to sign in** → **Admin key**). On the server, the [`console-access` command](operations.md#console-access) lists the people of an organization, prints a set-password link, resets a second factor, unlocks an e-mail or turns passwords back on. With a platform token, the operator can also issue a recovery admin key ([tenants](operations.md#tenants)).

## How sign-in works

**Single sign-on.** Authorization code flow with PKCE (S256), `state` and `nonce`. The ID token is verified against the provider's published keys (cached, refreshed when the provider rotates keys): signature (asymmetric algorithms only), issuer, audience, expiry and nonce. The first sign-in links the invitation by **verified** e-mail address; after that the person is recognised by issuer and subject, so a later e-mail change at the provider cannot take over another account. Requests to the provider use the same SSRF protection as crawling; for an identity provider on your internal network set `OUTBOUND_ALLOW_PRIVATE_NETWORKS=true`. After the provider redirects back, the console receives a one-time code (valid for 60 seconds) and exchanges it for a session.

**Sessions.** Either way, the console gets a session token (`ga_cs_…`) that it keeps in tab storage and sends as a bearer token, like an API key. The admin API never reads cookies, so it is not exposed to cross-site request forgery ([ADR 0007](adr/0007-console-accounts.md)). Sessions last `CONSOLE_SESSION_HOURS` (default 12) and end on sign-out, when the person's role changes or they are disabled, when their password changes (their other sessions), and for password sessions when their organization turns passwords off. Each session records how it was opened (single sign-on or password, and the second factor used).

**Audit.** Sign-ins (with the method and factor), refused sign-ins (with the reason), held attempts, sign-outs, set-password links, password and factor changes, resets and unlocks are written to the [audit log](api.md#audit-log), along with every change people make. Passwords, codes and passkey answers are never recorded. Sign-in entries keep the person's IP address and browser for `AUDIT_RETENTION_DAYS` (400 days by default).

With several tenants on one server, the sign-in page asks for the organization id (the tenant id) when more than one tenant has single sign-on, or when one e-mail and password work in several.
