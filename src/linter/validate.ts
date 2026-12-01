/**
 * @fileoverview Core validation engine for MCP definitions.
 * Runs all lint rules against tool, resource, and prompt definitions
 * and produces a structured `LintReport`.
 * @module src/linter/validate
 */

import { invalidDefinitionEntry, isDefinitionObject } from './rules/definition-rules.js';
import { lintCappedListTruncation, type TruncationOptions } from './rules/enrichment-rules.js';
import { lintLandingConfig } from './rules/landing-rules.js';
import { checkDuplicateNames } from './rules/name-rules.js';
import { lintNextToolSuggestionsShape } from './rules/next-tool-suggestions-rules.js';
import { DEFAULT_FORMAT_ALLOWLIST, type PortabilityOptions } from './rules/portability-rules.js';
import { lintPromptDefinition } from './rules/prompt-rules.js';
import { lintResourceDefinition } from './rules/resource-rules.js';
import { lintServerJson } from './rules/server-json-rules.js';
import {
  type CanvasOptions,
  lintAppToolResourcePairing,
  lintCanvasConsumerPairing,
  lintToolDefinition,
} from './rules/tool-rules.js';
import type { LintDiagnostic, LintInput, LintReport } from './types.js';

/** Where the rule reference lives. Appended to every diagnostic message. */
const SKILL_REFERENCE_PATH = 'framework-skills/api-linter/SKILL.md';

/**
 * Maps a rule ID to its anchor in the api-linter skill doc. Most rules have
 * a per-rule sub-header whose auto-generated anchor matches the rule ID. The
 * server.json family (~40 rules) is documented in a single tabular section,
 * so every `server-json-*` rule points to that section.
 */
function ruleAnchor(rule: string): string {
  return rule.startsWith('server-json-') ? 'server-json-rules' : rule;
}

/**
 * Resolves portability options: explicit `input.portability` wins, otherwise
 * the `MCP_LINT_PORTABILITY=strict` env var promotes opt-in rules. The format
 * allowlist falls back to the default (OpenAI's nine) when not provided.
 */
function resolvePortabilityOptions(input: LintInput): PortabilityOptions {
  const portability: 'strict' | undefined =
    input.portability ??
    (typeof process !== 'undefined' && process.env?.MCP_LINT_PORTABILITY === 'strict'
      ? 'strict'
      : undefined);
  const formatAllowlist =
    input.formatAllowlist === undefined
      ? DEFAULT_FORMAT_ALLOWLIST
      : input.formatAllowlist instanceof Set
        ? input.formatAllowlist
        : new Set(input.formatAllowlist);
  return portability ? { portability, formatAllowlist } : { formatAllowlist };
}

/**
 * Resolves a name-list rule option: the programmatic value wins; otherwise a
 * CSV env var, where the literal `false` disables the rule and an empty or
 * unset value leaves the rule at its default.
 */
function resolveNameList(
  programmatic: readonly string[] | false | undefined,
  envVar: 'MCP_LINT_CANVAS_CONSUMERS' | 'MCP_LINT_TRUNCATION_ALLOWLIST',
): readonly string[] | false | undefined {
  if (programmatic !== undefined) return programmatic;
  const raw = typeof process !== 'undefined' ? process.env?.[envVar] : undefined;
  if (raw === 'false') return false;
  if (!raw) return undefined;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** `canvas-consumer-missing` rule options (`MCP_LINT_CANVAS_CONSUMERS`). */
function resolveCanvasOptions(input: LintInput): CanvasOptions {
  const canvasConsumers = resolveNameList(input.canvasConsumers, 'MCP_LINT_CANVAS_CONSUMERS');
  return canvasConsumers === undefined ? {} : { canvasConsumers };
}

/** `capped-list-no-truncation` rule options (`MCP_LINT_TRUNCATION_ALLOWLIST`). */
function resolveTruncationOptions(input: LintInput): TruncationOptions {
  const truncationAllowlist = resolveNameList(
    input.truncationAllowlist,
    'MCP_LINT_TRUNCATION_ALLOWLIST',
  );
  return truncationAllowlist === undefined ? {} : { truncationAllowlist };
}

/** Appends a "See: framework-skills/api-linter/SKILL.md#<rule>" breadcrumb to the message. */
function withBreadcrumb(diagnostic: LintDiagnostic): LintDiagnostic {
  return {
    ...diagnostic,
    message: `${diagnostic.message}\nSee: ${SKILL_REFERENCE_PATH}#${ruleAnchor(diagnostic.rule)}`,
  };
}

/**
 * Validates MCP tool, resource, and prompt definitions against the MCP spec
 * and framework conventions. Returns a structured report with errors and warnings.
 *
 * Errors represent MUST-level spec violations that will cause runtime failures.
 * Warnings represent SHOULD-level or quality issues that degrade behavior.
 *
 * @example
 * ```ts
 * import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
 *
 * const report = validateDefinitions({
 *   tools: allToolDefinitions,
 *   resources: allResourceDefinitions,
 *   prompts: allPromptDefinitions,
 * });
 *
 * if (!report.passed) {
 *   console.error('MCP lint errors:', report.errors);
 *   process.exit(1);
 * }
 * ```
 */
export function validateDefinitions(input: LintInput): LintReport {
  const diagnostics: LintDiagnostic[] = [];
  const tools = input.tools ?? [];
  const resources = input.resources ?? [];
  const prompts = input.prompts ?? [];
  const portabilityOptions = resolvePortabilityOptions(input);
  const canvasOptions = resolveCanvasOptions(input);
  const truncationOptions = resolveTruncationOptions(input);

  // Per-definition validation. A null/undefined (or non-object) entry is
  // surfaced once here and skipped, so no sub-linter — including the
  // capped-list-truncation and suggestion-shape checks below — dereferences it
  // and throws.
  for (const def of tools) {
    if (!isDefinitionObject(def)) {
      diagnostics.push(invalidDefinitionEntry(def, 'tool'));
      continue;
    }
    const toolShape = def as {
      name?: unknown;
      input?: unknown;
      output?: unknown;
      enrichment?: unknown;
    };
    diagnostics.push(...lintToolDefinition(def, portabilityOptions));
    diagnostics.push(...lintCappedListTruncation(toolShape, truncationOptions));
    diagnostics.push(...lintNextToolSuggestionsShape(toolShape));
  }
  for (const def of resources) {
    if (!isDefinitionObject(def)) {
      diagnostics.push(invalidDefinitionEntry(def, 'resource'));
      continue;
    }
    diagnostics.push(...lintResourceDefinition(def, portabilityOptions));
  }
  for (const def of prompts) {
    if (!isDefinitionObject(def)) {
      diagnostics.push(invalidDefinitionEntry(def, 'prompt'));
      continue;
    }
    diagnostics.push(...lintPromptDefinition(def, portabilityOptions));
  }

  // server.json manifest validation
  if (input.serverJson != null) {
    const pkgVersion = input.packageJson?.version;
    diagnostics.push(
      ...lintServerJson(
        input.serverJson,
        pkgVersion ? { packageJsonVersion: pkgVersion } : undefined,
      ),
    );
  }

  // Cross-definition duplicate checks
  const extractNames = (defs: unknown[]) =>
    defs
      .map((d) => (d as Record<string, unknown>)?.name)
      .filter((n): n is string => typeof n === 'string' && n.length > 0);

  diagnostics.push(...checkDuplicateNames(extractNames(tools), 'tool'));

  const resourceNames = resources
    .map((d) => {
      const r = d as Record<string, unknown>;
      return typeof r?.name === 'string'
        ? r.name
        : typeof r?.uriTemplate === 'string'
          ? r.uriTemplate
          : '';
    })
    .filter((n) => n.length > 0);
  diagnostics.push(...checkDuplicateNames(resourceNames, 'resource'));

  diagnostics.push(...checkDuplicateNames(extractNames(prompts), 'prompt'));

  // Cross-definition: app tool ↔ app resource pairing
  diagnostics.push(...lintAppToolResourcePairing(tools, resources));

  // Cross-definition: canvas token must have a consumer tool
  diagnostics.push(...lintCanvasConsumerPairing(tools, canvasOptions));

  // Landing page configuration
  if (input.landing != null) {
    diagnostics.push(...lintLandingConfig(input.landing));
  }

  const annotated = diagnostics.map(withBreadcrumb);
  const errors = annotated.filter((d) => d.severity === 'error');
  const warnings = annotated.filter((d) => d.severity === 'warning');

  return {
    errors,
    warnings,
    passed: errors.length === 0,
  };
}
