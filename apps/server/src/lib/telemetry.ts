/**
 * OpenTelemetry tracing.
 *
 * The code only uses `@opentelemetry/api`, which is a no-op until an SDK is
 * registered. The SDK is loaded when an OTLP endpoint is configured with the
 * standard variables (OTEL_EXPORTER_OTLP_ENDPOINT or
 * OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, plus OTEL_EXPORTER_OTLP_HEADERS,
 * OTEL_SERVICE_NAME, OTEL_TRACES_SAMPLER, ...), so any backend works:
 * Jaeger, Tempo, Honeycomb, Datadog, New Relic, Elastic, Langfuse, ...
 *
 * Spans follow the OpenTelemetry semantic conventions for HTTP and GenAI
 * (`gen_ai.*`). Message contents are never recorded.
 */
import { context, propagation, SpanKind, SpanStatusCode, trace, type Attributes, type Span } from "@opentelemetry/api";
import type { Sampler, SpanLimits, SpanProcessor } from "@opentelemetry/sdk-trace";

export const tracer = trace.getTracer("embed-assistant");

export interface TelemetryHandle {
  shutdown(): Promise<void>;
}

export function telemetryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OTEL_SDK_DISABLED === "true") return false;
  return Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
}

/** Register the tracing SDK when configured. Safe to call once at startup. */
export async function initTelemetry(version: string, env: NodeJS.ProcessEnv = process.env): Promise<TelemetryHandle | null> {
  if (!telemetryEnabled(env)) return null;
  const [{ BatchSpanProcessor }, { OTLPTraceExporter }] = await Promise.all([import("@opentelemetry/sdk-trace"), import("@opentelemetry/exporter-trace-otlp-http")]);
  // The exporter reads the standard OTEL_EXPORTER_OTLP_* variables itself; the batch settings come from OTEL_BSP_*.
  const batch = defined({
    maxQueueSize: envInt(env, "OTEL_BSP_MAX_QUEUE_SIZE", 1),
    maxExportBatchSize: envInt(env, "OTEL_BSP_MAX_EXPORT_BATCH_SIZE", 1),
    scheduledDelayMillis: envInt(env, "OTEL_BSP_SCHEDULE_DELAY", 0),
    exportTimeoutMillis: envInt(env, "OTEL_BSP_EXPORT_TIMEOUT", 1),
  });
  return registerTracing({
    spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter(), ...batch })],
    attributes: { "service.name": env.OTEL_SERVICE_NAME || "embed-assistant", "service.version": version },
    env,
  });
}

/**
 * Register a global tracer provider: AsyncLocalStorage context, W3C trace-context and
 * baggage propagation, and the sampler named by OTEL_TRACES_SAMPLER.
 */
export async function registerTracing(o: { spanProcessors: SpanProcessor[]; attributes?: Attributes; env?: NodeJS.ProcessEnv }): Promise<TelemetryHandle> {
  const [{ TracerProvider }, { AsyncLocalStorageContextManager }, { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator }, { defaultResource, resourceFromAttributes }] =
    await Promise.all([import("@opentelemetry/sdk-trace"), import("@opentelemetry/context-async-hooks"), import("@opentelemetry/core"), import("@opentelemetry/resources")]);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }));
  const env = o.env ?? process.env;
  const provider = new TracerProvider({
    resource: defaultResource().merge(resourceFromAttributes(o.attributes ?? {})),
    sampler: await samplerFromEnv(env),
    spanLimits: spanLimitsFromEnv(env),
    spanProcessors: o.spanProcessors,
  });
  trace.setGlobalTracerProvider(provider);
  return { shutdown: () => provider.shutdown() };
}

/** A whole number from the environment, at least `min`; anything else counts as unset. */
function envInt(env: NodeJS.ProcessEnv, name: string, min: number): number | undefined {
  const raw = env[name]?.trim();
  const n = Number(raw);
  return raw && Number.isInteger(n) && n >= min ? n : undefined;
}

const defined = <T extends object>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** Span limits from the OTEL_SPAN_* / OTEL_ATTRIBUTE_* variables (OpenTelemetry spec), the span-specific ones first. */
export function spanLimitsFromEnv(env: NodeJS.ProcessEnv): SpanLimits {
  const pick = (...names: string[]) => names.map((n) => envInt(env, n, 0)).find((v) => v !== undefined);
  return defined({
    attributeValueLengthLimit: pick("OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT", "OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT"),
    attributeCountLimit: pick("OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT", "OTEL_ATTRIBUTE_COUNT_LIMIT"),
    eventCountLimit: pick("OTEL_SPAN_EVENT_COUNT_LIMIT"),
    linkCountLimit: pick("OTEL_SPAN_LINK_COUNT_LIMIT"),
    attributePerEventCountLimit: pick("OTEL_EVENT_ATTRIBUTE_COUNT_LIMIT"),
    attributePerLinkCountLimit: pick("OTEL_LINK_ATTRIBUTE_COUNT_LIMIT"),
  });
}

/** The sampler named by OTEL_TRACES_SAMPLER / OTEL_TRACES_SAMPLER_ARG (OpenTelemetry spec); parent-based always-on by default. */
export async function samplerFromEnv(env: NodeJS.ProcessEnv): Promise<Sampler> {
  const { AlwaysOffSampler, AlwaysOnSampler, ParentBasedSampler, TraceIdRatioBasedSampler } = await import("@opentelemetry/sdk-trace");
  const arg = Number(env.OTEL_TRACES_SAMPLER_ARG);
  const ratio = () => new TraceIdRatioBasedSampler(env.OTEL_TRACES_SAMPLER_ARG && Number.isFinite(arg) && arg >= 0 && arg <= 1 ? arg : 1);
  switch ((env.OTEL_TRACES_SAMPLER ?? "").trim().toLowerCase()) {
    case "always_on":
      return new AlwaysOnSampler();
    case "always_off":
      return new AlwaysOffSampler();
    case "traceidratio":
      return ratio();
    case "parentbased_always_off":
      return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case "parentbased_traceidratio":
      return new ParentBasedSampler({ root: ratio() });
    default:
      return new ParentBasedSampler({ root: new AlwaysOnSampler() });
  }
}

/** Run `fn` inside a new active span; records errors and ends the span. */
export async function withSpan<T>(
  name: string,
  opts: { kind?: SpanKind; attributes?: Attributes },
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan(name, { kind: opts.kind ?? SpanKind.INTERNAL, ...(opts.attributes ? { attributes: opts.attributes } : {}) }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      recordError(span, err);
      throw err;
    } finally {
      span.end();
    }
  });
}

export function recordError(span: Span, err: unknown): void {
  const e = err as Error;
  span.recordException(e);
  span.setAttribute("error.type", e?.name || "Error");
  span.setStatus({ code: SpanStatusCode.ERROR, message: e?.message?.slice(0, 200) });
}

/** Add W3C `traceparent`/`tracestate` for the active span to outgoing headers. */
export function injectTraceHeaders(headers: Record<string, string>): Record<string, string> {
  propagation.inject(context.active(), headers);
  return headers;
}

/** Continue the caller's trace (incoming `traceparent`) for the duration of `fn`. */
export function withIncomingContext<T>(headers: Record<string, string | undefined>, fn: () => T): T {
  const carrier = Object.fromEntries(Object.entries(headers).filter((e): e is [string, string] => typeof e[1] === "string"));
  return context.with(propagation.extract(context.active(), carrier), fn);
}

/** Ids of the active span, for log correlation. */
export function activeTraceIds(): { trace_id: string; span_id: string } | Record<string, never> {
  const sc = trace.getActiveSpan()?.spanContext();
  return sc && sc.traceId !== "00000000000000000000000000000000" ? { trace_id: sc.traceId, span_id: sc.spanId } : {};
}

export { SpanKind, SpanStatusCode, type Span };
