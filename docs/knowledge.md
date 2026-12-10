# Knowledge sources

Where assistants get their answers from. Every source has a type:

| Type | What it reads |
| --- | --- |
| `website` | A start page and the pages it links to, on the same site and under the same folder (respects `robots.txt`) |
| `sitemap` | Every page of a `sitemap.xml`, or of an [llms.txt](https://llmstxt.org) index |
| `url` | One page |
| `api` | A JSON REST API: each item it returns becomes a document (see below) |
| `suggestions` | A JSON list of suggested questions, such as a portal's most searched pages (1.0.43). Never searched: see [a feed of suggested questions](#a-feed-of-suggested-questions) |
| `manual` | Files uploaded in the console and documents pushed with `PUT /v1/admin/sources/{id}/documents` |
| `answers` | Verified answers written by the team |

Do not put a secret in the address of a `website`, `sitemap` or `url` source (a token in the query, a private path): its page addresses are shown to visitors as citations, and every console role sees it. Keys belong in the headers of an `api` source, which go only to its origin.

Uploaded files and pushed documents are kept as their passages only: the server keeps no copy of them. After an upgrade that changes how documents are split into passages (1.0.46), they keep the passages they had until they are uploaded or pushed again; the first push of an unchanged document then splits it again and answers `changed: true` (an upload: `changed` in its results), once, which also checks the suggested questions of the assistants that search its source.

`website`, `sitemap`, `url` and `api` sources are read in the background when they are created, on demand (`POST /v1/admin/sources/{id}/sync`) and, with `syncIntervalHours`, on a schedule. What is no longer there is removed, but a sync that failed too often to be sure keeps what it had, and so does a sync that read only part of a source ([below](#sitemap-llmstxt-and-website-sources)).

## Search

A question is searched by keywords and, with an embeddings model, by meaning; the two result lists are merged, then reordered by the reranker when one is configured.

- **Many tenants, one index.** The vector index holds every tenant's passages and is filtered by tenant, source and access after the search. With pgvector 0.8 or later the search keeps scanning until enough passages pass the filters (`RETRIEVAL_HNSW_ITERATIVE_SCAN`, `RETRIEVAL_HNSW_EF_SEARCH`), so a small tenant among large ones still gets its vector results. With an older pgvector the server warns at start: update the extension.
- **The vector index** is created per embedding dimension the first time vectors of that size are stored, in the background with `CREATE INDEX CONCURRENTLY`, so syncs and uploads keep writing meanwhile (search works without it, only slower). One index is built at a time. An index left INVALID by an interrupted build is dropped and built again, and each start of the server builds the invalid or missing ones again, in the background.
- **"The latest news".** Neither search knows which items are newest. When a question asks for the latest or most recent items (*ultime*, *ultimi*, *recenti*, *novità*, *nuove*, *nuovi*; *latest*, *recent*, *newest*, *what's new*; *neueste*, *aktuelle*; *últimas*, *recientes*; *dernières*, *récentes*; *最新*, *最近*), the 6 most recently published documents that the visitor may read join the results, alternating with the best matches. They come from the source the question is about: the one holding most of the 8 best matching documents with a publication date, each weighed by how well it matches (several on a tie), so newer services or events do not push out the news asked for; when no dated document matches, from all the assistant's sources. Documents dated after tomorrow (events) are left out. Only documents with a publication date take part: pages that declare one, and `api` items with a `published` field. Other questions are searched as before.
- **Source descriptions.** A source can say what it holds (`description`, up to 500 characters; **Description** in the console), e.g. "Offices: opening hours, addresses, phone numbers and e-mails of every office". When two or more of the sources searched have one, the question is compared with them: by meaning with an embeddings model (a description is embedded when saved, and again after a change of model, like passages), otherwise by its words (more than a third of the question's). The two best passages found of the closest source (or sources, on a tie) move up, as if one more search had ranked them first. They are passages the searches found: none is added, and any other passage drops at most two places, so the best match of another source stays among the results; a reranker, when configured, still sets the final order (it gets as many more passages as moved up, so the best ones found still reach it). The closest source counts only when one of its passages comes, among the 10 best matches (of the search by meaning when there is one), before any passage of a source without a description, so describing some sources does not take questions away from the others. Without descriptions, or with one only, search works as before. Write what kinds of questions a source answers, in the visitors' language.
- **Same-named sections.** Passages of different pages with the same section name ("Opening hours" of two offices) are kept even when their text is the same: each tells about its own page. Two at most, so a section repeated on many pages ("Contacts") does not fill the results. A listing's entry for a page (the page's title anywhere in its headings) and another version of a page ("Rules" and "Rules 2024") are copies: one is kept, the page rather than the listing.
- **Records told apart by the question** (1.0.46). Pages of one site or items of one `api` source made from one template share most of their text: ten offices with the same address, phone and booking sentence, each with its own name and e-mail. Two passages count as copies when most (80%) of the shorter one's three-word runs are in the other, so such records were copies and only one was kept. Now both are kept when the later one has a word of the question that the one already kept lacks (in its title, heading or text), such as an office's name or e-mail, also past the limit of two same-named sections; when the later one also holds all of the earlier one's text and the earlier one has no such word of its own, it takes the earlier one's place instead. Among copies, one with such a word is kept rather than the fuller one (a verified answer, and a page rather than a listing's entry for it, still come first). The question's words are read and matched as in the keyword search's check of weak matches: an e-mail address counts as its words (`tributi@comune.example.it` gives *tributi*, *comune* and *example*; *it* is a stop word), a word of three letters or more also matches longer words that begin with it, one of four or more the words that end with it, and accents count. So a question naming an office's e-mail or name finds that office, and a question about booking an appointment gets one office and leaves room for other passages. Keeping both applies only to passages of the same source, never to a listing's entry for a page or to verified answers. The model's extra searches during an answer leave out the copies set aside as before, except one with a word of that search's question that the given passage lacks, and add such a passage even when a given one has the rest of its text.

## Sitemap, llms.txt and website sources

A sync reads every page a sitemap or llms.txt lists, or the pages a website's start page leads to, stores what changed and removes the documents of pages that are no longer there: pages no longer listed or linked, and pages that are gone (`404`, `410`) or now ask for a sign-in (`401`, `403`). A page that could not be read this time (a timeout, a server error) keeps its document, and a sync of a sitemap or llms.txt where more than a fifth of the pages failed removes nothing. A sitemap file that answers an error fails the whole sync, and nothing changes. A website crawl first reads the site's `robots.txt`: while it answers a server error or `429`, the site's rules are unknown and no page may be read ([RFC 9309](https://www.rfc-editor.org/rfc/rfc9309#section-2.3.1.4)), so the sync fails and changes nothing, and its job tries again (`robots.txt answered HTTP 503: the site's rules are unknown, so no page was read and nothing changed`). A site that does not answer at all (no connection, no answer in time, a TLS certificate that cannot be verified) fails the same way, and the error names the site and the cause instead (`the site does not answer at https://www.example.com (ECONNREFUSED), so no page was read and nothing changed`; the cause is the network error's code, `no answer in time`, or `its TLS certificate could not be verified`). A site without one (`404` or another `4xx`) sets no rules, as before.

**What is read from a page.** Its main area (`<main>`, else `role="main"`, else its `<article>` when it has only one and that holds at least a quarter of the page's text, else the whole page, which is read also when a stray end tag closes `<main>` before its own `</main>`) as headings, paragraphs, lists and tables. Navigation, header, footer, side panels, forms, search boxes, menus and toolbars (by tag or by ARIA role) and in-page indexes are left out. Links keep their address, as `[text](https://…)`, so answers can give it; keyword search does not use the addresses. The page's dates come from what it declares about itself (meta tags such as Open Graph, Dublin Core and schema.org, or JSON-LD); dates in the text stay text.

**A partial read removes only what it found gone** (1.0.45). Pages a sync did not read may still be there, so a sync that does not reach every page updates the pages it read and removes only the documents stored under the addresses it found gone or behind a sign-in (unless more than a fifth of the pages failed, or more than half asked for a sign-in). An address found gone that stored another page's document (its canonical page, a redirect's target) loses only its record: that page may still be there, past where the read stopped.

- **Max pages** (`maxPages`, 200 by default, up to 5000): a website crawl that reaches it with more pages found, a sitemap the website lists in its `robots.txt` with more of its pages than that (only the pages under the start page's folder count), or a sitemap or llms.txt source that lists more pages. A crawl reads the same pages each time: the start page, then the pages of the site's sitemaps in their order, then level by level the pages linked from the level before, each level in address order. So a site larger than the limit keeps the same documents from one sync to the next (before 1.0.45 the pages read depended on which answered first, and each sync removed the others).
- **50 sitemap files**: a sync reads a sitemap index and at most 49 of the files it lists (nested indexes count too), for a sitemap source as for the sitemaps a website lists.
- **A website's sitemap that cannot be read**: the sitemaps a website lists in its `robots.txt` (at most 5) add the pages no link reaches. When one cannot be read (a server error, a timeout, an address on a private network), the pages only it lists are unknown, so the crawl removes nothing. One the site no longer has (`404`, `410`, also a file of its index) lists nothing, and the crawl goes on as complete.
- **A website page that could not be read**: a page of a crawl that answers a server error or times out (not one gone) hides the pages only it links to, so the crawl removes nothing (before 1.0.45 one failed page of a section removed every page below it). So does a page read before that now asks for a sign-in (`401`, `403`, often a firewall for a while): its own document goes, the pages below it stay for that sync; a page that still asks for one at the next sync stored nothing, so it hides nothing and the crawl is complete again. A start page that cannot be read, even one gone (`404`), hides them all: nothing is removed, not even the start page's own document; when the site moved it, change the source's address.

`lastError` says so (`could not read the pages after the first 200 (the site has more than the page limit: raise "Max pages" or narrow the start address), so nothing was removed`; after removing pages found gone: `removed the 2 document(s) of pages found gone; could not read … so nothing else was removed`), and the source carries `syncNotes`, why its last sync read it only in part as codes the console words in its own language: `[{ "code": "page_limit", "params": { "limit": 200 } }]`, `sitemap_files` with `limit: 50`, `sitemap_unread` with the sitemap's `url`, `pages_unread` with the `count` of pages that failed or now ask for a sign-in, or `start_unread` with the start page's `url`; first, `gone_removed` with the `count` of documents of pages found gone it removed, so that the console says nothing else went. Overview shows them as the `source_sync_partial` health alert ([operations](operations.md)). `syncNotes` is empty after a sync that read everything, after a failed sync, while a sync is queued or running, and once the source's address or page limit changes. Raise **Max pages**, narrow a website's start address, add the files of a large sitemap index as sources of their own, sync again later, or have the site's sitemap or pages fixed; once a sync reads everything, it removes what is gone as before.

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
| `config.bodyFormat` | `text` (default), `markdown` or `html`. HTML is read as the crawler reads pages; a `text` field that contains HTML tags is read the same way. HTML entities (`&agrave;`, `&#39;`) are decoded. A link keeps its address (`[text](https://…)`) when the address is complete; a relative one (`/argomenti/anagrafe`) keeps only its text, since a field has no page to resolve it against |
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

A re-sync stores only what changed: an item whose text did not change is not split or embedded again. After an upgrade that changes how documents are split into passages (1.0.46), every item is split again once, at the next sync; its passages whose text stays the same keep their vectors, so only the others are embedded again. Items no longer returned by the API are removed, but only after a sync that read every page. Nothing is written until the last page has been read. When the first page fails (an HTTP error, a response that is not JSON or nested more than 64 levels deep, no list at `itemsPath`) the sync fails and nothing changes; when a later page fails, or a limit stops the read with items left, the items read are updated and nothing is removed.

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

- **Conditional requests.** When the API sends `ETag` or `Last-Modified`, they are kept for each request of the last complete sync, and the next sync sends them back (`If-None-Match`, `If-Modified-Since`). When every request answers `304 Not Modified`, the sync ends there: documents are not touched, the source is `succeeded`, and the `source.synced` webhook says `"unchanged": true`. When only some pages changed, or the read stopped early, the unchanged ones are read again in full, so every item is known and removed items still go (after a complete read). The validators are ignored after a change of the source's address, settings, item limit or headers, after an upgrade that changes how items are read or split into passages, and when its stored documents changed since (for example one was deleted by hand).
- **A pause between requests**: `API_SOURCE_PAGE_DELAY_MS` (250 ms by default).
- **429 and 503** are retried after the `Retry-After` the API asks for (or 1, 2 and 4 seconds), at most 3 times and never when it asks for more than a minute. After that the sync fails and nothing changes, even for the pages already read; the next scheduled sync tries again.

### Who may manage them

Creating, changing and testing `api` sources needs `config:write` (owners and admins), because their headers are credentials the server uses on your behalf, as with actions and webhooks. Editors can sync and delete them, accept a shorter list, and keep every other source type. Stored headers are only ever sent to the origin of the source's address: testing the settings of a source with its stored headers works only for an address on that origin, and changing the source's address to another origin removes them (send them again with the new settings).

The API must be reachable from the server: addresses on private networks need `INGEST_ALLOW_PRIVATE_NETWORKS=true`, as for crawling.

### Trying the settings

`POST /v1/admin/sources/test-api` with `{ url, config }` reads the first page and returns how many items it has and the first 3 documents as they would be stored (content cut for preview), without saving anything. Items without text are left out, as a sync leaves them out; when most of the first 50 items have none, the test fails with the field to check. To test the settings of an existing source without sending its headers again, add `sourceId` and leave out `config.headers`. In the console, *Add knowledge → API (JSON)* has a *Test* button that does the same. A test sends at most 10 requests (redirects included), does not wait and try again when the API answers `429` or `503`, and stops after `SOURCE_TEST_TIMEOUT_MS` (10 s by default): a sync waits longer, so an API that is only slow still syncs. An organization runs up to 20 tests a minute (of APIs and feeds together); past them the test answers `429` and says when to try again. A source whose address redirects more than five times (a redirect loop, most often) fails with "too many redirects".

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

## Suggested questions and the sources

The suggested questions on the chat's start screen are checked against the sources ahead of time (1.0.43), never while a visitor waits, so a question the assistant cannot answer is not offered when it matters.

- **The check.** For each suggested question of an assistant, in every language, the server runs the assistant's own search for an anonymous visitor (`public` knowledge only, the least any visitor reads), then the selection that answers quoting the sources make, at the assistant's floor (**Answers without an AI model**, else `QUOTES_MIN_RELEVANCE`). It is the same code, so the check follows the quoting mode as it changes. It runs twice: with the search a question gets now, and with the keyword search alone, which is what a question gets while the embeddings provider is down. *Answered*: the first finds a passage to quote. *Ready for quotes*: both do. A question with a blocked term gets no search, as in a chat. With masking of personal data on, each question is searched and its quotes chosen masked, as a visitor's (so a question only its personal data would answer counts as not answered); blocked terms are matched on it as typed, as in a chat.
- **What visitors see.** While a language model answers, the typed questions always show (the console flags those the sources do not answer). While answers are only quotes ([configuration](configuration.md#when-only-quotes-answer)), only the questions ready for quotes show, and one not checked yet does not; with none left, the start screen shows no suggested questions. Each language shows its own list only, never another language's.
- **When it runs.** When an assistant's suggested questions, language versions, sources, model alias, quotes floor, blocked terms or masking of personal data change; when a sync, an upload, a pushed or deleted document, or a saved, imported or deleted verified answer changes one of its sources; when a source's access or description changes; and once a day, also for assistants never checked (after an upgrade). One background job per assistant (`check_suggestions`, on its own lane of the worker, so it never waits behind a crawl, and tenants take turns there, so another tenant's hundreds of checks never hold one back; one waiting is never doubled, and it starts only once the change that asked for it is saved); with an embeddings model, each question costs one embeddings call. When the sources, model alias, quotes floor, blocked terms or masking of personal data change (masked questions reach the search models in other words), the earlier results no longer count: until the new check ends, the questions count as not checked yet (hidden while answers are only quotes). A check that was running when the assistant changed writes nothing, and the most used verified answers are written with the results of the check that counted them.
- **In the console.** **Assistants → Edit → What visitors see now** lists each list of the saved assistant with where each question came from, *Answered by the sources* or *No answer in the sources*, *Shown* or *Hidden when no AI model answers*, and when the sources were last checked (`GET /v1/admin/assistants/{id}/suggestions`, [API](api.md)). The [readiness check](operations.md#readiness-check) of each widget gives advice for the languages it offers: a typed question with no answer in the sources (`suggestions_answered`), a language left without suggested questions while answers are only quotes (`suggestions_quotes`), and a feed failing for a day or whose items are about to stop showing (`suggestions_feed`).
- **From visitors' questions.** **Insights → Top questions → Add to suggested questions** (roles that change configuration) adds a visitor's question to the list of one language, with personal data masked (`POST /v1/admin/assistants/{id}/suggestions`). While its text stays as the visitor wrote it, the list shows where it came from: rewrite it as the team would ask. Visitors' questions never become suggested questions by themselves.
- **Verified answers copied from visitors.** An answer saved from Insights or a conversation (**Write the answer**, **Correct this answer**) keeps its first question line marked *A visitor's words* (`questionFromVisitor`) until a person rewrites that line, and is not offered as a suggested question until then.

### Besides the typed questions

An assistant can also show, after its typed questions and in this order (**Assistants → Edit → Suggested questions: also show**, `suggestionSources` in the [API](api.md#admin-api); both off by default):

- **The items of a feed** (`feedSourceId`): a knowledge source of type `suggestions`, below. Only while the feed's access includes `public` (1.0.45), as for verified answers: a feed for staff or signed-in visitors shows no item, since suggested questions show to everyone who opens the widget. Making it public again checks its items at once.
- **The verified answers visitors use most** (`verifiedAnswers`): the first question line of each verified answer in the assistant's sources that its answers cited for at least 3 different visitors in the last 30 days, most visitors first (one person asking ten times counts once). Only answers in a source anyone may read (`public` access) count: a staff-only or signed-in answer's question is never shown to every visitor. A line still marked *A visitor's words* is left out until a person rewrites it, and so is a line shorter than 3 or longer than 120 characters or that looks like personal data. Its language is the one the server detects in the line, else the assistant's main language. They are counted again at each check; one whose answer is deleted, marked *A visitor's words* again, or in a source that is no longer `public` or no longer the assistant's stops showing on a fresh config (cached up to a minute), before that check, and so does the earlier wording of one whose first question line is rewritten (the new line, if it qualifies, shows after the check; one a person hid stays hidden).
  - **Answers saved before 1.0.43 carry no mark,** also those copied from visitors then: before turning this on, check that the first question line of each verified answer is written as the team would ask, since it is shown to every visitor as written.
  - **Known limit:** visitors are counted by the identity the chat gives them, and an anonymous visitor's id is chosen by their browser, so one determined person can make an answer look used by several visitors. It can only bring forward a question line the team wrote, never a visitor's words.

Each language's list takes the typed questions in their order, then the feed's items in that language by rank, then the verified answers in that language, without repeats, up to 6. A feed item or verified answer shows only when the sources answer it: while a language model answers, when the check finds a passage to quote; while answers are only quotes, when it is ready for quotes. A language version without typed questions of its own shows the items in its language. Only the first 20 items of each origin and language are checked and can show. A blocked term of the assistant in an item makes its check find nothing, so it never shows.

**Hide** (on a feed item or verified answer, in *What visitors see now*) keeps it hidden, also when later reads bring it back; **Show again** undoes it (`PATCH /v1/admin/assistants/{id}/suggestions/{itemId}` with `{ hidden }`). A feed's item is hidden for every assistant that shows the feed.

### A feed of suggested questions

A `suggestions` source reads a JSON list on a schedule (every 24 hours unless set, at most every 144 hours so that its items never lapse between two good reads: a longer one is refused with `400`, `reason: feed_interval_too_long`; `syncIntervalHours: null` reads it only when synced by hand) and keeps its items as suggested questions. It works like an [API source](#api-sources-json): headers stored encrypted, pagination, the address guard, conditional requests, status and `lastError`, a test of the settings. Its items are never indexed: they answer no question and are not searched. An assistant shows them only through `suggestionSources.feedSourceId`; adding the source to `sourceIds` is refused (`400`, `reason: feed_as_knowledge`), and so is naming a source of another type as the feed (`not_a_feed`).

```json
{
  "name": "Most searched pages",
  "type": "suggestions",
  "url": "https://www.example.com/api/content-feed/v1/ricerche_popolari",
  "feed": { "language": "it" }
}
```

`feed` (every setting optional; the defaults read a `content_feed` feed):

| Setting | Default | |
| --- | --- | --- |
| `itemsPath` | `items` | Where the list is in the response, as for API sources |
| `fields.text` | `title` | The phrase visitors see |
| `fields.language` | `lang` | The item's language (`pt-BR` counts as `pt`); missing: `language` |
| `language` | the installation's `DEFAULT_LANGUAGE` | The language of items that name none |
| `fields.rank` | `data.rank` | Its place in the list, lower first; missing, or equal to another's: the order of the list |
| `fields.url` | `data.target.url` | Optional: the page people chose for it. The check records whether the passages it would quote include that page |
| `fields.id` | `id` | A stable key of the item; missing: its language and text |
| `pagination` | `{ "type": "nextUrl", "nextPath": "next" }` | As for API sources |
| `headers` | none | Write-only, as for API sources |

- **Cleaning.** Each text is read as plain text (tags removed, entities decoded, spaces collapsed). An item is skipped when it has no text, is shorter than 3 or longer than 120 characters, looks like personal data (masking would change it: an e-mail, a phone number, a tax code, an IBAN…) or repeats the key of an item above it. The source's `lastError` says how many were skipped and why. At most 100 items are read (`maxPages`, capped at 100), the first ones in the feed's order, and then sorted by rank: a feed should list its highest-ranked items first.
- **When it fails.** A feed that cannot be read, answers an empty list or has no usable item counts as down: the sync fails with the reason and the items stay for 7 days after the last read that had them, then they are dropped. The same goes for a feed synced only by hand: the [readiness check](operations.md#readiness-check) says so a day before. Items no longer in a feed that works are dropped at once (hidden ones stay hidden if they come back; one shown again after the feed left it out goes at the next read, which ignores the validators whenever what shows differs from what that read left, as when an item is hidden or shown again).
- **What it counts.** `documentCount` is the number of its items that can show (read within 7 days, not hidden).
- **Who may manage it.** As for API sources: `config:write` to create, change or test it, because its headers are credentials and its items reach every visitor; editors can sync and delete it. Deleting it takes it off every assistant that showed it, as a new version of each.
- **Trying the settings.** `POST /v1/admin/sources/test-feed` with `{ url, feed, sourceId? }` reads the feed without saving anything and returns how many items it has (100 at most) and the first ten by rank, each with `skipped`: `no_text`, `too_short`, `too_long`, `personal_data`, `duplicate`, or `null` when used; personal data in the texts is masked. Headers and limits as for `test-api`: a feed whose pages need more than 10 requests is shown with the items of the pages read. In the console: *Add knowledge*, type *Suggested questions (feed)*, **Test**.
