-- 1.0.27: HTTP validators (ETag, Last-Modified) of crawled pages, so a re-sync asks the site
-- whether a page changed and skips downloading and reading pages that did not.
CREATE TABLE IF NOT EXISTS page_validators (
  source_id     text NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  url           text NOT NULL,
  etag          text,
  last_modified text,
  -- The document the page was stored as (and the content it stored there), and the links it held,
  -- replayed on 304 Not Modified while that document still holds that content.
  external_id   text NOT NULL,
  content_hash  text NOT NULL,
  links         jsonb NOT NULL DEFAULT '[]',
  -- Version of the page reader that produced the document; an older one reads the page again.
  reader        integer NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, url)
);

-- One sync per source at a time, across workers and processes: a sync claims its source with a
-- lease it renews while it runs. A crashed worker's lease lapses, so the next sync can start.
CREATE TABLE IF NOT EXISTS source_sync_leases (
  source_id  text PRIMARY KEY REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  holder     text NOT NULL,
  expires_at timestamptz NOT NULL
);
