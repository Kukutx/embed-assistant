/**
 * The recovery command for console accounts, run on the server by whoever runs it (who already holds
 * SECRET_KEY and the database, so it adds no power, only a safe and audited path):
 *
 *   console-access list --tenant <id>
 *   console-access password-link --tenant <id> --email <e-mail>
 *   console-access reset-second-factor --tenant <id> --email <e-mail>
 *   console-access unlock --tenant <id> --email <e-mail>
 *
 * It works only in a terminal (no --yes, nothing when not interactive), asks for the e-mail again before a
 * change, prints a set-password link once and never logs it, and writes `auth.recovery-cli` to the
 * organization's audit log (actor type `system`) on every run.
 */
import type { Services } from "../http/env.js";
import { recordAudit } from "../lib/audit.js";
import { LINK_SECONDS } from "../auth/limits.js";
import { issueLink, linkUrl } from "../auth/links.js";
import { secondFactors } from "../auth/console.js";
import { SecondFactors } from "../auth/secondFactor.js";
import { accountColumns, SignIns, type AccountRow } from "../auth/signIn.js";

export interface AccessIO {
  /** Both stdin and stdout are a terminal. */
  interactive: boolean;
  ask(question: string): Promise<string>;
  print(line: string): void;
  /** `user@host` of whoever runs it, for the audit log. */
  who: string;
}

const USAGE = [
  "Usage:",
  "  console-access list --tenant <organization id>",
  "  console-access password-link --tenant <organization id> --email <e-mail>",
  "  console-access reset-second-factor --tenant <organization id> --email <e-mail>",
  "  console-access unlock --tenant <organization id> --email <e-mail>",
];

const COMMANDS = new Set(["list", "password-link", "reset-second-factor", "unlock"]);

function option(argv: string[], name: string): string | null {
  const i = argv.indexOf(`--${name}`);
  const v = i >= 0 ? argv[i + 1] : undefined;
  return v && !v.startsWith("--") ? v.trim() : null;
}

/** Runs one command; returns the exit code (0: done, 1: refused or nothing done). */
export async function consoleAccess(argv: string[], io: AccessIO, s: Services): Promise<number> {
  const command = argv[0] ?? "";
  if (!COMMANDS.has(command)) {
    USAGE.forEach((l) => io.print(l));
    return 1;
  }
  if (!io.interactive) {
    io.print("console-access runs only in a terminal, typed by a person on the server: nothing was changed.");
    return 1;
  }
  const tenantId = option(argv, "tenant");
  if (!tenantId) {
    USAGE.forEach((l) => io.print(l));
    return 1;
  }
  const [tenant] = await s.sql<{ id: string; name: string; local_passwords: boolean }[]>`SELECT id, name, local_passwords FROM tenants WHERE id = ${tenantId}`;
  if (!tenant) {
    io.print(`No organization with the id ${tenantId}.`);
    return 1;
  }
  const signIns = new SignIns(s);
  const audit = (account: AccountRow | null, changes: Record<string, unknown>) =>
    recordAudit(s.sql, {
      tenant_id: tenant.id,
      actor_type: "system",
      actor_id: null,
      actor_name: `server command line (${io.who})`.slice(0, 200),
      action: "auth.recovery-cli",
      method: "CLI",
      route: `console-access ${command}`,
      target_type: "users",
      target_id: account?.id ?? null,
      status: 200,
      ip: null,
      user_agent: null,
      request_id: null,
      trace_id: null,
      changes: { command, ...changes },
    });

  if (command === "list") {
    const users = await s.sql<AccountRow[]>`
      SELECT ${accountColumns(s.sql)} FROM console_users u JOIN tenants t ON t.id = u.tenant_id WHERE u.tenant_id = ${tenant.id} ORDER BY lower(u.email)`;
    io.print(`${tenant.name} (${tenant.id}), passwords ${tenant.local_passwords ? "allowed" : "off"}:`);
    for (const u of users) {
      const factors = secondFactors(u);
      io.print(
        `  ${u.email}  ${u.role}${u.disabled ? ", disabled" : ""}  ${u.oidc_subject ? "single sign-on" : ""}${u.oidc_subject && u.password_hash ? " + " : ""}${u.password_hash ? "password" : ""}  second factor: ${factors.join(", ") || "none"}`,
      );
    }
    if (!users.length) io.print("  (no console users)");
    await audit(null, {});
    return 0;
  }

  const email = (option(argv, "email") ?? "").toLowerCase();
  if (!email) {
    USAGE.forEach((l) => io.print(l));
    return 1;
  }
  const account = (await signIns.accountsByEmail(email, tenant.id))[0] ?? null;
  if (!account) {
    io.print(`No console user ${email} in ${tenant.name}.`);
    return 1;
  }
  const again = (await io.ask(`Type the e-mail again to confirm (${command} for ${email} in ${tenant.name}): `)).trim().toLowerCase();
  if (again !== email) {
    io.print("The e-mails differ: nothing was changed.");
    return 1;
  }

  if (command === "password-link") {
    if (!tenant.local_passwords) {
      io.print("This organization does not allow passwords: turn them on first (Team and sign-in, or PATCH /v1/admin/settings with an admin key).");
      return 1;
    }
    if (account.disabled) {
      io.print(`${email} is disabled: enable the account first.`);
      return 1;
    }
    const purpose = account.password_hash ? "reset" : "invite";
    const link = await issueLink(s.sql, account.id, purpose, `system:${io.who}`.slice(0, 320));
    await audit(account, { email, purpose });
    io.print(`Set-password link for ${email} (works once, for ${Math.round(LINK_SECONDS[purpose] / 60)} minutes; a new link ends it):`);
    io.print(linkUrl(s.cfg.PUBLIC_BASE_URL, link.token));
    return 0;
  }
  if (command === "reset-second-factor") {
    await new SecondFactors(s, signIns).resetFor(account, "the server's command line");
    await audit(account, { email });
    io.print(`Second factors of ${email} removed and sessions ended. ${account.role === "owner" || account.role === "admin" ? "They set one up again at their next sign-in." : ""}`.trim());
    return 0;
  }
  // unlock: whoever runs the server may clear the holds of an e-mail shared with other organizations too.
  await s.sql`DELETE FROM console_sign_in_holds WHERE subject = ${signIns.subject(email)}`;
  await audit(account, { email });
  io.print(`Sign-in attempts of ${email} are let through again.`);
  return 0;
}
