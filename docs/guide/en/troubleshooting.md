# Troubleshooting

Symptom, likely cause, what to do. For administrators and operators. Start from what you see; if the steps do not solve it, see [when to call technical support](#when-to-call-technical-support).

Two places help with almost every problem:

- **Overview → Health and forecast**: alerts in plain words, with what to do.
- **Conversations → (a conversation) → Details** next to an answer: which model answered, how long it took, which passages it read, any error.

Contents: [Answers](#answers) · [Models and costs](#models-and-costs) · [Knowledge](#knowledge) · [The chat on the site](#the-chat-on-the-site) · [Quality tests](#quality-tests) · [Inbox and operators](#inbox-and-operators) · [Console](#console) · [Technical support](#when-to-call-technical-support)

## Answers

### The assistant says it found nothing, or does not know

What visitors see: an answer such as "I couldn't find anything about that in the documentation I have access to…", or the assistant saying it has no information.

| Likely cause | What to do |
| --- | --- |
| The information is not in your knowledge | **Knowledge → Test search** with the same question. If nothing relevant comes up, add the page or a verified answer (**Insights → Knowledge gaps → Write the answer**) |
| The source exists but is not ticked in the assistant | **Assistants → Edit → Knowledge sources** |
| The source is reserved (access tags other than `public`) and the visitor is not signed in | Check the source's **Access** column; public information must be tagged `public` |
| The page was not read (behind a login, built only by JavaScript, outside the start folder, over **Max pages**) | Open **Documents** of the source and look for it; see [A source is not updating](#a-source-is-not-updating-or-misses-pages) |
| Visitors use other words than your pages | Add those wordings as extra question lines in a verified answer |

### Wrong or outdated answers

| Likely cause | What to do |
| --- | --- |
| The page itself is outdated, or an older page says something different | Fix the page on the site, then **Sync** the source; or write a verified answer, which takes precedence |
| The source has not been read again since the change | **Knowledge → Sync**; set **Keep in sync** to **Daily** |
| **Answer only from knowledge sources** is unticked, so the model also uses general knowledge | Tick it in the assistant |
| The model misread right passages | **Details** on the answer: if **Knowledge used** shows the right passages, write a verified answer with **Correct this answer**, or make the instructions clearer |

### Slow answers

What visitors see: "Thinking…" for a long time before the first words.

| Likely cause | What to do |
| --- | --- |
| A slow or overloaded model (common with local models without a graphics card) | **Overview → Health and forecast → Time to the first words**. Choose a faster model, or ask technical support for more capacity |
| The main model fails and the next one takes over after a delay | Look at **Answered by a backup**; see [backups](#backups-answers-from-another-model) |
| Many visitors at once | Visitors may see "The assistant is very busy right now. Please try again in a few seconds." If it happens often, call technical support |

### Answers are only quotes

What visitors see: "Here is what I found in the documentation:" followed by passages, instead of a written answer.

| Likely cause | What to do |
| --- | --- |
| No language model is connected | **AI models → Connect a model** |
| The widget's daily token budget is used up (alert "… used up today's token budget") | It returns to normal at midnight UTC. If it happens often, raise **Daily token budget** in **Widgets → Edit** (or the default in **Settings**) |
| Every model failed (key refused, no credit, provider down) | **AI models → Test** each model; see below |

### "The assistant is unavailable right now" or "The AI service is temporarily unavailable"

| Likely cause | What to do |
| --- | --- |
| The server is restarting or being updated (a few seconds to a minute) | Wait and try again |
| No model could answer and there is no quotes-only fallback | **AI models → Test**; fix the key or credit |
| The server or database is down | If it lasts more than a few minutes, call technical support |

Other messages visitors may see: "The answer took too long. Please try again." (a model too slow), "The answer was interrupted. Please try again." (a server restart while answering), "You're sending messages too quickly." (a limit per visitor, it passes by itself), "Connection problem." (the visitor's network).

"The assistant is paused for now. Please try again later.": someone on the team paused the widget. **Widgets** shows **Paused**, since when and by whom; **Resume** starts it again ([pause the chat](admin-guide.md#pause-the-chat)).

## Models and costs

### Backups: answers from another model

The Overview alert reads "…% of answers needed a backup". When the first model of an alias fails before writing, the next one answers automatically, down to quotes only. Visitors see no error, but answers may get worse or turn into quotes. The alert names the model and the cause:

| Cause shown | What it means | What to do |
| --- | --- | --- |
| "its API key was refused" | The key is wrong, revoked or expired | Create a new key with the provider; **AI models → Edit → API key**, **Test the connection**, **Save** |
| "the account has no credit left" | Prepaid credit or spending limit reached | Top up or raise the limit in the provider's account; then **Test** |
| "too many requests, or the quota is used up" | The provider's rate limit or quota | Raise it with the provider, or add a second model for the same alias |
| "the model was not found on the server" | Wrong model name, or a model retired by the provider, or not loaded on a local server | **Load the server's models** and pick a valid one |
| "it did not answer in time" / "the provider's server returned errors" | Slow or failing provider | Usually temporary; if it lasts, add or switch to another model |
| "it could not be reached" | Wrong address, network, or a local server that is off | Check the address; for local servers, call technical support |

After the fix, **Test** says **Works** and, within the next answers, the alert goes away (it describes the chosen period, so it may take a while to clear: switch to **7 days**).

### The estimated cost looks wrong

It is an estimate: tokens of answers times the prices **you** entered in **AI models**. Short helper tasks are not counted, and models without a price are not counted ("the real cost is higher"). Check the prices per **million** tokens and their currency. The provider's invoice is the real figure.

## Knowledge

### A source is not updating, or misses pages

Look at **Knowledge**: the **Status** column and the error under it.

| What you see | Likely cause | What to do |
| --- | --- | --- |
| **update failed** with a network error or timeout | The site or API was unreachable | **Sync** again later; if it repeats, check the site is online, then call technical support |
| **update failed** mentioning a private or blocked address | The site is on your internal network | The server must be allowed to reach it: technical support |
| **up to date** but few documents | Start page too deep or too high, **Max pages** too low, pages behind a login or built only by JavaScript, pages excluded by the site's `robots.txt` | Change **URL** or **Max pages** (**Edit**), or use a sitemap source; pages behind a login can be uploaded as files |
| **up to date** but old content | **Keep in sync** is **Only when I click Sync** | Choose **Daily**; press **Sync** now |
| API source: a message such as "… have no text in the body field …" | The API changed (a renamed field); nothing was deleted, to be safe | Show the message to whoever runs that system; fix **Content fields** with **Edit**, **Test**, then **Sync** |
| API source: **The API lists … of … items: nothing was removed.** under **Status** (also **The API lists … items; the source holds … documents** or **The API no longer lists any item**), with **Accept the shorter list** | The API lists far fewer items than at its last complete sync, or than the documents the source holds (for example after you changed its settings), or none; nothing was deleted, to be safe | Ask whoever runs that system whether the list really is shorter now (for example data removed by law). If it is, press **Accept the shorter list**, check the numbers and titles, then **Accept and sync**; if not, show them the message |
| API source: **The last sync stopped at the item limit (…) with more items listed** | The API publishes more items than **Max items**; the others were not read, and nothing was deleted, to be safe | Raise **Max items** with **Edit** (up to 5000), then **Sync**; for a longer list, ask technical support to narrow it with a filter in the **URL** |
| Sitemap or llms.txt source: **The sitemap lists … of … pages: nothing was removed.** (or **llms.txt lists …**, **… no longer lists any page**), with **Accept the shorter list** | The file lists far fewer pages than at its last complete sync, or none; nothing was deleted, to be safe | Check the site: if those pages were really taken down, press **Accept the shorter list**, check the numbers and titles, then **Accept and sync**; if not, ask whoever runs the site to fix its sitemap |
| **The last sync stopped at the page limit (…) with more pages found** (or **… more pages listed**) | The site, sitemap or llms.txt has more pages than **Max pages**; the others were not read, and nothing was deleted, to be safe | Raise **Max pages** with **Edit** (up to 5000), then **Sync**; for a website source you can instead use the start page of a smaller section |
| **The sitemap index lists more sitemap files than one sync reads (50)** | A large site splits its sitemap into many files; the others were not read, and nothing was deleted, to be safe | Add the sitemap files you need as sources of their own |
| Website source: **A sitemap the site lists could not be read** (with its address) | The site's sitemap answered an error or did not answer; the pages only it lists were not deleted, to be safe | **Sync** again later; if it keeps failing, ask whoever runs the site to fix the sitemap |
| Website source: **A page could not be read, so the pages linked only from it were not reached** (or **… pages could not be read …**) | A page of the site answered an error or did not answer; the pages below it were not deleted, to be safe | **Sync** again later; if it keeps happening, ask whoever runs the site why some pages do not open |
| Website source: **The start page could not be read** (with its address) | The start page answered an error, or the site moved it; nothing was deleted, to be safe | Check the **URL** with **Edit**; if the site moved the page, enter its new address |
| **A page is too large to read whole: …** (or **… pages are too large …**), with the address of the page (or of one of them) | A page holds more than a sync reads (8,388,608 characters of HTML, scripts, styles, comments and noscript aside, 100,000 elements or 200,000 texts between tags); only its beginning is in the knowledge. On a website source the pages linked only from the rest were not deleted, to be safe, unless the page asks that its links not be followed | If the rest is needed, ask whoever runs the site to split the page |
| Website source: **failed**, and the technical details say **robots.txt answered HTTP …** | The site's `robots.txt`, which says what may be read, answered an error; no page was read and nothing changed | Wait: the sync tries again on its own; if it keeps failing, ask whoever runs the site to check `robots.txt` |
| Website source: **failed**, and the technical details say **the site does not answer at …** | Nothing answered at that address: the address is wrong, the site is down, or a firewall does not let this server in. The cause is in brackets: **the connection was refused** (nothing listens there), **the name was not found** (the name does not exist), **no answer in time**, **its TLS certificate could not be verified**, **the secure connection could not be set up**; a cause without words shows its code after **no connection**. No page was read and nothing changed | Check the **URL** with **Edit** and open it in a browser; the sync tries again on its own. If the site opens for you, ask whoever runs it whether it lets this server in |
| Stuck on **queued** or **updating** for a long time | A very large site, or a server busy with other syncs | Wait; if nothing moves for an hour, call technical support |

The Overview alert "The knowledge source … could not be updated" means the same. Meanwhile, answers use the last copy that was read; when no page was ever read, the alert says so, and the assistant has nothing from this source until a sync succeeds.

## The chat on the site

### The chat does not appear

| Likely cause | How to check | What to do |
| --- | --- | --- |
| The widget is paused with **Hide the chat** | **Widgets** shows **Paused** in its row (also **Overview → Needs attention**) | Press **Resume** when the problem that led to the pause is solved; pages show the button again within a minute ([pause the chat](admin-guide.md#pause-the-chat)) |
| The site's address is not in **Allowed websites**, or is written differently (`http` instead of `https`, with or without `www`, with a path) | Press F12 in the browser, tab **Console**: "[m-ai-a] widget unavailable on this site: config 403" | Add the exact address in **Widgets → Edit → Allowed websites**, wait a minute, reload the page |
| Wrong widget id in the code, or the widget was deleted | Same message with 404 | Copy the code again from **Widgets → Embed** |
| The code is not on that page | View the page source and search for `loader.js` | Ask the web team to add it to the common template |
| The site's Content Security Policy blocks it | Console messages that mention "Content Security Policy" | Web team: see [website integration](website-integration.md#content-security-policy) |
| The button is hidden behind another element, or off screen | The chat opens with `MAiA.open()` typed in the console | Set **Stacking order (z-index)** or the distances in **Widgets → Edit** |
| The page is cached (an old version without the code) | It appears after a forced reload (Ctrl+F5) | Ask the web team to clear the site's cache |
| The code has `data-launcher="false"` | The chat opens only from the site's own button | Expected; check that button |

On an address that is not allowed, `MAiA.open()` and the site's own chat buttons open nothing either. If a chat already open says "The assistant is not available on this page.", the address stopped being allowed after the page was loaded: see the second row.

### Visitors see the sign-in message

"To use the assistant, sign in to the site." with no box to type in.

| Likely cause | What to do |
| --- | --- |
| The widget is set to **Only people signed in to the site**, and the visitor is not signed in | Expected. If the chat should be open to everyone, choose **All visitors** in **Widgets → Edit** |
| The visitor is signed in, but the site does not pass the sign-in to the chat | Web team: the page must call `MAiA.identify(…)` ([website integration](website-integration.md#signed-in-users)) |
| The site's token is refused: the identity secret was rotated, or the token lasts more than one hour | Web team: use the current secret (after **Rotate secret**) and an expiry of at most one hour |

### The chat covers the cookie banner, or a menu covers the chat

**Widgets → Edit → Stacking order (z-index)**: a value lower than the cookie banner's and higher than the site's fixed header. If the button overlaps other floating buttons, use **Distance from the side** and **Distance from the bottom**.

## Quality tests

### Questions fail

Open **Results** of the run; the checks of each question show what failed.

| Check that failed | Likely cause | What to do |
| --- | --- | --- |
| **Must include** | The knowledge lacks the fact, or the phrase is too exact | Read the answer. If the fact is there in other words, shorten the phrase to the key fact; if it is missing, fix the knowledge |
| **Must cite** | The page title or address changed, or another page answered | Update **Must cite**, or check with **Test search** |
| **Expected behavior** | It answered when it should refuse or hand off, or the opposite | Check the assistant's blocked topics and handoff settings |
| **Reference answer** (low score) | The answer differs in substance from the reference | Compare the two; fix the knowledge or update the reference |
| **Reference answer** "(the AI model gave no score)" | The model that compares the answers did not answer, or answered without a score | The key words were compared instead. When it answered, the start of its reply is shown in quotes: if this happens often, ask technical support to set another model for the comparison |
| "This question failed with an error.", and **Technical details** say "timed out…" | The model is too slow for the test | Ask technical support to raise the limit or run fewer questions at once |
| Many questions "got worse" after a change | The change made things worse | **Assistants → History → Compare**, and **Restore** the previous version if needed |

The tests and the comparison with reference answers need a language model; with quotes only they cannot score well.

## Inbox and operators

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| No request ever arrives | **Talk to a person** is off in the assistant | **Assistants → Edit → Human handoff** |
| The **Inbox** shows requests but no **Take over** button or reply box | The person's role can read requests but not answer (**Editor**, **Analyst**) | Give them the **Agent** role in **Team and sign-in** |
| **Draft with AI** gives an error | No language model available, or it did not answer | Write the reply by hand; check **AI models** |
| The visitor still sees "Waiting for an operator" | Nobody has taken over or resolved the request yet, or the visitor's page is offline | Take it over or resolve it in the **Inbox**: their chat updates as soon as it is back online |
| The visitor sees an odd name | **Your name for visitors** was left with an unwanted value | Correct the field before the next reply; for a team name, set **Team name shown to visitors** in the assistant |
| A resolved request is back in **Waiting** | The visitor asked for a person again, or someone pressed **Hand back to assistant** (which puts it back in the queue) | Normal; use **Resolve** to close |

## Console

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| "E-mail or password is wrong, or there were too many attempts…" | A wrong e-mail or password, or attempts held after many failures | Check the e-mail, wait a few minutes, or use **Forgot password?** (when the page shows it); an administrator can press **Unlock** in **Team and sign-in** |
| "Your access has been deactivated: ask an owner or administrator." (from version 1.0.46) | An owner or administrator disabled your account. The page says so only after the right password: anyone else gets the message above | Ask an owner or administrator: they press **Enable** on your row in **Team and sign-in** |
| "The code is wrong. Check that your phone's time is correct." or "Too many wrong codes…" | The authenticator app's code is wrong or the phone's clock is off; after 5 wrong codes the sign-in ends | Correct the phone's time and start again from **Back to sign-in**; with the phone lost, **Use a recovery code**, or ask an administrator for **Reset verification** |
| "This link has expired, was used or was replaced…" | A set-password link lasts 72 hours (a reset 30 minutes), works once, and a new one ends the older ones | Ask whoever invited you for a new link |
| "This key is wrong or has been revoked…" | Wrong or revoked key | Sign in with your e-mail and password (or single sign-on) instead: the key is only for automation and emergencies. If you really need one, ask an owner for a valid key |
| Single sign-on refuses you | Not invited, a different e-mail, a domain not allowed, account disabled | Ask an administrator to check **Team and sign-in** |
| You were signed out | The tab was closed (the sign-in is kept per tab), the session expired, or your role changed | Sign in again |
| An error after pressing a button | Your role does not allow that action | Ask an administrator |
| Text in English in an Italian console | Some error messages come from the server in English | Note the text and pass it to technical support if needed |

## When to call technical support

Call when:

- an **urgent** alert stays after the checks above, or failed answers keep growing;
- visitors get "unavailable" messages for more than a few minutes;
- the console does not load, or nobody can sign in;
- a source on your internal network, or a local model, cannot be reached;
- attachment storage is full;
- **at once** if you suspect a security problem: a key or secret shared by mistake, unknown entries in the **Audit log**, unexpected exports. Meanwhile revoke the key (**Settings → API keys → Revoke**) or rotate the widget secret, together with the web team.

What to send, so they can help quickly:

1. date and time (with your time zone) and how often it happens;
2. the widget and assistant concerned, and the page of the site;
3. the exact message, with a screenshot;
4. for a wrong or failed answer: the conversation (title and visitor id) and, from **Details**, the model and the run code shown at the bottom;
5. for the chat on the site: the messages in the browser console (F12);
6. what changed just before (the **Audit log** shows it).
