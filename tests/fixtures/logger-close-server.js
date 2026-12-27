#!/usr/bin/env node
/**
 * @fileoverview Stdio server that logs a numbered run of records on request
 * and, as the process exits, writes one stdout line saying how the logger's
 * transport ended, so a black-box test can tell a transport that closed from
 * one pino gave up waiting for. `SIGUSR2` calls `process.exit()` without a
 * shutdown.
 * @module tests/fixtures/logger-close-server
 */

import { once } from 'node:events';
import { writeSync } from 'node:fs';
import { createApp, tool, z } from '@cyanheads/mcp-ts-core';
import pino from 'pino';

const { services } = await createApp({
  name: 'logger-close-fixture',
  version: '0.0.0-test',
  tools: [
    tool('log_records', {
      description: 'Log a numbered run of records.',
      input: z.object({ count: z.int().describe('How many records to log.') }),
      output: z.object({ logged: z.int().describe('How many records were logged.') }),
      async handler({ count }) {
        await reporting;
        for (let i = 0; i < count; i++) {
          services.logger.info(`record ${i} ${'x'.repeat(200)}`);
        }
        return { logged: count };
      },
    }),
  ],
});

// Taken here because `close()` drops the logger's own reference to it.
const transport = services.logger.pinoLogger[pino.symbols.streamSym];

function reportOnExit() {
  process.on('exit', () => {
    const outcome = {
      errored: transport.writableErrored?.message ?? null,
      finished: transport.writableFinished,
    };
    writeSync(1, `${JSON.stringify({ transport: outcome })}\n`);
  });
}

// pino adds the exit listener that ends the transport once its worker is ready.
// The report is only true from a listener added after that one.
const reporting = (transport.ready ? Promise.resolve() : once(transport, 'ready')).then(
  reportOnExit,
);

process.on('SIGUSR2', () => process.exit(0));
