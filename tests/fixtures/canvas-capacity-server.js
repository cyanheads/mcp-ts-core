#!/usr/bin/env node
/**
 * @fileoverview Canvas-capacity fixture: a DataCanvas server whose clock a test
 * can move, so the idle time a canvas needs before it can be evicted passes
 * without waiting for it (#253). Its tools mint a canvas, reach one by ID, and
 * spill three rows through a canvas factory (#501).
 * @module tests/fixtures/canvas-capacity-server
 */

import { createApp, tool, z } from '@cyanheads/mcp-ts-core';
import { spillover } from '@cyanheads/mcp-ts-core/canvas';

const realNow = Date.now;
let offsetMs = 0;
// Replaced before `createApp()` builds the registry, which keeps the clock it finds.
Date.now = () => realNow() + offsetMs;

let canvas;

const canvasOutput = z.object({ canvasId: z.string().describe('The canvas the call resolved.') });

const mint = tool('canvas_mint', {
  description: 'Mints a canvas.',
  input: z.object({}),
  output: canvasOutput,
  handler: async (_input, ctx) => ({ canvasId: (await canvas.acquire(undefined, ctx)).canvasId }),
});

const use = tool('canvas_use', {
  description: 'Reaches a canvas by its ID.',
  input: z.object({ canvasId: z.string().describe('Canvas ID.') }),
  output: canvasOutput,
  handler: async (input, ctx) => ({
    canvasId: (await canvas.acquire(input.canvasId, ctx)).canvasId,
  }),
});

const spill = tool('canvas_spill', {
  description: 'Spills three rows past a preview that holds one.',
  input: z.object({}),
  output: z.object({
    previewRows: z.array(z.object({ a: z.number().describe('A value.') })).describe('Preview.'),
    spilled: z.boolean().describe('Whether the rows were staged.'),
    truncated: z.boolean().optional().describe('Whether rows are missing.'),
  }),
  async handler(_input, ctx) {
    const { previewRows, spilled, truncated } = await spillover({
      canvas: () => canvas.acquire(undefined, ctx, { signal: ctx.signal }),
      source: [{ a: 1 }, { a: 2 }, { a: 3 }],
      previewChars: 10,
      signal: ctx.signal,
    });
    return { previewRows, spilled, truncated };
  },
});

const advance = tool('clock_advance', {
  description: "Moves the server's clock forward.",
  input: z.object({ minutes: z.number().describe('Minutes to move it by.') }),
  output: z.object({ minutes: z.number().describe('Minutes it moved by.') }),
  handler(input) {
    offsetMs += input.minutes * 60_000;
    return { minutes: input.minutes };
  },
});

await createApp({
  name: 'canvas-capacity-fixture',
  version: '0.0.0-test',
  tools: [mint, use, spill, advance],
  setup(core) {
    canvas = core.canvas;
  },
});
