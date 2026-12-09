/** Tiny Prometheus text-format registry (no dependency). */
type Labels = Record<string, string>;
const key = (l: Labels) =>
  Object.entries(l)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${v.replace(/["\\\n]/g, "_")}"`)
    .join(",");

class Counter {
  private values = new Map<string, number>();
  constructor(readonly name: string, readonly help: string) {}
  inc(labels: Labels = {}, by = 1) {
    const k = key(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const [k, v] of this.values) lines.push(`${this.name}${k ? `{${k}}` : ""} ${v}`);
    return lines.join("\n");
  }
}

class Histogram {
  private buckets: number[];
  private data = new Map<string, { counts: number[]; sum: number; count: number }>();
  constructor(readonly name: string, readonly help: string, buckets: number[]) {
    this.buckets = buckets;
  }
  observe(value: number, labels: Labels = {}) {
    const k = key(labels);
    const d = this.data.get(k) ?? { counts: this.buckets.map(() => 0), sum: 0, count: 0 };
    this.buckets.forEach((b, i) => {
      if (value <= b) d.counts[i]!++;
    });
    d.sum += value;
    d.count++;
    this.data.set(k, d);
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const [k, d] of this.data) {
      const sep = k ? `,${k}` : "";
      this.buckets.forEach((b, i) => lines.push(`${this.name}_bucket{le="${b}"${sep}} ${d.counts[i]}`));
      lines.push(`${this.name}_bucket{le="+Inf"${sep}} ${d.count}`);
      lines.push(`${this.name}_sum${k ? `{${k}}` : ""} ${d.sum}`);
      lines.push(`${this.name}_count${k ? `{${k}}` : ""} ${d.count}`);
    }
    return lines.join("\n");
  }
}

export const metrics = {
  runs: new Counter("ga_runs_total", "Runs by final status and deployment"),
  failovers: new Counter("ga_model_failovers_total", "Failovers from one deployment to the next"),
  tokens: new Counter("ga_model_tokens_total", "Model tokens by direction and deployment"),
  // Up to 2 minutes: local CPU models can take that long before the first word.
  ttft: new Histogram("ga_time_to_first_token_ms", "Time from run start to first text token", [100, 250, 500, 1000, 2000, 4000, 8000, 16000, 30000, 60000, 120000]),
  duration: new Histogram("ga_run_duration_ms", "Run duration", [500, 1000, 2000, 5000, 10000, 30000, 60000, 120000]),
  http: new Counter("ga_http_requests_total", "HTTP requests by route and status"),
  tools: new Counter("ga_tool_calls_total", "Server-side tool calls by tool and status"),
  webhooks: new Counter("ga_webhook_deliveries_total", "Webhook delivery attempts by status"),
  mcp: new Counter("ga_mcp_tool_calls_total", "MCP server tool calls by tool and status"),
  guardrails: new Counter("ga_guardrail_checks_total", "Guardrail outcomes by rule (blocked) or classifier errors"),
  evals: new Counter("ga_eval_cases_total", "Evaluation cases by result"),
  circuitOpen: new Counter("ga_model_circuit_open_total", "Deployments paused after failing several times in a row"),
  budgetFallbacks: new Counter("ga_budget_extractive_runs_total", "Runs answered in extractive mode because the daily token budget was used up"),
  rejected: new Counter("ga_rejected_total", "Requests refused by a capacity limit, by reason"),
  privatePeer: new Counter("ga_private_peer_requests_total", "Requests from a private or loopback address while TRUST_PROXY is off (production)"),
  mailFailed: new Counter("ga_mail_failed_total", "Console e-mails the mail server refused or could not take, by kind"),
  signIns: new Counter("ga_console_password_sign_ins_total", "Console password sign-in steps by outcome (held: refused without checking, while an address is held off)"),
  render(): string {
    return (
      [this.runs, this.failovers, this.tokens, this.ttft, this.duration, this.http, this.tools, this.webhooks, this.mcp, this.guardrails, this.evals, this.circuitOpen, this.budgetFallbacks, this.rejected, this.privatePeer, this.mailFailed, this.signIns]
        .map((m) => m.render())
        .join("\n\n") + "\n"
    );
  },
};
