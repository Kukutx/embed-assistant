// Names on the wire: sites, their backends, MCP clients, monitoring and installed servers use them, and they are
// not updated with this server. Since 1.0.45 they carry the new names (m-ai-a, short name ga); each old name
// (embed-assistant, ea) that something outside may still send or read stays as an alias until 1.0.48 at the
// earliest, and is tested here next to its new name (scripts/rename/INVENTORY.md, the alias table; the rename
// script never edits this file). Every expected value is written out on purpose: never derive it from the code.
// Aliases tested where they work, against Postgres: old keys, sessions and the sign-in cookie (sso.test.ts), both
// locks (locks.test.ts), both notify channels (streaming.test.ts), the database name (startup.test.ts), old metric
// names (api.test.ts), the old type declarations address (smoke.test.ts).
// The widget's names (page API, data-* attributes, CSS tokens, classes, storage keys) are in packages/widget/test/wireNames.test.ts.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WebhookEventType } from "@m-ai-a/protocol";
import { SignJWT } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callAction, type ActionRow } from "../src/actions/actions.js";
import { ADMIN_KEY_PREFIX, MCP_KEY_PREFIX, generateAdminKey, hasKeyPrefix, isApiKey } from "../src/auth/adminKey.js";
import { CONSOLE_SESSION_PREFIX } from "../src/auth/console.js";
import { SessionSigner } from "../src/auth/session.js";
import { loadConfig } from "../src/config.js";
import { CRAWLER_AGENT, OLD_CRAWLER_AGENT, parseRobots, robotsAllows } from "../src/knowledge/crawl.js";
import { extractPage } from "../src/knowledge/html.js";
import { DEFAULT_USER_AGENT, type SafeFetchOptions } from "../src/knowledge/safeFetch.js";
import { deriveKey } from "../src/lib/crypto.js";
import { metrics } from "../src/lib/metrics.js";
import { maskSecrets } from "../src/lib/secrets.js";
import { McpClient } from "../src/mcp/client.js";
import { signWebhook } from "../src/webhooks/webhooks.js";

// Outgoing requests are recorded, not sent.
const sent: { url: string; opts: SafeFetchOptions }[] = [];
vi.mock("../src/knowledge/safeFetch.js", async (original) => ({
  ...(await original<typeof import("../src/knowledge/safeFetch.js")>()),
  safeFetch: async (url: string, opts: SafeFetchOptions) => {
    sent.push({ url, opts });
    return { url, status: 200, contentType: "application/json", body: "{}", bytes: Buffer.from("{}"), headers: {} };
  },
}));
beforeEach(() => {
  sent.length = 0;
});

const root = join(import.meta.dirname, "..", "..", "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const SECRET_KEY = "wire-names-test-secret-0123456789abcdef";

describe("session tokens", () => {
  const claims = { tenantId: "ten_1", widgetId: "wgt_1", assistantId: "ast_1", subjectId: "anon_1", subjectKind: "anonymous" as const, subjectName: null, access: ["public"] };

  it("are issued by m-ai-a for the audience m-ai-a:chat", async () => {
    const { token } = await new SessionSigner(new Uint8Array(32).fill(7), 600).sign(claims);
    const payload = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
    expect(payload).toMatchObject({ iss: "m-ai-a", aud: "m-ai-a:chat" });
  });

  /** A token as another issuer signed it: embed-assistant signed them before 1.0.45. */
  const tokenOf = async (key: Uint8Array, iss: string, aud: string) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ tid: "ten_1", wid: "wgt_1", aid: "ast_1", knd: "anonymous", nam: null, acc: ["public"] })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject("anon_1")
      .setIssuer(iss)
      .setAudience(aud)
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .sign(key);
  };

  it("issued before the rename (embed-assistant, embed-assistant:chat) stay valid until they expire (alias until 1.0.48)", async () => {
    const key = new Uint8Array(32).fill(7);
    const signer = new SessionSigner(key, 600);
    await expect(signer.verify(await tokenOf(key, "m-ai-a", "m-ai-a:chat"))).resolves.toMatchObject({ tenantId: "ten_1", widgetId: "wgt_1" });
    await expect(signer.verify(await tokenOf(key, "embed-assistant", "embed-assistant:chat"))).resolves.toMatchObject({ tenantId: "ten_1", widgetId: "wgt_1" });
    // Only those two names.
    await expect(signer.verify(await tokenOf(key, "someone-else", "m-ai-a:chat"))).rejects.toThrow();
    await expect(signer.verify(await tokenOf(key, "m-ai-a", "someone-else:chat"))).rejects.toThrow();
  });
});

describe("action calls", () => {
  const action: ActionRow = {
    id: "act_1",
    tenant_id: "ten_1",
    name: "order_status",
    title: "Order status",
    description: "",
    parameters: {},
    method: "POST",
    url: "https://api.example.com/orders/status",
    headers: null,
    header_names: [],
    confirm: false,
    require_user: true,
    timeout_ms: 5000,
    enabled: true,
    created_at: new Date(),
    updated_at: new Date(),
  };

  it("are signed with GA-Signature over <t>.<METHOD>.<url>.<GA-User-Id>.<body> and carry the GA-User-* headers, also under the old EA- names", async () => {
    const secret = "ga_whs_wire_names_test_secret";
    await callAction(action, { order: "A-42" }, {
      key: Buffer.alloc(32),
      signingSecret: secret,
      caller: { subjectId: "user_7", subjectKind: "user", email: "ada@example.com", name: "Ada Lovelace", groups: ["staff", "vip"], conversationId: "conv_1" },
      allowPrivate: false,
    });
    const { url, opts } = sent[0]!;
    const h = opts.headers as Record<string, string>;
    expect(h).toMatchObject({
      "ga-user-id": "user_7",
      "ga-user-email": "ada@example.com",
      "ga-user-name": "Ada%20Lovelace",
      "ga-user-groups": "staff,vip",
      "ga-conversation-id": "conv_1",
    });
    const [, t, mac] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(h["ga-signature"] ?? "")!;
    expect(mac).toBe(createHmac("sha256", secret).update(`${t}.POST.${url}.user_7.${opts.body}`).digest("hex"));
    // Sites built before 1.0.45 read the ea- headers: the same values under both names (alias until 1.0.48).
    for (const name of ["user-id", "user-email", "user-name", "user-groups", "conversation-id", "signature"]) {
      expect(h[`ea-${name}`], `ea-${name}`).toBe(h[`ga-${name}`]);
    }
    expect(opts.userAgent).toBe("m-ai-a-action/1.0");
  });
});

describe("webhooks", () => {
  it("are signed per Standard Webhooks", () => {
    const key = Buffer.from("wire-names-webhook-key").toString("base64");
    const expected = createHmac("sha256", Buffer.from(key, "base64")).update("evt_1.1700000000.{}").digest("base64");
    expect(signWebhook(`whsec_${key}`, "evt_1", 1700000000, "{}")).toBe(`v1,${expected}`);
  });

  it("keep their event names", () => {
    expect(WebhookEventType.options).toEqual(
      expect.arrayContaining([
        "conversation.created",
        "message.completed",
        "feedback.submitted",
        "handoff.requested",
        "source.synced",
        "audit.recorded",
        "message.received",
        "guardrail.triggered",
      ]),
    );
  });
});

describe("MCP", () => {
  it("introduces itself as m-ai-a to MCP servers", () => {
    const client = new McpClient({ clientVersion: "1.0.0" } as ConstructorParameters<typeof McpClient>[0]);
    expect((client as unknown as { clientInfo(): { name: string } }).clientInfo().name).toBe("m-ai-a");
  });
});

describe("keys and secrets", () => {
  it("keep their prefixes", () => {
    expect([ADMIN_KEY_PREFIX, MCP_KEY_PREFIX, CONSOLE_SESSION_PREFIX]).toEqual(["ga_admin_", "ga_mcp_", "ga_cs_"]);
    expect(generateAdminKey(["admin"]).key).toMatch(/^ga_admin_/);
    expect(generateAdminKey(["mcp"]).key).toMatch(/^ga_mcp_/);
    expect(maskSecrets("echo ga_admin_abcdef123456 and ga_mcp_abcdef123456")).toBe("echo [hidden] and [hidden]");
  });

  it("made before the rename (ea_admin_, ea_mcp_, ea_cs_) are still accepted and masked (alias until 1.0.48)", () => {
    expect([isApiKey("ea_admin_abc"), isApiKey("ea_mcp_abc"), isApiKey("ga_mcp_abc"), isApiKey("xa_admin_abc")]).toEqual([true, true, true, false]);
    expect([hasKeyPrefix("ea_cs_abc", CONSOLE_SESSION_PREFIX), hasKeyPrefix("ga_cs_abc", CONSOLE_SESSION_PREFIX), hasKeyPrefix("ea_admin_abc", CONSOLE_SESSION_PREFIX)]).toEqual([true, true, false]);
    expect(maskSecrets("echo ea_admin_abcdef123456 and ea_mcp_abcdef123456")).toBe("echo [hidden] and [hidden]");
  });

  it("derive the same keys from SECRET_KEY, so stored secrets stay readable", () => {
    // HKDF over SECRET_KEY with the salt "m-ai-a": this value was computed on 2026-12-07.
    expect(deriveKey(SECRET_KEY, "session").toString("hex")).toBe("dd7a4717e5216e98450e3f550c70af5ecbd7e214438c2c717dd83a92f57e452c");
  });
});

describe("crawling", () => {
  it("answers to m-ai-a in robots.txt and in <meta name>", () => {
    expect(CRAWLER_AGENT).toBe("m-ai-a");
    expect(robotsAllows(parseRobots("User-agent: *\nAllow: /\n\nUser-agent: m-ai-a\nDisallow: /private"), "/private/a")).toBe(false);
    expect(extractPage('<html><head><meta name="m-ai-a" content="noindex"></head><body><p>x</p></body></html>', "https://www.example.com/").noindex).toBe(true);
    expect(DEFAULT_USER_AGENT).toBe("m-ai-a-ingest/1.0 (+https://github.com/kukutx/m-ai-a; formerly embed-assistant-ingest)");
  });

  it("follows the rules sites wrote for embed-assistant (alias until 1.0.48)", () => {
    expect(OLD_CRAWLER_AGENT).toBe("embed-assistant");
    expect(robotsAllows(parseRobots("User-agent: *\nAllow: /\n\nUser-agent: embed-assistant\nDisallow: /private"), "/private/a")).toBe(false);
    // Groups for either name are combined, and win over *.
    const both = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: m-ai-a\nDisallow: /a\n\nUser-agent: embed-assistant\nDisallow: /b");
    expect([robotsAllows(both, "/a"), robotsAllows(both, "/b"), robotsAllows(both, "/c")]).toEqual([false, false, true]);
    expect(extractPage('<html><head><meta name="embed-assistant" content="noindex"></head><body><p>x</p></body></html>', "https://www.example.com/").noindex).toBe(true);
    // The old name in the comment: firewall rules written for it still match.
    expect(DEFAULT_USER_AGENT).toContain("embed-assistant-ingest");
  });
});

describe("monitoring", () => {
  it("keeps the metric names", () => {
    const text = metrics.render();
    for (const name of [
      "ga_runs_total",
      "ga_model_failovers_total",
      "ga_model_tokens_total",
      "ga_time_to_first_token_ms",
      "ga_run_duration_ms",
      "ga_http_requests_total",
      "ga_tool_calls_total",
      "ga_webhook_deliveries_total",
      "ga_mcp_tool_calls_total",
      "ga_guardrail_checks_total",
      "ga_eval_cases_total",
      "ga_model_circuit_open_total",
      "ga_budget_extractive_runs_total",
      "ga_rejected_total",
      "ga_private_peer_requests_total",
    ]) expect(text, name).toContain(`# HELP ${name} `);
  });
});

describe("configuration", () => {
  it("defaults to the database m_ai_a", () => {
    expect(loadConfig({ SECRET_KEY }).DATABASE_URL).toBe("postgres://postgres:postgres@localhost:5432/m_ai_a");
  });

  it("reads the same environment variables", () => {
    const schema = read("apps/server/src/config.ts");
    for (const name of ENV_NAMES) expect(schema, name).toMatch(new RegExp(`^\\s+${name}:`, "m"));
    for (const file of ["docker-compose.yml", "deploy/single-server/docker-compose.yml", "deploy/single-server/install.sh", "deploy/single-server/upgrade.sh"]) {
      expect(read(file), file).toContain("M_AI_A_VERSION");
    }
  });
});

// Names that live in code without a function to call: each must stay written exactly so.
const LITERALS: [file: string, literal: string, why: string][] = [
  ["apps/server/src/webhooks/webhooks.ts", '"webhook-id"', "Standard Webhooks header"],
  ["apps/server/src/webhooks/webhooks.ts", '"webhook-timestamp"', "Standard Webhooks header"],
  ["apps/server/src/webhooks/webhooks.ts", '"webhook-signature"', "Standard Webhooks header"],
  ["apps/server/src/mcp/server.ts", 'name: "m-ai-a"', "MCP server name"],
  ["apps/server/src/mcp/server.ts", 'realm="m-ai-a"', "MCP WWW-Authenticate realm"],
  ["apps/server/src/http/routes/admin.ts", "`ga_whs_${", "widget identity and webhook secret prefix"],
  ["apps/server/src/http/routes/auth.ts", 'STATE_COOKIE = "ga_oidc"', "sign-in state cookie"],
  ["apps/server/src/http/routes/auth.ts", 'OLD_STATE_COOKIE = "ea_oidc"', "sign-in state cookie before 1.0.45 (alias)"],
  ["apps/server/src/runs/events.ts", 'CHANNEL = "ga_run_events"', "notify channel shared across versions"],
  ["apps/server/src/runs/events.ts", 'CONV_CHANNEL = "ga_conversation_events"', "notify channel shared across versions"],
  ["apps/server/src/runs/events.ts", 'OLD_CHANNEL = "ea_run_events"', "notify channel of instances before 1.0.45 (alias)"],
  ["apps/server/src/runs/events.ts", 'OLD_CONV_CHANNEL = "ea_conversation_events"', "notify channel of instances before 1.0.45 (alias)"],
  ["apps/server/src/insights/topics.ts", "'m-ai-a:digests'", "advisory lock shared across versions"],
  ["apps/server/src/insights/topics.ts", 'OLD_DIGESTS_LOCK = "embed-assistant:digests"', "advisory lock of instances before 1.0.45 (alias)"],
  ["apps/server/src/lib/maintenance.ts", "`m-ai-a:${task}`", "advisory lock shared across versions"],
  ["apps/server/src/lib/maintenance.ts", 'OLD_LOCK_PREFIX = "embed-assistant:"', "advisory lock of instances before 1.0.45 (alias)"],
  ["apps/server/src/lib/maintenance.ts", "hashtextextended(${OLD_LOCK_PREFIX + task}, 0)", "both locks taken"],
  ["apps/server/src/http/routes/ops.ts", "ga_active_runs", "metric"],
  ["apps/server/src/http/routes/ops.ts", "ga_queued_runs", "metric"],
  ["apps/server/src/lib/log.ts", 'service: "m-ai-a"', "log service name"],
  ["apps/server/src/lib/telemetry.ts", 'getTracer("m-ai-a")', "tracer name"],
  ["apps/server/src/lib/telemetry.ts", 'OTEL_SERVICE_NAME || "m-ai-a"', "default service.name"],
  ["apps/server/src/runs/executor.ts", '"m_ai_a.run_id"', "span attribute"],
  ["apps/server/src/knowledge/safeFetch.ts", '"m-ai-a-ingest/1.0 (+https://github.com/kukutx/m-ai-a; formerly embed-assistant-ingest)"', "crawler user agent"],
  ["apps/server/src/auth/oidc.ts", '"m-ai-a-sso/1.0"', "SSO user agent"],
  ["apps/server/src/webhooks/webhooks.ts", '"m-ai-a-webhooks/1.0"', "webhook user agent"],
  ["apps/server/src/mcp/client.ts", "`m-ai-a-mcp/${", "MCP client user agent"],
  ["apps/server/src/http/app.ts", 'app.get("/widget/*"', "the loader's address, /widget/loader.js"],
  ["apps/server/src/http/app.ts", 'rel === "embed-assistant.d.ts" ? "m-ai-a.d.ts"', "type declarations under the name before 1.0.45 (alias)"],
  ["examples/php/m_ai_a.php", "function ga_widget(array $cfg, string $src, ?string $nonce = null): void", "PHP helper"],
  ["examples/php/m_ai_a.php", "function ea_widget(array $cfg, string $src, ?string $nonce = null): void", "PHP helper under the name before 1.0.45 (alias)"],
  ["examples/php/m_ai_a.php", "ga_widget($cfg, $src, $nonce);", "the old PHP helper calls the new one"],
  ["apps/server/static/admin/lib/auth.js", 'key?.startsWith("ga_cs_") || key?.startsWith("ea_cs_")', "the console's sign-out ends a session made before 1.0.45 (alias)"],
  ["apps/server/static/admin/theme.js", '"embed-assistant-admin-"', "console keys in the browser before 1.0.45, moved to m-ai-a-admin- (alias)"],
  ["apps/server/static/admin/lib/ui.js", '"m-ai-a-admin-key"', "console sign-in in the browser"],
  ["apps/server/static/admin/lib/ui.js", '"m-ai-a-admin-theme"', "console theme in the browser"],
  ["apps/server/static/admin/lib/i18n.js", '"m-ai-a-admin-lang"', "console language in the browser"],
  ["apps/server/static/admin/lib/i18n.js", '"m-ai-a-admin-install-lang"', "installation language cached in the browser"],
  ["apps/server/static/admin/lib/waiting.js", '"m-ai-a-waiting"', "inbox notification tag"],
  ["apps/server/static/admin/lib/brand.js", '"m-ai-a-admin-brand"', "console brand cache in the browser"],
  ["apps/server/static/admin/lib/waiting.js", '"m-ai-a-admin-inbox-alerts"', "console inbox alerts in the browser"],
  ["apps/server/static/admin/lib/readiness.js", '"m-ai-a-admin-readiness-shown"', "readiness check already shown, in the browser"],
  [".github/workflows/deploy.yml", "vars.DEPLOY_ACTION || 'm-ai-a'", "deploy-gate action on installed servers"],
  [".github/workflows/operations.yml", "vars.DEPLOY_ACTION || 'm-ai-a'", "deploy-gate status and backup actions on installed servers"],
  ["deploy/ssh-deploy/README.md", "> /etc/deploy-gate/m-ai-a-status", "status action the Operations workflow runs"],
  // User agents not covered above.
  ["apps/server/src/http/routes/adminAgent.ts", 'userAgent: "m-ai-a-webhooks/1.0"', "user agent of the console's test webhook"],
  ["scripts/smoke.mjs", '"user-agent": "m-ai-a-smoke"', "user agent of the deployment check"],
  // Span attributes: dashboards and trace queries select them.
  ["apps/server/src/runs/executor.ts", '"m_ai_a.tenant_id"', "span attribute"],
  ["apps/server/src/runs/executor.ts", '"m_ai_a.source_count"', "span attribute"],
  ["apps/server/src/runs/executor.ts", '"m_ai_a.passages"', "span attribute"],
  ["apps/server/src/http/middleware.ts", '"m_ai_a.request_id"', "span attribute"],
  ["apps/server/src/http/middleware.ts", '"m_ai_a.tenant_id"', "span attribute"],
  ["apps/server/src/knowledge/jobs.ts", '"m_ai_a.job_id"', "span attribute"],
  ["apps/server/src/knowledge/jobs.ts", '"m_ai_a.job_attempt"', "span attribute"],
  ["apps/server/src/models/registry.ts", '"m_ai_a.deployment"', "span attribute"],
  ["apps/server/src/models/registry.ts", '"m_ai_a.model_alias"', "span attribute"],
  ["apps/server/src/models/registry.ts", '"m_ai_a.tool_count"', "span attribute"],
  // The console's keys in the browser that the files above do not name: read before the page paints, and per tenant or person.
  ["apps/server/static/admin/theme.js", 'localStorage.getItem("m-ai-a-admin-theme")', "console theme, read before the page paints"],
  ["apps/server/static/admin/theme.js", 'localStorage.getItem("m-ai-a-admin-brand")', "console brand cache, read before the page paints"],
  ["apps/server/static/admin/theme.js", 'sessionStorage.getItem("m-ai-a-admin-key")', "console sign-in, read before the page paints"],
  ["apps/server/static/admin/lib/waiting.js", "`m-ai-a-admin-waiting:${", "console inbox waiting state per tenant"],
  ["apps/server/static/admin/views/inbox.js", "`m-ai-a-admin-visitor-name:${", "console visitor names per person"],
  // Installed servers: the image they pull, the database they made, the version line in their .env.
  ["docker-compose.yml", "image: ghcr.io/kukutx/m-ai-a:${M_AI_A_VERSION:-latest}", "image of the compose install"],
  ["deploy/single-server/docker-compose.yml", "image: ghcr.io/kukutx/m-ai-a:${M_AI_A_VERSION:-latest}", "image of the single-server install"],
  ["deploy/helm/m-ai-a/values.yaml", "repository: ghcr.io/kukutx/m-ai-a", "image of the Helm chart"],
  [".github/workflows/release.yml", "images: ghcr.io/kukutx/m-ai-a", "image name the release publishes"],
  ["docker-compose.yml", "POSTGRES_DB: m_ai_a", "database of the compose install"],
  ["docker-compose.yml", '"pg_isready -U postgres -d m_ai_a"', "database of the compose install"],
  ["docker-compose.yml", "@db:5432/m_ai_a", "database of the compose install"],
  ["deploy/single-server/docker-compose.yml", "POSTGRES_DB: m_ai_a", "database of the single-server install"],
  ["deploy/single-server/docker-compose.yml", '"pg_isready -U postgres -d m_ai_a"', "database of the single-server install"],
  ["deploy/single-server/docker-compose.yml", "@db:5432/m_ai_a}", "database of the single-server install"],
  ["deploy/single-server/backup.sh", "--no-owner m_ai_a >", "database the backups dump"],
  ["deploy/single-server/backup.sh", '.get("m_ai_a_backup_url"', "instance metadata key that deploy/oracle-cloud/offsite-backup.sh sets"],
  ["deploy/single-server/status.sh", "psql -U postgres -d m_ai_a ", "database status.sh reads"],
  ["deploy/single-server/install.sh", "setenv M_AI_A_VERSION ", "version line written at install"],
  ["deploy/single-server/upgrade.sh", "if grep -q '^M_AI_A_VERSION=' .env; then", "version line read by upgrade.sh"],
  ["deploy/single-server/upgrade.sh", 'sed -i "s/^M_AI_A_VERSION=.*/M_AI_A_VERSION=$1/" .env', "version line written by upgrade.sh"],
  ["deploy/single-server/upgrade.sh", 'echo "M_AI_A_VERSION=$1" >> .env', "version line written by upgrade.sh"],
  ["deploy/single-server/upgrade.sh", "'/^M_AI_A_VERSION=/ {", "version line restored by a rollback"],
  ["deploy/single-server/upgrade.sh", "previous_line=$(grep -m1 '^M_AI_A_VERSION=' .env", "version line a rollback goes back to"],
  // Installed servers: what the kits created, which running a kit again must find.
  ["deploy/single-server/install.sh", "DIR=${DIR:-/opt/m-ai-a}", "install folder"],
  ["deploy/single-server/install.sh", '$DIR/backup.sh >> /var/log/m-ai-a-backup.log 2>&1" > /etc/cron.d/m-ai-a-backup', "backup cron file and its log"],
  ["deploy/single-server/install.sh", "chmod 644 /etc/cron.d/m-ai-a-backup", "backup cron file"],
  ["deploy/single-server/backup.sh", 'name="m-ai-a-$(date -u +%Y%m%d-%H%M%S).dump"', "backup file name"],
  ["deploy/single-server/backup.sh", "find backups -name 'm-ai-a-*.dump' -mtime +14 -delete", "cleanup of backups older than 14 days"],
  ["deploy/single-server/status.sh", "[ -f /var/log/m-ai-a-backup.log ] && tail -1 /var/log/m-ai-a-backup.log", "backup log status.sh reads"],
  ["deploy/oracle-cloud/offsite-backup.sh", '--extended-metadata "{\\"m_ai_a_backup_url\\":', "instance metadata key that backup.sh reads"],
  ["deploy/oracle-cloud/create-vm.sh", "NAME=${NAME:-m-ai-a}", "Oracle Cloud VM and network name"],
  ["deploy/oracle-cloud/offsite-backup.sh", "NAME=${NAME:-m-ai-a}", "Oracle Cloud VM the backup setup finds by name"],
  ["deploy/oracle-cloud/offsite-backup.sh", "BUCKET=${BUCKET:-m-ai-a-backups}", "Oracle Cloud bucket of the backups"],
  ["deploy/ssh-deploy/README.md", 'exec /opt/m-ai-a/upgrade.sh "$@"\\n\' > /etc/deploy-gate/m-ai-a', "upgrade action the Deploy workflow runs"],
  ["deploy/ssh-deploy/README.md", "exec /opt/m-ai-a/backup.sh\\n' > /etc/deploy-gate/m-ai-a-backup", "backup action the Operations workflow runs"],
  ["deploy/ssh-deploy/README.md", 'deploy-gate m-ai-a m-ai-a-status m-ai-a-backup\\"', "actions the deploy key may run"],
];

describe("installed Helm releases", () => {
  // .Chart.Name is the base of every resource name and of the app.kubernetes.io/name selector label.
  it("keep the chart named m-ai-a, in a folder of that name", () => {
    expect(read("deploy/helm/m-ai-a/Chart.yaml")).toMatch(/^name: m-ai-a$/m);
    const helpers = read("deploy/helm/m-ai-a/templates/_helpers.tpl");
    expect(helpers.split("default .Chart.Name .Values.nameOverride").length - 1).toBe(2);
    // Both label sets: the selector one cannot change on an installed Deployment.
    expect(helpers.split('\napp.kubernetes.io/name: {{ include "ga.name" . }}\n').length - 1).toBe(2);
    expect(helpers).toContain('{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}');
  });
});

describe("names written in code", () => {
  it.each(LITERALS)("%s keeps %s (%s)", (file, literal) => {
    expect(read(file)).toContain(literal);
  });
});

/** Every environment variable the server reads on 2026-12-07 (apps/server/src/config.ts). */
const ENV_NAMES = (
  "ANONYMOUS_SESSIONS_WITHOUT_ORIGIN ANTHROPIC_API_KEY ANTHROPIC_EFFORT ANTHROPIC_FAST_MODEL ANTHROPIC_MODEL ANTHROPIC_OUTPUT_MARKING ANTHROPIC_PRIVATE " +
  "ANTHROPIC_TIMEOUT_MS API_SOURCE_PAGE_DELAY_MS AUDIT_RETENTION_DAYS CAPACITY_ALERT_BUDGET_DAYS CAPACITY_ALERT_BUDGET_PERCENT " +
  "CAPACITY_ALERT_FAILED_PERCENT CAPACITY_ALERT_FALLBACK_PERCENT CAPACITY_ALERT_FIRST_TOKEN_MS CAPACITY_ALERT_MIN_ANSWERS " +
  "CAPACITY_ALERT_STORAGE_PERCENT CONSOLE_SESSION_HOURS DATABASE_POOL_MAX DATABASE_URL DEFAULT_DAILY_TOKEN_BUDGET " +
  "DEFAULT_RETENTION_DAYS EMBEDDINGS_API_KEY EMBEDDINGS_BASE_URL EMBEDDINGS_BATCH_SIZE EMBEDDINGS_MODEL EMBEDDINGS_PRIVATE " +
  "EVAL_CASE_TIMEOUT_MS EVAL_CONCURRENCY FETCH_USER_AGENT GUARDRAIL_TIMEOUT_MS HANDOFF_SUMMARY_TIMEOUT_MS HOST INGEST_ALLOW_PRIVATE_NETWORKS " +
  "LOG_LEVEL MAX_ACTIVE_RUNS_PER_IP MAX_CONCURRENT_RUNS MAX_FOLLOW_STREAMS_PER_IP MAX_FOLLOW_STREAMS_PER_SUBJECT MAX_STREAMS_PER_IP " +
  "MAX_STREAMS_PER_SUBJECT METRICS_TOKEN MODELS_CONFIG MODEL_CIRCUIT_COOLDOWN_MS MODEL_CIRCUIT_FAILURES MODEL_EXPIRY_WARNING_DAYS MODEL_FIRST_TOKEN_TIMEOUT_MS " +
  "MODEL_STALL_TIMEOUT_MS NODE_ENV OLLAMA_BASE_URL OLLAMA_CONTEXT_TOKENS OLLAMA_MODEL OLLAMA_OUTPUT_MARKING OLLAMA_PRIVATE OLLAMA_TIMEOUT_MS OLLAMA_VISION " +
  "OPENAI_API_KEY OPENAI_BASE_URL OPENAI_MODEL OPENAI_OUTPUT_MARKING OPENAI_PRIVATE OPENAI_TIMEOUT_MS OPENAI_VISION OUTBOUND_ALLOW_PRIVATE_NETWORKS " +
  "PLATFORM_ADMIN_TOKEN PORT PUBLIC_BASE_URL QUERY_REWRITE_TIMEOUT_MS QUOTES_MIN_RELEVANCE QUOTES_MIN_SIMILARITY RATE_LIMIT_RUNS_PER_HOUR_IP RATE_LIMIT_RUNS_PER_MINUTE " +
  "RATE_LIMIT_SESSIONS_PER_HOUR_IP READINESS_EVAL_PASS_PERCENT RERANK_API_KEY RERANK_BASE_URL RERANK_MODEL RERANK_PRIVATE RETRIEVAL_HNSW_EF_SEARCH " +
  "RETRIEVAL_HNSW_ITERATIVE_SCAN RETRIEVAL_MIN_SIMILARITY RUN_QUEUE_MAX RUN_REAPER_INTERVAL_MS RUN_REAPER_STALE_MS RUN_WORKER " +
  "SECRET_KEY SECRET_KEY_PREVIOUS SERVE_CONSOLE SERVE_WIDGET SESSION_TTL_SECONDS SHUTDOWN_GRACE_MS SUGGESTIONS_TIMEOUT_MS " +
  "TRUST_PROXY TRUST_PROXY_HOPS UPLOADS_PER_HOUR_IP UPLOAD_BYTES_PER_DAY_SUBJECT UPLOAD_STORAGE_PER_TENANT WIDGET_DIST_DIR"
).split(" ");
