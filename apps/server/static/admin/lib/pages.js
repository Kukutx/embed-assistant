// The pages of the console, in menu order and groups, with the permission each one needs.
// The first page the signed-in key may open is the landing page.
import { tx } from "./i18n.js";
import { account } from "../views/account.js";
import { actions } from "../views/actions.js";
import { assistants } from "../views/assistants.js";
import { auditLog } from "../views/audit.js";
import { conversations } from "../views/conversations.js";
import { evals } from "../views/evals.js";
import { inbox } from "../views/inbox.js";
import { insights } from "../views/insights.js";
import { knowledge } from "../views/knowledge.js";
import { mcpServers } from "../views/mcp.js";
import { models } from "../views/models.js";
import { overview } from "../views/overview.js";
import { playbooks } from "../views/playbooks.js";
import { settings } from "../views/settings.js";
import { team } from "../views/team.js";
import { webhooks } from "../views/webhooks.js";
import { widgets } from "../views/widgets.js";

export const GROUPS = () => [
  [null, ["overview"]],
  [tx("Activity"), ["inbox", "conversations", "insights"]],
  [tx("Build"), ["assistants", "models", "knowledge", "actions", "playbooks", "mcp", "evals"]],
  [tx("Deploy"), ["widgets", "webhooks"]],
  [tx("Administration"), ["team", "audit", "settings"]],
];
export const VIEWS = {
  overview: { title: tx("Overview"), render: overview, perm: "analytics:read" },
  inbox: { title: tx("Inbox"), render: inbox, perm: "conversations:read" },
  conversations: { title: tx("Conversations"), render: conversations, perm: "conversations:read" },
  insights: { title: tx("Insights"), render: insights, perm: "analytics:read" },
  assistants: { title: tx("Assistants"), render: assistants, perm: "config:read" },
  models: { title: tx("AI models"), render: models, perm: "config:read" },
  knowledge: { title: tx("Knowledge"), render: knowledge, perm: "config:read" },
  actions: { title: tx("Actions"), render: actions, perm: "config:read" },
  playbooks: { title: tx("Playbooks"), render: playbooks, perm: "config:read" },
  mcp: { title: tx("MCP servers"), render: mcpServers, perm: "config:read" },
  evals: { title: tx("Quality tests"), render: evals, perm: "config:read" },
  widgets: { title: tx("Widgets"), render: widgets, perm: "config:read" },
  webhooks: { title: tx("Webhooks"), render: webhooks, perm: "config:read" },
  team: { title: tx("Team and sign-in"), render: team, perm: "security:manage" },
  audit: { title: tx("Audit log"), render: auditLog, perm: "security:manage" },
  settings: { title: tx("Settings"), render: settings, perm: "security:manage" },
  // Not in the menu: opened from the account menu.
  account: { title: tx("My account"), render: account, perm: null },
};
