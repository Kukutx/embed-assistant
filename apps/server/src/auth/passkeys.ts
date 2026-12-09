/**
 * Passkeys (WebAuthn) as a second factor after the password, with `@simplewebauthn/server`.
 *
 * - The relying party is the host of PUBLIC_BASE_URL and the expected origin its origin, from the
 *   configuration, never from the request. Each passkey records the host it was made for; passkeys of
 *   another host (a database copied from staging) are not offered or accepted.
 * - Attestation `none`, resident key and user verification `preferred`: a passkey here is something the
 *   person has, after something they know.
 * - A challenge works once: it is taken (cleared) before the response is checked, whatever the outcome.
 * - A credential is looked up for the person signing in only, and its signature counter must grow (when
 *   the authenticator keeps one); the new value is saved in the same conditional update, and once it has
 *   grown it never goes back to 0 (that would turn off the detection of cloned authenticators).
 */
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  type WebAuthnCredential,
} from "@simplewebauthn/server";
import type { Config } from "../config.js";
import type { Sql } from "../db/pool.js";
import { newId } from "../lib/ids.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

export interface PasskeyRow {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: Buffer;
  counter: string;
  transports: string[];
  rp_id: string;
  name: string;
  created_at: Date;
  last_used_at: Date | null;
}

export class Passkeys {
  /** The host passkeys are made for (PUBLIC_BASE_URL's). */
  readonly rpID: string;
  /** The origin a response must come from. */
  readonly origin: string;

  constructor(cfg: Pick<Config, "PUBLIC_BASE_URL">) {
    const url = new URL(cfg.PUBLIC_BASE_URL);
    this.rpID = url.hostname;
    this.origin = url.origin;
  }

  /** The person's passkeys for this host. */
  async list(tx: Tx, userId: string): Promise<PasskeyRow[]> {
    return tx<PasskeyRow[]>`SELECT * FROM console_passkeys WHERE user_id = ${userId} AND rp_id = ${this.rpID} ORDER BY created_at`;
  }

  /** Options to make a new passkey (the person's existing ones excluded). */
  async registrationOptions(tx: Tx, user: { id: string; email: string }, rpName: string): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const existing = await this.list(tx, user.id);
    return generateRegistrationOptions({
      rpName,
      rpID: this.rpID,
      userName: user.email,
      userID: new TextEncoder().encode(user.id),
      attestationType: "none",
      excludeCredentials: existing.map((p) => ({ id: p.credential_id, transports: p.transports as never })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    });
  }

  /** Checks a new passkey against the challenge; the credential to store, or null when it does not verify. */
  async verifyRegistration(response: RegistrationResponseJSON, expectedChallenge: string): Promise<WebAuthnCredential | null> {
    try {
      const r = await verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin: this.origin, expectedRPID: this.rpID, requireUserVerification: false });
      return r.verified ? r.registrationInfo.credential : null;
    } catch {
      return null;
    }
  }

  /** Stores a verified passkey; false when that credential is already registered. */
  async store(tx: Tx, userId: string, credential: WebAuthnCredential, name: string): Promise<PasskeyRow | null> {
    const [row] = await tx<PasskeyRow[]>`
      INSERT INTO console_passkeys (id, user_id, credential_id, public_key, counter, transports, rp_id, name)
      VALUES (${newId("psk")}, ${userId}, ${credential.id}, ${Buffer.from(credential.publicKey)}, ${credential.counter}, ${credential.transports ?? []}, ${this.rpID}, ${name})
      ON CONFLICT (credential_id) DO NOTHING RETURNING *`;
    return row ?? null;
  }

  /** Options to sign in with one of the person's passkeys. */
  async authenticationOptions(tx: Tx, userId: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const keys = await this.list(tx, userId);
    return generateAuthenticationOptions({
      rpID: this.rpID,
      allowCredentials: keys.map((p) => ({ id: p.credential_id, transports: p.transports as never })),
      userVerification: "preferred",
    });
  }

  /**
   * Checks a sign-in response against the challenge, with one of this person's passkeys for this host;
   * saves the new counter (only if it grew, or the authenticator keeps none). Returns the passkey used, or null.
   */
  async verifyAuthentication(tx: Tx, userId: string, response: AuthenticationResponseJSON, expectedChallenge: string): Promise<PasskeyRow | null> {
    const [key] = await tx<PasskeyRow[]>`
      SELECT * FROM console_passkeys WHERE credential_id = ${response.id} AND user_id = ${userId} AND rp_id = ${this.rpID}`;
    if (!key) return null;
    let newCounter: number;
    try {
      const r = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: this.origin,
        expectedRPID: this.rpID,
        credential: { id: key.credential_id, publicKey: new Uint8Array(key.public_key), counter: Number(key.counter), transports: key.transports as never },
        requireUserVerification: false,
      });
      if (!r.verified) return null;
      newCounter = r.authenticationInfo.newCounter;
    } catch {
      return null;
    }
    const [used] = await tx<PasskeyRow[]>`
      UPDATE console_passkeys SET counter = ${newCounter}, last_used_at = now()
      WHERE id = ${key.id} AND (counter < ${newCounter} OR (counter = 0 AND ${newCounter} = 0)) RETURNING *`;
    return used ?? null;
  }
}
