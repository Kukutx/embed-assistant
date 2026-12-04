# Identity: anonymous visitors and signed-in users

## Anonymous (default)

Without any setup every visitor is anonymous. The widget generates a random 128-bit id per browser and keeps it in `localStorage`, so a visitor sees their own history on that browser. Anonymous sessions can only read knowledge tagged `public`.

## Signed-in users

Your backend proves who the user is by signing a short JSON Web Token with the widget's **identity secret** (shown once when the widget is created; rotate it in the console). The secret must never reach the browser.

| Claim | Required | Meaning |
|---|---|---|
| `sub` | yes | Your stable user id (max 256 chars). |
| `exp` | yes | Expiry, Unix seconds, **at most 1 hour ahead**. |
| `iat` | no | Issued at. |
| `name` | no | Display name. |
| `email` | no | Email, for your own transcript review. |
| `groups` | no | Access groups (lowercase `a-z0-9_-`, up to 50). |

Algorithm: `HS256`. The server rejects other algorithms, wrong signatures, expired tokens and lifetimes over one hour, with `details.reason`: `token_expired`, `token_lifetime` or `token_invalid` (every other problem, without saying which check failed). After a database was restored on a server with another `SECRET_KEY`, every token is refused with `secret_unreadable` until the widget's identity secret is rotated ([operations](operations.md#restored-under-another-key)).

A signed-in user's session gets the access tags `public`, `users` and each entry of `groups`. Knowledge sources are tagged when you create them; a chunk is searchable only if it shares at least one tag with the session. The filter runs inside the database query, before ranking, so restricted text never reaches the model for the wrong person.

Sessions created from a user token last at most one hour, so group changes on your side take effect quickly. The widget calls your token function again whenever it needs a new session.

### Wiring it up in the page

Expose an endpoint on your backend that returns a fresh token for the logged-in user, then:

```js
EmbedAssistant.identify(async () => {
  const res = await fetch("/api/assistant-token", { credentials: "include" });
  return res.ok ? res.text() : null; // null = not signed in: anonymous, or the sign-in screen (access mode below)
});
// On logout:
EmbedAssistant.identify(null);
```

Switching identity starts a new conversation, so one person never sees another's history. What the widget keeps in the browser (the conversation, an open request for a person and its notices) belongs to one identity: it is dropped, with the anonymous id, when the page calls `identify(null)` after a signed-in user or a refused token (on a widget open to everyone the visitor goes on anonymously, see below), and when a session starts for someone else: another user, another refused user (told apart by the token's `sub`, read in the browser without checking it and never sent), or a visitor nobody identifies after one of those. A tab writes there only while the browser's identity is its own: after a sign-out or another user's sign-in in one tab, what other tabs still write is not kept. `identify()` called while a session is being started replaces it: the session starts again for the new identity. Calling it again with a new token function (a refreshed token, another view of a single-page site) changes nothing by itself: the widget checks the session at once, and only another user's drops what was kept and clears the screen, also while an answer is written. A page that calls `identify()` a moment after it loads keeps the same user's conversation and request: when the browser holds a signed-in user's state, the widget waits up to 3 seconds for `identify()` before it starts a session (a panel open at once, `ask()`), then goes on without it; other pages never wait. Nothing kept is loaded or followed before the identity is known, and a question asked during the wait is sent then, as that visitor's (in a new conversation when what was kept is someone else's).

## Who can use the assistant (access mode)

Each widget decides who may use the assistant, to balance openness and cost:

| `access` | Who | |
|---|---|---|
| `everyone` (default) | Every visitor, anonymous or signed in | As before 1.0.42. |
| `signed-in` | Only users your site signs in (a user token) | Fewer conversations, less traffic, lower model costs. |

Set it in the console (*Widgets → Edit → Who can use the assistant*) or with `PATCH /v1/admin/widgets/{id}`:

```json
{ "access": "signed-in", "signInUrl": "https://www.example.com/login", "signInMessage": null }
```

- `signInUrl` (optional, `http://` or `https://`): your sign-in page. The widget shows a button that opens it in the same tab.
- `signInMessage` (optional, at most 200 characters): your own text instead of the built-in "To use the assistant, sign in to the site." (in the visitor's language).

With `signed-in`:

- `POST /v1/sessions` without a user token answers **403 `sign_in_required`**. A refused token answers it too (with `details.reason`, see above), never an anonymous session; on widgets open to everyone it is a `401` with the same reason.
- An event stream an anonymous visitor still has open ends at the next event or within 30 seconds.
- Anonymous sessions started before the change stop working within seconds: every chat endpoint answers them 403 `sign_in_required`, so they cannot create conversations or ask questions; the widget then shows the sign-in screen, also from an answer or a conversation it was following.
- The launcher still shows. A visitor who is not signed in (no `EmbedAssistant.identify()`, or a token function that returns `null`) sees a short sign-in screen instead of the chat, with the button when `signInUrl` is set, and no input box; the widget starts no session until a token is available. Once the page calls `identify()` with a token function, the chat appears; `identify(null)` shows the sign-in screen again.
- A user token the server refuses (expired, signed with another secret, `exp` more than an hour ahead) also shows the sign-in screen, and the widget writes the reason in the browser console, for the site's developer: `[embed-assistant] the user token was refused: it has expired: return a fresh token from identify()`. On widgets open to everyone the visitor goes on anonymously, with the same console warning. Both work with servers before 1.0.42 too.
- Signed-in users work as before. Per-IP limits and the daily token budgets still apply.

The public config (`GET /v1/widgets/{id}/config`) carries `access`, `signInUrl` and `signInMessage` (absent on servers before 1.0.42, which means everyone).

Information that a public administration publishes for everyone (opening hours, services, procedures) should normally stay open to all visitors: keep `everyone` for such sites and use `signed-in` for assistants that work with personal data or reserved services.

## Long-term memory

Turn on **memory** on an assistant (`"memory": true`, or *Remember signed-in
users* in the console) and it keeps short facts that **signed-in users** share
(the language they prefer, the plan or product they use, their role) across
conversations. Anonymous visitors never get memory.

- The model saves a fact with a built-in `remember` tool and deletes one with
  `forget`; the visitor sees "Memory updated" when either runs. It is told not
  to keep passwords, payment or bank details or health information, and
  personal data masking (`redactPii`) applies to saved facts.
- The facts are given to the model as data in a delimited block, never as
  instructions. At most 50 per user are kept (identical facts are merged; the
  least recently confirmed go first).
- Users see what is remembered under *Conversations → What I remember* in the
  widget and can delete one fact or everything (`GET /v1/memories`,
  `DELETE /v1/memories/{id}`, `DELETE /v1/memories`).
- Admins can review and delete them per user
  (`GET`/`DELETE /v1/admin/subjects/{subjectId}/memories`); erasing a subject
  deletes them too; facts not used within the tenant's retention period
  expire.
- Memory belongs to the tenant and the user (`user:<sub>`), so every assistant
  of the tenant with memory turned on shares it.

## Signing examples

### Node.js (no dependencies)

```js
import { createHmac } from "node:crypto";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
export function assistantToken(user, secret) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: user.id, name: user.name, groups: user.groups, iat: now, exp: now + 600 })}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}
```

### Python (PyJWT)

```python
import time, jwt
def assistant_token(user, secret):
    now = int(time.time())
    return jwt.encode({"sub": user.id, "name": user.name, "groups": user.groups, "iat": now, "exp": now + 600}, secret, algorithm="HS256")
```

### Go (github.com/golang-jwt/jwt/v5)

```go
func AssistantToken(userID string, groups []string, secret []byte) (string, error) {
	now := time.Now()
	claims := jwt.MapClaims{"sub": userID, "groups": groups, "iat": now.Unix(), "exp": now.Add(10 * time.Minute).Unix()}
	return jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString(secret)
}
```

### Java (com.auth0:java-jwt)

```java
String token = JWT.create()
    .withSubject(user.getId())
    .withArrayClaim("groups", user.getGroups())
    .withIssuedAt(Instant.now())
    .withExpiresAt(Instant.now().plusSeconds(600))
    .sign(Algorithm.HMAC256(secret));
```

### C# (System.IdentityModel.Tokens.Jwt)

```csharp
var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(secret));
var token = new JwtSecurityToken(
    claims: new[] { new Claim("sub", user.Id), new Claim("name", user.Name) },
    expires: DateTime.UtcNow.AddMinutes(10),
    signingCredentials: new SigningCredentials(key, SecurityAlgorithms.HmacSha256));
var jwt = new JwtSecurityTokenHandler().WriteToken(token);
```

### Ruby (jwt gem)

```ruby
now = Time.now.to_i
JWT.encode({ sub: user.id, groups: user.groups, iat: now, exp: now + 600 }, secret, "HS256")
```

### Rust (jsonwebtoken)

```rust
let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
let claims = json!({ "sub": user_id, "iat": now, "exp": now + 600 });
let token = encode(&Header::new(Algorithm::HS256), &claims, &EncodingKey::from_secret(secret.as_bytes()))?;
```
