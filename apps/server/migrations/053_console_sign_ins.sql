-- Console sign-ins (1.0.45).
-- What a sign-in waiting for its next step counted toward the holds of its e-mail: the client address of its password
-- step (as console_sign_in_holds stores it: an HMAC, never the address; null when no password was counted, as after a
-- set-password link) and its code checks from that address. A completed sign-in takes back only those, so an account
-- of the same e-mail in another organization neither adds to nor clears what was counted against this one.
ALTER TABLE console_pending_sign_ins
  ADD COLUMN address        text,
  ADD COLUMN address_checks int NOT NULL DEFAULT 0;

-- Setup sign-ins ended because a second factor was set up meanwhile (another tab, My account), kept until they would
-- have expired, so a late step can say why it ended. Only the token's hash and the reason.
CREATE TABLE console_ended_sign_ins (
  token_hash bytea PRIMARY KEY,                -- SHA-256 of the token, as in console_pending_sign_ins
  user_id    text NOT NULL REFERENCES console_users(id) ON DELETE CASCADE,
  reason     text NOT NULL CHECK (reason IN ('factor_added')),
  expires_at timestamptz NOT NULL
);
CREATE INDEX console_ended_sign_ins_user ON console_ended_sign_ins (user_id);
