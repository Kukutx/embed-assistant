# Knowledge sources

Where assistants get their answers from. Every source has a type:

| Type | What it reads |
| --- | --- |
| `website` | A start page and the pages it links to, on the same site and under the same folder (respects `robots.txt`) |
| `sitemap` | Every page of a `sitemap.xml`, or of an [llms.txt](https://llmstxt.org) index |
| `url` | One page |
| `api` | A JSON REST API: each item it returns becomes a document (see below) |
| `manual` | Files uploaded in the console and documents pushed with `PUT /v1/admin/sources/{id}/documents` |
| `answers` | Verified answers written by the team |

`website`, `sitemap`, `url` and `api` sources are read in the background when they are created, on demand (`POST /v1/admin/sources/{id}/sync`) and, with `syncIntervalHours`, on a schedule. What is no longer there is removed, but a sync that failed too often to be sure keeps what it had, and so does a sync that read only part of a source ([below](#sitemap-llmstxt-and-website-sources)).

## Search

A question is searched by keywords and, with an embeddings model, by meaning; the two result lists are merged, then reordered by the reranker when one is configured.

- **Many tenants, one index.** The vector index holds every tenant's passages and is filtered by tenant, source and access after the search. With pgvector 0.8 or later the search keeps scanning until enough passages pass the filters (`RETRIEVAL_HNSW_ITERATIVE_SCAN`, `RETRIEVAL_HNSW_EF_SEARCH`), so a small tenant among large ones still gets its vector results. With an older pgvector the server warns at start: update the extension.
- **The vector index** is created per embedding dimension the first time vectors of that size are stored, in the background with `CREATE INDEX CONCURRENTLY`, so syncs and uploads keep writing meanwhile (search works without it, only slower). An index left INVALID by an interrupted build is dropped and built again.
- **"The latest news".** Neither search knows which items are newest. When a question asks for the latest or most recent items (*ultime*, *ultimi*, *recenti*, *novità*, *nuove*, *nuovi*; *latest*, *recent*, *newest*, *what's new*; *neueste*, *aktuelle*; *últimas*, *recientes*; *dernières*, *récentes*; *最新*, *最近*), the 6 most recently published documents that the visitor may read join the results, alternating with the best matches. They come from the source the question is about: the one holding most of the 8 best matching documents with a publication date, each weighed by how well it matches (several on a tie), so newer services or events do not push out the news asked for; when no dated document matches, from all the assistant's sources. Documents dated after tomorrow (events) are left out. Only documents with a publication date take part: pages that declare one, and `api` items with a `published` field. Other questions are searched as before.
- **Source descriptions.** A source can say what it holds (`description`, up to 500 characters; **Description** in the console), e.g. "Offices: opening hours, addresses, phone numbers and e-mails of every office". When two or more of the sources searched have one, the question is compared with them: by meaning with an embeddings model (a description is embedded when saved, and again after a change of model, like passages), otherwise by its words (more than a third of the question's). The two best passages found of the closest source (or sources, on a tie) move up, as if one more search had ranked them first. They are passages the searches found: none is added, and any other passage drops at most two places, so the best match of another source stays among the results; a reranker, when configured, still sets the final order (it gets as many more passages as moved up, so the best ones found still reach it). The closest source counts only when one of its passages comes, among the 10 best matches (of the search by meaning when there is one), before any passage of a source without a description, so describing some sources does not take questions away from the others. Without descriptions, or with one only, search works as before. Write what kinds of questions a source answers, in the visitors' language.
- **Same-named sections.** Passages of different pages with the same section name ("Opening hours" of two offices) are kept even when their text is the same: each tells about its own page. Two at most, so a section repeated on many pages ("Contacts") does not fill the results. A listing's entry for a page (the page's title anywhere in its headings) and another version of a page ("Rules" and "Rules 2024") are copies: one is kept, the page rather than the listing.

## Sitemap, llms.txt and website sources

A sync reads every page a sitemap or llms.txt lists, or the pages a website's start page leads to, stores what changed and removes the documents of pages that are no longer there: pages no longer listed or linked, and pages that are gone (`404`, `410`) or now ask for a sign-in (`401`, `403`). A page that could not be read this time (a timeout, a server error) keeps its document, and a sync of a sitemap or llms.txt where more than a fifth of the pages failed removes nothing. A sitemap file that answers an error fails the whole sync, and nothing changes. A website crawl first reads the site's `robots.txt`: while it cannot be read (a server error, `429`, a timeout), the site's rules are unknown and no page may be read ([RFC 9309](https://www.rfc-editor.org/rfc/rfc9309#section-2.3.1.4)), so the sync fails and changes nothing, and its job tries again (`robots.txt answered HTTP 503: the site's rules are unknown, so no page was read and nothing changed`). A site without one (`404` or another `4xx`) sets no rules, as before.

**A partial read removes only what it found gone** (1.0.45). Pages a sync did not read may still be there, so a sync that does not reach every page updates the pages it read and removes only the documents of the pages it found gone or behind a sign-in (unless more than a fifth of the pages failed):

- **Max pages** (`maxPages`, 200 by default, up to 5000): a website crawl that reaches it with more pages found, a sitemap the website lists in its `robots.txt` with more of its pages than that (only the pages under the start page's folder count), or a sitemap or llms.txt source that lists more pages. A crawl reads the same pages each time: the start page, then the pages of the site's sitemaps in their order, then level by level the pages linked from the level before, each level in address order. So a site larger than the limit keeps the same documents from one sync to the next (before 1.0.45 the pages read depended on which answered first, and each sync removed the others).
- **50 sitemap files**: a sync reads a sitemap index and at most 49 of the files it lists (nested indexes count too), for a sitemap source as for the sitemaps a website lists.
- **A website's sitemap that cannot be read**: the sitemaps a website lists in its `robots.txt` (at most 5) add the pages no link reaches. When one cannot be read (a server error, a timeout, an address on a private network), the pages only it lists are unknown, so the crawl removes nothing. One the site no longer has (`404`, `410`, also a file of its index) lists nothing, and the crawl goes on as complete.
- **A website page that could not be read**: a page of a crawl that answers a server error or times out (not one gone) hides the pages only it links to, so the crawl removes nothing (before 1.0.45 one failed page of a section removed every page below it). A start page that cannot be read, even one gone (`404`), hides them all: nothing is removed, not even the start page's own document; when the site moved it, change the source's address.

`lastError` says so (`could not read the pages after the first 200 (the site has more than the page limit: raise "Max pages" or narrow the start address), so nothing was removed`), and the source carries `syncNotes`, why its last sync read it only in part as codes the console words in its own language: `[{ "code": "page_limit", "params": { "limit": 200 } }]`, `sitemap_files` with `limit: 50`, `sitemap_unread` with the sitemap's `url`, `pages_unread` with the `count` of pages that failed, or `start_unread` with the start page's `url`. Overview shows them as the `source_sync_partial` health alert ([operations](operations.md)). `syncNotes` is empty after a sync that read everything, after a failed sync, while a sync is queued or running, and once the source's address or page limit changes. Raise **Max pages**, narrow a website's start address, add the files of a large sitemap index as sources of their own, sync again later, or have the site's sitemap or pages fixed; once a sync reads everything, it removes what is gone as before.

**A much shorter list** (1.0.45). A sitemap or llms.txt is a list, guarded like an [API's](#when-the-api-changes-under-you): when a complete sync lists less than half as many pages as the last sync that removed what was gone, the pages it lists are updated but nothing is removed (`the sitemap listed 2 pages, less than half of the 6 of the last complete sync, so nothing was removed (if the sitemap really lists fewer pages now, accept the shorter list)`), and an empty list fails the sync (`sitemap contained no URLs`, `llms.txt contained no links`) without the retries of a failed sync. It is measured as an API's list is: against the pages of the last sync that removed what was gone, under the same address and page limit, or the documents the source holds once the sync stored what it read, when they are more (also after a change of the address or page limit, and for a source synced before 1.0.45); the console then says how many documents the source holds. Overview shows a refused list as the `source_list_refused` health alert. When the site really lists fewer pages now, [accept the shorter list](#accepting-a-shorter-list) as for an API source: the accepted sync removes the pages shown only after a complete read (every sitemap file, within the page limit) in which no more pages failed than any sync allows before removing (a fifth), and a page that failed keeps its document. Website crawls have no such guard: their links change as the site changes.

## API sources (JSON)

An `api` source reads a JSON API with `GET`, page by page, and stores each item of the list it returns as a document: news, events, services, products, opening hours, any list a system already publishes. It needs no code on either side: the source's settings say where the items are and which fields make the document.

```json
{
  "name": "News",
  "type": "api",
  "url": "https://example.com/api/v1/news",
  "maxPages": 500,
  "syncIntervalHours": 6,
  "config": {
    "itemsPath": "data.items",
    "fields": { "id": "id", "title": "title", "body": ["summary", "text"], "url": "link", "published": "date", "modified": "updated_at" },
    "bodyFormat": "html",
    "pagination": { "type": "page", "param": "page", "sizeParam": "per_page", "size": 50 },
    "headers": { "Authorization": "Bearer …" }
  }
}
```

| Setting | Meaning |
| --- | --- |
| `url` | The API address. Query parameters (filters, language) can be part of it |
| `maxPages` | For an API source: the most items read per sync (**Max items** in the console). An API with more is read only in part (see [Pagination](#pagination)) |
| `config.itemsPath` | Where the list is in the response, as a dotted path (`data.items`, `results`). Empty when the response is the list itself |
| `config.fields` | Dotted paths into each item (`author.name`, `tags.0`). `title` and `body` are required; `body` can be a list of fields, joined in order (empty ones are skipped). An item whose body fields are all empty has no text, also with a `template` (below). `id`, `url`, `published` and `modified` are optional |
| `config.bodyFormat` | `text` (default), `markdown` or `html`. HTML is read as the crawler reads pages; a `text` field that contains HTML tags is read the same way. HTML entities (`&agrave;`, `&#39;`) are decoded |
| `config.template` | Optional. The document text with `{{dotted.path}}` placeholders, e.g. `## {{title}}\n\n{{body}}\n\nOffice: {{office.name}}`. `{{dotted.path|url}}` reads the value as a link: HTML tags, spaces and entities are removed and a relative address is resolved against the API (http and https only), e.g. `Booking: {{booking_link|url}}` for a CMS that sends `/booking?office=<ul><li>41</li></ul>&amp;service=7`. Only substitution, no conditions or loops. Without it, the document is the title followed by the body fields |
| `config.urlTemplate` | Optional. The document's address when items have none, e.g. `https://example.com/news/{{id}}` (values are URL-encoded; a `{{path|url}}` placeholder, as in `config.template`, is inserted as a whole address). A relative `url` field is resolved against the API address |
| `config.pagination` | How the next page is requested (below). Default: `none`, one request |
| `config.dateOrder` | Optional. How a date with the year last is read (`05/01/2026`, `05.01.2026`, `05-01-2026`): `dmy` day first, `mdy` month first. Left out: a value that is only a date is read day first, and a date inside other text only when it reads one way only (`01/15/2026`; `01/08/2026` gives no date). ISO 8601 dates and Unix times are read the same either way |
| `config.headers` | Optional request headers, e.g. an API key. Write-only: stored encrypted with `SECRET_KEY` (and re-encrypted by `rotateSecrets.js`), never returned. Responses show `config.headerNames` instead. They are only sent to the API's own origin |

Lists become text: values one per paragraph (short plain values on one line, comma-separated), nested objects as `key: value` lines. Dates may be ISO 8601, a Unix time, or written with numbers, the year first or last (`dd/mm/yyyy` or `mm/dd/yyyy`, see `config.dateOrder`); they are stored as the document's publication and update dates, which the assistant uses to tell current information from old. A field may hold a date inside other text, as some CMSs send it (`Thu, 01/15/2026 - 11:40`): the date is read when it is the only one there (a weekday, a time or a range end around it are fine), with a 24-hour time right after it; with two dates or none, or a date that does not exist (`31/02/2026`), the item has no date. In HTML, the one `<time datetime="…">` is read first.

### Pagination

| `type` | Next request | Stops |
| --- | --- | --- |
| `none` | — | after the first response |
| `page` | `param` (default `page`) = 2, 3, … | at an empty page, or one shorter than `size` |
| `offset` | `param` (default `offset`) = items read so far | as `page` |
| `cursor` | `param` (default `cursor`) = the value at `cursorPath` in the response | when the cursor is missing or repeats |
| `nextUrl` | the address at `nextPath` in the response (absolute or relative) | when it is missing or repeats |

With `sizeParam` and `size`, the page size is sent as a query parameter. With `cursor` and `nextUrl` an empty page does not end the list when it has a next cursor or address: some APIs filter the items of a page after paging, so a page can be empty with more after it. A second empty page in a row that still points to a new page stops the read as incomplete, like a later page failing (below): nothing is removed. Every type also stops when a page comes back identical to the one before (an API that ignores the page parameter).

A sync reads at most `maxPages` items and 500 requests. Once it has that many items, it goes on asking for the next page, if there is one, only to tell the end of the list from more (with `cursor` and `nextUrl`, more than one request when pages come back empty). An API with more items is read only in part, like one whose later page fails (below), and `lastError` says so: `could not read the items after the first 200 (the API has more than the item limit: raise "Max items" in the source's settings), so nothing was removed`; the source's `syncNotes` holds the same as `{ "code": "page_limit", "params": { "limit": 200 } }`, which the console words in its language (1.0.45, [above](#sitemap-llmstxt-and-website-sources)). When that request cannot be made or read (an error, the API asking to slow down, 500 requests, the byte limit), whether more follow is unknown and the read is incomplete too: `could not read page 5, needed to tell whether more items follow the first 200 (the item limit): HTTP 429 …`. Raise **Max items** (up to 5000), or narrow the list with a filter in the address. Stopping at 500 requests with pages left is incomplete as well.

### Items, updates and removals

Each item is stored under its `id` field. Without one, a hash of its title and publication date identifies it, so editing the text of an item updates the same document, while changing its title makes a new one (and the old one is removed).

A re-sync stores only what changed: an item whose text did not change is not split or embedded again. Items no longer returned by the API are removed, but only after a sync that read every page. Nothing is written until the last page has been read. When the first page fails (an HTTP error, a response that is not JSON or nested more than 64 levels deep, no list at `itemsPath`) the sync fails and nothing changes; when a later page fails, or a limit stops the read with items left, the items read are updated and nothing is removed.

### When the API changes under you

A portal update can rename a field or answer `200` with a partial list. The sync guards the stored documents against both:

- **An item without text.** When all of an item's body fields are empty, the item is not stored as a bare title: its stored copy stays as it was, the item counts as failed, and the source's `lastError` says how many items have no text in which field (`2 item(s) have no text in the body field "testo" and kept their stored copy`).
- **Most items without text** usually means the API renamed the body field. When more than half of the items have no text, the sync fails before writing anything, with `lastError` such as `120 of 120 items have no text in the body field "body": the API may have renamed it; check config.fields.body (nothing was changed)`. *Test* (below) shows the same error.
- **A much shorter list.** When a complete sync lists less than half as many different items as the last sync that removed what was gone (an item listed twice counts once, 1.0.45), or as the documents the source holds when they are more (1.0.45), items are updated but nothing is removed, and `lastError` says so (`the API returned 2 items, less than half of the 10 documents the source holds, so nothing was removed (…)`). An empty list fails the sync and changes nothing (it is not tried again: the next sync reads the API again). A read that lists no item before a page fails (an empty page pointing to one that answers an error) is not an empty list: the sync fails, `lastError` names that page (`could not read page 2: HTTP 500; the pages read listed no items`), and it is tried again like any failed sync. The documents held count because syncs that remove nothing still store what they read (a page failed, too many items failed, a list was refused): those documents are never removed by a list under half of them without a refusal. They are counted once the sync stored what it read, so the same list refused again is measured the same. The count of the last sync is compared only while the source's address, settings and item limit stay the same; after a change of them (a narrower filter, another item limit) the list is measured against the documents the source holds, so a much narrower list is refused too, and you accept it once when the narrowing was meant (1.0.45; before, a change of settings let any list through). A source that holds nothing yet takes any list that is not empty. When the API really lists fewer items now, [accept the shorter list](#accepting-a-shorter-list).

In every case the sync's status stays `succeeded` when items were updated, with the details in `lastError` and in the `failures` of the `source.synced` webhook; the validators for the next conditional sync are kept only after a clean sync.

#### Accepting a shorter list

When the API really lists fewer items now, for example because the law requires removing data (on office holders after their mandate ends, transparency data after its publication period), accept the list the sync refused (1.0.45). Sitemap and llms.txt sources the same way, with pages for items ([above](#sitemap-llmstxt-and-website-sources)). In the console, a line under the source's status says how many items the API lists and how many it listed before (or how many documents the source holds), and **Accept the shorter list** shows these numbers, how many documents go and the first of their titles. Through the API:

```http
POST /v1/admin/sources/{id}/sync
{ "acceptShorterList": { "id": "9c1e5b0d7a4f42e8b6d3a1f0c8e7d2b4" } }
```

`id` is the `shorterList.id` of the source as it was read. Each refused list has its own id (the same list refused again keeps it), so the acceptance holds only for the list shown: when another sync has refused another list since, or none, it answers 409 `changed` and removes nothing, and the source shows the list as it is now. The acceptance is for this one sync: it removes exactly the `toRemove` documents the source showed, or none. It removes them only when the read is complete (every page read, the item limit not reached, no item failed or without text), the API lists at least as many different items as the list accepted (its `items`), the source's address, settings and item limit are still those the list was read with, and the documents the API no longer lists are the same ones (compared by their ids just before removing); otherwise nothing is removed and `lastError` says why (`the accepted shorter list of 40 items was not applied: it would remove other documents than those accepted`). When other documents would go, the source offers that new list to accept. Once applied, the accepted list is the measure for the next syncs, so they do not refuse it again; an accepted empty list removes every document of the source, and an empty list after it is no change. Documents stored after it by syncs that removed nothing are measured by their number, as above: an empty or much shorter list is refused again before it removes them.

While a refused list can be accepted, the source carries `shorterList`: `{ id, items, lastComplete, held, toRemove, titles, listedBy }`, the list's id, the different items the API listed, what it was measured against (the items of the last complete sync, or with `held: true` the documents the source holds), how many stored documents an accepted sync removes, up to 5 of their titles (numbers in them in order: 4, 5, 10), and what lists them (`api`, `sitemap` or `llms_txt`, for clients to word the list). It is recorded only for a complete read (no page error; for a sitemap or llms.txt, every file read within the page limit), and it is `null` again after a sync that does not refuse and once the source's address, settings or item limit change. Sending `acceptShorterList` without one, or with another list's id, answers 409 `changed` (read the source again); while a sync of the source is queued, running or waiting to be tried again, 409 `already_running`; for a source that is neither `api` nor `sitemap`, 400. A refused list ends its sync at once, without the retries of a failed sync, so it can be accepted right away. The body is optional and read only when it is sent as JSON (`application/json` or a `+json` type): none, an empty one, `null`, `[]`, an object without `acceptShorterList`, or a body sent as anything else (a form, text, whatever it holds) is an ordinary sync, as before 1.0.45. A body sent as JSON answers 400 when it does not parse, when `acceptShorterList` is not `{ "id": "<1 to 64 characters>" }`, or when it holds text no database can store (a NUL character, a lone surrogate).

Accepting needs the same permission as syncing (`knowledge:write`, editors too). The request is audited as `sources.sync` with its body, and the sync that used it adds `sources.shorter-list-applied` or `sources.shorter-list-not-applied`, attributed to the same person or key and carrying the request's id, with `changes: { accepted, items, lastComplete, removed, reason? }` (`lastComplete`: what the list read was measured against, as in `shorterList`). `reason` is `fewer_items`, `incomplete`, `changed` (other documents would go than those accepted: the source offers the new list), `settings_changed` (the source's address, settings or item limit changed after it was accepted), `not_needed` (the list was no longer much shorter: the sync went on as usual) or `failed` (with `error`: each of the sync's 3 attempts failed, or the source was deleted). Each acceptance gets exactly one of these entries: a sync tried again after a failed attempt keeps the acceptance until one is written, and the sync that writes it takes the acceptance from its job in the same transaction, so a job that runs again (for example after a restart) is an ordinary sync and writes no second entry. A sync that applied it sends `acceptedShorterList: { accepted, items, lastComplete, removed }` with the `source.synced` webhook.

### Going easy on the API

- **Conditional requests.** When the API sends `ETag` or `Last-Modified`, they are kept for each request of the last complete sync, and the next sync sends them back (`If-None-Match`, `If-Modified-Since`). When every request answers `304 Not Modified`, the sync ends there: documents are not touched, the source is `succeeded`, and the `source.synced` webhook says `"unchanged": true`. When only some pages changed, or the read stopped early, the unchanged ones are read again in full, so every item is known and removed items still go (after a complete read). The validators are ignored after a change of the source's address, settings, item limit or headers, and when its stored documents changed since (for example one was deleted by hand).
- **A pause between requests**: `API_SOURCE_PAGE_DELAY_MS` (250 ms by default).
- **429 and 503** are retried after the `Retry-After` the API asks for (or 1, 2 and 4 seconds), at most 3 times and never when it asks for more than a minute. After that the sync fails and nothing changes, even for the pages already read; the next scheduled sync tries again.

### Who may manage them

Creating, changing and testing `api` sources needs `config:write` (owners and admins), because their headers are credentials the server uses on your behalf, as with actions and webhooks. Editors can sync and delete them, accept a shorter list, and keep every other source type. Stored headers are only ever sent to the origin of the source's address: testing the settings of a source with its stored headers works only for an address on that origin, and changing the source's address to another origin removes them (send them again with the new settings).

The API must be reachable from the server: addresses on private networks need `INGEST_ALLOW_PRIVATE_NETWORKS=true`, as for crawling.

### Trying the settings

`POST /v1/admin/sources/test-api` with `{ url, config }` reads the first page and returns how many items it has and the first 3 documents as they would be stored (content cut for preview), without saving anything. Items without text are left out, as a sync leaves them out; when most of the first 50 items have none, the test fails with the field to check. To test the settings of an existing source without sending its headers again, add `sourceId` and leave out `config.headers`. In the console, *Add knowledge → API (JSON)* has a *Test* button that does the same.

To change the settings, `PATCH /v1/admin/sources/{id}` with a new `config` (it replaces the old one). Without `headers` the stored headers are kept; `"headers": {}` removes them.

### Example: a news API

A news API at `https://www.example.com/api/v1/news` returns the list itself, with no id or address per item:

```json
[
  {
    "title": "Offices closed on Friday",
    "body": "All offices will be closed on Friday 16 January for the local holiday.\n",
    "date": "2026-01-15",
    "links": "",
    "more_info": "<p>Please book an appointment through the online service.</p>\n"
  }
]
```

```json
{
  "name": "News",
  "type": "api",
  "url": "https://www.example.com/api/v1/news",
  "syncIntervalHours": 6,
  "config": {
    "itemsPath": "",
    "fields": { "title": "title", "body": ["body", "more_info", "links"], "published": "date" }
  }
}
```

Each news item becomes a document titled after the news, with the text, the further information (its HTML read as text) and the useful links, dated with `date`. A news item whose three body fields are all empty is not stored (its earlier copy, if any, stays). Items are told apart by title and date. Without a `url` field or `urlTemplate`, citations show the title without a link; if the site has a page per news item, add its address pattern as `urlTemplate`.
