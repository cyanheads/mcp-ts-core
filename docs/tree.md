# mcp-ts-core - Directory Structure

Generated on: 2027-01-02 04:53:19

```text
mcp-ts-core/
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .husky/
│   └── pre-commit
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.10.x/
│   ├── 0.11.x/
│   ├── 0.12.x/
│   ├── 0.13.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── config/
│   ├── tsconfig.base.json
│   ├── tsconfig.build.json
│   ├── tsconfig.scripts.json
│   └── tsconfig.worker.json
├── docs/
│   ├── mcp-specification/
│   │   ├── 2025-06-18/
│   │   │   ├── best-practices/
│   │   │   │   └── security.md
│   │   │   ├── core/
│   │   │   │   ├── authorization.md
│   │   │   │   ├── lifecycle.md
│   │   │   │   ├── overview.md
│   │   │   │   └── transports.md
│   │   │   └── utils/
│   │   │       ├── cancellation.md
│   │   │       ├── completion.md
│   │   │       ├── logging.md
│   │   │       ├── pagination.md
│   │   │       ├── ping.md
│   │   │       └── progress.md
│   │   ├── 2025-11-25/
│   │   │   ├── client/
│   │   │   │   ├── elicitation.md
│   │   │   │   ├── roots.md
│   │   │   │   └── sampling.md
│   │   │   ├── core/
│   │   │   │   ├── authorization.md
│   │   │   │   ├── lifecycle.md
│   │   │   │   ├── overview.md
│   │   │   │   └── transports.md
│   │   │   ├── extensions/
│   │   │   │   ├── apps-build.md
│   │   │   │   ├── apps-overview.md
│   │   │   │   ├── auth-enterprise-managed.md
│   │   │   │   ├── auth-oauth-client-credentials.md
│   │   │   │   ├── auth-overview.md
│   │   │   │   ├── client-matrix.md
│   │   │   │   └── overview.md
│   │   │   ├── server/
│   │   │   │   ├── overview.md
│   │   │   │   ├── prompts.md
│   │   │   │   ├── resources.md
│   │   │   │   ├── tools.md
│   │   │   │   └── utilities.md
│   │   │   ├── utils/
│   │   │   │   ├── cancellation.md
│   │   │   │   ├── ping.md
│   │   │   │   ├── progress.md
│   │   │   │   └── tasks.md
│   │   │   ├── architecture.md
│   │   │   ├── key-changes.md
│   │   │   ├── schema-reference.md
│   │   │   └── specification.md
│   │   └── 2026-07-28/
│   │       ├── architecture/
│   │       │   └── index.md
│   │       ├── basic/
│   │       │   ├── authorization/
│   │       │   │   ├── authorization-server-discovery.md
│   │       │   │   ├── client-registration.md
│   │       │   │   ├── index.md
│   │       │   │   └── security-considerations.md
│   │       │   ├── patterns/
│   │       │   │   ├── cancellation.md
│   │       │   │   ├── index.md
│   │       │   │   ├── mrtr.md
│   │       │   │   ├── progress.md
│   │       │   │   └── subscriptions.md
│   │       │   ├── transports/
│   │       │   │   ├── index.md
│   │       │   │   ├── stdio.md
│   │       │   │   └── streamable-http.md
│   │       │   ├── index.md
│   │       │   └── versioning.md
│   │       ├── client/
│   │       │   ├── elicitation.md
│   │       │   ├── roots.md
│   │       │   └── sampling.md
│   │       ├── server/
│   │       │   ├── utilities/
│   │       │   │   ├── caching.md
│   │       │   │   ├── completion.md
│   │       │   │   ├── logging.md
│   │       │   │   └── pagination.md
│   │       │   ├── discover.md
│   │       │   ├── index.md
│   │       │   ├── prompts.md
│   │       │   ├── resource-picker.png
│   │       │   ├── resources.md
│   │       │   ├── slash-command.png
│   │       │   └── tools.md
│   │       ├── changelog.md
│   │       ├── deprecated.md
│   │       ├── index.md
│   │       └── schema.md
│   └── telemetry/
│       ├── dashboards.md
│       ├── mcp-ts-core-dashboard.json
│       └── observability.md
├── examples/
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       ├── code-review.prompt.ts
│   │   │       └── index.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── data-explorer-ui.app-resource.ts
│   │   │       ├── echo.resource.ts
│   │   │       └── index.ts
│   │   ├── tools/
│   │   │   └── definitions/
│   │   │       ├── index.ts
│   │   │       ├── template-cat-fact.tool.ts
│   │   │       ├── template-data-explorer.app-tool.ts
│   │   │       ├── template-echo-message.tool.ts
│   │   │       ├── template-image-test.tool.ts
│   │   │       └── template-madlibs-elicitation.tool.ts
│   │   └── server-instructions.ts
│   ├── duckdb-stub.ts
│   ├── index.ts
│   └── worker.ts
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-export/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-provider/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   ├── tool-defs-analysis/
│   │   └── SKILL.md
│   └── README.md
├── scripts/
│   ├── audit-open-index-signatures.ts
│   ├── build-changelog.ts
│   ├── build-inputs.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── fetch-openapi-spec.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── public-api-contract-update.ts
│   ├── public-api-contract.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   ├── tree.ts
│   ├── update-coverage.ts
│   ├── verify-package.ts
│   └── with-node.ts
├── src/
│   ├── cli/
│   │   ├── app-render.ts
│   │   └── init.ts
│   ├── config/
│   │   ├── appRoot.ts
│   │   ├── envFile.ts
│   │   ├── envIssue.ts
│   │   ├── envValue.ts
│   │   ├── index.ts
│   │   ├── logLevelAlias.ts
│   │   └── parseEnvConfig.ts
│   ├── core/
│   │   ├── usageReporting/
│   │   │   ├── appFrame.ts
│   │   │   ├── fieldPath.ts
│   │   │   ├── installId.ts
│   │   │   ├── usageRecorder.ts
│   │   │   ├── usageReport.ts
│   │   │   ├── usageReporter.ts
│   │   │   └── usageReportingSettings.ts
│   │   ├── app.ts
│   │   ├── context.ts
│   │   ├── gauges.ts
│   │   ├── gcPressure.ts
│   │   ├── index.ts
│   │   ├── serverManifest.ts
│   │   ├── worker.ts
│   │   └── workerEnvBindings.ts
│   ├── linter/
│   │   ├── rules/
│   │   │   ├── definition-rules.ts
│   │   │   ├── enrichment-rules.ts
│   │   │   ├── error-contract-rules.ts
│   │   │   ├── format-parity-rules.ts
│   │   │   ├── handler-body-rules.ts
│   │   │   ├── index.ts
│   │   │   ├── landing-rules.ts
│   │   │   ├── name-rules.ts
│   │   │   ├── next-tool-suggestions-rules.ts
│   │   │   ├── portability-rules.ts
│   │   │   ├── prompt-rules.ts
│   │   │   ├── resource-rules.ts
│   │   │   ├── schema-rules.ts
│   │   │   ├── server-json-rules.ts
│   │   │   ├── source-text.ts
│   │   │   └── tool-rules.ts
│   │   ├── index.ts
│   │   ├── types.ts
│   │   └── validate.ts
│   ├── mcp-server/
│   │   ├── apps/
│   │   │   └── appBuilders.ts
│   │   ├── prompts/
│   │   │   ├── utils/
│   │   │   │   └── promptDefinition.ts
│   │   │   └── prompt-registration.ts
│   │   ├── resources/
│   │   │   ├── utils/
│   │   │   │   ├── resourceDefinition.ts
│   │   │   │   └── resourceHandlerFactory.ts
│   │   │   ├── resource-registration.ts
│   │   │   └── resourceSubscriptions.ts
│   │   ├── tools/
│   │   │   ├── utils/
│   │   │   │   ├── arguments/
│   │   │   │   │   ├── bounds.ts
│   │   │   │   │   ├── index.ts
│   │   │   │   │   ├── issues.ts
│   │   │   │   │   ├── parseToolArguments.ts
│   │   │   │   │   ├── prevalidation.ts
│   │   │   │   │   ├── rejection.ts
│   │   │   │   │   ├── repair.ts
│   │   │   │   │   ├── telemetry.ts
│   │   │   │   │   └── valueRepair.ts
│   │   │   │   ├── deferredSchema.ts
│   │   │   │   ├── disabled-tool.ts
│   │   │   │   ├── headerParam.ts
│   │   │   │   ├── next-tool-suggestions.ts
│   │   │   │   ├── schemaShape.ts
│   │   │   │   ├── strictenRecord.ts
│   │   │   │   ├── toolDefinition.ts
│   │   │   │   ├── toolHandlerFactory.ts
│   │   │   │   ├── toolOutputSchema.ts
│   │   │   │   └── toolResult.ts
│   │   │   └── tool-registration.ts
│   │   ├── transports/
│   │   │   ├── auth/
│   │   │   │   ├── lib/
│   │   │   │   │   ├── authContext.ts
│   │   │   │   │   ├── authTypes.ts
│   │   │   │   │   ├── authUtils.ts
│   │   │   │   │   ├── checkScopes.ts
│   │   │   │   │   └── claimParser.ts
│   │   │   │   ├── strategies/
│   │   │   │   │   ├── authStrategy.ts
│   │   │   │   │   ├── jwtStrategy.ts
│   │   │   │   │   └── oauthStrategy.ts
│   │   │   │   ├── authFactory.ts
│   │   │   │   └── authMiddleware.ts
│   │   │   ├── http/
│   │   │   │   ├── landing-page/
│   │   │   │   │   ├── assets/
│   │   │   │   │   │   ├── script.ts
│   │   │   │   │   │   └── styles.ts
│   │   │   │   │   ├── sections/
│   │   │   │   │   │   ├── connect.ts
│   │   │   │   │   │   ├── extensions.ts
│   │   │   │   │   │   ├── footer.ts
│   │   │   │   │   │   ├── head.ts
│   │   │   │   │   │   ├── header.ts
│   │   │   │   │   │   ├── prompts.ts
│   │   │   │   │   │   ├── resources.ts
│   │   │   │   │   │   └── tools.ts
│   │   │   │   │   ├── access.ts
│   │   │   │   │   ├── clients.ts
│   │   │   │   │   ├── handler.ts
│   │   │   │   │   ├── index.ts
│   │   │   │   │   ├── primitives.ts
│   │   │   │   │   ├── render.ts
│   │   │   │   │   ├── schema.ts
│   │   │   │   │   └── text.ts
│   │   │   │   ├── eventStore.ts
│   │   │   │   ├── httpErrorHandler.ts
│   │   │   │   ├── httpServer.ts
│   │   │   │   ├── httpTransport.ts
│   │   │   │   ├── httpTypes.ts
│   │   │   │   ├── protectedResourceMetadata.ts
│   │   │   │   ├── publicOrigin.ts
│   │   │   │   ├── robotsTxt.ts
│   │   │   │   ├── serverCard.ts
│   │   │   │   ├── sessionIdUtils.ts
│   │   │   │   └── sessionStore.ts
│   │   │   ├── stdio/
│   │   │   │   └── stdioTransport.ts
│   │   │   ├── heartbeat.ts
│   │   │   └── manager.ts
│   │   ├── cacheHints.ts
│   │   ├── failureSeverity.ts
│   │   ├── handlerContext.ts
│   │   ├── inputRequired.ts
│   │   ├── notifications.ts
│   │   ├── outputContract.ts
│   │   ├── protocolError.ts
│   │   ├── sdkLogger.ts
│   │   ├── server.ts
│   │   ├── skills.ts
│   │   └── types.ts
│   ├── services/
│   │   ├── canvas/
│   │   │   ├── core/
│   │   │   │   ├── canvasFactory.ts
│   │   │   │   ├── CanvasInstance.ts
│   │   │   │   ├── CanvasRegistry.ts
│   │   │   │   ├── DataCanvas.ts
│   │   │   │   ├── IDataCanvasProvider.ts
│   │   │   │   ├── rowSource.ts
│   │   │   │   ├── schemaSniffer.ts
│   │   │   │   └── sqlGate.ts
│   │   │   ├── providers/
│   │   │   │   └── duckdb/
│   │   │   │       ├── columnValues.ts
│   │   │   │       ├── duckdbErrors.ts
│   │   │   │       ├── DuckdbProvider.ts
│   │   │   │       ├── exportWriter.ts
│   │   │   │       └── tableWriter.ts
│   │   │   ├── index.ts
│   │   │   ├── spillover.ts
│   │   │   └── types.ts
│   │   ├── graph/
│   │   │   ├── core/
│   │   │   │   ├── GraphService.ts
│   │   │   │   └── IGraphProvider.ts
│   │   │   ├── providers/
│   │   │   └── types.ts
│   │   ├── llm/
│   │   │   ├── core/
│   │   │   │   └── ILlmProvider.ts
│   │   │   └── providers/
│   │   │       └── openrouter.provider.ts
│   │   ├── mirror/
│   │   │   ├── core/
│   │   │   │   ├── defineMirror.ts
│   │   │   │   └── runner.ts
│   │   │   ├── sqlite/
│   │   │   │   ├── handle.ts
│   │   │   │   ├── schema.ts
│   │   │   │   └── sqliteMirrorStore.ts
│   │   │   ├── index.ts
│   │   │   └── types.ts
│   │   ├── speech/
│   │   │   ├── core/
│   │   │   │   ├── ISpeechProvider.ts
│   │   │   │   ├── speechMetrics.ts
│   │   │   │   └── SpeechService.ts
│   │   │   ├── providers/
│   │   │   │   ├── elevenlabs.provider.ts
│   │   │   │   └── whisper.provider.ts
│   │   │   └── types.ts
│   │   └── index.ts
│   ├── storage/
│   │   ├── core/
│   │   │   ├── IStorageProvider.ts
│   │   │   ├── providerHelpers.ts
│   │   │   ├── storageFactory.ts
│   │   │   ├── StorageService.ts
│   │   │   └── storageValidation.ts
│   │   └── providers/
│   │       ├── cloudflare/
│   │       │   ├── d1Provider.ts
│   │       │   ├── kvProvider.ts
│   │       │   └── r2Provider.ts
│   │       ├── fileSystem/
│   │       │   └── fileSystemProvider.ts
│   │       ├── inMemory/
│   │       │   └── inMemoryProvider.ts
│   │       └── supabase/
│   │           ├── supabase.types.ts
│   │           └── supabaseProvider.ts
│   ├── testing/
│   │   ├── apps/
│   │   │   ├── browser.ts
│   │   │   ├── cdp-pipe.ts
│   │   │   ├── csp.ts
│   │   │   ├── host-pages.ts
│   │   │   ├── index.ts
│   │   │   ├── partial-json.ts
│   │   │   └── run.ts
│   │   ├── fuzz.ts
│   │   ├── index.ts
│   │   └── vitest.ts
│   ├── types-global/
│   │   └── errors.ts
│   ├── utils/
│   │   ├── cache/
│   │   │   ├── boundedCache.ts
│   │   │   ├── cacheUsage.ts
│   │   │   └── estimateHeapBytes.ts
│   │   ├── formatting/
│   │   │   ├── codeSpan.ts
│   │   │   ├── diffFormatter.ts
│   │   │   ├── html.ts
│   │   │   ├── index.ts
│   │   │   ├── markdownBuilder.ts
│   │   │   ├── markdownInline.ts
│   │   │   ├── partialResult.ts
│   │   │   ├── sentence.ts
│   │   │   ├── tableFormatter.ts
│   │   │   └── treeFormatter.ts
│   │   ├── internal/
│   │   │   ├── error-handler/
│   │   │   │   ├── defaultRecovery.ts
│   │   │   │   ├── errorHandler.ts
│   │   │   │   ├── helpers.ts
│   │   │   │   ├── mappings.ts
│   │   │   │   └── types.ts
│   │   │   ├── boundedProjection.ts
│   │   │   ├── encoding.ts
│   │   │   ├── expirySweep.ts
│   │   │   ├── jsonByteLength.ts
│   │   │   ├── lazyImport.ts
│   │   │   ├── logger.ts
│   │   │   ├── logValue.ts
│   │   │   ├── observabilityCap.ts
│   │   │   ├── performance.ts
│   │   │   ├── refusalLog.ts
│   │   │   ├── requestContext.ts
│   │   │   ├── runtime.ts
│   │   │   ├── startupBanner.ts
│   │   │   ├── stdioLogSink.ts
│   │   │   ├── telemetryMessages.ts
│   │   │   └── versionTriple.ts
│   │   ├── metrics/
│   │   │   └── tokenCounter.ts
│   │   ├── network/
│   │   │   ├── fetchWithTimeout.ts
│   │   │   ├── httpError.ts
│   │   │   ├── pacer.ts
│   │   │   ├── responseBody.ts
│   │   │   ├── responseDecoding.ts
│   │   │   ├── retry.ts
│   │   │   ├── retryAfter.ts
│   │   │   └── upstreamRecovery.ts
│   │   ├── overflow/
│   │   │   └── outlineOnOverflow.ts
│   │   ├── pagination/
│   │   │   └── pagination.ts
│   │   ├── parsing/
│   │   │   ├── csvParser.ts
│   │   │   ├── dateParser.ts
│   │   │   ├── frontmatterParser.ts
│   │   │   ├── htmlExtractor.ts
│   │   │   ├── index.ts
│   │   │   ├── inputBudget.ts
│   │   │   ├── jsonParser.ts
│   │   │   ├── pdfParser.ts
│   │   │   ├── thinkBlock.ts
│   │   │   ├── xmlParser.ts
│   │   │   └── yamlParser.ts
│   │   ├── scheduling/
│   │   │   └── scheduler.ts
│   │   ├── security/
│   │   │   ├── idGenerator.ts
│   │   │   ├── index.ts
│   │   │   ├── rateLimiter.ts
│   │   │   ├── sanitization.ts
│   │   │   └── sensitiveFields.ts
│   │   ├── telemetry/
│   │   │   ├── apiCopyCheck.ts
│   │   │   ├── attributes.ts
│   │   │   ├── histogramBounds.ts
│   │   │   ├── instrumentation.ts
│   │   │   ├── metrics.ts
│   │   │   ├── sdkSpanProcessor.ts
│   │   │   └── trace.ts
│   │   ├── types/
│   │   │   ├── guards.ts
│   │   │   └── index.ts
│   │   └── index.ts
│   └── index.ts
├── templates/
│   ├── .claude-plugin/
│   │   └── plugin.json
│   ├── .codex-plugin/
│   │   ├── mcp.json
│   │   └── plugin.json
│   ├── .github/
│   │   ├── ISSUE_TEMPLATE/
│   │   │   ├── bug_report.yml
│   │   │   ├── config.yml
│   │   │   └── feature_request.yml
│   │   ├── workflows/
│   │   │   └── codeql.yml
│   │   ├── CODE_OF_CONDUCT.md
│   │   ├── CONTRIBUTING.md
│   │   └── SECURITY.md
│   ├── .vscode/
│   │   ├── extensions.json
│   │   └── settings.json
│   ├── changelog/
│   │   └── template.md
│   ├── src/
│   │   ├── mcp-server/
│   │   │   ├── prompts/
│   │   │   │   └── definitions/
│   │   │   │       └── echo.prompt.ts
│   │   │   ├── resources/
│   │   │   │   └── definitions/
│   │   │   │       ├── echo-app-ui.app-resource.ts
│   │   │   │       └── echo.resource.ts
│   │   │   └── tools/
│   │   │       └── definitions/
│   │   │           ├── echo-app.app-tool.ts
│   │   │           └── echo.tool.ts
│   │   └── index.ts
│   ├── tests/
│   │   ├── fuzz/
│   │   │   └── echo-tool.fuzz.test.ts
│   │   ├── integration/
│   │   │   └── echo-contract.int.test.ts
│   │   ├── prompts/
│   │   │   └── echo.prompt.test.ts
│   │   ├── resources/
│   │   │   └── echo.resource.test.ts
│   │   ├── smoke/
│   │   │   └── definitions.smoke.test.ts
│   │   └── tools/
│   │       └── echo.tool.test.ts
│   ├── _.dockerignore
│   ├── _.gitattributes
│   ├── _.gitignore
│   ├── _.mcpbignore
│   ├── _bunfig.toml
│   ├── _tsconfig.build.json
│   ├── _tsconfig.json
│   ├── _tsconfig.scripts.json
│   ├── .env.example
│   ├── AGENTS.md
│   ├── biome.template.json
│   ├── CLAUDE.md
│   ├── devcheck.config.json
│   ├── Dockerfile
│   ├── LICENSE
│   ├── manifest.json
│   ├── mcp.json
│   ├── package.json
│   ├── plugin.json
│   ├── server.json
│   └── vitest.config.ts
├── tests/
│   ├── benchmarks/
│   │   ├── harness/
│   │   │   ├── environment.ts
│   │   │   ├── options.ts
│   │   │   ├── provenance.ts
│   │   │   ├── setup.ts
│   │   │   └── workload.ts
│   │   ├── io/
│   │   │   ├── harness/
│   │   │   │   ├── mcp-request.ts
│   │   │   │   ├── measure.ts
│   │   │   │   ├── report.ts
│   │   │   │   ├── setup.ts
│   │   │   │   └── transport-workloads.ts
│   │   │   ├── http.perf.test.ts
│   │   │   ├── native.perf.test.ts
│   │   │   └── worker.perf.test.ts
│   │   ├── micro/
│   │   │   ├── json-byte-length.bench.ts
│   │   │   ├── rate-limiter.bench.ts
│   │   │   ├── storage.bench.ts
│   │   │   └── tool-pipeline.bench.ts
│   │   └── README.md
│   ├── compliance/
│   │   ├── storage-provider.test.ts
│   │   └── storage-provider.ts
│   ├── config/
│   │   ├── vitest.benchmark.ts
│   │   ├── vitest.integration.ts
│   │   ├── vitest.leak-sentinels.ts
│   │   ├── vitest.leaks.ts
│   │   ├── vitest.package.ts
│   │   ├── vitest.performance.ts
│   │   ├── vitest.soak.ts
│   │   ├── vitest.worker-bundle.ts
│   │   └── vitest.worker.ts
│   ├── contract/
│   │   ├── pins/
│   │   │   ├── calls.templates.json5
│   │   │   ├── eras.2026-07-28.json5
│   │   │   ├── eras.calls.2026-07-28.json5
│   │   │   ├── purpose.2025-11-25.json5
│   │   │   ├── templates.2025-11-25.json5
│   │   │   ├── validation.defaults.json5
│   │   │   └── validation.switches-off.json5
│   │   ├── calls.test.ts
│   │   ├── eras.test.ts
│   │   ├── fixtures.ts
│   │   ├── harness.ts
│   │   ├── pins.test.ts
│   │   ├── README.md
│   │   ├── surfaces.test.ts
│   │   └── validation.test.ts
│   ├── fixtures/
│   │   ├── auth-scoped-server.js
│   │   ├── canvas-capacity-server.js
│   │   ├── failure-payload-server.js
│   │   ├── http-protocol-session-server.js
│   │   ├── load-http-server.js
│   │   ├── load-tools.js
│   │   ├── load-worker.js
│   │   ├── logger-close-server.js
│   │   ├── logger-levels.js
│   │   ├── mcp-app-render-server.js
│   │   ├── mcp-app-server.js
│   │   ├── session-mode-server.js
│   │   ├── soak-http-server.js
│   │   ├── stdio-inflight-server.js
│   │   ├── stdio-log-server.js
│   │   ├── stdio-wire-server.js
│   │   ├── teardown-server.js
│   │   └── worker-runtime.fixture.ts
│   ├── fuzz/
│   │   ├── definition-fuzz.test.ts
│   │   ├── error-handler.fuzz.test.ts
│   │   ├── formatters.fuzz.test.ts
│   │   ├── resource-handler-pipeline.fuzz.test.ts
│   │   ├── session-store.fuzz.test.ts
│   │   ├── session-store.model.fuzz.test.ts
│   │   ├── sql-gate.fuzz.test.ts
│   │   └── tool-handler-pipeline.fuzz.test.ts
│   ├── helpers/
│   │   ├── commonmark.ts
│   │   ├── context-helpers.ts
│   │   ├── cpu-time.ts
│   │   ├── default-server-mcp.ts
│   │   ├── fixtures.ts
│   │   ├── http-helpers.ts
│   │   ├── index.ts
│   │   ├── matchers.ts
│   │   ├── metric-reader.ts
│   │   ├── node-http.ts
│   │   ├── oauth-jwks-fixture.ts
│   │   ├── server-context.ts
│   │   ├── server-process.ts
│   │   ├── source-hooks.ts
│   │   ├── standalone-worker.ts
│   │   ├── stdio-session.ts
│   │   └── tool-result.ts
│   ├── integration/
│   │   ├── bad-env-import.int.test.ts
│   │   ├── cache-hints.int.test.ts
│   │   ├── canvas-capacity.int.test.ts
│   │   ├── completions.int.test.ts
│   │   ├── env-file.int.test.ts
│   │   ├── http-auth-sessions.test.ts
│   │   ├── http-auth.test.ts
│   │   ├── http-authz.e2e.test.ts
│   │   ├── http-body-disconnect.int.test.ts
│   │   ├── http-protocol-session.int.test.ts
│   │   ├── http-sessions.test.ts
│   │   ├── http-shutdown-drain.int.test.ts
│   │   ├── http-sse-abort.int.test.ts
│   │   ├── http-storage-security.int.test.ts
│   │   ├── http-transport.int.test.ts
│   │   ├── http.test.ts
│   │   ├── input-prevalidation.int.test.ts
│   │   ├── logger-sinks.int.test.ts
│   │   ├── logger.int.test.ts
│   │   ├── mcp-apps-render.int.test.ts
│   │   ├── mcp-apps.int.test.ts
│   │   ├── modern-notifications.int.test.ts
│   │   ├── multi-round-trip.int.test.ts
│   │   ├── oauth-jwks.int.test.ts
│   │   ├── otel-stdio.int.test.ts
│   │   ├── package-consumer.int.test.ts
│   │   ├── public-api-contract.int.test.ts
│   │   ├── server-identity.int.test.ts
│   │   ├── session-mode-option.int.test.ts
│   │   ├── setup.ts
│   │   ├── shutdown-signals.int.test.ts
│   │   ├── skills.int.test.ts
│   │   ├── stdio.test.ts
│   │   ├── tool-failure-payload.int.test.ts
│   │   ├── union-input.int.test.ts
│   │   ├── usage-reporting.int.test.ts
│   │   ├── wire-conformance.int.test.ts
│   │   └── x-mcp-header.int.test.ts
│   ├── leaks/
│   │   ├── harness/
│   │   │   ├── evidence.ts
│   │   │   ├── observer.ts
│   │   │   ├── pool.ts
│   │   │   ├── process.ts
│   │   │   ├── reporter.ts
│   │   │   └── runner.ts
│   │   ├── probes/
│   │   │   ├── descendant.mjs
│   │   │   ├── native-lifetime.mjs
│   │   │   └── sentinel.test.ts
│   │   ├── README.md
│   │   └── run.ts
│   ├── smoke/
│   │   ├── prompts/
│   │   │   └── code-review.prompt.test.ts
│   │   ├── resources/
│   │   │   ├── data-explorer-ui.app-resource.test.ts
│   │   │   └── echo.resource.test.ts
│   │   ├── services/
│   │   │   ├── canvas-duckdb.test.ts
│   │   │   ├── canvas-error-surfaces.test.ts
│   │   │   ├── canvas-gate-bypass.test.ts
│   │   │   ├── canvas-scratch.test.ts
│   │   │   ├── canvas-shared.test.ts
│   │   │   ├── canvas-spillover.test.ts
│   │   │   └── canvas-timezone-child.ts
│   │   ├── tools/
│   │   │   ├── template-cat-fact.tool.test.ts
│   │   │   ├── template-data-explorer.app-tool.test.ts
│   │   │   ├── template-echo-message.tool.test.ts
│   │   │   ├── template-image-test.tool.test.ts
│   │   │   └── template-madlibs-elicitation.tool.test.ts
│   │   ├── examples-registry.test.ts
│   │   └── templates-lint.test.ts
│   ├── soak/
│   │   └── http-memory.soak.test.ts
│   ├── types/
│   │   ├── canvas-describe.test-d.ts
│   │   ├── canvas-spillover.test-d.ts
│   │   ├── context-helpers.test-d.ts
│   │   ├── error-contract.test-d.ts
│   │   ├── fetch-mock.test-d.ts
│   │   ├── handler-context.test-d.ts
│   │   ├── mock-context.test-d.ts
│   │   ├── request-context.test-d.ts
│   │   ├── resource-builder.test-d.ts
│   │   ├── retry.test-d.ts
│   │   ├── tool-builder.test-d.ts
│   │   ├── tool-contract-suite.test-d.ts
│   │   └── worker-handler.test-d.ts
│   ├── unit/
│   │   ├── cli/
│   │   │   ├── app-render.test.ts
│   │   │   └── init.test.ts
│   │   ├── config/
│   │   │   ├── appRoot.test.ts
│   │   │   ├── consumerIdentity.test.ts
│   │   │   ├── index.test.ts
│   │   │   ├── logLevelAlias.test.ts
│   │   │   └── parseEnvConfig.test.ts
│   │   ├── core/
│   │   │   ├── usageReporting/
│   │   │   │   ├── appFrame.test.ts
│   │   │   │   ├── fieldPath.test.ts
│   │   │   │   ├── installId.test.ts
│   │   │   │   ├── sentinel.test.ts
│   │   │   │   ├── usageFixtures.ts
│   │   │   │   ├── usageRecorder.test.ts
│   │   │   │   ├── usageReport.test.ts
│   │   │   │   ├── usageReporter.inflight.test.ts
│   │   │   │   ├── usageReporter.test.ts
│   │   │   │   └── usageReportingSettings.test.ts
│   │   │   ├── app.compose.test.ts
│   │   │   ├── app.dotenv.test.ts
│   │   │   ├── app.sessionMode.test.ts
│   │   │   ├── app.test.ts
│   │   │   ├── app.usageReporting.test.ts
│   │   │   ├── context-state-bounds.test.ts
│   │   │   ├── context-wire-level.test.ts
│   │   │   ├── context.test.ts
│   │   │   ├── gauges.test.ts
│   │   │   ├── gcPressure.test.ts
│   │   │   ├── serverManifest.test.ts
│   │   │   └── worker.test.ts
│   │   ├── helpers/
│   │   │   ├── matchers.test.ts
│   │   │   └── server-process.test.ts
│   │   ├── linter/
│   │   │   ├── enrichment-rules.test.ts
│   │   │   ├── error-contract-rules.test.ts
│   │   │   ├── format-parity-enum.test.ts
│   │   │   ├── format-parity-rules.test.ts
│   │   │   ├── handler-body-rules.test.ts
│   │   │   ├── landing-rules.test.ts
│   │   │   ├── name-rules.test.ts
│   │   │   ├── next-tool-suggestions-rules.test.ts
│   │   │   ├── portability-rules.test.ts
│   │   │   ├── prompt-rules.test.ts
│   │   │   ├── resource-rules.test.ts
│   │   │   ├── schema-rules.test.ts
│   │   │   ├── server-json-rules.test.ts
│   │   │   ├── source-text.test.ts
│   │   │   ├── tool-rules.test.ts
│   │   │   └── validate.test.ts
│   │   ├── mcp-server/
│   │   │   ├── apps/
│   │   │   │   └── appBuilders.test.ts
│   │   │   ├── prompts/
│   │   │   │   ├── utils/
│   │   │   │   │   └── promptDefinition.test.ts
│   │   │   │   └── prompt-registration.test.ts
│   │   │   ├── resources/
│   │   │   │   ├── utils/
│   │   │   │   │   ├── resourceDefinition.test.ts
│   │   │   │   │   └── resourceHandlerFactory.test.ts
│   │   │   │   └── resource-registration.test.ts
│   │   │   ├── tools/
│   │   │   │   ├── utils/
│   │   │   │   │   ├── arguments/
│   │   │   │   │   │   └── parseToolArguments.test.ts
│   │   │   │   │   ├── deferredSchema.test.ts
│   │   │   │   │   ├── header-param.test.ts
│   │   │   │   │   ├── renderToolContent.test.ts
│   │   │   │   │   ├── schemaShape.test.ts
│   │   │   │   │   ├── toolDefinition.test.ts
│   │   │   │   │   ├── toolHandlerFactory.failurePayload.test.ts
│   │   │   │   │   ├── toolHandlerFactory.rejectionRecords.test.ts
│   │   │   │   │   ├── toolHandlerFactory.telemetry.test.ts
│   │   │   │   │   ├── toolHandlerFactory.test.ts
│   │   │   │   │   ├── toolHandlerFactory.unreadableErrors.test.ts
│   │   │   │   │   ├── toolHandlerFactory.usageReporting.test.ts
│   │   │   │   │   └── toolHandlerFactory.usageSentinel.test.ts
│   │   │   │   ├── content.test.ts
│   │   │   │   ├── disabled-tool.test.ts
│   │   │   │   ├── enrichment.test.ts
│   │   │   │   ├── error-data-context.test.ts
│   │   │   │   ├── tool-registration.lifecycle.test.ts
│   │   │   │   └── tool-registration.test.ts
│   │   │   ├── transports/
│   │   │   │   ├── auth/
│   │   │   │   │   ├── lib/
│   │   │   │   │   │   ├── authUtils.test.ts
│   │   │   │   │   │   ├── checkScopes.test.ts
│   │   │   │   │   │   └── claimParser.test.ts
│   │   │   │   │   ├── strategies/
│   │   │   │   │   │   ├── jwtStrategy.mocked.test.ts
│   │   │   │   │   │   ├── jwtStrategy.test.ts
│   │   │   │   │   │   └── oauthStrategy.test.ts
│   │   │   │   │   ├── authFactory.test.ts
│   │   │   │   │   ├── authMiddleware.metrics.test.ts
│   │   │   │   │   └── authMiddleware.test.ts
│   │   │   │   ├── http/
│   │   │   │   │   ├── landing-page/
│   │   │   │   │   │   ├── schema.test.ts
│   │   │   │   │   │   ├── script.test.ts
│   │   │   │   │   │   └── text.test.ts
│   │   │   │   │   ├── eventStore.test.ts
│   │   │   │   │   ├── httpErrorHandler.test.ts
│   │   │   │   │   ├── httpTransport.lifecycle.test.ts
│   │   │   │   │   ├── httpTransport.test.ts
│   │   │   │   │   ├── landing-page.test.ts
│   │   │   │   │   ├── protectedResourceMetadata.test.ts
│   │   │   │   │   ├── publicOrigin.test.ts
│   │   │   │   │   ├── robotsTxt.test.ts
│   │   │   │   │   ├── serverCard.test.ts
│   │   │   │   │   ├── sessionIdUtils.runtime.test.ts
│   │   │   │   │   ├── sessionIdUtils.test.ts
│   │   │   │   │   ├── sessionStore.metrics.test.ts
│   │   │   │   │   └── sessionStore.test.ts
│   │   │   │   ├── stdio/
│   │   │   │   │   └── stdioTransport.test.ts
│   │   │   │   ├── heartbeat.test.ts
│   │   │   │   └── manager.test.ts
│   │   │   ├── handlerContext.test.ts
│   │   │   ├── inputRequired.serving.test.ts
│   │   │   ├── inputRequired.test.ts
│   │   │   ├── notifications.test.ts
│   │   │   ├── protocolError.test.ts
│   │   │   ├── server.test.ts
│   │   │   ├── skills.test.ts
│   │   │   └── unserializableErrorData.wire.test.ts
│   │   ├── packaging/
│   │   │   ├── dependency-ranges.test.ts
│   │   │   ├── dockerfile.test.ts
│   │   │   ├── export-map.test.ts
│   │   │   ├── optional-peer-deps.test.ts
│   │   │   ├── shared-biome-config.test.ts
│   │   │   ├── tsconfig-base.test.ts
│   │   │   └── type-environment-isolation.test.ts
│   │   ├── public-api/
│   │   │   └── type-contract.test.ts
│   │   ├── scripts/
│   │   │   ├── audit-open-index-signatures.test.ts
│   │   │   ├── build-changelog.test.ts
│   │   │   ├── build-project-resolution.test.ts
│   │   │   ├── check-dependency-specifiers.test.ts
│   │   │   ├── check-docs-sync.test.ts
│   │   │   ├── check-framework-antipatterns.test.ts
│   │   │   ├── check-skill-versions.test.ts
│   │   │   ├── check-skills-sync.test.ts
│   │   │   ├── clean-buildinfo.test.ts
│   │   │   ├── clean-mcpb.test.ts
│   │   │   ├── devcheck-args.test.ts
│   │   │   ├── devcheck-audit-classifier.test.ts
│   │   │   ├── devcheck-gate-semantics.test.ts
│   │   │   ├── devcheck-git-guard.test.ts
│   │   │   ├── devcheck-git-scans.test.ts
│   │   │   ├── devcheck-outdated-alias.test.ts
│   │   │   ├── devcheck-packaging-gate.test.ts
│   │   │   ├── devcheck-warning-rendering.test.ts
│   │   │   ├── devcheck-worker-tsconfig.test.ts
│   │   │   ├── husky-pre-commit.test.ts
│   │   │   ├── install-otel.test.ts
│   │   │   ├── lint-mcp.test.ts
│   │   │   ├── lint-packaging.test.ts
│   │   │   ├── release-github.test.ts
│   │   │   ├── shipped-scripts.test.ts
│   │   │   └── tree.test.ts
│   │   ├── services/
│   │   │   ├── canvas/
│   │   │   │   ├── appendValueCoerce.test.ts
│   │   │   │   ├── canvasFactory.test.ts
│   │   │   │   ├── CanvasRegistry.test.ts
│   │   │   │   ├── classifyDuckdbError.test.ts
│   │   │   │   ├── DataCanvas.test.ts
│   │   │   │   ├── duckdbTempRoot.test.ts
│   │   │   │   ├── exportWriter.test.ts
│   │   │   │   ├── rowSource.test.ts
│   │   │   │   ├── schemaSniffer.test.ts
│   │   │   │   ├── spillover.test.ts
│   │   │   │   ├── sqlGate.test.ts
│   │   │   │   └── toBigInt.test.ts
│   │   │   ├── graph/
│   │   │   │   └── core/
│   │   │   │       ├── GraphService.metrics.test.ts
│   │   │   │       └── GraphService.test.ts
│   │   │   ├── llm/
│   │   │   │   ├── core/
│   │   │   │   └── providers/
│   │   │   │       ├── openrouter.provider.metrics.test.ts
│   │   │   │       ├── openrouter.provider.missingPeer.test.ts
│   │   │   │       └── openrouter.provider.test.ts
│   │   │   ├── mirror/
│   │   │   │   ├── defineMirror.test.ts
│   │   │   │   ├── handle.test.ts
│   │   │   │   ├── mirror-process-child.ts
│   │   │   │   ├── mirror-process.ts
│   │   │   │   ├── runner.test.ts
│   │   │   │   ├── schema.test.ts
│   │   │   │   ├── sqliteMirrorStore.test.ts
│   │   │   │   └── storeFailureWire.test.ts
│   │   │   └── speech/
│   │   │       ├── core/
│   │   │       │   ├── speechMetrics.test.ts
│   │   │       │   └── SpeechService.test.ts
│   │   │       └── providers/
│   │   │           ├── elevenlabs.provider.test.ts
│   │   │           ├── whisper.provider.http.test.ts
│   │   │           └── whisper.provider.test.ts
│   │   ├── skills/
│   │   │   └── field-test-helper.test.ts
│   │   ├── storage/
│   │   │   ├── core/
│   │   │   │   ├── providerHelpers.test.ts
│   │   │   │   ├── storageFactory.test.ts
│   │   │   │   ├── storageValidation.lifecycle.test.ts
│   │   │   │   └── storageValidation.test.ts
│   │   │   ├── providers/
│   │   │   │   ├── cloudflare/
│   │   │   │   │   ├── d1Provider.test.ts
│   │   │   │   │   ├── kvProvider.test.ts
│   │   │   │   │   └── r2Provider.test.ts
│   │   │   │   ├── fileSystem/
│   │   │   │   │   ├── fileSystemProvider.failureWire.test.ts
│   │   │   │   │   └── fileSystemProvider.test.ts
│   │   │   │   ├── inMemory/
│   │   │   │   │   └── inMemoryProvider.test.ts
│   │   │   │   └── supabase/
│   │   │   │       └── supabaseProvider.test.ts
│   │   │   ├── StorageService.boundaries.test.ts
│   │   │   ├── StorageService.metrics.test.ts
│   │   │   └── StorageService.test.ts
│   │   ├── testing/
│   │   │   ├── apps/
│   │   │   │   ├── browser.test.ts
│   │   │   │   ├── cdp-pipe.test.ts
│   │   │   │   ├── csp.test.ts
│   │   │   │   ├── fake-host.ts
│   │   │   │   ├── host-pages.test.ts
│   │   │   │   ├── missing-peer.test.ts
│   │   │   │   ├── partial-json.test.ts
│   │   │   │   ├── run.test.ts
│   │   │   │   └── stand-in-process.ts
│   │   │   ├── exports.test.ts
│   │   │   ├── fuzz-branches.test.ts
│   │   │   ├── fuzz-contract-regressions.test.ts
│   │   │   ├── input-required.test.ts
│   │   │   ├── io-measure.test.ts
│   │   │   ├── leak-gate.test.ts
│   │   │   ├── mockContext.test.ts
│   │   │   ├── mockContextFidelity.test.ts
│   │   │   ├── mockContextState.test.ts
│   │   │   ├── run-tool-contract-parity.test.ts
│   │   │   ├── test-kit.test.ts
│   │   │   ├── tool-contract-suite-failures.test.ts
│   │   │   ├── tool-contract-suite.test.ts
│   │   │   └── vitest.test.ts
│   │   ├── types-global/
│   │   │   └── errors.test.ts
│   │   └── utils/
│   │       ├── cache/
│   │       │   ├── boundedCache.test.ts
│   │       │   ├── cacheUsage.test.ts
│   │       │   └── estimateHeapBytes.test.ts
│   │       ├── formatting/
│   │       │   ├── diffFormatter.branches.test.ts
│   │       │   ├── diffFormatter.test.ts
│   │       │   ├── html.test.ts
│   │       │   ├── markdownBuilder.test.ts
│   │       │   ├── markdownInline.test.ts
│   │       │   ├── partialResult.test.ts
│   │       │   ├── tableFormatter.test.ts
│   │       │   └── treeFormatter.test.ts
│   │       ├── internal/
│   │       │   ├── error-handler/
│   │       │   │   ├── defaultRecovery.test.ts
│   │       │   │   ├── errorHandler.test.ts
│   │       │   │   ├── errorHandler.writtenRecords.test.ts
│   │       │   │   ├── formatZodErrorMessage.wire.test.ts
│   │       │   │   ├── helpers.test.ts
│   │       │   │   └── mappings.test.ts
│   │       │   ├── encoding.test.ts
│   │       │   ├── errorHandler.metrics.test.ts
│   │       │   ├── errorHandler.unit.test.ts
│   │       │   ├── execution-span-context.test.ts
│   │       │   ├── expirySweep.test.ts
│   │       │   ├── jsonByteLength.test.ts
│   │       │   ├── lazyImport.test.ts
│   │       │   ├── logger.fileSinks.test.ts
│   │       │   ├── logger.preInit.test.ts
│   │       │   ├── logger.test.ts
│   │       │   ├── logger.transports.test.ts
│   │       │   ├── logger.writtenRecords.test.ts
│   │       │   ├── observabilityCap.test.ts
│   │       │   ├── performance.nowMs.test.ts
│   │       │   ├── performance.test.ts
│   │       │   ├── requestContext.test.ts
│   │       │   ├── runtime.test.ts
│   │       │   ├── startupBanner.test.ts
│   │       │   └── stdioLogSink.test.ts
│   │       ├── metrics/
│   │       │   └── tokenCounter.test.ts
│   │       ├── network/
│   │       │   ├── fetchWithTimeout.bodyDeadline.test.ts
│   │       │   ├── fetchWithTimeout.loopback.test.ts
│   │       │   ├── fetchWithTimeout.metrics.test.ts
│   │       │   ├── fetchWithTimeout.test.ts
│   │       │   ├── httpError.test.ts
│   │       │   ├── pacer.test.ts
│   │       │   ├── responseBody.test.ts
│   │       │   ├── responseDecoding.test.ts
│   │       │   ├── retry.test.ts
│   │       │   ├── retryAfter.test.ts
│   │       │   └── upstreamRecovery.test.ts
│   │       ├── overflow/
│   │       │   └── outlineOnOverflow.test.ts
│   │       ├── pagination/
│   │       │   └── index.test.ts
│   │       ├── parsing/
│   │       │   ├── csvParser.test.ts
│   │       │   ├── dateParser.test.ts
│   │       │   ├── frontmatterParser.test.ts
│   │       │   ├── htmlExtractor.branches.test.ts
│   │       │   ├── htmlExtractor.test.ts
│   │       │   ├── inputBudget.test.ts
│   │       │   ├── inputBudgetDependencies.test.ts
│   │       │   ├── jsonParser.test.ts
│   │       │   ├── missingPeer.test.ts
│   │       │   ├── pdfParser.branches.test.ts
│   │       │   ├── pdfParser.imageCap.test.ts
│   │       │   ├── pdfParser.test.ts
│   │       │   ├── thinkBlock.test.ts
│   │       │   ├── xmlParser.test.ts
│   │       │   └── yamlParser.test.ts
│   │       ├── scheduling/
│   │       │   ├── scheduler.runtime.test.ts
│   │       │   └── scheduler.test.ts
│   │       ├── security/
│   │       │   ├── idGenerator.test.ts
│   │       │   ├── rateLimiter.bounds.test.ts
│   │       │   ├── rateLimiter.metrics.test.ts
│   │       │   ├── rateLimiter.test.ts
│   │       │   ├── sanitization.property.test.ts
│   │       │   ├── sanitization.test.ts
│   │       │   └── sensitiveFields.test.ts
│   │       ├── telemetry/
│   │       │   ├── apiCopyCheck.test.ts
│   │       │   ├── attributes.test.ts
│   │       │   ├── histogramBounds.test.ts
│   │       │   ├── instrumentation.lifecycle.test.ts
│   │       │   ├── metrics.test.ts
│   │       │   ├── sdkSpanProcessor.test.ts
│   │       │   └── trace.test.ts
│   │       └── types/
│   │           └── guards.test.ts
│   ├── worker/
│   │   ├── bounded-cache.worker.test.ts
│   │   ├── create-worker-handler.worker.test.ts
│   │   ├── encoding.worker.test.ts
│   │   ├── fetch-with-timeout.worker.test.ts
│   │   ├── lifecycle-failures.worker.test.ts
│   │   ├── logger-shutdown.worker.test.ts
│   │   ├── pdf-text.worker.test.ts
│   │   ├── request-state.worker.test.ts
│   │   ├── sanitization.worker.test.ts
│   │   ├── storage-d1.worker.test.ts
│   │   ├── storage-failures.worker.test.ts
│   │   ├── storage-provider-compliance.worker.test.ts
│   │   ├── storage-r2.worker.test.ts
│   │   ├── tenant-default.worker.test.ts
│   │   ├── tool-failure-payload.worker.test.ts
│   │   ├── wire-contract.worker.test.ts
│   │   └── wire-helpers.ts
│   ├── worker-bundle/
│   │   └── startup.test.ts
│   └── setup.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .markdownlint.jsonc
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── package.json
├── README.md
├── server.json
├── tsconfig.json
├── tsdoc.json
├── typedoc.json
├── vitest.config.base.mjs
├── vitest.config.ts
└── wrangler.jsonc
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
