/**
 * @fileoverview Service for registering MCP prompts on a server instance.
 *
 * MCP Prompts Specification:
 * @see {@link https://modelcontextprotocol.io/specification/2026-07-28/server/prompts | MCP Prompts}
 * @module src/mcp-server/prompts/prompt-registration
 */
import type {
  GetPromptResult,
  InputRequiredResult,
  McpServer,
  ServerContext,
} from '@modelcontextprotocol/server';

import { handlerParentContext, requestSignalOf } from '@/mcp-server/handlerContext.js';
import {
  isInputRequiredSignal,
  type RequestStateSealer,
  sealSignal,
} from '@/mcp-server/inputRequired.js';
import type { AnyPromptDefinition } from '@/mcp-server/prompts/utils/promptDefinition.js';
import { fromProtocolError, urlElicitationHandback } from '@/mcp-server/protocolError.js';
import { JsonRpcErrorCode, McpError } from '@/types-global/errors.js';
import { asRequestCancelled, ErrorHandler } from '@/utils/internal/error-handler/errorHandler.js';
import { readWireErrorData } from '@/utils/internal/error-handler/helpers.js';
import type { logger as defaultLogger } from '@/utils/internal/logger.js';
import { measurePromptGeneration } from '@/utils/internal/performance.js';
import { requestContextService } from '@/utils/internal/requestContext.js';

export class PromptRegistry {
  /** Tracks registered prompt names to detect duplicates at startup. */
  private readonly registeredNames = new Set<string>();

  /**
   * @param requestState - The process's `requestState` sealer, present when
   *   `MCP_REQUEST_STATE_KEY` is set; an `input_required` result leaves with
   *   its state sealed, as a tool's and a resource's do.
   */
  constructor(
    private promptDefs: AnyPromptDefinition[],
    private logger: typeof defaultLogger,
    private requestState?: RequestStateSealer,
  ) {}

  /**
   * Registers all prompts on the given MCP server. Registration logs under one
   * context; each `prompts/get` call logs under its own.
   */
  async registerAll(server: McpServer): Promise<void> {
    this.registeredNames.clear();

    const context = requestContextService.createRequestContext({
      operation: 'PromptRegistry.registerAll',
    });

    this.logger.debug(`Registering ${this.promptDefs.length} prompt(s)...`, context);

    // `prompts/list` and `prompts/get` are installed by the SDK from the
    // declared `prompts` capability, so a server with no prompts still answers
    // `prompts/list` with an empty array rather than `-32601`.
    for (const promptDef of this.promptDefs) {
      await this.registerPrompt(server, promptDef, context);
    }

    this.logger.debug(`Successfully registered ${this.promptDefs.length} prompts`, context);
  }

  /** Throws at startup if a prompt with the same name was already registered. */
  private assertUniqueName(name: string): void {
    if (this.registeredNames.has(name)) {
      throw new Error(
        `Duplicate prompt name '${name}': a prompt with this name is already registered. ` +
          'Each prompt must have a unique name.',
      );
    }
    this.registeredNames.add(name);
  }

  private async registerPrompt(
    server: McpServer,
    promptDef: AnyPromptDefinition,
    context: ReturnType<typeof requestContextService.createRequestContext>,
  ): Promise<void> {
    this.logger.debug(`Registering prompt: ${promptDef.name}`, context);

    this.assertUniqueName(promptDef.name);

    await ErrorHandler.tryCatch(
      () => {
        server.registerPrompt(
          promptDef.name,
          {
            ...(promptDef.title && { title: promptDef.title }),
            description: promptDef.description,
            // The ZodObject itself, not `.shape`: the raw-shape overload
            // rebuilds a fresh non-strict object (dropping `.strict()` and any
            // object-level refinement), and requiredness is derived from the
            // emitted JSON Schema, so a `.default()`ed argument correctly
            // advertises as optional (#258).
            ...(promptDef.args && {
              argsSchema: promptDef.args,
            }),
          },
          async (...params: unknown[]): Promise<GetPromptResult | InputRequiredResult> => {
            // The SDK calls a prompt registered with `argsSchema` as
            // `(args, ctx)` and one without as `(ctx)` alone (#581).
            const [args, serverContext] = (promptDef.args ? params : [undefined, params[0]]) as [
              unknown,
              ServerContext,
            ];
            // Per call, as for tools and resources, not the registration `context`:
            // its `requestId` is the one the call's records carry and its error
            // `data` returns (#576).
            const requestContext = requestContextService.createRequestContext({
              parentContext: handlerParentContext(serverContext),
              operation: 'HandlePromptGet',
              additionalContext: { promptName: promptDef.name },
            });
            const signal = requestSignalOf(serverContext);
            try {
              /**
               * `args` is already the SDK's parse of the wire arguments against
               * `argsSchema`: transforms applied once, defaults filled, async
               * refinements awaited, and invalid input refused as `-32602`
               * before this callback runs. Parsing that output again would
               * apply every transform twice and refuse any argument whose
               * output is not valid input, such as `z.stringbool()` (#643).
               * An argless prompt's `generate` is typed to receive `{}`; its
               * `undefined` input measures as nothing.
               */
              const messages = await measurePromptGeneration(
                async () => {
                  try {
                    const generated = await promptDef.generate(
                      (promptDef.args ? args : {}) as Parameters<typeof promptDef.generate>[0],
                    );
                    // A generation that resolved after the client cancelled
                    // settles as the cancellation, as a tool or resource
                    // handler's return does (#753, #770).
                    signal.throwIfAborted();
                    return generated;
                  } catch (error) {
                    // Inside the measurement, as for tools and resources, so
                    // the completion record carries `-32011` for a cancelled
                    // request (#770). An input-required signal leaves with its
                    // `requestState` sealed when a key is configured, so a
                    // sealing failure is a failed call like any other; an SDK
                    // `ProtocolError` leaves as the `McpError` it stands for,
                    // so the record carries its code; anything else leaves as
                    // itself, never awaited (#697).
                    throw asRequestCancelled(
                      isInputRequiredSignal(error)
                        ? await sealSignal(error, this.requestState, serverContext)
                        : fromProtocolError(error),
                      signal,
                    );
                  }
                },
                { ...requestContext, promptName: promptDef.name },
                args,
              );
              return { messages };
            } catch (error: unknown) {
              // `ctx.requestInput(...)` is protocol control flow, not a failure
              // — `prompts/get` honors `input_required` on the 2026-07-28
              // revision.
              if (isInputRequiredSignal(error)) return error.result;

              /**
               * `handleError` writes the call's one `error` record, with the
               * stack and cause chain — or, for a cancelled request, its
               * stack-free `info` "Cancelled" record; the completion record
               * stays at `info` (#582). The client gets the classified code
               * and message, plus only the `data` a thrown `McpError` declared
               * or a `ZodError`'s bounded `issues` (#927), and the call's
               * `requestId` (#576) — the same wire shape as tools and
               * resources. That `data` is a copy, left out when it cannot be
               * read (#697), with every field one the wire carries. A URL
               * elicitation goes back to the SDK as a protocol error, whose
               * era rule decides what the client receives.
               */
              ErrorHandler.handleError(error, {
                operation: `prompt:${promptDef.name}`,
                context: requestContext,
              });
              const handback = urlElicitationHandback(error, requestContext.requestId);
              if (handback) throw handback;
              const { code, message, data } = ErrorHandler.classifyOnly(error);
              throw new McpError(
                code,
                message,
                { ...(readWireErrorData(error) ?? data), requestId: requestContext.requestId },
                { cause: error },
              );
            }
          },
        );

        this.logger.debug(`Registered prompt: ${promptDef.name}`, context);
      },
      {
        operation: `RegisteringPrompt_${promptDef.name}`,
        context,
        errorCode: JsonRpcErrorCode.InitializationFailed,
        critical: true,
      },
    );
  }
}
