# ADR 0007: Console accounts: bearer session tokens, not cookies; argon2id without a native module

Status: accepted (1.0.44)

## Context
The console got its own passwords and second factors next to single sign-on ([access.md](../access.md)). Two choices shape the rest: how a signed-in browser proves who it is on each request, and how passwords are hashed. The server must keep running from one `pnpm deploy` folder on hosts without build tools (shared hosting with cPanel included), on Node 22 and later, and add no infrastructure (ADR 0001).

## Decision
- **Sessions are bearer tokens, as before.** A password sign-in ends the same way as single sign-on: the console gets a random session token (`ga_cs_…`, stored only as its SHA-256), keeps it in tab storage (`sessionStorage`) and sends it in the `Authorization` header, like an admin key. The admin API reads no cookie, so cross-site requests carry no credentials and need no CSRF tokens. The public sign-in endpoints, which take no token, accept only JSON and refuse another site's `Origin`. Each session records how it was opened (single sign-on or password, and the second factor), so password sessions can be refused when an organization turns passwords off.
- **Passwords are argon2id** with OWASP's parameters (19 MiB, 2 passes, parallelism 1: `m=19456,t=2,p=1`), stored as the standard PHC string. Node's own `crypto.argon2` (Node 24.7 and later) computes it; on older Node, `hash-wasm`'s WebAssembly argon2id runs it in one worker thread, so a hash never blocks the event loop. Both write and read the same string, so a database moves between servers. Hashes wait in a short queue; past it the server answers `503` with `Retry-After`.

## Alternatives considered
- **An `HttpOnly` session cookie.** It would keep the token out of reach of scripts, but every admin route would then need CSRF protection (tokens or strict `SameSite` plus `Origin` checks), and the console would have two ways to authenticate (cookie for people, header for keys) instead of one. Rejected for now: the console already keeps admin keys and single sign-on sessions in tab storage, and ships with a strict Content Security Policy (`script-src 'self'`, no inline scripts), which is the main defence for a token a script could read. The trade-off is that a cross-site scripting bug in the console would expose the session; tab storage at least ends it with the tab.
- **The `argon2` npm package (native).** Faster, but it needs a compiler or a prebuilt binary per platform, an install script (blocked by default in pnpm 10), and breaks the portable `pnpm deploy` folder. Rejected.
- **bcrypt or scrypt.** bcrypt truncates at 72 bytes and is weaker against GPUs; scrypt is in Node but not the current OWASP first choice. argon2id is the recommended default and Node now ships it.
- **A slow hash for recovery codes too.** Not needed: the codes are random and long, and are stored as a keyed HMAC whose key is not in the database ([security.md](../security.md#console-accounts)).

## Consequences
One authentication path for keys, single sign-on and passwords; no CSRF tokens anywhere in the admin API. The console's CSP must stay strict, and any new inline script or third-party script in the console is a security change. Hashing costs about 26 ms on Node 26 (more on the WebAssembly path) and is capped per server by the queue. When Node 22 support ends, the WebAssembly path and `hash-wasm` can be dropped without touching stored hashes.
