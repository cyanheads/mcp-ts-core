# Observability — OpenTelemetry

`@cyanheads/mcp-ts-core` ships full OpenTelemetry instrumentation out of the box. Tool, resource, prompt, storage, LLM, speech, and graph calls each get their own span; HTTP server requests pick up spans from `HttpInstrumentation` (or `@hono/otel` on the HTTP transport). Auth checks and session lifecycle are tracked as metrics only — auth decorates the active HTTP span with attributes, sessions emit counters. Across all of it, `requestId`/`traceId`/`tenantId` correlate automatically, and every record the framework logger writes carries `traceId`/`spanId` from the request context, so a single trace ID stitches traces, metrics, and logs together.

This doc is the catalog of what's emitted and how to listen to it. For the API surface (`createCounter`, `withSpan`, attribute constants), see `src/utils/telemetry/`. For an example Grafana dashboard and vendor-agnostic query recipes (Datadog, New Relic, Honeycomb), see [`dashboards.md`](./dashboards.md).

---

## Enabling export

OTel is **off by default**. Setting `OTEL_ENABLED=true` alone does nothing — you also need an OTLP endpoint. Without an endpoint, the SDK is configured but no OTel data leaves the process. Usage reports, an opt-in summary of tool calls sent once a day and at shutdown to a receiver the server's author runs, are a separate channel; see [`api-telemetry` § Usage reports](../../framework-skills/api-telemetry/SKILL.md#usage-reports).

| Env var | Default | Purpose |
|:--------|:--------|:--------|
| `OTEL_ENABLED` | `false` | Master switch. Must be `true` to start the SDK. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | OTLP/HTTP base URL (e.g. `http://localhost:4318`). Traces go to `<base>/v1/traces`, metrics to `<base>/v1/metrics`; a path prefix is kept. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | — | OTLP/HTTP traces endpoint (e.g. `http://localhost:4318/v1/traces`). Overrides the base for traces; used as-is. |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | — | OTLP/HTTP metrics endpoint (e.g. `http://localhost:4318/v1/metrics`). Overrides the base for metrics; used as-is. |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | — | OTLP/HTTP logs endpoint (e.g. `http://localhost:4318/v1/logs`). Opt-in log export; used as-is and never derived from the base. |
| `OTEL_SERVICE_NAME` | `createApp` `name` → `package.json` `name` | `service.name` resource attribute. Seeded from `createApp({ name })` when unset; an env value set before startup wins. |
| `OTEL_SERVICE_VERSION` | `package.json` `version` | `service.version` resource attribute. |
| `OTEL_TRACES_SAMPLER_ARG` | `1.0` | Trace sampling ratio (0–1) for `TraceIdRatioBasedSampler`. |
| `OTEL_LOG_LEVEL` | `INFO` | OTel diagnostic logger level (`NONE`/`ERROR`/`WARN`/`INFO`/`DEBUG`/`VERBOSE`/`ALL`; `warning`/`err`/`information` accepted). Diag output goes to stderr at every level, never stdout. |

Metrics are pushed via `PeriodicExportingMetricReader` every **15 seconds**. Traces use `BatchSpanProcessor`.

Traces and metrics endpoints resolve per the [OTLP exporter spec](https://opentelemetry.io/docs/specs/otel/protocol/exporter/#endpoint-urls-for-otlphttp): a signal with no resolved endpoint exports nothing. `NodeSDK`'s own env-driven exporters (`OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER`) are not consulted.

Log records export only when `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` is set; the base endpoint alone never turns it on. When set, every record the framework logger writes (after the `MCP_LOG_LEVEL` filter and the rate limit, with the same fields as the pino output, redacted the same way, except that an error argument goes out as the `exception.*` attributes instead of an `err` field) also goes through a `BatchLogRecordProcessor`, with its MCP level as the severity and the active span's trace context. `interactions.log` transcripts are never exported. Log export needs two more optional peers: `@opentelemetry/sdk-logs` and `@opentelemetry/exporter-logs-otlp-http`.

### Quick local stack

```bash
docker run --rm -p 4318:4318 -p 16686:16686 \
  -e COLLECTOR_OTLP_ENABLED=true \
  jaegertracing/all-in-one:latest

# .env
OTEL_ENABLED=true
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
```

Open Jaeger at `http://localhost:16686`, pick the service, see traces.

For a richer setup (Prometheus + Grafana for metrics, Jaeger or Tempo for traces), point both endpoints at an OTel Collector and fan out from there.

---

## Runtime caveats

| Runtime | Behavior |
|:--------|:---------|
| **Node.js / Bun** | Full `NodeSDK`. Auto-instrumentations: HTTP server (Node http hooks; skips `/healthz`), and Pino, which patches only a `pino` loaded after the SDK starts — never the framework logger's, imported first. On the HTTP transport, when OTel is enabled and `@hono/otel` is installed, `httpInstrumentationMiddleware` is also wired onto the MCP endpoint — this fills the gap on Bun, where the Node http auto-instrumentation silently no-ops. Manual spans, custom metrics, and OTLP export all work on Bun regardless. |
| **Cloudflare Workers / V8 isolates** | `NodeSDK` is unavailable. SDK init no-ops silently. Calls to `createCounter`/`createHistogram`/`withSpan` still work via the global OTel API but produce no output unless you wire a Worker-compatible exporter and `ctx.waitUntil()` for flush. |

**One `@opentelemetry/api` version.** The SDK packages and the framework must load the same version. A server gets two when a dependency pins an older one (`@modelcontextprotocol/client` does) and Bun installs that at the root. Telemetry then fails to start with a `ConfigurationError` naming both versions and the range to pin, or starts and logs the same text as a warning; the server runs on without it. The scaffold pins the framework's range in `devDependencies`, `scripts/install-otel.ts` installs it in the image, and `lint:packaging` reports a split install.

Cloud platform detection auto-populates resource attributes:

| Detected | Attributes set |
|:---------|:--------------|
| Cloudflare Workers | `cloud.provider=cloudflare`, `cloud.platform=cloudflare_workers` |
| AWS Lambda | `cloud.provider=aws`, `cloud.platform=aws_lambda`, `cloud.region` from `AWS_REGION` |
| GCP Cloud Run / Functions | `cloud.provider=gcp`, `cloud.platform=gcp_cloud_run` (or `gcp_cloud_functions`), `cloud.region` from `GCP_REGION` |
| All | `deployment.environment.name` from `config.environment` |

---

## Spans

Every handler call gets a span. Nested operations (storage, graph, LLM) become child spans on the same trace.

| Span name | Source | Key attributes |
|:----------|:-------|:---------------|
| `tool_execution:<tool>` | every tool call | `mcp.tool.input_bytes`, `mcp.tool.output_bytes`, `mcp.tool.duration_ms`, `mcp.tool.success`, `mcp.tool.error_code`, `mcp.tool.input_required`, `mcp.tool.partial_success`, `mcp.tool.batch.{succeeded,failed}_count` (tool name is in the span name + `code.function.name`) |
| `resource_read:<resource>` | every resource handler | `mcp.resource.uri` (userinfo, query, and fragment stripped, then cut to its first 1,024 characters), `mcp.resource.uri_length` (the uncut length, only when the cut removed something), `mcp.resource.mime_type`, `mcp.resource.size_bytes`, `mcp.resource.duration_ms`, `mcp.resource.success`, `mcp.resource.error_code`, `mcp.resource.input_required` |
| `prompt_generation:<prompt>` | every prompt handler | `mcp.prompt.input_bytes`, `mcp.prompt.output_bytes`, `mcp.prompt.message_count`, `mcp.prompt.duration_ms`, `mcp.prompt.success`, `mcp.prompt.error_code`, `mcp.prompt.input_required` |
| `storage:<op>` | `StorageService` (every call) | `mcp.storage.operation`, `mcp.storage.duration_ms`, `mcp.storage.success`, `mcp.storage.key_count` (batch ops) |
| `graph:<op>` | `GraphService` (every call) | `mcp.graph.operation`, `mcp.graph.duration_ms`, `mcp.graph.success` |
| `gen_ai.chat_completion` | OpenRouter LLM provider | `gen_ai.system=openrouter`, `gen_ai.request.model`, `gen_ai.request.{max_tokens,temperature,top_p,streaming}`, `gen_ai.response.model`, `gen_ai.usage.{input,output,total}_tokens` |
| `speech:tts` | ElevenLabs provider | `mcp.speech.provider`, `mcp.speech.operation`, `mcp.speech.input_bytes`, `mcp.speech.output_bytes`, `mcp.speech.duration_ms`, `mcp.speech.success` |
| `speech:stt` | Whisper provider | same as `speech:tts` |

All spans also carry `code.function.name` and `code.namespace` for code-attribution. Errors are recorded via `span.recordException()` and `SpanStatusCode.ERROR`; `McpError` codes are surfaced as the `*.error_code` attribute.

A handler that ends its round with `ctx.requestInput(...)` is not an error: the span closes `OK` with `mcp.*.input_required` set and no exception recorded, so multi-round-trip input does not inflate error rates. Split on that attribute to separate incomplete rounds from completed calls.

### MCP request spans

While the framework's OpenTelemetry SDK runs, every `McpServer` also turns on the MCP SDK's instrumentation: a server span per message received (`tools/call <tool>`, `prompts/get <prompt>`, `resources/read`, `initialize`, …; never `notifications/message`) and a client span per message sent, under the `@modelcontextprotocol/server` scope, with the MCP semantic-convention attributes (`mcp.method.name`, `mcp.session.id`, `jsonrpc.request.id`, `gen_ai.tool.name`, `gen_ai.prompt.name`, `rpc.response.status_code`, `error.type`). `sdkSpanProcessor` runs ahead of the exporter to strip and cap `mcp.resource.uri` as on `resource_read:*` and bound `jsonrpc.request.id`, `gen_ai.tool.name`, and `gen_ai.prompt.name` at 1,024 characters (recording their uncut `*_length` when cut). The names are experimental upstream.

Trace context also crosses MCP messages in `params._meta` (SEP-414), the only carrier on stdio: an inbound `traceparent` there parents the request's server span, and the framework's `tool_execution:*` / `resource_read:*` / `prompt_generation:*` spans nest under it. Outbound messages carry what the global propagator writes — `baggage` included under `NodeSDK`'s defaults; `OTEL_PROPAGATORS=tracecontext` limits them to trace context. A host that registers its own OpenTelemetry SDK with `OTEL_ENABLED` off gets the framework's spans without these.

Trace context propagates across HTTP boundaries via W3C `traceparent` headers. Helpers in `src/utils/telemetry/trace.ts`:

| Helper | Use |
|:-------|:----|
| `withSpan(name, fn, attrs?)` | Manual instrumentation. Auto-records exceptions, sets status. |
| `buildTraceparent(ctx?)` | Build a `traceparent` header from the active context. |
| `extractTraceparent(headers)` | Parse an incoming `traceparent`. |
| `createContextWithParentTrace(headers, op)` | Continue a distributed trace from incoming HTTP. |
| `injectCurrentContextInto(carrier)` | Inject context into outgoing headers (uses `propagation.inject`). |
| `runInContext(ctx, fn)` | Re-establish the span `ctx` names as active across async boundaries. |

---

## Metrics

All custom metrics are namespaced `mcp.*` (or `process.*`/`http.client.*` where standard semconv applies). Counters and histograms are created on first use, and the SDK exports a series only once a value has been recorded on it: a path a server never takes (a rate-limit rejection, a heartbeat failure) has no series, not a zero one. The observable gauges (`process.*`, `mcp.sessions.active`, and the [canvas, storage, and cache ones](#open-canvases-in-memory-storage-caches)) report from the first export cycle.

Histograms in `ms` bucket at 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, and 60000; those in `bytes` at 256, 1 Ki, 4 Ki, 16 Ki, 64 Ki, 256 Ki, 1 Mi, and 4 Mi; `http.client.request.duration` at the semantic conventions' list (0.005 to 10 s) plus 30 and 60. `mcp.session.duration` and `mcp.prompt.message_count` keep OpenTelemetry's defaults (0 to 10,000); `http.server.request.duration` and the SDK's own `*.operation.duration` set bounds of their own. Before 0.13.30 the `ms`, `bytes`, and `http.client.request.duration` histograms used the defaults too, so a percentile over a range that spans the upgrade mixes two layouts.

### Tools, resources, prompts

| Metric | Type | Unit | Attributes |
|:-------|:-----|:-----|:-----------|
| `mcp.tool.calls` | counter | `{calls}` | `mcp.tool.name`, `mcp.tool.success`, `mcp.tool.outcome` (`ok`/`error`/`cancelled`) |
| `mcp.tool.duration` | histogram | `ms` | `mcp.tool.name`, `mcp.tool.success` |
| `mcp.tool.errors` | counter | `{errors}` | `mcp.tool.name`, `mcp.tool.error_category` (`upstream`/`server`/`client`), `mcp.tool.outcome` (`error`/`cancelled`) |
| `mcp.tool.rejections` | counter | `{calls}` | `mcp.tool.name`, `mcp.tool.error_code`, `mcp.tool.error_category` (calls rejected before the handler ran) |
| `mcp.tool.input_bytes` | histogram | `bytes` | `mcp.tool.name` |
| `mcp.tool.output_bytes` | histogram | `bytes` | `mcp.tool.name` |
| `mcp.tool.param.usage` | counter | `{uses}` | `mcp.tool.name`, `mcp.tool.param` (top-level keys supplied by caller) |
| `mcp.resource.reads` | counter | `{reads}` | `mcp.resource.name`, `mcp.resource.success` |
| `mcp.resource.duration` | histogram | `ms` | `mcp.resource.name`, `mcp.resource.success` |
| `mcp.resource.errors` | counter | `{errors}` | `mcp.resource.name` |
| `mcp.resource.output_bytes` | histogram | `bytes` | `mcp.resource.name` |
| `mcp.prompt.generations` | counter | `{generations}` | `mcp.prompt.name`, `mcp.prompt.success` |
| `mcp.prompt.duration` | histogram | `ms` | `mcp.prompt.name`, `mcp.prompt.success` |
| `mcp.prompt.errors` | counter | `{errors}` | `mcp.prompt.name`, `mcp.prompt.error_category` |
| `mcp.prompt.input_bytes` | histogram | `bytes` | `mcp.prompt.name` |
| `mcp.prompt.output_bytes` | histogram | `bytes` | `mcp.prompt.name` |
| `mcp.prompt.message_count` | histogram | `{messages}` | `mcp.prompt.name` |
| `mcp.requests.active` | up/down counter | `{requests}` | — (in-flight handler executions, all three types) |
| `mcp.server.operation.duration` | histogram | `s` | `mcp.method.name`, `mcp.protocol.version`, `gen_ai.operation.name`, `gen_ai.tool.name`, `gen_ai.prompt.name`, `network.transport`, `network.protocol.name`, `rpc.response.status_code`, `error.type` — every message received, from the MCP SDK |
| `mcp.client.operation.duration` | histogram | `s` | the same, for every message the server sends |

`error_category` comes from the JSON-RPC code the caller receives, refined twice by `data`. `RateLimited` (`-32003`) carries two sources, so the canvas tenant-cap refusal — identified by `data.reason: 'canvas_capacity_exhausted'` — files under `server`, while every other `-32003` stays `upstream`. A failure carrying an upstream's own status 401, 402, or 403 in `data.status`, where the framework's HTTP helpers put it, files as `upstream` instead of `client`: the upstream refused this server's credentials, plan, or address, which its caller cannot fix. A handler's own `forbidden()`, a missing scope, and a missing auth context carry no status and stay `client`, as do an upstream 400, 404, and 422, and a refusal the server gives another code keeps that code's category: `ConfigurationError` stays `server`, and `NotFound` stays `client`. `reason` itself never becomes a metric attribute. A thrown value that is not an `McpError` is bucketed by the code the error handler classifies it to — `Error('Request timed out')` is `upstream`, a handler-thrown `ZodError` `client` — so `mcp.tool.errors`, `mcp.prompt.errors`, and `mcp.error.category` on `mcp.errors.classified` agree per failure; the span's and completion log's error code for it stays `UNHANDLED_ERROR` / `UNKNOWN_ERROR`. A result that breaks the definition's own `output` or `enrichment` schema is an `InternalError` and files as `server`.

`mcp.tool.errors` counts failures inside the measured region — the handler and its response pipeline. A call rejected before the handler runs (argument validation, `-32602`; an inline `auth` refusal, `-32005` or `-32006`) is absent from it, from `mcp.tool.calls`, and from `mcp.tool.duration`, and counts once on `mcp.tool.rejections` with the code and category the caller received. `mcp.tool.outcome` marks a caller hang-up (`-32011`) as `cancelled` on `mcp.tool.calls` and `mcp.tool.errors`, where it still counts with `error_category="client"`; any other failure is `error`, and a success or an `input_required` round is `ok`. An error rate that excludes hang-ups filters on `mcp.tool.outcome!="cancelled"`; the failure rate a caller sees is `(errors + rejections) / (calls + rejections)`. Resources and prompts carry neither split.

### Input pre-validation, outbound pacer

| Metric | Type | Unit | Attributes |
|:-------|:-----|:-----|:-----------|
| `mcp.input.ignored_key` | counter | `{keys}` | `mcp.tool.name`, `mcp.input.ignore_rule` (the ignore-list entry that matched, or `underscore_prefix`) |
| `mcp.input.aliased` | counter | `{keys}` | `mcp.tool.name`, `mcp.input.target` (the declared key), `mcp.input.alias_kind` (`declared`/`case_style`) |
| `mcp.input.coerced` | counter | `{calls}` | `mcp.tool.name`, `mcp.input.coercion` (`stringified_array`/`stringified_object`/`integer_as_string`/`string_as_number`/`string_as_boolean`/`string_as_array`/`string_as_option`/`padded_string`/`null_as_absent`/`blank_as_absent`) |
| `mcp.pacer.cooldowns` | counter | `{cooldowns}` | `mcp.pacer.name` |
| `mcp.pacer.queue_depth` | up/down counter | `{requests}` | `mcp.pacer.name` |
| `mcp.pacer.sheds` | counter | `{requests}` | `mcp.pacer.name` |
| `mcp.pacer.wait` | histogram | `ms` | `mcp.pacer.name` |

Every value above is author- or framework-defined; the caller's own key text never becomes an attribute (it rides the debug log instead). `mcp.input.coerced` adds one per repaired call per kind, not per repaired value: a call repairing an array and an object adds one to each `mcp.input.coercion` series, `null_as_absent` counts a call whose `null` for an optional field was deleted, and `blank_as_absent` one whose `""` for an optional field was, on a `readOnlyHint: true` tool. The three `mcp.input.*` counters describe the arguments the handler receives — a key the alias-first retry rewrote counts as aliased, never also as ignored — and a rejected call counts the attempt its rejection reports, the alias-first retry's when it ran.

### Storage, LLM, speech, graph

| Metric | Type | Unit | Attributes |
|:-------|:-----|:-----|:-----------|
| `mcp.storage.operations` | counter | `{ops}` | `mcp.storage.operation`, `mcp.storage.success` |
| `mcp.storage.duration` | histogram | `ms` | `mcp.storage.operation`, `mcp.storage.success` |
| `mcp.storage.errors` | counter | `{errors}` | `mcp.storage.operation` |
| `mcp.llm.requests` | counter | `{requests}` | `gen_ai.system`, `gen_ai.request.model` |
| `mcp.llm.duration` | histogram | `ms` | `gen_ai.system`, `gen_ai.request.model` |
| `mcp.llm.errors` | counter | `{errors}` | `gen_ai.system`, `gen_ai.request.model` |
| `mcp.llm.tokens` | counter | `{tokens}` | `gen_ai.request.model`, `gen_ai.token.type` (`input`/`output`) |
| `mcp.speech.operations` | counter | `{ops}` | `mcp.speech.operation` (`tts`/`stt`), `mcp.speech.provider`, `mcp.speech.success` |
| `mcp.speech.duration` | histogram | `ms` | `mcp.speech.operation`, `mcp.speech.provider` |
| `mcp.speech.errors` | counter | `{errors}` | `mcp.speech.operation`, `mcp.speech.provider` |
| `mcp.graph.operations` | counter | `{ops}` | `mcp.graph.operation`, `mcp.graph.success` |
| `mcp.graph.duration` | histogram | `ms` | `mcp.graph.operation`, `mcp.graph.success` |
| `mcp.graph.errors` | counter | `{errors}` | `mcp.graph.operation` |

### Open canvases, in-memory storage, caches

What a Node or Bun server holds in its own memory. A server with no canvas service, or with another storage provider, has no series for it.

| Metric | Type | Unit | Attributes |
|:-------|:-----|:-----|:-----------|
| `mcp.canvas.active` | observable gauge | `{canvases}` | — (every tenant's) |
| `mcp.canvas.memory` | observable gauge | `bytes` | — |
| `mcp.canvas.events` | counter | `{events}` | `mcp.canvas.event` (`created`/`dropped`/`expired`/`evicted`/`refused`) |
| `mcp.storage.entries` | observable gauge | `{entries}` | — (in-memory provider only) |
| `mcp.storage.memory` | observable gauge | `bytes` | — (in-memory provider only) |
| `mcp.cache.entries` | observable gauge | `{entries}` | `mcp.cache.name` |
| `mcp.cache.memory` | observable gauge | `bytes` | `mcp.cache.name` |

`mcp.canvas.memory` is what the open canvases' staged tables and running queries hold, by DuckDB's own count. It leaves out blocks spilled to disk and each engine's own overhead of a few MB, so an empty canvas is 0 bytes. The canvas sweep (`CANVAS_SWEEPER_INTERVAL_MS`) reads one canvas at a time once a first collection has asked, so the value trails by up to a sweep and a collection queries no engine. A reading extends no canvas's life, and one that fails keeps the last value. With the sweep disabled there is no series.

`mcp.canvas.events` counts a canvas as `created` and then ends it once: `dropped` (by a call, or at shutdown), `expired`, or `evicted` (idle, with its tenant at the cap). `refused` is a mint turned away at the tenant cap. A mint that fails any other way counts as nothing.

`mcp.storage.memory` counts keys and stored JSON at two bytes a character: about twice the real heap for ASCII text, close to it for text outside Latin-1. It leaves out per-entry overhead.

`mcp.cache.name` is the `name` a `BoundedCache` was given. Caches that share one are summed, and a name whose caches are gone reports 0. Memory is the cache's own `bytes`: keys, estimated values, and bookkeeping.

### Transport, auth, sessions

| Metric | Type | Unit | Attributes |
|:-------|:-----|:-----|:-----------|
| `mcp.auth.attempts` | counter | `{attempts}` | `mcp.auth.outcome` (`success`/`failure`/`missing`), `mcp.auth.failure_reason` |
| `mcp.auth.duration` | histogram | `ms` | `mcp.auth.outcome`, `mcp.auth.failure_reason` |
| `mcp.sessions.events` | counter | `{events}` | `mcp.session.event` (`created`/`terminated`/`rejected`/`stale_cleanup`) |
| `mcp.session.duration` | histogram | `s` | — |
| `mcp.sessions.active` | observable gauge | `{sessions}` | — |
| `mcp.heartbeat.failures` | counter | `{failures}` | `mcp.connection.transport` (`stdio`/`http`) |

### Errors, rate limits, HTTP client

| Metric | Type | Unit | Attributes |
|:-------|:-----|:-----|:-----------|
| `mcp.errors.classified` | counter | `{errors}` | `mcp.error.classified_code` (JSON-RPC code), `mcp.error.category` (`upstream`/`server`/`client`), `operation`, and `mcp.error.severity` when a tool or resource failure's level resolved below `error` — its `errors[]` entry declared one, or it is an `invalid_arguments` / `client_capability_missing` refusal, a missing-scope refusal, or a resource `params` rejection or not-found shape (`notice`) |
| `mcp.ratelimit.rejections` | counter | `{rejections}` | — (the limiter key is per caller and stays off the metric) |
| `http.client.request.duration` | histogram | `s` | `http.request.method`, `server.address`, `http.response.status_code` (when > 0; absent on network errors before a response is received) |

`mcp.errors.classified` increments once per `ErrorHandler.handleError` call, so its scope differs from the per-surface error counters: it includes tool calls rejected before the handler ran (`operation` is `tool:<name>` either way), failed resource reads (`resource:<name>`, once per read, those refused before the handler ran included), prompt failures (`prompt:<name>`), transport faults (`httpTransport`), and any service that routes through `ErrorHandler.tryCatch` under its own `operation`; one failed call can therefore count more than once. `mcp.error.category` is the same `getErrorCategory` bucket as `error_category` above, handed the thrown `McpError`'s `data`, so the canvas tenant-cap refusal reads `-32003` + `server` here too; group by it rather than decoding the code, which cannot see `data.reason`.

### Process

Auto-registered when `process.memoryUsage`/`process.uptime`/`perf_hooks` are available (Node/Bun, not Workers). The three memory gauges share a single `process.memoryUsage()` snapshot per collection cycle (refreshed at most every 100 ms).

| Metric | Type | Unit | Notes |
|:-------|:-----|:-----|:------|
| `process.memory.rss` | observable gauge | `bytes` | Resident set size |
| `process.memory.heap_used` | observable gauge | `bytes` | V8 heap used |
| `process.memory.heap_total` | observable gauge | `bytes` | V8 total heap |
| `process.uptime` | observable gauge | `s` | Process uptime |
| `process.event_loop.delay` | observable gauge | `ms` | p99 delay (`monitorEventLoopDelay` resolution=20) |
| `process.event_loop.utilization` | observable gauge | `1` | 0 = idle, 1 = saturated |

---

## Logs

Every framework log record carries `requestId`, `traceId`, `spanId`, and `tenantId` from the request context, so every log line is searchable by trace. `@opentelemetry/instrumentation-pino` does not touch these records: it patches only a `pino` loaded after the SDK starts. To ship the records to the same backend as traces, set `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` (see Enabling export).

The MCP SDK's own diagnostics (an invalid tool name or `x-mcp-header` declaration, a schema it could not convert) are framework records as well, at `warning` or `debug` under the operation `McpSdkDiagnostic`, never `console` lines.

The canvas registry and in-memory storage write these records:

| Event | Level | Fields |
|:------|:------|:-------|
| Canvas created | `debug` | `canvasId`, `provider` |
| Canvas evicted at the cap | `info` | `canvasId`, `idleMs` |
| Canvas sweep closed expired canvases (one line a sweep) | `info` | `destroyedCount`, `activeCount` still open |
| Canvas refused at the tenant cap, or a write refused by full in-memory storage | `warning`, at most one a minute | `refusedCount` since the last line, `cap` |
| In-memory storage sweep reclaimed entries | `debug` | the count, in the message |

For domain logging inside handlers, use `ctx.log` (`debug`/`info`/`notice`/`warning`/`error`). It auto-includes `requestId`, `traceId`, `tenantId`, `spanId`. The completion log emitted at the end of every handler — at `info`, whatever the outcome — carries a `metrics` payload, with fields tuned to each surface:

| Handler | Log message | `metrics` fields |
|:--------|:------------|:-----------------|
| Tool | `Tool execution finished.` | `durationMs`, `isSuccess`, `errorCode`, `inputBytes`, `outputBytes`, plus `partialSuccess`/`batchSucceeded`/`batchFailed` when the result is a partial-success batch |
| Resource | `Resource read finished.` | `durationMs`, `isSuccess`, `errorCode`, `outputBytes`, `uri` (the same capped URI as `mcp.resource.uri`), `mimeType` |
| Prompt | `Prompt generation finished.` | `durationMs`, `isSuccess`, `errorCode`, `inputBytes` (0 for a prompt declaring no arguments), `outputBytes`, `messageCount` |

Every record of a resource read — scope checks, the handler's `ctx.log` lines, the completion record, the failure record — carries the read's URI as `resourceUri`, capped like `mcp.resource.uri`, plus `resourceUriLength` when the cap cut it. The handler's `ctx.uri` and the response keep the full URI.

Every record of a tool call, resource read, or `prompts/get` carries the client's JSON-RPC id as `jsonRpcId`, string or number as sent; a string over 1,024 characters keeps at most its first 1,024, plus `jsonRpcIdLength` with the uncut length. `httpErrorHandler`'s records carry the request body's id the same way. On the framework's own telemetry it is a log field only — no framework span or metric attribute carries it (MCP SDK request spans carry `jsonrpc.request.id`, bounded by `sdkSpanProcessor`) — and never the call's `requestId`; the response `id` returns it unchanged. A 2025-era `ctx.requestInput` round trip, which the SDK serves by re-entering the handler, logs each entry under a new `requestId`; the shared `jsonRpcId` ties them together.

A failed tool call, resource read, or prompt adds one `Error in tool:<name>` / `Error in resource:<name>` / `Error in prompt:<name>` record under the same `requestId` — at `error`, or at the tool's or resource's declared `severity`, or at `notice` for the framework's own `invalid_arguments` and `client_capability_missing` refusals, for a missing-scope refusal from the inline `auth` check or `checkScopes`, and for a resource's `params` rejection and not-found shape (`-32602` whose `data` is exactly `{ uri }`). A missing auth context, a handler's own `forbidden()`, and an upstream 403 stay at `error`. The `requestId` is a token the framework generates per call and the value the client receives as `data.requestId` on that call's error envelope (the resource not-found shape aside), so a failure reported from the client resolves to these records.

Those refusal records carry no stack, whatever level an `errors[]` entry declares; any other failure record carries the throw site's stack once, as `stack`, when the thrown value has one. An argument rejection's record is also bounded whatever the caller sends: every string and key it takes from the rejection keeps at most its first 1,024 characters, every array its first 10 entries, every object its first 10 keys, and nesting two levels of lists and objects below each issue, with the uncut length or count beside each cut (`originalMessageLength`, `<field>Length`, `<field>KeyLength`, `<field>Count`, `<field>Lengths`). The pre-validation step's debug records cut a dropped or rewritten key the same way (`ignoredKeyLength`, `aliasLength`). The `-32602` result the caller receives is bounded too: its `data.issues` and `data.input` are the same projection, and its message and hint render at most the first 10 issue lines, each cut to its first 1,024 characters, then ` (+N more)`. Its `data.issues` also keeps at most 30 issues in all, read in document order through every union's branches. `issuesCount`, how many issues Zod raised at the top level, sits beside `data.issues` whenever it keeps fewer of them — past the first 10, or sooner when the 30-issue budget runs out — as `errorsCount` sits beside a union's cut branch list and `errorsLengths` beside a cut branch. The record carries that `data.issues` as it is.

**Failed-call payloads (opt-in).** `LOG_TOOL_FAILURE_PAYLOADS=true` adds one `Tool failure payload: <tool>` record after each failed tool call's error record, at the same level and with the same `requestId`/`traceId`. It carries `toolInput` (the arguments as sent) and `toolResult` (the `CallToolResult` returned) as JSON strings, each redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`), with `toolInputTruncated`/`toolResultTruncated` flags. Successes, cancellations, and `input_required` returns write nothing. The record reaches stderr, `combined.log`, and the OTLP log export alike. Like the completion records, it is exempt from the log rate limit (`MCP_LOG_RATE_LIMIT_THRESHOLD`), so a tool failing past the threshold still writes one payload per failed call; its `Error in tool:` record keeps the limit. Key-name redaction does not catch a secret inside a free-form value such as a query string, so enable it only where the log store may hold caller data.

---

## Custom instrumentation

Need a span or metric for your own service? Use the helpers in `@cyanheads/mcp-ts-core/utils`:

```ts
import { withSpan, createCounter, createHistogram } from '@cyanheads/mcp-ts-core/utils';

const myOps = createCounter('myservice.operations', 'My service ops', '{ops}');
const myDuration = createHistogram('myservice.duration', 'My service duration', 'ms');

export async function doWork() {
  return withSpan('myservice.do_work', async (span) => {
    const t0 = performance.now();
    try {
      const result = await reallyDoWork();
      span.setAttribute('myservice.items', result.length);
      return result;
    } finally {
      const ms = performance.now() - t0;
      myDuration.record(ms);
      myOps.add(1);
    }
  }, { 'myservice.region': 'us-west' });
}
```

`createCounter`, `createUpDownCounter`, and `createHistogram` resolve their instrument from the running SDK each time they record, so module scope and `setup()`, which both run before `createApp()` starts telemetry, are safe places to create them. `getMeter()` and `createObservableGauge()` bind when called: call them after `createApp()` has started the SDK.

Span context propagates automatically — `withSpan` calls inside a `tool_execution:*` span will appear as children.

---

## Cardinality discipline

Cardinality discipline matters — these series are cheap to emit but expensive to store and query. The framework deliberately keeps high-cardinality identifiers off metric attributes and on spans only:

- ✅ `mcp.resource.name` (URI template) on metrics
- ❌ `mcp.resource.uri` (URI with IDs, capped at 1,024 characters) and `mcp.resource.uri_length` only on spans
- ✅ `gen_ai.request.model` on metrics
- ❌ `mcp.tenant.id`, `mcp.client.id`, `mcp.auth.subject` only on spans/logs
- ✅ `mcp.canvas.event` and `mcp.cache.name` (set by the author) on metrics
- ❌ canvas IDs, storage keys, and cache keys on no metric

When adding your own metric attributes, follow the same rule: bounded enums and template names go on metrics; per-request unique IDs stay on spans.
