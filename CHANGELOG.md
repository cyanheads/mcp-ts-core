# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.13.30](changelog/0.13.x/0.13.30.md) — 2027-01-01 · ⚠️ Breaking

A rebuilt landing page: connect first, then every tool as a signature, with links to the publisher and related servers. Histograms get buckets that fit their units, every entry point loads with require(), and a rejected argument names the fields or keys it takes.

## [0.13.29](changelog/0.13.x/0.13.29.md) — 2026-12-27

Inferred canvas columns widen for later values, declared ones refuse a value they have no reading for, and spillover() can wait for an overflow before it opens a canvas. Adds BoundedCache, metrics for what a server holds in memory, three argument repairs, and Bun 1.5.0 images.

## [0.13.28](changelog/0.13.x/0.13.28.md) — 2026-12-26 · 🛡️ Security

Hardens the DuckDB SQL gate, upgrades MCP SDK to ^2.6.0 and fast-check to 5.x, standardizes Retry-After and upstream/default recovery hints, guards against split @opentelemetry/api installs, and fixes argument pre-validation, BigInt error projection, and DuckDB error handling.

## [0.13.27](changelog/0.13.x/0.13.27.md) — 2026-12-13

Upgrades MCP SDK to ^2.5.0 with SDK OpenTelemetry instrumentation, bounded SDK span attributes, and logger routing; fixes HTTP shutdown, session drain, bind cleanup, heartbeat shutdown, auth headers, prompt validation issues, and Node 26 resource leaks; ships scaffold script typechecking and rewrites devcheck.

## [0.13.26](changelog/0.13.x/0.13.26.md) — 2026-12-02

Mirror FTS indexes build on stores that already hold rows and integrityCheck() compares the index with its table; Cloudflare D1, KV, and R2 binding failures classify as retryable codes and a missing D1 table rejects ConfigurationError; createFetchMock records unmatched requests.

## [0.13.25](changelog/0.13.x/0.13.25.md) — 2026-11-30

Opt-in usage reports through createApp({ usageReporting }), an exported nextToolSuggestionsSchema with a next-tool-suggestions-shape lint, continuation fields as capped-list disclosure, input-side schemas linted in input mode, init filling package.json author, and format-parity bounded by union branches.

## [0.13.24](changelog/0.13.x/0.13.24.md) — 2026-11-26

.env loads before server config reads under Node, a declared retryable reaches service throws, runToolContract and the fuzz helpers handle ctx.requestInput, decodeCursor tightens its validation and echo, and devcheck scans untracked files. MCP_LOG_LEVEL now defaults to info.

## [0.13.23](changelog/0.13.x/0.13.23.md) — 2026-11-26 · 🛡️ Security

fetchWithTimeout follows redirects the same way on Node, Bun, and workerd, stdio keeps console output off the JSON-RPC stream, and defects in the SQLite mirror, DuckDB canvas, pacer, and Markdown escaping are fixed. Tests and scaffolds move to Vitest 5.

## [0.13.22](changelog/0.13.x/0.13.22.md) — 2026-11-08 · ⚠️ Breaking · 🛡️ Security

Filesystem storage keeps every valid key as written and gives every tenant its own directory, captured upstream error bodies stay off client envelopes by default, tool output fields with transforming schemas stop failing successful calls, and engines.bun rises to >=1.4.4.

## [0.13.21](changelog/0.13.x/0.13.21.md) — 2026-11-06 · 🛡️ Security

Worker string bindings now reach every configuration variable that has an effect on a Worker, JWT audience and issuer included, and DEV_MCP_AUTH_BYPASS needs a non-production ENVIRONMENT. MCP_HTTP_ENDPOINT_PATH and MCP_PUBLIC_URL are normalized or refused, and the mirror, canvas, D1, and KV stores get fixes.

## [0.13.20](changelog/0.13.x/0.13.20.md) — 2026-11-06 · 🛡️ Security

A session bound to an identity resumes only for a request with the same tenant ID, client ID, and subject. createApp refuses Node.js below 24, resource reads keep a ProtocolError code and log failures, and CSV and JSON canvas export stops scaling memory with rows.

## [0.13.19](changelog/0.13.x/0.13.19.md) — 2026-11-05 · 🛡️ Security

Canvas gains DataCanvas.acquireShared and a hardened SQL gate, mirrors gain a cross-process sync lease, metric helpers bind to the running SDK, escapeMarkdownInline runs in linear time, and the bundle cleaner keeps runtime skills/ modules.

## [0.13.18](changelog/0.13.x/0.13.18.md) — 2026-10-25 · 🛡️ Security

A server can publish Agent Skills from a root skills/ tree and serve them over MCP with createApp({ skills }), the scaffold gains the Agent Plugins root plugin.json and mcp.json, and .mcpb bundles drop dev paths, node-gyp output, and build-only files.

## [0.13.17](changelog/0.13.x/0.13.17.md) — 2026-10-25 · ⚠️ Breaking · 🛡️ Security

The HTTP transport no longer retains every request's signal (a ~71 KiB per-request leak in 0.13.16), a new test:soak lane guards it, and the framework moves to OpenTelemetry JS 3, DuckDB 2, and MCP SDK 2.4.

## [0.13.16](changelog/0.13.x/0.13.16.md) — 2026-10-24 · 🛡️ Security

A createWorkerHandler() without name, version, or sessionMode now applies its Worker bindings, framework config is parsed at startup rather than import and bounded, HTTP shutdown drains with 503s, cancelled calls settle as RequestCancelled, and error and trailer text in content[] is Markdown-safe.

## [0.13.15](changelog/0.13.x/0.13.15.md) — 2026-10-12 · 🛡️ Security

DuckDB canvases run with external access off, directories allow-listed, and configuration locked, and the SQL gate refuses more functions and file references; every ZodError's data.issues is bounded and ZodErrors log as their one-line summary.

## [0.13.14](changelog/0.13.x/0.13.14.md) — 2026-10-08 · 🛡️ Security

Tool-argument pre-validation repairs numeric and boolean strings, lone strings for arrays, and null optionals, including inside unions, tags, and preprocess output; the -32602 rejection is bounded in size and CPU; prompt arguments are parsed once.

## [0.13.13](changelog/0.13.x/0.13.13.md) — 2026-10-07 · 🛡️ Security

Error envelopes no longer carry data.rootCause, filesystem storage errors name the key instead of the storage root, and every log sink shares one bounded, redacting walk that neither a thrown value nor log data can fail or stall.

## [0.13.12](changelog/0.13.x/0.13.12.md) — 2026-10-04 · 🛡️ Security

Log records and error messages no longer carry credential-bearing URL paths, host directory paths, or unbounded caller-supplied strings, and every call logs under a generated requestId with the client's JSON-RPC id moved to jsonRpcId.

## [0.13.11](changelog/0.13.x/0.13.11.md) — 2026-10-03 · 🛡️ Security

A headless MCP Apps host renders app tool views in tests and from the CLI, ctx.log's mirror to the client honors MCP_LOG_LEVEL and masks sensitive fields, and devcheck's git scans and the scaffold server.json HTTP entry are fixed.

## [0.13.10](changelog/0.13.x/0.13.10.md) — 2026-09-26 · 🛡️ Security

A client can no longer pre-answer a consent gate with a response its declared capabilities do not cover, framework-built errors carry their request ID and fill a declared recovery hint, and multi-arch Docker builds stop running Bun under QEMU.

## [0.13.9](changelog/0.13.x/0.13.9.md) — 2026-09-26 · 🛡️ Security

Canvas scratch files move into a private directory, a JSON-stringified object or an integer sent for a string is repaired before the schema rejects it, and argument rejections name the field paths and key rewrites behind them.

## [0.13.8](changelog/0.13.x/0.13.8.md) — 2026-09-26 · ⚠️ Breaking · 🛡️ Security

Request context and elicited answers no longer reach client error data, error counters and wire codes agree per failure, and OTLP log export and failed-call payload logging arrive as opt-ins.

## [0.13.7](changelog/0.13.x/0.13.7.md) — 2026-09-25 · ⚠️ Breaking · 🛡️ Security

Server stack traces no longer reach clients through McpError.data, in-memory storage round-trips values as JSON like every other provider, OTEL_EXPORTER_OTLP_ENDPOINT is honored, and the unused MCP client, ext-apps, and dotenv dependencies are gone.

## [0.13.6](changelog/0.13.x/0.13.6.md) — 2026-09-19

A ctx.fail site that never forwards its declared recovery now warns, an errors[] entry can mark itself thrownBy: 'service' so the unthrown rule skips it, capped-list-no-truncation stops firing on value bounds like max_depth_km, and devcheck.config.json can carry the truncation allowlist.

## [0.13.5](changelog/0.13.x/0.13.5.md) — 2026-09-18

Tool error text closes with the reason and retryable terms a caller branches on, a ctx.requestInput no 2025-era client capability can serve is refused with a real error envelope, an errors[] entry can declare a log severity below error, and a malformed canvas_id is an input error rather than an expired canvas.

## [0.13.4](changelog/0.13.x/0.13.4.md) — 2026-09-18 · ⚠️ Breaking · 🛡️ Security

Tool arguments pass an ordered pre-validation step — client-added keys dropped, key aliases rewritten, a stringified array repaired after a failed parse — and httpErrorFromResponse no longer puts the upstream request URL on client-facing error.data by default.

## [0.13.3](changelog/0.13.x/0.13.3.md) — 2026-09-17

Argument rejections carry a reason and a schema-derived recovery hint, and render an omitted required field as missing rather than as a wrong choice. A handler unwound after its request was cancelled classifies RequestCancelled whatever it threw.

## [0.13.2](changelog/0.13.x/0.13.2.md) — 2026-09-13

A fresh init scaffold builds again — the shipped build scripts resolve both tsconfig layouts — and devcheck gains a README version-badge check. runToolContract rejects out-of-schema arguments with the InvalidParams envelope a client actually receives.

## [0.13.1](changelog/0.13.x/0.13.1.md) — 2026-09-13 · 🛡️ Security

Five polynomial-time regexes become linear scans, two of them on client-supplied input. createApp gains a sessionMode option and a teardown hook, and SIGTERM/SIGINT now end the process explicitly instead of waiting for the event loop to drain.

## [0.13.0](changelog/0.13.x/0.13.0.md) — 2026-09-13 · ⚠️ Breaking

The framework's skill tree moves from skills/ to framework-skills/, so a server that ships a plugin manifest no longer hands its development skills to every installing agent; consumers migrate with a git mv plus path updates. Empty and unsubstituted ${…} env values now read as unset on both config paths.

## [0.12.9](changelog/0.12.x/0.12.9.md) — 2026-09-12 · ⚠️ Breaking

The Bun engines floor rises to >=1.4.0 for the mirror's sqlite close(true) fix, and a cancelled HTTP request's SSE stream now closes immediately instead of waiting for keep-alive. MirrorStore migrations also run on a fresh database now, so an up() that assumes an older table shape has to change.

## [0.12.8](changelog/0.12.x/0.12.8.md) — 2026-09-09 · ⚠️ Breaking

Releases run through a gated release PR, runInContext re-establishes the span it names, and the config, services, and utils surfaces drop fields that were parsed and never read — including MCP_RESPONSE_VERBOSITY and the OAUTH_PROXY_* block.

## [0.12.7](changelog/0.12.x/0.12.7.md) — 2026-09-08

Argument rejections now carry the structured error envelope, classified as InvalidParams, on every transport. The Node and workerd type environments are checked as separate TypeScript programs, which lifts the @cloudflare/workers-types hold.

## [0.12.6](changelog/0.12.x/0.12.6.md) — 2026-09-06 · 🛡️ Security

Five source fixes: detached storage writes after a capacity sweep, an unevictable empty rate-limit key, a module-load cursor key that broke standalone Worker startup, fuzz that never reached pattern-validated handlers, and a leaked shutdown deadline. The test suite trades type-only assertions for behavior and gains three lanes.

## [0.12.5](changelog/0.12.x/0.12.5.md) — 2026-09-02

Server identity now resolves from the served package instead of process.cwd() or the framework's own install path, closing two independent bugs. A server's setup() logging is buffered and replayed instead of dropped, MarkdownBuilder.codeBlock sizes its fence to survive embedded backticks, and init ships bunfig.toml again.

## [0.12.4](changelog/0.12.x/0.12.4.md) — 2026-09-02 · 🛡️ Security

Security: the SSRF DNS guard now queries both node:dns resolvers, closing a Bun 1.4 Linux bypass. A caller disconnect classifies as RequestCancelled (-32011) rather than InternalError, an upstream 500 retries as ServiceUnavailable, and the Docker build stage cross-compiles instead of emulating.

## [0.12.3](changelog/0.12.x/0.12.3.md) — 2026-08-21

Telemetry records the outcome the client sees: a failure in output-schema validation, format(), or the enrichment merge is a failed call rather than a successful one. Stdin EOF runs the full shutdown before exiting, each logger flush is bounded, and an async HTTP bind failure reaches the retry ladder.

## [0.12.2](changelog/0.12.x/0.12.2.md) — 2026-08-20

Cache hints and x-mcp-header input designation: a server or a resource declares what a client may cache on protocol revision 2026-07-28, and a tool input property can mirror onto an Mcp-Param request header. The advertised transport.sessionMode now resolves auto instead of publishing it.

## [0.12.1](changelog/0.12.x/0.12.1.md) — 2026-08-20

Multi-mode tools can declare a z.discriminatedUnion input, ctx.notify* routes per protocol era with a bus for out-of-request emission, stateful HTTP replays a dropped SSE stream on Last-Event-ID, and a handler's ctx.spanId names its own execution span.

## [0.12.0](changelog/0.12.x/0.12.0.md) — 2026-08-20 · ⚠️ Breaking

Adopts MCP SDK v2: every HTTP endpoint now serves protocol revision 2026-07-28 alongside the 2025 era, ctx.elicit is replaced by multi-round-trip input, the experimental tasks surface is removed, and the request-context types collapse into one.

## [0.11.5](changelog/0.11.x/0.11.5.md) — 2026-08-12

Server-initiated requests survive the stateful HTTP request boundary, so ctx.elicit completes over Streamable HTTP instead of stranding the handler; init scaffolds the .github community-health files.

## [0.11.4](changelog/0.11.x/0.11.4.md) — 2026-08-10

The definition linter reports gaps it previously passed over — an unsatisfiable emitted schema, four format-parity false negatives, and cap names it never matched — so a server carrying one goes red on its next lint:mcp; enrichment trailers no longer fold the next field into a notice, and the scaffold typechecks tests/.

## [0.11.3](changelog/0.11.x/0.11.3.md) — 2026-08-10 · ⚠️ Breaking

Input ceilings are opt-in again and parse errors carry the library diagnostic, fetchWithTimeout's timeoutMs now bounds the response body and keeps both ends of an over-budget error body, the /utils context parameters accept the handler Context, and the mock context runs the real storage path.

## [0.11.2](changelog/0.11.x/0.11.2.md) — 2026-08-10 · 🛡️ Security

Elicitation and cancellation now work over Streamable HTTP, SSRF blocking moves from pattern matching to full non-global IP range checks, parsers bound their input and stop echoing library diagnostics into client errors, and a hermetic lane verifies the published tarball.

## [0.11.1](changelog/0.11.x/0.11.1.md) — 2026-08-02

Test kit gains session, upstream-HTTP, and tool-contract helpers; the fuzz generator expands finite nesting in full and honors array length constraints; scaffolds ship smoke, integration, and fuzz suites.

## [0.11.0](changelog/0.11.x/0.11.0.md) — 2026-07-26 · ⚠️ Breaking

TypeScript 7 across tsc and the scaffold templates; optional peerDependency floors rise to current lines, so a consumer that installs one must move with it; a new overrides block pins six transitives; docs:generate stays out until typedoc supports TypeScript 7.

## [0.10.17](changelog/0.10.x/0.10.17.md) — 2026-07-26

fetch timeouts classify as Timeout again; logger and task bookkeeping evict without a timer; DuckDB scratch I/O moves off the process cwd behind CANVAS_TEMP_PATH; .mcpb bundles drop platform-specific native bindings.

## [0.10.16](changelog/0.10.x/0.10.16.md) — 2026-07-26

MCP_AUTH_MODE=none no longer advertises OAuth Protected Resource Metadata; transport bind runs detached so long-lived listeners can't pin every request to the startup trace; logger rate limiting is configurable, keyed on level+message, and exempts per-call telemetry lines; scaffold gitignore, depcheck, and Docker template fixes.

## [0.10.15](changelog/0.10.x/0.10.15.md) — 2026-07-19

withRetry honors Retry-After (delta-seconds and HTTP-date, capped at maxDelayMs); fetchWithTimeout adds an expectedStatuses log opt-out and canonical status/body error fields (legacy aliases kept); fixes duplicate error logging and a stale 0.10.13 changelog note; biome 2.5.4 migration, dependency refresh, skill updates.

## [0.10.14](changelog/0.10.x/0.10.14.md) — 2026-07-06

Docker build stage adds --ignore-scripts so native postinstalls no longer fail the build; the definition linter surfaces a definition-invalid diagnostic instead of crashing on a null definitions entry; canvas importFrom's missing-table NotFound carries reason 'missing_table' + recovery; outline-on-overflow and release-skill docs corrected.

## [0.10.13](changelog/0.10.x/0.10.13.md) — 2026-07-05

Supply-chain hardening: a bunfig minimumReleaseAge 3-day hold and the Socket install scanner, a SECURITY.md policy, and a devcheck Outdated gate that skips release-age holds. Wrangler migrated to JSONC with a DuckDB Worker stub; tsconfig, Dockerfile, and packaging modernized; Smithery config removed; test coverage expanded.

## [0.10.12](changelog/0.10.x/0.10.12.md) — 2026-07-05

Canvas not-found errors carry reason 'canvas_not_found' plus a recovery hint so consumer error contracts populate on the wire, classifyDuckdbError passes structured McpErrors through unchanged (register_as_clash / export_path_* keep code and reason), and the enrichment trailer gains a leading blank-line separator.

## [0.10.11](changelog/0.10.x/0.10.11.md) — 2026-07-04

Fresh-scaffold devcheck fix (template biome pin 2.5.2), changelog security flag scoped to source-code fixes only, protocol docs synced to as-built, stale startup-linter JSDoc corrected to build-time lint, tag-signing safeguards in the release skills, dependency refresh.

## [0.10.10](changelog/0.10.x/0.10.10.md) — 2026-06-30 · ⚠️ Breaking

js-yaml v4 → v5 migration: YamlParser uses YAML11_SCHEMA to preserve YAML 1.1 load semantics after v5 defaults to CORE_SCHEMA, namespace import replaces the removed default export, @types/js-yaml dropped (v5 self-types). Breaking: the js-yaml peer dependency moves ^4 → ^5. Plus biome 2.5.1 and a dependency refresh.

## [0.10.9](changelog/0.10.x/0.10.9.md) — 2026-06-20

devcheck gains two static guards: floating dependency specifiers (latest/*/dist-tags) in package.json + bun.lock workspaces, and plugin marketplace manifest correctness (descriptions + scoped/unscoped identity)

## [0.10.8](changelog/0.10.x/0.10.8.md) — 2026-06-19

ctx.content collector for image/audio blocks (bytes ride content[] only, never structuredContent); SQL gate classifies SELECT-shaped prepare failures as invalid_sql with DuckDB binder detail; OTEL_SERVICE_NAME-seeding docs corrected

## [0.10.7](changelog/0.10.x/0.10.7.md) — 2026-06-19

Fresh-scaffold devcheck guards (changelog sync, git-dependent checks), check-skill-versions worktree-deletion guard, DuckdbProvider.describe() filter-qualification fix, seven skill version bumps, biome 2.5 + dependency refresh

## [0.10.6](changelog/0.10.x/0.10.6.md) — 2026-06-11

Post-pack bundle cleaner strips dependency-shipped agent docs; packaging linter adds post-bundle content and entrypoint identity checks; template scaffolds name/title pair

## [0.10.5](changelog/0.10.x/0.10.5.md) — 2026-06-11

mcpTest fixture-based Vitest subpath; platform-native utils sweep under Node≥24/Bun≥1.3 (AbortSignal.any, Uint8Array base64, Symbol.dispose, performance.now); workerd R2/D1 storage suites; typecheck project with @ts-expect-error negative cases; R2 list cap fix

## [0.10.4](changelog/0.10.x/0.10.4.md) — 2026-06-10

Canvas: inferred schemas always nullable, query() streaming cap, missing-table NotFound, system-catalog deny layer, approxSizeBytes in describe(); packaging: exports default condition, HEALTHCHECK, template toolchain sync, wrangler date, importHelpers removed; test-infra: test:node, test:leaks, fast-check devDep, coverage bumps

## [0.10.3](changelog/0.10.x/0.10.3.md) — 2026-06-10 · ⚠️ Breaking

Elicitation wired on the wire (#211), URL-mode elicitation (#212), sampling surface removed (#220), server identity fields (#213), completable prompt args + resource template completion (#214), RootsRegistry deleted (#218)

## [0.10.2](changelog/0.10.x/0.10.2.md) — 2026-06-10

Per-table TTL for DataCanvas; ctx.enrich.truncated() helper; canvas-consumer and capped-list-no-truncation lint rules; scaffold Dockerfile pre-creates writable data dirs.

## [0.10.1](changelog/0.10.x/0.10.1.md) — 2026-06-08 · 🛡️ Security

Security: DataCanvas SQL gate fails closed on non-SELECT and denies pragma_* table functions; scaffold/packaging fixes and actionable scheduler peer error.

## [0.10.0](changelog/0.10.x/0.10.0.md) — 2026-06-05

Outline-on-overflow helper for oversized document payloads; env booleans parse via Zod stringbool (rejects unrecognized values); built Docker images stamp image.version.

## [0.9.21](changelog/0.9.x/0.9.21.md) — 2026-06-02

HTTP transport per-request log context fixed — handlers now derive a fresh requestId/timestamp + live trace/span IDs instead of the frozen boot context

## [0.9.20](changelog/0.9.x/0.9.20.md) — 2026-06-01 · 🛡️ Security

Security: fetchWithTimeout redacts query-string secrets; error-contract lint scoped to throw sites; list-changed notifications routed via request scope under HTTP

## [0.9.19](changelog/0.9.x/0.9.19.md) — 2026-05-31

withRetry fail-fast on data.retryable === false; bun run release:github enforces v<VERSION>: <subject> title; Gate after column in workflow phase tables

## [0.9.18](changelog/0.9.x/0.9.18.md) — 2026-05-31

Two devcheck enforcement gates: a metadata.version bump check for SKILL.md body changes (#99), and an AST check for open-indexed-named interfaces (#123).

## [0.9.17](changelog/0.9.x/0.9.17.md) — 2026-05-30

MirrorService — persistent, self-refreshing local mirror of a bulk upstream dataset (embedded SQLite + FTS5) via new @cyanheads/mcp-ts-core/mirror subpath

## [0.9.16](changelog/0.9.x/0.9.16.md) — 2026-05-29

enrichmentTrailer.render switched to method syntax so tools declaring an enrichment block stay assignable to AnyToolDefinition — fixes the 0.9.15 createApp({ tools }) typecheck regression for every enrichment tool

## [0.9.15](changelog/0.9.x/0.9.15.md) — 2026-05-29

enrichmentTrailer per-field rendering, ctx.enrich.delta, three new enrichment lint rules, skill-sync prune for upstream-deleted skills, AGENTS.md shipped in npm package, safe format script

## [0.9.14](changelog/0.9.x/0.9.14.md) — 2026-05-29

The enrichment block on tool(): a typed, success-path contract for agent-facing context — empty-result notices, query echo, pagination totals — populated via ctx.enrich() and surfaced to both structuredContent and content[] without a format() entry. The success-path counterpart to errors[].

## [0.9.13](changelog/0.9.x/0.9.13.md) — 2026-05-28 · 🛡️ Security

HTTP transport hardening: configurable request body limit (413 guard) and auth-gated landing page inventory by default

## [0.9.12](changelog/0.9.x/0.9.12.md) — 2026-05-29

GET /mcp surfaces package.json keywords; orchestrations and maintenance-release workflow updates; openai patch

## [0.9.11](changelog/0.9.x/0.9.11.md) — 2026-05-28

code-simplifier skill, orchestrations skill restructure, init --help flag, MCPB user_config default guidance

## [0.9.10](changelog/0.9.x/0.9.10.md) — 2026-05-26

HTTP session-init gate, expected client error log-level split, plugin metadata scaffolding, skill updates

## [0.9.9](changelog/0.9.x/0.9.9.md) — 2026-05-24

fuzzTool Phase 1 pre-parse, ZodArray minLength, fast-check → optional peer dep, packaging cleanup

## [0.9.8](changelog/0.9.x/0.9.8.md) — 2026-05-24

Docs fixes, README context table updates, skill sync, @hono/node-server ^2.0.3 → ^2.0.4

## [0.9.7](changelog/0.9.x/0.9.7.md) — 2026-05-23

biome noDuplicateDependencies off, structured tag annotation format, release artifact verification, skills updates

## [0.9.6](changelog/0.9.x/0.9.6.md) — 2026-05-23

lint-packaging validates manifest name scope and user_config fields; multi-server-orchestration and polish-docs-meta skill gaps from pipeline run 2

## [0.9.5](changelog/0.9.x/0.9.5.md) — 2026-05-23

mcpbignore recursive-match fix, zod promoted to dependencies, polish-docs-meta MCPB step, maintenance template-file adoption, CLAUDE.md condensed

## [0.9.4](changelog/0.9.x/0.9.4.md) — 2026-05-22

Opt-in `MCP_GC_PRESSURE_INTERVAL_MS` forced-GC loop (Bun-only) drains the per-request `McpServer`/`McpSessionTransport` cycle under sustained low-traffic HTTP load (#50). Skill-versioning policy extended to reference files. README install-button URLs switched to HTTPS endpoints.

## [0.9.3](changelog/0.9.x/0.9.3.md) — 2026-05-22

`RequestContextLike` — closed-field projection canvas methods now accept, so handler `Context` passes straight to `DataCanvas`/`CanvasInstance`/`IDataCanvasProvider` without a slice helper (#108).

## [0.9.2](changelog/0.9.x/0.9.2.md) — 2026-05-22 · ⚠️ Breaking

`zod` → peerDep (consumers must `bun add zod`). MCPB bundle support (`bundle` script + `lint:packaging`). `field-test`: zsh `status` clash + per-agent helper paths. `multi-server-orchestration` skill + `list-skills`. `format-parity` walks each union branch. `fast-xml-parser` unpinned `^5.8.0`. Dep refresh: `@hono/mcp` `^0.3.0`, vitest `^4.1.7`.

## [0.9.1](changelog/0.9.x/0.9.1.md) — 2026-05-15

Gate experimental `tasks` capability on actual task-tool registration — clients pinned to MCP spec 2025-06-18 strict-parse and fail on the unknown key. Add `notifyPromptListChanged`/`notifyToolListChanged` to `Context`. OTel semconv `^1.40 → ^1.41` (stable `deployment.environment.name`). Pin `fast-xml-parser` to `5.7.3`.

## [0.9.0](changelog/0.9.x/0.9.0.md) — 2026-05-11 · ⚠️ Breaking · 🛡️ Security

Workers boot under `nodejs_compat` (#124), adds `instructions` on entry points (#91), cross-vendor portability lint family (#132), definition linting moves to build-time only. Plus RFC 8414 §3 well-known mount, SSRF hardening, tenant-id boundary check.

## [0.8.20](changelog/0.8.x/0.8.20.md) — 2026-05-09

`mcp_tool_scopes` claim union + `MCP_AUTH_DISABLE_SCOPE_CHECKS` bypass ([#128](https://github.com/cyanheads/mcp-ts-core/issues/128)) — operator escape hatches for OIDC providers that can't inject scopes into `scope`.

## [0.8.19](changelog/0.8.x/0.8.19.md) — 2026-05-08

Telemetry visualization docs ([#125](https://github.com/cyanheads/mcp-ts-core/issues/125)) — example Grafana dashboard JSON, vendor-agnostic query recipes, new `api-telemetry` skill. Engines bumped to Bun ≥1.3.0 / Node ≥24.0.0.

## [0.8.18](changelog/0.8.x/0.8.18.md) — 2026-05-06

Fix `ctx.auth.token` strip in `toAuthContext` ([#121](https://github.com/cyanheads/mcp-ts-core/issues/121)) — typed `token?: string` on `AuthContext`, forwarded by `withAuthInfo` and the ALS bridge so handlers can relay the bearer upstream.

## [0.8.17](changelog/0.8.x/0.8.17.md) — 2026-05-05

Surface `ctx.sessionId` on `Context` for HTTP handlers ([#116](https://github.com/cyanheads/mcp-ts-core/issues/116)) — fail-closed under stateless mode with `createApp({ context: { exposeStatelessSessionId } })` opt-in.

## [0.8.16](changelog/0.8.x/0.8.16.md) — 2026-05-05

Fix HTTP SSE per-request retention leak ([#50](https://github.com/cyanheads/mcp-ts-core/issues/50)) — bind `closePerRequestInstances` to the request `AbortSignal` so ungraceful client disconnects close the per-request McpServer/Transport pair.

## [0.8.15](changelog/0.8.x/0.8.15.md) — 2026-05-05

Source-agnostic `spillover()` helper exported from /canvas (#113); engine-agnostic `inferSchemaFromRows` lifted into canvas/core; api-canvas, add-tool, design-mcp-server skills updated.

## [0.8.14](changelog/0.8.x/0.8.14.md) — 2026-05-04

disabledTool/DisabledMetadata re-exported from package root (#109); new tool-defs-analysis skill (#111); Worker-runtime test harness via @cloudflare/vitest-pool-workers; example definitions polished; storage provider behavior table in README.

## [0.8.13](changelog/0.8.x/0.8.13.md) — 2026-05-03

Canvas registerView and importFrom; CanvasObjectKind discriminator on TableInfo and DescribeOptions; SQL gate allowlist refreshed against DuckDB v1.5.x operator names; spatial-extension hardening pre-staged.

## [0.8.12](changelog/0.8.x/0.8.12.md) — 2026-05-02

SQL gate blocks read_json*/read_parquet* file disclosure (#100); appendValue routes TIMESTAMP/DATE/BLOB to typed appenders (#102); CANVAS_IDENTIFIER_REGEX + SQL_GATE_REASONS exported (#104); RequestContext widened to accept handler Context (#105).

## [0.8.11](changelog/0.8.x/0.8.11.md) — 2026-05-02

disabledTool() wrapper for feature-flagged tools (#96); landing page gains an `unspecified` mutability bucket so unannotated tools no longer infer as `write` (#92); skill-versioning policy in CLAUDE.md/AGENTS.md with 7 retroactive bumps (#98).

## [0.8.10](changelog/0.8.x/0.8.10.md) — 2026-05-02

Canvas source relocated to src/services/canvas/ matching graph/llm/speech layout (consumer subpath @cyanheads/mcp-ts-core/canvas unchanged); design / add-tool / security-pass skills surface it as an option for tabular API servers.

## [0.8.9](changelog/0.8.x/0.8.9.md) — 2026-05-02

DataCanvas primitive lands as a Tier 3 SQL/analytical workspace backed by DuckDB ([#97](https://github.com/cyanheads/mcp-ts-core/issues/97)) — opt-in via CANVAS_PROVIDER_TYPE, fails closed on Cloudflare Workers.

## [0.8.8](changelog/0.8.x/0.8.8.md) — 2026-05-01

ErrorHandler stops double-writing ended OTel spans (recordException/setStatus); storage decodeCursor no longer leaks server stack traces through McpError.data on malformed cursors.

## [0.8.7](changelog/0.8.x/0.8.7.md) — 2026-04-29

Remove `dev` watch script (finishes 0.8.6 dev-vs-prod cleanup); fix field-test helper state collision when concurrent sessions run from different project directories.

## [0.8.6](changelog/0.8.x/0.8.6.md) — 2026-04-29

Remove `dev:stdio`/`dev:http` watch scripts from framework and template `package.json`; smoke-test path standardized to `bun run rebuild && bun run start:stdio` across docs and skills.

## [0.8.5](changelog/0.8.x/0.8.5.md) — 2026-04-29

HTTP+MCP_AUTH_MODE=none defaults tenantId to 'default' so ctx.state works without minting JWTs. New ctx.recoveryFor opt-in contract resolver carries the contract recovery onto the wire — single source of truth for handler and service throws.

## [0.8.4](changelog/0.8.x/0.8.4.md) — 2026-04-29 · ⚠️ Breaking

ErrorContract.recovery is now required (≥ 5 words, lint-validated). Decoupled from runtime data.recovery.hint — no auto-population, just a forcing function for thoughtful authoring.

## [0.8.3](changelog/0.8.x/0.8.3.md) — 2026-04-29 · ⚠️ Breaking

Tool error responses gain structuredContent.error parity with content[]; recovery hint mirrors into text; _meta.error and _meta['mcp-ts-core/errors'] wire publication dropped

## [0.8.2](changelog/0.8.x/0.8.2.md) — 2026-04-28

Landing page tools section grouped by mutability with chip + search filter; status strip gains repo link; add-app-tool host-theming guidance; maintenance v2.0 hard-rule on framework adoption

## [0.8.1](changelog/0.8.x/0.8.1.md) — 2026-04-28

Skills sync — service-thrown contract reasons (pass `data: { reason }` from factories), field-test helper hardening, maintenance skill-version paradox check, factory-choice semantic audit

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-04-28

Typed error contracts — declarative `errors[]` on tools/resources, typed `ctx.fail(reason)`, advertised in `tools/list`. New `httpErrorFromResponse` and `partialResult` utilities, three more error factories, handler-body + conformance lints

## [0.7.6](changelog/0.7.x/0.7.6.md) — 2026-04-27

maintenance skill Phase C enumerates package scripts/ instead of a hardcoded list (closes #69); skill git references made tool-agnostic; templates ship runner-friendly start script + bun engine

## [0.7.5](changelog/0.7.x/0.7.5.md) — 2026-04-25

init scaffold derives script list from package.json files: (closes #73); field-test and design-mcp-server skills audit descriptions for implementation leaks, meta-coaching, and consumer-aware phrasing (closes #74)

## [0.7.4](changelog/0.7.x/0.7.4.md) — 2026-04-24

linter exempts z.literal union variants from describe-on-fields; landing connect snippets resist Cloudflare email rewriting and accept operator overrides; maintenance skill surfaces new/changed skills

## [0.7.3](changelog/0.7.x/0.7.3.md) — 2026-04-24

format-parity numeric normalization rejects lossy digit-shift transforms while preserving locale support; fetchWithTimeout SSRF guard documented as best-effort with DNS-rebinding caveat

## [0.7.2](changelog/0.7.x/0.7.2.md) — 2026-04-24

Ship vitest.config subpath export as .mjs (fixes Node 22.7+ type-strip failure under node_modules); new devcheck step guards against SDK-coupling antipatterns

## [0.7.1](changelog/0.7.x/0.7.1.md) — 2026-04-24

Security hardening — fail-closed Origin guard (loopback-only default), validated landing-page bearer check, raw-payload logging removed, opt-in LLM transcripts

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-04-24

Issue-cleanup release — flat ZodError messages with structured issues, locale-aware format-parity, devcheck changelog guard, skill protocol refinements, and GitHub label + template scaffolding

## [0.6.17](changelog/0.6.x/0.6.17.md) — 2026-04-24

HTTP transport hardening for issue #50 — per-server notifier race fix, bounded-timeout close with close_failures metric, and FinalizationRegistry diagnostic for per-request McpServer/transport retention

## [0.6.16](changelog/0.6.x/0.6.16.md) — 2026-04-23

Linter `describe-on-fields` recurses into nested objects, array elements, and union variants and now covers resource outputs; `maintenance` skill adds Phase C to sync framework scripts from package to consumer

## [0.6.15](changelog/0.6.x/0.6.15.md) — 2026-04-23

Scaffolded devcheck passes green on a fresh `init` (depcheck wired up); security-pass skill v1.1 expands coverage to resources, prompts, HTTP deployment surface, sampling, roots, telemetry, and schema strictness

## [0.6.14](changelog/0.6.x/0.6.14.md) — 2026-04-23

New security-pass skill (8-axis MCP server audit) and devcheck Skills Sync step verifying skills/ propagated to local agent mirrors

## [0.6.13](changelog/0.6.x/0.6.13.md) — 2026-04-23

PdfParser.extractText now accepts raw bytes directly, skipping the pdf-lib round-trip for text-only callers (unpdf-only path)

## [0.6.12](changelog/0.6.x/0.6.12.md) — 2026-04-23

Enrich report-issue-framework and report-issue-local skills with Writing Well-Structured Issues guidance and an expanded feature-request template

## [0.6.11](changelog/0.6.x/0.6.11.md) — 2026-04-23

Add HtmlExtractor Tier 3 utility — wraps defuddle + linkedom for extracting main article content and metadata from raw HTML into Markdown or cleaned HTML

## [0.6.10](changelog/0.6.x/0.6.10.md) — 2026-04-23

Rename release skill to release-and-publish with an end-to-end ship workflow, expand setup skill scaffolding docs, and bump @cloudflare/workers-types, @supabase/supabase-js, and vite

## [0.6.9](changelog/0.6.x/0.6.9.md) — 2026-04-22

Landing page refactored into a modular directory, CSS-injection guard promoted to manifest-build time, Content-Security-Policy header added, per-request rendering memoized when publicUrl is set, and accessibility hygiene cleanups

## [0.6.8](changelog/0.6.x/0.6.8.md) — 2026-04-22

Landing page visual polish — dual-accent token system (--accent-2, --accent-glow), animated border beam on the connect card, brighter dark mode, and a new CSS-injection guard on landing.theme.accent

## [0.6.7](changelog/0.6.x/0.6.7.md) — 2026-04-22

Template polish — echo app tool wired up in scaffold, version placeholder/gitignore/dockerignore fixes, stale `unreleased.md` doc references corrected, @types/bun + @types/node patch bumps

## [0.6.6](changelog/0.6.x/0.6.6.md) — 2026-04-22

MCP_PUBLIC_URL override for TLS-terminating proxies; design-mcp-server v2.7 — flexible tool naming, tiered subsections, server-as-service coverage, diversified examples; changelog/unreleased.md → template.md

## [0.6.5](changelog/0.6.x/0.6.5.md) — 2026-04-22

README "Let the agent drive" scaffolding pitch, package description tightened, dependency sweep (ext-apps 1.7, vitest 4.1.5, workers-types)

## [0.6.4](changelog/0.6.x/0.6.4.md) — 2026-04-21

Fix landing-page connect snippets for hosted HTTP deployments — drop no-op env block from HTTP config, retarget Claude tab at the HTTP endpoint

## [0.6.3](changelog/0.6.x/0.6.3.md) — 2026-04-21

Expose sourceUrl override on Tool/Resource/Prompt definitions — closes the type/runtime gap for landing-page view-source links

## [0.6.2](changelog/0.6.x/0.6.2.md) — 2026-04-21

Soften directory-based changelog prescription for downstream; clarify unreleased.md is a pristine format reference; landing page polish

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-04-21

Landing page polish — terminal-chrome connect card with tabbed snippets, envExample config, dot-separated status strip, ambient accent hairline

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-04-21

Landing page + SEP-1649 Server Card at /, unified server manifest, directory-based changelog system

## [0.5.4](changelog/0.5.x/0.5.4.md) — 2026-04-20

Lint rule discoverability — reference doc covering every rule, diagnostic breadcrumbs, fix dangling devcheck tip

## [0.5.3](changelog/0.5.x/0.5.3.md) — 2026-04-20

Dual-surface format-parity messaging, docs-sync devcheck step — CLAUDE.md/AGENTS.md drift detection, @hono/node-server v2

## [0.5.2](changelog/0.5.x/0.5.2.md) — 2026-04-20

format-parity lint rule enforces format/structuredContent coverage at startup — sentinel injection, 16 new tests, example tools updated

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-04-20

Documentation polish — README conventions rewrite for polish-docs-meta skill, retroactive version bumps for api-config and setup skills

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-04-20

Actionable startup errors — ZodError converted to ConfigurationError banner, parseEnvConfig helper, maintenance skill rewrite, dep sync

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-04-19

Full OTel instrumentation for MCP prompts — spans, six new metrics, ATTR_MCP_PROMPT_* constants, active-requests gauge coverage

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-04-19

Modernized testing surface — createMockLogger, createInMemoryStorage, custom Vitest matchers, Vitest 4 projects config, shared test helpers

## [0.3.8](changelog/0.3.x/0.3.8.md) — 2026-04-19

Fix doubled Error prefix in tool/resource error content — McpError.message now carries original message verbatim, operation context preserved in logs

## [0.3.7](changelog/0.3.x/0.3.7.md) — 2026-04-19

Fix pino-redact crash on Node 25 when AbortSignal in log payload — sanitizeLogBindings, 14 new tests

## [0.3.6](changelog/0.3.x/0.3.6.md) — 2026-04-19

Security patches for critical protobufjs and moderate hono advisories, OTel peer dep range alignment, dependency sweep to latest

## [0.3.5](changelog/0.3.x/0.3.5.md) — 2026-04-13

Skill doc improvements for add-test and design-mcp-server, add-app-tool added to consumer templates, dependency updates

## [0.3.4](changelog/0.3.x/0.3.4.md) — 2026-04-08

MCP Apps resource metadata and read-time formatting fixes, skill and template guidance refresh, minor dependency updates

## [0.3.3](changelog/0.3.x/0.3.3.md) — 2026-04-08

Static-URI resource registration fix — ResourceRegistry uses SDK string overload for non-template URIs, MCP Apps template cleanup, dependency updates

## [0.3.2](changelog/0.3.x/0.3.2.md) — 2026-04-06

Richer GET /mcp status response — protocolVersions, extensions, framework homepage, mcpServerHomepage config field

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-04-06

Promote @opentelemetry/api to direct dependency, add structural test guarding against eager optional peer dep imports

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-04-06

MCP Apps integration — appTool and appResource builders, _meta passthrough, linter pairing rules, template echo app, and comprehensive test coverage

## [0.2.12](changelog/0.2.x/0.2.12.md) — 2026-04-03

OTel metricReaders deprecation fix, form-client safety guidance for empty-string optional fields, dependency updates

## [0.2.11](changelog/0.2.x/0.2.11.md) — 2026-04-01

SEP-2133 extensions support, resource size metadata, HTTP protocol error handling, startup log consolidation

## [0.2.10](changelog/0.2.x/0.2.10.md) — 2026-03-30

Task session isolation fixes, devcheck audit resilience, and broad test coverage across app lifecycle, CLI scaffold, task registration, auth, and HTTP authz

## [0.2.9](changelog/0.2.x/0.2.9.md) — 2026-03-29

Cache negative lazy-import results to eliminate optional peer dep metric spam — new lazyImport utility, OpenRouter tryCatch fix

## [0.2.8](changelog/0.2.x/0.2.8.md) — 2026-03-28

Heartbeat disabled by default — stdio servers no longer self-terminate in dev mode or simple harnesses without a client

## [0.2.7](changelog/0.2.x/0.2.7.md) — 2026-03-28

Stdio heartbeat monitor for dead connection detection, session duration histogram, new OTel attributes and counters

## [0.2.6](changelog/0.2.x/0.2.6.md) — 2026-03-28

Empty server handler init fix, OpenTelemetry API moved to optional peer dep, expanded unit and integration test coverage

## [0.2.5](changelog/0.2.x/0.2.5.md) — 2026-03-28

Batch partial success telemetry with auto-detection, new OTel attribute constants, tools-first design philosophy, expanded error classification guidance

## [0.2.4](changelog/0.2.x/0.2.4.md) — 2026-03-28

Server.json manifest linter with full spec validation, API efficiency patterns in service skill, dependency security overrides

## [0.2.3](changelog/0.2.x/0.2.3.md) — 2026-03-28

format() content-completeness guidance across docs and scaffolding, echo template clarification, minor dependency update

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-03-26

Error category telemetry — new ErrorCategory type and classifier, mcp.tool.error_category OTel attribute, OpenTelemetry and SDK dependency bumps

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-03-25

Docker build fix for optional peer deps — local FxpModule interface replaces static type reference, unblocks multi-platform builds

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-03-24

Fuzz testing framework with schema-aware property-based testing, retry utility with exponential backoff, GitHub issue templates, and issue reporting skills

## [0.1.29](changelog/0.1.x/0.1.29.md) — 2026-03-24

Linter fix for idempotentHint false positive, skill doc improvements for design and polish-docs-meta, dependency updates

## [0.1.28](changelog/0.1.x/0.1.28.md) — 2026-03-23

TypeScript 6 migration — upgraded from 5.9 to 6.0, removed baseUrl from tsconfigs, switched path mappings to relative syntax, cleaned up duplicate typescript dependency

## [0.1.27](changelog/0.1.x/0.1.27.md) — 2026-03-23

Expanded OTel metrics instrumentation — tool/resource I/O histograms, HTTP client duration, eager metric initialization, comprehensive metrics test suite

## [0.1.26](changelog/0.1.x/0.1.26.md) — 2026-03-23

Resource notification support — ctx.notifyResourceUpdated and ctx.notifyResourceListChanged for dynamic resource subscriptions, mock context support, dependency updates

## [0.1.25](changelog/0.1.x/0.1.25.md) — 2026-03-21

Consumer identity resolution — parseConfig reads consumer package.json, OTEL service identity propagated from createApp name and version

## [0.1.24](changelog/0.1.x/0.1.24.md) — 2026-03-21

Docker OTel enabled by default, Worker transport type fix, SessionAwareTaskStore async correctness

## [0.1.23](changelog/0.1.x/0.1.23.md) — 2026-03-21

Config correctness and transport resilience — env boolean coercion fix, optional OTel startup hardening, Docker OTel opt-in build arg

## [0.1.22](changelog/0.1.x/0.1.22.md) — 2026-03-21

Linter hardening — schema serializability, auth scope, annotation coherence, and URI template-params alignment checks added, tool name format upgraded to error

## [0.1.21](changelog/0.1.x/0.1.21.md) — 2026-03-21

Template test scaffolding, explicit stdio transport defaults, js-yaml v4 peer dep upgrade

## [0.1.20](changelog/0.1.x/0.1.20.md) — 2026-03-21

Template scaffolding improvements — dynamic framework version pinning, server.json manifest, slimmed gitignore focused on TypeScript/Node.js

## [0.1.19](changelog/0.1.x/0.1.19.md) — 2026-03-21

Devcheck config externalization, field-test skill reference, template guidance additions, MCP_SESSION_MODE docs

## [0.1.18](changelog/0.1.x/0.1.18.md) — 2026-03-21

Devcheck output visibility improvements, expanded template .gitignore, added VS Code config to scaffolded projects

## [0.1.17](changelog/0.1.x/0.1.17.md) — 2026-03-21

Three bug fixes for HTTP duplicate registration, stale tsbuildinfo cleanup, and missing tsconfig.build.json in scaffold

## [0.1.16](changelog/0.1.x/0.1.16.md) — 2026-03-21

Security patch for flatted prototype pollution CVE-2026-33228, rebranded framework description, condensed agent protocol in CLAUDE.md

## [0.1.15](changelog/0.1.x/0.1.15.md) — 2026-03-21

MCP definition linter at startup, standalone lint:mcp script, runtime-agnostic devcheck, npm-first templates

## [0.1.14](changelog/0.1.x/0.1.14.md) — 2026-03-21

Skill documentation overhaul — maintenance, migration, polish, and release skills updated with expanded guidance and examples, msw bumped

## [0.1.13](changelog/0.1.x/0.1.13.md) — 2026-03-20

Test suite reorganization into unit, integration, compliance, smoke, and helpers tiers — vitest config updated, helper files consolidated

## [0.1.12](changelog/0.1.x/0.1.12.md) — 2026-03-20 · ⚠️ Breaking

Required output schemas, OAuth algorithm pinning, resource metric cardinality fix

## [0.1.11](changelog/0.1.x/0.1.11.md) — 2026-03-20

Security hardening across auth, sessions, and error data — HMAC cursors, auth-gated metadata, JWT issuer/audience validation, public API barrel, zod promoted to direct dependency

## [0.1.10](changelog/0.1.x/0.1.10.md) — 2026-03-20

Security hardening — prevent HTTP error data leaks, drop raw token from AuthContext, concurrency-safe config overrides, cancellation in ContextState and LLM provider

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-03-20

Markdown linting and formatting compliance — markdownlint config, 14 skill/doc fixes, labeled code blocks, biome schema bump

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-03-20

Tool output validation, HTTP graceful shutdown hardening, add-test and polish-docs-meta skills, design-mcp-server v2 rewrite

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-03-17

Telemetry slim-down — focused MCP attribute keys replace semconv, lighter OTel instrumentation, removed per-call memory profiling and unused metric exports

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-03-16

Task manager lifecycle fix, error metadata on responses, resource output validation, HTTP tenant isolation hardening, config override timing

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-03-14

Security hardening and task tool auth fixes — scope enumeration prevention, ALS context capture for background handlers, structuredContent gating, HTTP session header correction

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-03-14

Rebrand from mcp-ts-template to mcp-ts-core — Dockerfile labels, package metadata, repository URLs, and smithery command updated throughout

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-03-14

Housekeeping release — regex fix for skill audience extraction, version alignment, removal of obsolete planning docs and schemas

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-03-14

Reliability fixes for lifecycle, transport, storage, and telemetry — new design-mcp-server skill, onboarding improvements in consumer templates

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-03-14

Scaffold and build portability — Node-portable build script, shared config extensions for tsconfig/biome/vitest, template overhaul, init CLI improvements

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-03-14

Initial stable pre-release — builder API for tools/resources/prompts, unified Context, createApp lifecycle, Cloudflare Workers support, 25+ subpath exports
