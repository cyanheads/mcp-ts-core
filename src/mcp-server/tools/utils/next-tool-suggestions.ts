/**
 * @fileoverview The canonical `nextToolSuggestions` shape: recommended follow-up
 * tool calls with pre-filled arguments, emitted by instruction tools and by
 * data tools whose right next call depends on their own result. Import these
 * instead of redeclaring the entry, so every server emits `{ toolName, reason,
 * args }` and a client that executes suggestions needs no per-server cases.
 * The `next-tool-suggestions-shape` lint rule reports a depth-0 `output` field
 * or `enrichment` key named `nextToolSuggestions` that drifts from it.
 * @module src/mcp-server/tools/utils/next-tool-suggestions
 */

import { z } from 'zod';

/** One recommended follow-up call. `args` is always present: `{}` for a tool that takes none. */
export const nextToolSuggestionSchema = z
  .object({
    toolName: z
      .string()
      .describe('Tool to call next, registered on this server under the current configuration.'),
    reason: z.string().describe('Why this call, given the current result or state.'),
    args: z
      .record(z.string(), z.unknown())
      .describe('Arguments pre-filled from the result; {} when the tool takes none.'),
  })
  .describe('A recommended follow-up tool call with pre-filled arguments.');

/** The suggestion list. Always present: empty when nothing is worth suggesting. */
export const nextToolSuggestionsSchema = z
  .array(nextToolSuggestionSchema)
  .describe('Recommended follow-up calls; empty when none apply.');
