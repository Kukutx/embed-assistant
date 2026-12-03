import { jwtVerify, errors as joseErrors } from "jose";
import { UserTokenClaims } from "@embed-assistant/protocol";

/** Host tokens may live at most this long, so a leaked token is only briefly useful. */
export const MAX_USER_TOKEN_LIFETIME_SECONDS = 3600;

/** Why a user token was refused (sent as `details.reason`). */
export type UserTokenReason = "token_expired" | "token_invalid" | "token_lifetime";

/** A refused user token. The message is the same kind of text for every forgery: it never says which check failed. */
export class UserTokenError extends Error {
  constructor(
    readonly reason: UserTokenReason,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Verify a host-signed user token (HS256 with the widget's identity secret).
 * Any language with a JWT library can produce one; see docs/identity.md.
 */
export async function verifyUserToken(token: string, secret: string): Promise<UserTokenClaims> {
  let payload: unknown;
  try {
    ({ payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
      algorithms: ["HS256"],
      clockTolerance: 60,
      requiredClaims: ["sub", "exp"],
    }));
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired) throw new UserTokenError("token_expired", "the user token has expired: the site must sign a new one");
    if (err instanceof joseErrors.JOSEError) throw new UserTokenError("token_invalid", "invalid user token");
    throw err;
  }
  const parsed = UserTokenClaims.safeParse(payload);
  if (!parsed.success) throw new UserTokenError("token_invalid", "invalid user token claims");
  const now = Math.floor(Date.now() / 1000);
  if (parsed.data.exp - now > MAX_USER_TOKEN_LIFETIME_SECONDS + 60) {
    throw new UserTokenError("token_lifetime", `user token lifetime exceeds ${MAX_USER_TOKEN_LIFETIME_SECONDS}s`);
  }
  return parsed.data;
}
