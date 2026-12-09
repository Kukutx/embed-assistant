# Console access: people, roles and single sign-on

Two kinds of callers use the admin API and console:

- **API keys** (`ea_admin_…`) for automation, CI and break-glass access. They hold every permission. Create them in *Settings*.
- **People**, who sign in to the console with your identity provider through OpenID Connect. Each person has one role.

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

**Owner-only actions.** Some actions delete many conversations at once, decide how long they are kept or who signs in as whom, so only owners (and API keys with the `admin` scope, which act as owners) take them, whatever the other permissions: changing the retention period (`retentionDays` in `PATCH /v1/admin/settings`; another role may send the saved value unchanged with the other settings), deleting an assistant and deleting a widget (their conversations go with them), any change to single sign-on (`PUT /v1/admin/sso`, `DELETE /v1/admin/sso`): setting up, changing or removing the provider (`sso.issuer`: whoever controls it can sign in as any invited person, an owner included), switching it off (`sso.disable`: people who sign in only through it would be locked out) and changing any other value (`sso.settings`: the client id or secret, the allowed e-mail domains, accounts created on first sign-in, switching it on; a wrong one locks everyone out of signing in with it). Another role may send the saved values unchanged (domains in any order, without `clientSecret`: any secret it sends is refused, even the stored one, so the answer cannot confirm a guess); the check runs again under the tenant's lock when saving, so an owner's change made meanwhile is not undone. And managing API keys with the `admin` scope. Others get `403` with `details: { role, reason: "owner_only", action }` (`settings.retention`, `assistants.delete`, `widgets.delete`, `sso.issuer`, `sso.disable`, `sso.settings`, `keys.admin`). In the OpenAPI document, routes that are always owner-only carry `x-owner-only`; the description of the others (settings, single sign-on, keys) says when they refuse. Deleting one conversation and erasing one person's data (`DELETE /v1/admin/subjects/{subjectId}`, a legal request with a deadline) stay with `conversations:delete`, so admins keep them.

**Visitors' own words.** Without `conversations:read`, `GET /v1/admin/insights` leaves out the lists that quote visitors (`topQuestions`, `knowledgeGaps`, `downvoted` with its comments, `searches.gaps`) and topic analyses leave out each topic's `examples`, the `error` of an analysis, and the `name` and `suggestion` of a topic whose name is its most frequent question (`namedBy: "question"`, grouped by shared words; also every topic of analyses made before 1.0.43, which do not say); both answer `quotesWithheld: true`. Counts, and the names and suggestions a model wrote, stay.

A viewer still reads what staff saved in the configuration: verified answers, documents, test questions and test runs. A question copied from a visitor (**Write the answer**, **Add to a test set**, **Correct this answer**) is saved with personal data masked (e-mail addresses, tax codes, IBAN, VAT, card and phone numbers: `fromVisitor: true` on `PUT /v1/admin/sources/{id}/answers` and on each case of `POST /v1/admin/evals/{id}/cases`), but the rest of its wording is kept, and text staff type themselves is saved as written.

**Addresses that may hold a credential** (1.0.44). A webhook's address is often the secret itself (Slack, Teams), and an action, MCP server, AI model server or `api` or suggestions source may carry a key in its path or query. Only roles with `config:write` see these whole; the others get only the origin (`https://hooks.example.com`) in every list and detail (`url` of `GET /webhooks`, `/actions`, `/mcp-servers`, `/sources` and their `{id}`, the source returned by `POST /sources/{id}/sync`, `baseUrl` of `GET /model-connections`), and the console shows that. The `list_sources` tool of `/mcp` gives the origin of `api` and suggestions sources too. Crawled sources (`website`, `url`, `sitemap`, llms.txt) show their whole address to every role: the pages they lead to are cited to visitors, so a secret must never be put in such an address.

People cannot change or remove themselves, so nobody locks themselves out by mistake. Changing someone's role or disabling them ends their sessions immediately.

## Set up single sign-on

1. In your identity provider, create a **web application** (OpenID Connect, authorization code flow) with the redirect URI shown in the console under *Team and sign-in*: `https://<your server>/auth/oidc/callback`.
2. In the console, enter the **issuer URL**, **client id** and **client secret**, then save. The server checks the issuer's discovery document before saving.
3. Invite people by e-mail and pick their role. They choose *Sign in with single sign-on* on the console's sign-in page.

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

## How sign-in works

Authorization code flow with PKCE (S256), `state` and `nonce`. The ID token is verified against the provider's published keys (cached, refreshed when the provider rotates keys): signature (asymmetric algorithms only), issuer, audience, expiry and nonce. The first sign-in links the invitation by **verified** e-mail address; after that the person is recognised by issuer and subject, so a later e-mail change at the provider cannot take over another account. Requests to the provider use the same SSRF protection as crawling; for an identity provider on your internal network set `OUTBOUND_ALLOW_PRIVATE_NETWORKS=true`.

After the provider redirects back, the console receives a one-time code (valid for 60 seconds) and exchanges it for a session token (`ea_cs_…`) that it keeps in tab storage and sends as a bearer token, like an API key. The admin API never reads cookies, so it is not exposed to cross-site request forgery. Sessions last `CONSOLE_SESSION_HOURS` (default 12) and end on sign-out.

Sign-ins, refused sign-ins (with the reason) and sign-outs are written to the [audit log](api.md#audit-log), along with every change people make.

With several tenants on one server, the sign-in page asks for the organization id (the tenant id) when more than one tenant has single sign-on.
