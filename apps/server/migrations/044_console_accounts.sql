-- 1.0.44: the console's own accounts next to single sign-on: passwords, a second factor (authenticator
-- codes or passkeys), recovery codes, set-password links, sign-in holds; local passwords per organization.
-- Additive: an older version ignores all of it (people with only a password cannot sign in there).

ALTER TABLE console_users
  ADD COLUMN password_hash        text,         -- argon2id, PHC string
  ADD COLUMN password_changed_at  timestamptz,
  ADD COLUMN password_from        text,         -- who issued the link that set the password ('user:<id>', 'api_key:<id>', 'system:…', 'forgot-password')
  ADD COLUMN second_factor_due_at timestamptz,  -- owners and admins without a factor: required from then
  ADD COLUMN totp_secret_enc      text,         -- AES-256-GCM under SECRET_KEY, like other stored secrets
  ADD COLUMN totp_pending_enc     text,         -- a secret being set up, until one code confirms it
  ADD COLUMN totp_last_step       bigint,       -- the last time step accepted (no code works twice)
  ADD COLUMN totp_confirmed_at    timestamptz,
  ADD COLUMN lock_notice_at       timestamptz,  -- last notice about held sign-in attempts (one a day)
  ADD COLUMN code_notice_at       timestamptz;  -- last notice about wrong codes after a right password

-- Sign-in attempts per e-mail and client address, counted before anything is checked, alike for e-mails
-- with and without an account. `subject` is an HMAC of the e-mail and `address` one of the client address
-- (never either itself); address '*' counts the e-mail's attempts in the current hour. Rows untouched for
-- 7 days are removed.
CREATE TABLE console_sign_in_holds (
  subject    text NOT NULL,
  address    text NOT NULL,
  failures   int NOT NULL DEFAULT 0,
  code_holds int NOT NULL DEFAULT 0,
  held_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (subject, address)
);

CREATE TABLE console_passkeys (
  id            text PRIMARY KEY,
  user_id       text NOT NULL REFERENCES console_users(id) ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE,          -- base64url
  public_key    bytea NOT NULL,
  counter       bigint NOT NULL DEFAULT 0,
  transports    text[] NOT NULL DEFAULT '{}',
  rp_id         text NOT NULL,                 -- the host it was made for
  name          text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz
);
CREATE INDEX console_passkeys_user ON console_passkeys (user_id);

-- Keyed HMAC of each code (key derived from SECRET_KEY, outside the database); `key_id` names that key
-- (a hash of it), so codes made under a key no longer configured are not counted as left.
CREATE TABLE console_recovery_codes (
  user_id    text NOT NULL REFERENCES console_users(id) ON DELETE CASCADE,
  code_mac   bytea NOT NULL,
  key_id     text NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, code_mac)
);

-- One link per person at most: a new one replaces the row, so an older link cannot outlive it.
CREATE TABLE console_password_links (
  token_hash bytea PRIMARY KEY,                -- SHA-256 of the token
  user_id    text NOT NULL UNIQUE REFERENCES console_users(id) ON DELETE CASCADE,
  purpose    text NOT NULL CHECK (purpose IN ('invite', 'reset')),
  created_by text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);

-- A sign-in between the password and the second factor (or its setup).
CREATE TABLE console_pending_sign_ins (
  token_hash  bytea PRIMARY KEY,               -- SHA-256 of the token
  user_id     text NOT NULL REFERENCES console_users(id) ON DELETE CASCADE,
  purpose     text NOT NULL CHECK (purpose IN ('second-factor', 'setup')),
  postponable boolean NOT NULL DEFAULT false,
  challenge   text,
  wrong_codes int NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL
);
CREATE INDEX console_pending_sign_ins_user ON console_pending_sign_ins (user_id);

ALTER TABLE console_sessions
  ADD COLUMN method text NOT NULL DEFAULT 'sso' CHECK (method IN ('sso', 'password')),
  ADD COLUMN factor text CHECK (factor IN ('totp', 'passkey', 'recovery')),
  ADD COLUMN webauthn_challenge       text,    -- a passkey being added while signed in
  ADD COLUMN webauthn_challenge_until timestamptz;

ALTER TABLE tenants ADD COLUMN local_passwords boolean NOT NULL DEFAULT true;
ALTER TABLE sso_configs ADD COLUMN passwords_off_at timestamptz;
-- When an enabled owner last finished a single sign-on with this configuration; cleared when a value that
-- decides who can sign in changes. Passwords are turned off only after that, so a wrong value cannot lock everyone out.
ALTER TABLE sso_configs ADD COLUMN owner_signed_in_at timestamptz;
-- Organizations that sign in with single sign-on today get no password route they did not have.
UPDATE tenants SET local_passwords = false WHERE id IN (SELECT tenant_id FROM sso_configs WHERE enabled);
UPDATE sso_configs SET passwords_off_at = now() WHERE enabled;
-- Their owners already sign in with it.
UPDATE sso_configs s SET owner_signed_in_at = now()
WHERE enabled AND EXISTS (
  SELECT 1 FROM console_users u
  WHERE u.tenant_id = s.tenant_id AND u.role = 'owner' AND NOT u.disabled AND rtrim(u.oidc_issuer, '/') = rtrim(s.issuer, '/'));
