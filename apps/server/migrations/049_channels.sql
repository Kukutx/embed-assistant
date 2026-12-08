-- 1.0.44: channels beyond the widget. A widget of kind 'channel' answers on a messaging service through an adapter
-- (apps/server/src/channels). Additive: older servers ignore the new column and tables, and see channel widgets as
-- widgets without allowed sites (which no page can use).
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'website';
ALTER TABLE widgets DROP CONSTRAINT IF EXISTS widgets_kind_check;
ALTER TABLE widgets ADD CONSTRAINT widgets_kind_check CHECK (kind IN ('website', 'channel'));

-- One connection per channel widget: the adapter, on or off, its settings and its secrets (encrypted with SECRET_KEY,
-- one JSON object; rotated by rotate-secrets), and what the console shows about it.
CREATE TABLE IF NOT EXISTS channel_connections (
  widget_id     text PRIMARY KEY REFERENCES widgets(id) ON DELETE CASCADE,
  tenant_id     text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  provider      text NOT NULL,
  enabled       boolean NOT NULL DEFAULT false,
  settings      jsonb NOT NULL DEFAULT '{}',
  secrets_enc   text,
  last_in_at    timestamptz,
  last_out_at   timestamptz,
  last_error    text,
  last_error_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS channel_connections_tenant ON channel_connections (tenant_id);

-- One person on one channel widget: the only place that holds their address at the provider (a phone number, a chat
-- id). Their conversations' subject is 'channel:<id>', so webhooks, exports and actions never carry the address.
CREATE TABLE IF NOT EXISTS channel_threads (
  id                      text PRIMARY KEY,
  tenant_id               text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  widget_id               text NOT NULL REFERENCES widgets(id) ON DELETE CASCADE,
  address                 text NOT NULL,
  display_name            text,
  -- The current conversation; a new one starts after 24 hours of silence (unless a handoff is open).
  conversation_id         text REFERENCES conversations(id) ON DELETE SET NULL,
  -- The person's last message, by the provider's time: the reply window counts from it.
  last_in_at              timestamptz,
  -- The conversation whose first answer carried the AI notice, and the kinds of message already said to be unread in it.
  noticed_conversation_id text,
  told_kinds              text[] NOT NULL DEFAULT '{}',
  -- A handoff was passed on to the person (so its end is told), and the last conversation message turned into outgoing texts.
  handoff_open            boolean NOT NULL DEFAULT false,
  out_cursor_at           timestamptz,
  out_cursor_id           text,
  -- The first refusal (the server busy) of the question waiting now.
  ask_refused_since       timestamptz,
  -- The person asked to receive nothing more, or the provider said they blocked the channel; cleared when they write.
  opted_out_at            timestamptz,
  -- One worker at a time per thread, across server processes.
  lease_until             timestamptz,
  lease_token             text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (widget_id, address)
);
CREATE INDEX IF NOT EXISTS channel_threads_conversation ON channel_threads (conversation_id);
CREATE INDEX IF NOT EXISTS channel_threads_address ON channel_threads (tenant_id, address);
CREATE INDEX IF NOT EXISTS channel_threads_updated ON channel_threads (updated_at);

-- Every incoming message, stored before the provider gets its answer. Unique by the provider's message id, so a call
-- the provider repeats is dropped; the row stays 8 days (longer than providers repeat calls). Its text is cleared
-- once it is in the conversation.
CREATE TABLE IF NOT EXISTS channel_inbound (
  id                  text PRIMARY KEY,
  tenant_id           text NOT NULL,
  widget_id           text NOT NULL REFERENCES widgets(id) ON DELETE CASCADE,
  thread_id           text NOT NULL REFERENCES channel_threads(id) ON DELETE CASCADE,
  provider_message_id text NOT NULL,
  kind                text NOT NULL,
  text                text,
  sent_at             timestamptz NOT NULL,
  -- waiting, asked (a question), posted (to a person handling the chat), late (after its window: stored, not
  -- answered), told (answered with a line of its own), dropped.
  state               text NOT NULL DEFAULT 'waiting',
  run_id              text,
  message_id          text,
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (widget_id, provider_message_id)
);
CREATE INDEX IF NOT EXISTS channel_inbound_waiting ON channel_inbound (thread_id, created_at) WHERE state = 'waiting';
CREATE INDEX IF NOT EXISTS channel_inbound_created ON channel_inbound (created_at);

-- Every outgoing text, in order within its thread (seq). `source` names what produced it, once per thread, so two
-- workers or a repeated pass never queue the same text twice. Kept texts wait for the person to write again.
CREATE TABLE IF NOT EXISTS channel_outbound (
  id                  text PRIMARY KEY,
  seq                 bigserial,
  tenant_id           text NOT NULL,
  widget_id           text NOT NULL REFERENCES widgets(id) ON DELETE CASCADE,
  thread_id           text NOT NULL REFERENCES channel_threads(id) ON DELETE CASCADE,
  conversation_id     text REFERENCES conversations(id) ON DELETE CASCADE,
  source              text NOT NULL,
  kind                text NOT NULL,
  text                text NOT NULL,
  choices             jsonb,
  state               text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'sent', 'failed', 'kept')),
  attempts            integer NOT NULL DEFAULT 0,
  next_attempt_at     timestamptz NOT NULL DEFAULT now(),
  provider_message_id text,
  error               text,
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  sent_at             timestamptz,
  UNIQUE (thread_id, source)
);
CREATE INDEX IF NOT EXISTS channel_outbound_thread ON channel_outbound (thread_id, seq) WHERE state IN ('waiting', 'kept');
CREATE INDEX IF NOT EXISTS channel_outbound_conversation ON channel_outbound (conversation_id, seq);
CREATE INDEX IF NOT EXISTS channel_outbound_sent ON channel_outbound (widget_id, sent_at) WHERE state = 'sent';
