/**
 * Unit checks of the 1.0.42 QA fixes: language detection, requests for a person, stalled streams,
 * error codes for clients (models, outbound calls, uploads, imports), text and origin rules.
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { readFileText } from "../src/attachments/attachments.js";
import { isOriginAllowed } from "../src/auth/origin.js";
import { routePermission } from "../src/auth/permissions.js";
import { UserTokenError, verifyUserToken } from "../src/auth/userToken.js";
import { deterministicChecks, lexicalCheck } from "../src/evals/evals.js";
import { issueDetail } from "../src/http/define.js";
import { matchesEtag } from "../src/http/middleware.js";
import { serveDir } from "../src/http/static.js";
import { answerLanguage, detectLanguage, localizedDefault, messages, statedLanguage, storedText, textLanguage } from "../src/i18n/messages.js";
import { checkImportRows } from "../src/knowledge/answers.js";
import { DocumentReadError, DocumentWithoutTextError, documentProblem, UnsupportedDocumentError } from "../src/knowledge/extract.js";
import { FetchBlockedError } from "../src/knowledge/safeFetch.js";
import { auditAction } from "../src/lib/audit.js";
import { cachedLogo, forgetLogo, logoImage } from "../src/lib/brand.js";
import { ApiError } from "../src/lib/errors.js";
import { outboundProblem } from "../src/lib/outbound.js";
import { piiPlaceholderIn, PII_PLACEHOLDERS, redactPii } from "../src/lib/pii.js";
import { maskSecrets } from "../src/lib/secrets.js";
import { McpRpcError } from "../src/mcp/client.js";
import { mcpProblem } from "../src/mcp/servers.js";
import { testConnection } from "../src/models/connections.js";
import { OpenAICompatibleChat } from "../src/models/openaiCompatible.js";
import { modelProblem } from "../src/models/problems.js";
import { loadConfig } from "../src/config.js";
import { dataLocation, isLocalModelUrl } from "../src/models/location.js";
import { defaultModelsFile, ModelRegistry } from "../src/models/registry.js";
import { ModelError, type ChatRequest } from "../src/models/types.js";
import { asksForPerson } from "../src/runs/personRequest.js";
import { maskedArgumentRefusal } from "../src/runs/tools.js";
import { listTemplates } from "../src/templates/assistants.js";

const req = (signal = new AbortController().signal): ChatRequest => ({ system: "", messages: [], question: "", sources: [], maxOutputTokens: 10, signal });
const sse = (frames: unknown[]) => frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("");

/** An upstream that sends some frames, then nothing until the call is aborted. */
function stallAfter(frames: unknown[]): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    const signal = init.signal!;
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(sse(frames)));
        signal.addEventListener("abort", () => ctrl.error(signal.reason));
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
}

describe("answer language", () => {
  it("reads short questions in each language", () => {
    expect(detectLanguage("Come posso pagare la TARI?")).toBe("it");
    expect(detectLanguage("Grazie mille, siete gentili")).toBe("it");
    expect(detectLanguage("¿Dónde está la oficina?")).toBe("es");
    expect(detectLanguage("Hola, necesito ayuda")).toBe("es");
    expect(detectLanguage("Où est la mairie ?")).toBe("fr");
    expect(detectLanguage("Bonjour, j'ai besoin d'aide")).toBe("fr");
    expect(detectLanguage("Wo kann ich parken?")).toBe("de");
    expect(detectLanguage("Danke, sehr nett")).toBe("de");
    // One word may be a loanword: no language of its own; the server uses the locale.
    expect(detectLanguage("Grazie")).toBeNull();
    expect(answerLanguage("Danke", "de-DE")).toBe("de");
    expect(detectLanguage("怎么缴费？")).toBe("zh");
    // Portuguese has server texts since 1.0.43; Arabic has none, but the model is told the language.
    expect(textLanguage("Olá, como posso pagar a taxa?")).toBe("pt");
    expect(textLanguage("Não consigo entrar")).toBe("pt");
    expect(detectLanguage("Olá, como posso pagar a taxa?")).toBe("pt");
    expect(statedLanguage("Olá, como posso pagar a taxa?")).toBe("Portuguese");
    expect(detectLanguage("كيف أدفع الضريبة؟")).toBeNull();
    expect(textLanguage("كيف أدفع الضريبة؟")).toBe("ar");
    expect(statedLanguage("كيف أدفع الضريبة؟")).toBe("Arabic");
    expect(textLanguage("چگونه مالیات را پرداخت کنم؟")).toBe("fa");
    expect(textLanguage("パスワードを変更する")).toBe("ja");
    expect(textLanguage("비밀번호를 바꾸고 싶어요")).toBe("ko");
    expect(textLanguage("Как оплатить налог? Где это сделать")).toBe("ru");
    expect(textLanguage("Πώς πληρώνω τον φόρο;")).toBe("el");
  });

  it("breaks ties with the page, session or widget locale for the server's texts, never for the model's hint", () => {
    // Words of several languages: no language of their own, whatever the page.
    expect(textLanguage("una casa")).toBeNull();
    expect(textLanguage("una casa", "es-ES")).toBeNull();
    expect(statedLanguage("una casa", "en", "it")).toBeUndefined();
    // The server's texts: the first locale the text could be in.
    expect(answerLanguage("una casa", "es")).toBe("es");
    expect(answerLanguage("una casa", "en", "it")).toBe("it");
    // Locales only break ties: a clear question keeps its own language.
    expect(answerLanguage("How do I pay?", "it")).toBe("en");
    // A language without server texts falls back to the locales for the server's own words.
    expect(answerLanguage("Как оплатить налог? Где это сделать", "it")).toBe("it");
    expect(answerLanguage("Olá, como posso pagar a taxa?", "it")).toBe("pt");
  });
});

describe("requests for a person", () => {
  it("finds them in several languages", () => {
    for (const t of [
      "I want to talk to a human",
      "Can I speak with someone?",
      "operator please",
      "human agent",
      "Vorrei parlare con un operatore",
      "operatore",
      "posso parlare con qualcuno?",
      "Quiero hablar con una persona",
      "Je voudrais parler à un conseiller",
      "Je veux parler à quelqu’un",
      "Ich möchte mit einem Mitarbeiter sprechen",
      "Quero falar com um atendente",
      "转人工",
      "我要人工客服",
    ]) expect(asksForPerson(t), t).toBe(true);
  });

  it("finds them after a negation in another clause", () => {
    for (const t of [
      "Non funziona, posso parlare con qualcuno?",
      "non capisco, mi passi un operatore?",
      "Non trovo il modulo e vorrei parlare con un operatore",
      "Je ne comprends pas, je veux parler à quelqu'un",
      "It doesn't work. I want to speak to a human",
    ]) expect(asksForPerson(t), t).toBe(true);
  });

  it("finds them in languages without server texts and in scripts without spaces", () => {
    for (const t of [
      "Vreau să vorbesc cu un operator",
      "Czy mogę porozmawiać z człowiekiem?",
      "Dua të flas me një operator",
      "Gusto kong makausap ang isang tao",
      "Я хочу поговорить с оператором",
      "Можна поговорити з людиною?",
      "أريد التحدث مع موظف",
      "オペレーターと話したいです",
      "상담원 연결해 주세요",
    ]) expect(asksForPerson(t), t).toBe(true);
  });

  it("stays conservative", () => {
    for (const t of [
      "How do I pay the waste tax?",
      "Do you speak Italian?",
      "I don't want to talk to a human",
      "Non voglio parlare con un operatore",
      "Nu e nevoie să vorbesc cu un operator",
      "Nie chcę rozmawiać z konsultantem",
      "Я не хочу говорить с оператором",
      "لا أريد التحدث مع موظف",
      "オペレーターと話したくない",
      "Quando passa l'operatore ecologico?",
      "Хочу поговорить о налогах",
      "What do people talk about the new rules?",
      "Can I talk about my neighbour's dog?",
      "agente immobiliare",
      "operatore ecologico orari",
      "Come funziona l'intelligenza artificiale? 人工智能",
      "Ho parlato con un operatore ieri ma non ho ricevuto risposta e vorrei sapere a che punto è la mia pratica di residenza presentata il mese scorso",
      "",
    ]) expect(asksForPerson(t), t).toBe(false);
  });
});

describe("stalled streams", () => {
  const stalled = (frames: unknown[]) =>
    new OpenAICompatibleChat({ id: "local", baseUrl: "http://llm.test/v1", model: "m", requiresKey: false, firstTokenTimeoutMs: 2000, timeoutMs: 5000, stallTimeoutMs: 100, fetch: stallAfter(frames) });
  const drain = async (stream: AsyncIterable<unknown>) => {
    const seen: unknown[] = [];
    try {
      for await (const x of stream) seen.push(x);
    } catch (err) {
      return { seen, err: err as ModelError };
    }
    return { seen, err: null };
  };

  it("ends a stream that stops after its first tokens, keeping them", async () => {
    const started = Date.now();
    const r = await drain(stalled([{ choices: [{ delta: { content: "Hello" } }] }]).stream(req()));
    expect(r.seen).toEqual([{ type: "text", text: "Hello" }]);
    expect(r.err).toMatchObject({ name: "ModelError", retryable: false });
    expect(r.err?.message).toMatch(/no new token within 100 ms/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("fails over when only reasoning came before the stall", async () => {
    const failovers: string[] = [];
    const r = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } }, { onFailover: (from) => failovers.push(from) });
    r.register(stalled([{ choices: [{ delta: { reasoning_content: "Thinking" } }] }]), ["standard"]);
    const out: string[] = [];
    for await (const { deploymentId, chunk } of r.stream("standard", req())) if (chunk.type === "text") out.push(deploymentId);
    expect(out[0]).toBe("extractive");
    expect(failovers).toEqual(["local"]);
  });
});

describe("model problems", () => {
  it("names the cause without the server's own text", () => {
    const p = (status: number, detail: string) => modelProblem(new ModelError(`upstream ${status}`, true, status, detail), false);
    expect(p(401, "invalid key sk-secret")).toMatchObject({ code: "auth_failed", status: 401 });
    expect(p(401, "invalid key sk-secret").message).not.toContain("sk-secret");
    expect(p(400, "Your credit balance is too low")).toMatchObject({ code: "no_credit", status: 400 });
    expect(p(402, "")).toMatchObject({ code: "no_credit" });
    expect(p(404, "")).toMatchObject({ code: "model_not_found" });
    expect(p(400, "model 'gpt-x' not found")).toMatchObject({ code: "model_not_found" });
    expect(p(429, "slow down")).toMatchObject({ code: "rate_limited" });
    expect(p(504, "")).toMatchObject({ code: "timeout" });
    expect(p(500, "boom")).toMatchObject({ code: "upstream_error", status: 500 });
    expect(modelProblem(new ModelError("no first token within 100 ms", true), false)).toMatchObject({ code: "timeout", status: null });
    expect(modelProblem(new ModelError("stream ended before the answer was finished", true), false)).toMatchObject({ code: "bad_response" });
    const refused = Object.assign(new ModelError("connection failed: fetch failed", true), { cause: Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }) });
    expect(modelProblem(refused, false)).toMatchObject({ code: "unreachable", message: expect.stringContaining("ECONNREFUSED") });
    expect(modelProblem(new FetchBlockedError("blocked address: a private or reserved network"), false)).toMatchObject({ code: "unreachable", message: expect.stringMatching(/private network/) });
  });

  describe("connection test", () => {
    let server: Server;
    let base = "";
    beforeAll(async () => {
      server = createServer((_q, res) => {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Incorrect API key provided: sk-abc***xyz" } }));
      });
      await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
      base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    });
    afterAll(() => new Promise<void>((ok) => server.close(() => ok())));

    it("returns a code and logs the server's answer", async () => {
      const logged: Record<string, unknown>[] = [];
      const r = await testConnection({ id: "t", provider: "openai-compatible", baseUrl: base, model: "m", apiKey: "sk-test" }, true, { warn: ((o: Record<string, unknown>) => void logged.push(o)) as never });
      expect(r).toMatchObject({ ok: false, code: "auth_failed", status: 401 });
      expect(r.error).not.toContain("Incorrect API key");
      expect(String(logged[0]?.err)).toContain("Incorrect API key");
      const ok = await testConnection({ id: "t", provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: null }, true);
      expect(ok).toMatchObject({ ok: false, code: "unreachable", status: null });
    });
  });
});

describe("outbound problems", () => {
  it("tells timeouts, certificates, refused addresses and HTTP errors apart", () => {
    expect(outboundProblem(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }))).toMatchObject({ code: "timeout" });
    expect(outboundProblem(Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }) }))).toMatchObject({ code: "tls" });
    expect(outboundProblem(new FetchBlockedError("blocked address: x resolves to a private or reserved network"))).toMatchObject({ code: "blocked_address" });
    // The setting named is the one of the call's path; a metadata service is refused whatever the setting.
    const refused = new FetchBlockedError("blocked address: x resolves to a private or reserved network");
    expect(outboundProblem(refused, false).message).toMatch(/OUTBOUND_ALLOW_PRIVATE_NETWORKS=true/);
    expect(outboundProblem(refused, false, "INGEST_ALLOW_PRIVATE_NETWORKS").message).toMatch(/INGEST_ALLOW_PRIVATE_NETWORKS=true/);
    expect(outboundProblem(new FetchBlockedError("blocked address: a private or reserved network", true), false).message).toMatch(/reserved .* never called/);
    expect(outboundProblem(new FetchBlockedError("response exceeds 65536 bytes"))).toMatchObject({ code: "bad_response" });
    expect(outboundProblem(Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND x"), { code: "ENOTFOUND" }) }))).toMatchObject({ code: "unreachable" });
    expect(mcpProblem(new McpRpcError(-32603, "HTTP 502", 502), false)).toMatchObject({ code: "http_error", status: 502 });
    expect(mcpProblem(new McpRpcError(-32601, "Method not found", 200), false)).toMatchObject({ code: "bad_response" });
  });
});

describe("error details for clients", () => {
  it("describes validation problems with codes and limits", () => {
    const r = z.object({ name: z.string().max(5), tz: z.string().refine(() => false, { message: "bad", params: { reason: "time_zone" } }) }).safeParse({ name: "toolong", tz: "x" });
    const details = r.error!.issues.map(issueDetail);
    expect(details[0]).toMatchObject({ path: "name", code: "too_big", maximum: 5, inclusive: true, origin: "string" });
    expect(details[1]).toMatchObject({ path: "tz", code: "custom", message: "bad", reason: "time_zone" });
  });

  it("gives user token problems a reason, with one message for forgeries", async () => {
    const secret = "s".repeat(32);
    const sign = (exp: number, key = secret) => new SignJWT({ sub: "u1" }).setProtectedHeader({ alg: "HS256" }).setExpirationTime(exp).sign(new TextEncoder().encode(key));
    const now = Math.floor(Date.now() / 1000);
    const fail = (t: Promise<string>) => t.then((tok) => verifyUserToken(tok, secret)).catch((e: unknown) => e as UserTokenError);
    expect(await fail(sign(now - 600))).toMatchObject({ reason: "token_expired" });
    expect(await fail(sign(now + 600, "x".repeat(32)))).toMatchObject({ reason: "token_invalid", message: "invalid user token" });
    expect(await fail(sign(now + 86_400))).toMatchObject({ reason: "token_lifetime" });
  });

  it("names uploads that cannot be read", async () => {
    expect(documentProblem(new UnsupportedDocumentError("x"))).toBe("file_type");
    expect(documentProblem(new DocumentWithoutTextError("x"))).toBe("file_unreadable");
    expect(documentProblem(new DocumentReadError("x"))).toBe("file_unreadable");
    expect(documentProblem(new Error("x"))).toBeNull();
    const exe = await readFileText(Uint8Array.from([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0]), { name: "setup.exe", contentType: "application/octet-stream" }).catch((e: unknown) => e as ApiError);
    expect(exe).toMatchObject({ code: "file_type", status: 400 });
    const blank = await readFileText(new TextEncoder().encode("   \n  "), { name: "notes.txt", contentType: "text/plain" }).catch((e: unknown) => e as ApiError);
    expect(blank).toMatchObject({ code: "file_unreadable", status: 400 });
  });

  it("gives eval checks a code with their values", () => {
    const c = { must_include: ["30 days", "receipt"], must_not_include: ["never"], expected_sources: ["Refunds"], expected_outcome: "answer" } as never;
    const checks = deterministicChecks(c, { answer: "Refunds take 30 days. We never refuse.", citations: [], guardrail: null, refused: true, handoff: null } as never);
    expect(checks).toEqual([
      expect.objectContaining({ name: "must_include", passed: false, code: "missing_terms", params: { terms: ["receipt"] }, detail: "missing: receipt" }),
      expect.objectContaining({ name: "must_not_include", code: "forbidden_terms", params: { terms: ["never"] } }),
      expect.objectContaining({ name: "sources", code: "sources_not_cited", params: { sources: ["Refunds"] } }),
      expect.objectContaining({ name: "outcome", code: "wrong_outcome", params: { expected: "answer", got: "refuse" } }),
    ]);
    expect(lexicalCheck("Refunds take 30 days", "Refunds take 30 days")).toMatchObject({ code: "lexical_match", params: { percent: 100 }, passed: true });
  });

  it("lists imported rows it leaves out, with their line", () => {
    const { rows, errors } = checkImportRows(
      [
        { question: "Q1", answer: "A1" },
        { question: "", answer: "A2" },
        { question: "Q3", answer: "  " },
        { question: "x".repeat(2001), answer: "A4", line: 40 },
        { question: "Q5", answer: "y".repeat(20_001) },
      ],
      2,
    );
    expect(rows.map((r) => r.index)).toEqual([0]);
    expect(errors).toEqual([
      expect.objectContaining({ index: 1, line: 3, code: "question_missing" }),
      expect.objectContaining({ index: 2, line: 4, code: "answer_missing" }),
      expect.objectContaining({ index: 3, line: 40, code: "question_too_long" }),
      expect.objectContaining({ index: 4, line: 6, code: "answer_too_long" }),
    ]);
    expect(checkImportRows([{ question: "", answer: "a" }]).errors[0]).toMatchObject({ line: null });
  });
});

describe("built-in and template texts", () => {
  const template = (locale: "en" | "it" | "zh", id: string) => listTemplates(locale).find((t) => t.id === id)!.assistant;

  it("stores them in English, whatever language the console showed", () => {
    expect(storedText(messages("it").handoff, "handoff")).toBe(messages("en").handoff);
    expect(storedText(template("zh", "it-helpdesk").handoff.message, "handoff")).toBe(template("en", "it-helpdesk").handoff.message);
    // A template without an English text of its own: as written, so its wording is kept.
    expect(storedText(template("it", "customer-support").handoff.message, "handoff")).toBe(template("it", "customer-support").handoff.message);
    expect(storedText(template("it", "public-services").refusalMessage!, "guardrailRefusal")).toBe(template("it", "public-services").refusalMessage);
    // The built-in default a template shows when it has no text of its own.
    expect(storedText(template("zh", "public-services").handoff.message, "handoff")).toBe(messages("en").handoff);
    expect(storedText("  Our own words.  ", "handoff")).toBe("  Our own words.  ");
  });

  it("shows each visitor their language, also for texts stored by older releases", () => {
    const english = template("en", "it-helpdesk").handoff.message;
    expect(localizedDefault(english, "it-IT", "handoff")).toBe(template("it", "it-helpdesk").handoff.message);
    expect(localizedDefault(template("it", "it-helpdesk").handoff.message, "en", "handoff")).toBe(english);
    // No template text in this language: the built-in default in it.
    expect(localizedDefault(english, "de", "handoff")).toBe(messages("de").handoff);
    expect(localizedDefault(template("it", "public-services").refusalMessage!, "fr", "guardrailRefusal")).toBe(messages("fr").guardrailRefusal);
    expect(localizedDefault(messages("it").handoff, null, "handoff")).toBe(messages("en").handoff);
    expect(localizedDefault("Our own words.", "it", "handoff")).toBe("Our own words.");
  });

  it("keeps a template's wording, also one stored by an earlier release, and checks templates first", () => {
    const italian = template("it", "public-services");
    expect(localizedDefault(italian.handoff.message, "it", "handoff")).toBe(italian.handoff.message);
    expect(localizedDefault(italian.handoff.message, "en", "handoff")).toBe(messages("en").handoff);
    expect(localizedDefault(italian.refusalMessage!, "it", "guardrailRefusal")).toBe(italian.refusalMessage);
    // The 1.0.41 wording of the same template.
    const urp = "Ho inoltrato la tua richiesta all'Ufficio Relazioni con il Pubblico (URP). Ti risponderemo il prima possibile negli orari di apertura.";
    expect(localizedDefault(urp, "it", "handoff")).toBe(italian.handoff.message);
    expect(localizedDefault(urp, "de", "handoff")).toBe(messages("de").handoff);
    expect(storedText(urp, "handoff")).toBe(urp);
    // A template text that is also a built-in text of an earlier release: the template's group.
    expect(localizedDefault(template("zh", "customer-support").handoff.message, "it", "handoff")).toBe(template("it", "customer-support").handoff.message);
  });
});

describe("small fixes", () => {
  it("hides key-like strings before logging what another server answered", () => {
    const body = 'invalid key sk-ant-api03-abcdefghijklmnop sent as Bearer abcdefghijklmn to https://x.example/v1?key=AIzaSyA12345678901234567890123456789&q=1 {"api_key": "value-of-the-key"}';
    const masked = maskSecrets(body);
    for (const secret of ["sk-ant-api03-abcdefghijklmnop", "abcdefghijklmn", "AIzaSyA1234", "value-of-the-key"]) expect(masked).not.toContain(secret);
    expect(masked).toContain("&q=1");
    expect(maskSecrets("max_tokens: 500, tokens: 12, the password is wrong")).toBe("max_tokens: 500, tokens: 12, the password is wrong");
    expect(new ModelError("upstream 401", false, 401, "bad key sk-proj-abcdefghijklmnopqrstuv").detail).toBe("bad key [hidden]");
    // What an MCP server answered stays in the logs.
    expect(mcpProblem(new McpRpcError(-32000, "denied for token=abcd1234", 200), false)).toEqual({ code: "bad_response", message: "The server answered with an MCP error (code -32000)." });
  });

  it("reads and checks a tenant's logo at most once in a while for public requests", async () => {
    let reads = 0;
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const sql = (() => {
      reads++;
      return Promise.resolve([{ logo: png }]);
    }) as unknown as Parameters<typeof cachedLogo>[0];
    const t0 = 1_000_000;
    const first = await cachedLogo(sql, "ten_logo", t0);
    expect(first?.type).toBe("image/png");
    expect(await cachedLogo(sql, "ten_logo", t0 + 1000)).toBe(first);
    expect(reads).toBe(1);
    await cachedLogo(sql, "ten_logo", t0 + 31_000);
    expect(reads).toBe(2);
    // A brand saved here: read again at once.
    forgetLogo("ten_logo");
    await cachedLogo(sql, "ten_logo", t0 + 31_500);
    expect(reads).toBe(3);
    // The same image is checked and hashed once.
    expect(logoImage(png)).toBe(logoImage(png));
  });

  it("masks IBANs in any case", () => {
    expect(redactPii("pay to it60x0542811101000000123456 today")).toBe("pay to [iban] today");
    expect(redactPii("IT60 X054 2811 1010 0000 0123 456")).toBe("[iban]");
  });

  it("compares origins as browsers send them", () => {
    expect(isOriginAllowed("https://www.example.com", ["https://WWW.Example.com/"])).toBe(true);
    expect(isOriginAllowed("https://example.com:443", ["https://example.com"])).toBe(true);
    expect(isOriginAllowed("https://evil.example", ["https://example.com"])).toBe(false);
  });

  it("matches a wildcard host on its subdomains only, with the same scheme and port", () => {
    const wild = ["https://*.example.com"];
    for (const ok of ["https://a.example.com", "https://a.b.example.com", "https://WWW.Example.com:443"]) expect(isOriginAllowed(ok, wild), ok).toBe(true);
    for (const no of [
      "https://example.com",
      "https://evil-example.com",
      "https://example.com.evil.com",
      "https://a.example.com.evil.com",
      "https://aexample.com",
      "http://a.example.com",
      "https://a.example.com:8443",
      "null",
    ]) expect(isOriginAllowed(no, wild), no).toBe(false);
    expect(isOriginAllowed("http://a.example.com", ["http://*.example.com"])).toBe(true);
    expect(isOriginAllowed("https://a.example.com", ["http://*.example.com"])).toBe(false);
    expect(isOriginAllowed("https://a.example.com:8443", ["https://*.example.com:8443"])).toBe(true);
    expect(isOriginAllowed("https://a.example.com", ["https://*.example.com:8443"])).toBe(false);
    // Shapes validation refuses never match, even if stored.
    for (const entry of ["https://*.com", "https://a.*.example.com", "*.example.com", "https://*example.com"]) expect(isOriginAllowed("https://a.example.com", [entry]), entry).toBe(false);
  });

  it("matches ETags weak or strong, in lists and with *", () => {
    expect(matchesEtag('W/"abc"', '"abc"')).toBe(true);
    expect(matchesEtag('"x", W/"abc"', 'W/"abc"')).toBe(true);
    expect(matchesEtag("*", '"abc"')).toBe(true);
    expect(matchesEtag('"abd"', '"abc"')).toBe(false);
    expect(matchesEtag(undefined, '"abc"')).toBe(false);
  });

  it("names audit actions of checks and imports, and asks topic analysis for knowledge work", () => {
    expect(auditAction("POST", "/v1/admin/model-connections/test")?.action).toBe("model-connections.test");
    expect(auditAction("POST", "/v1/admin/model-connections/models")?.action).toBe("model-connections.list-models");
    expect(auditAction("POST", "/v1/admin/sources/test-api")?.action).toBe("sources.test");
    expect(auditAction("POST", "/v1/admin/sources/:id/answers/import")).toEqual({ action: "answers.import", targetType: "answers", targetParam: "id" });
    expect(routePermission("POST", "/v1/admin/insights/topics")).toBe("knowledge:write");
    expect(routePermission("GET", "/v1/admin/insights/topics")).toBe("analytics:read");
  });

  it("serves a folder given with a trailing slash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ea-static-"));
    writeFileSync(join(dir, "loader.js"), "void 0;");
    // A trailing backslash is a separator only on Windows; elsewhere it is part of the name.
    for (const root of [dir, `${dir}/`, ...(process.platform === "win32" ? [`${dir}${"\\"}`] : [])]) {
      const serve = serveDir({ root, cacheControl: () => "no-cache" });
      const app = new Hono().get("/w/*", async (c) => (await serve(c, c.req.path.slice(3))) ?? c.notFound());
      expect((await app.request("/w/loader.js")).status, root).toBe(200);
      expect((await app.request("/w/..%2F..%2Fetc%2Fpasswd")).status).toBe(404);
    }
  });
});

describe("model order per tenant", () => {
  const model = (id: string, baseUrl?: string) => new OpenAICompatibleChat({ id, baseUrl: baseUrl ?? `https://${id}.example.com/v1`, model: id, requiresKey: false });
  const registry = () => {
    const r = new ModelRegistry({
      deployments: [
        { id: "cloud", provider: "openai-compatible", baseUrl: "https://api.example.com/v1", model: "big", requiresKey: false },
        { id: "office", provider: "openai-compatible", baseUrl: "http://gpu.local:8000/v1", model: "small", requiresKey: false },
        { id: "extractive", provider: "builtin-extractive" },
      ],
      aliases: { standard: ["cloud", "office", "extractive"], private: ["office"] },
    });
    r.setTenantDeployments("ten_a", [{ model: model("mdl_1"), aliases: ["standard"] }]);
    return r;
  };
  const chain = (r: ModelRegistry, alias = "standard") => r.describe().find((x) => x.alias === alias)!.deployments.map((d) => d.id);

  it("keeps today's order without a saved one", () => {
    const r = registry();
    expect(chain(r.forTenant("ten_a"))).toEqual(["mdl_1", "cloud", "office", "extractive"]);
    expect(r.forTenant("ten_a").describe().find((x) => x.alias === "standard")).not.toHaveProperty("ordered");
  });

  it("puts the saved ids first, the rest after in their usual order, and the quotes-only mode last", () => {
    const r = registry();
    r.setTenantOrders("ten_a", { standard: { order: ["office", "extractive", "gone", "office"], unused: [] } });
    const a = r.forTenant("ten_a");
    expect(chain(a)).toEqual(["office", "mdl_1", "cloud", "extractive"]);
    expect(a.firstAvailable("standard")!.id).toBe("office");
    expect(a.describe().find((x) => x.alias === "standard")).toMatchObject({ ordered: true, unused: [] });
    // Other tenants and aliases keep theirs.
    expect(chain(r.forTenant("ten_b"))).toEqual(["cloud", "office", "extractive"]);
    expect(chain(a, "private")).toEqual(["office"]);
  });

  it("leaves out server deployments only, never the quotes-only mode or a connection", () => {
    const r = registry();
    r.setTenantOrders("ten_a", { standard: { order: [], unused: ["cloud", "extractive", "mdl_1", "nope"] } });
    const info = r.forTenant("ten_a").describe().find((x) => x.alias === "standard")!;
    expect(info.deployments.map((d) => d.id)).toEqual(["mdl_1", "office", "extractive"]);
    expect(info.unused!.map((d) => d.id)).toEqual(["cloud"]);
    expect(r.forTenant("ten_a").orderProblem("standard", { order: [], unused: ["cloud", "office"] })).toBeNull();
    // Taking the only model away is refused; unknown aliases too.
    expect(r.forTenant("ten_a").orderProblem("private", { order: [], unused: ["office"] })).toBe("no_model_left");
    expect(r.forTenant("ten_a").orderProblem("nobody", { order: [], unused: [] })).toBe("unknown_alias");
    // Saved anyway (an older check, a later change): the usual chain stays.
    r.setTenantOrders("ten_a", { private: { order: [], unused: ["office"] } });
    expect(chain(r.forTenant("ten_a"), "private")).toEqual(["office"]);
    r.setTenantOrders("ten_a", {});
    expect(chain(r.forTenant("ten_a"))).toEqual(["mdl_1", "cloud", "office", "extractive"]);
  });

  it("tells where each model sends the data", () => {
    const info = registry().forTenant("ten_a").describe().find((x) => x.alias === "standard")!;
    expect(Object.fromEntries(info.deployments.map((d) => [d.id, d.location]))).toEqual({ mdl_1: "external", cloud: "external", office: "network", extractive: "network" });
    for (const u of ["http://localhost:11434", "http://127.0.0.1/v1", "http://[::1]:8000", "http://10.0.0.5", "http://169.254.1.1", "http://host.docker.internal:11434", "http://ollama:11434", "http://gpu.local"]) {
      expect(dataLocation({ provider: "openai-compatible", baseUrl: u }), u).toBe("network");
    }
    for (const u of ["https://api.openai.com/v1", "http://8.8.8.8", "https://llm.example.com", "https://localhost.example.com", "http://box.lan"]) expect(dataLocation({ provider: "openai-compatible", baseUrl: u }), u).toBe("external");
    expect(dataLocation({ provider: "anthropic" })).toBe("external");
    // Claude runs only at Anthropic: a local address in front of it is a relay.
    expect(dataLocation({ provider: "anthropic", baseUrl: "http://claude-proxy:8080" })).toBe("external");
    expect(dataLocation({ provider: "builtin" })).toBe("network");
    expect(isLocalModelUrl("not a url")).toBe(false);
  });

  it("serves the private alias with in-house models only", () => {
    const base = { SECRET_KEY: "test-secret-key-0123456789abcdefghijkl" };
    // What answers private (outside models are listed, and left out by the registry with a problem).
    const priv = (env: Record<string, string>) => new ModelRegistry(defaultModelsFile(loadConfig({ ...base, ...env }))).describe().find((x) => x.alias === "private")!.deployments.map((d) => d.id);
    expect(priv({})).toEqual(["extractive"]);
    expect(priv({ OLLAMA_BASE_URL: "http://ollama:11434" })).toEqual(["ollama", "extractive"]);
    expect(priv({ OPENAI_API_KEY: "k" })).toEqual(["extractive"]);
    expect(priv({ OPENAI_API_KEY: "k", OPENAI_BASE_URL: "http://vllm:8000/v1" })).toEqual(["openai", "extractive"]);
    expect(priv({ OPENAI_API_KEY: "k", OPENAI_BASE_URL: "http://vllm:8000/v1", OPENAI_PRIVATE: "false" })).toEqual(["extractive"]);
    expect(priv({ OPENAI_API_KEY: "k", OPENAI_PRIVATE: "true", OLLAMA_BASE_URL: "http://ollama:11434" })).toEqual(["ollama", "openai", "extractive"]);
  });
});

describe("masked details in tool calls", () => {
  it("knows every placeholder redactPii leaves", () => {
    const masked = redactPii("a@b.io RSSMRA85T10A562S IT60X0542811101000000123456 4111 1111 1111 1111 +39 333 123 4567");
    for (const p of Object.values(PII_PLACEHOLDERS)) if (p !== PII_PLACEHOLDERS.vat) expect(masked, p).toContain(p);
    expect(piiPlaceholderIn("order [Email] please")).toBe("[email]");
    expect(piiPlaceholderIn("order A-42")).toBeNull();
  });

  it("refuses actions, MCP and page tools with one when masking ran, and leaves built-in tools alone", () => {
    for (const kind of ["action", "mcp", "client"] as const) {
      const r = maskedArgumentRefusal({ kind }, { to: { email: "[email]" } }, true);
      expect(r, kind).toMatchObject({ isError: true });
      expect(r!.content).toMatch(/hidden for privacy.*official form/s);
    }
    expect(maskedArgumentRefusal({ kind: "builtin" }, { query: "[email]" }, true)).toBeNull();
    expect(maskedArgumentRefusal({ kind: "action" }, { orderId: "A-42" }, true)).toBeNull();
    expect(maskedArgumentRefusal({ kind: "action" }, { to: { email: "[email]" } }, false)).toBeNull();
  });
});

