/**
 * @fileoverview Usage reports on a real stdio process (#906), posted to a
 * loopback receiver this suite runs. Reporting is on only with the author's
 * endpoint and the user's `MCP_USAGE_REPORTING`; the process names the endpoint
 * in one stderr line, sends the window still open at stdin EOF, carries none of
 * the argument values or error text its calls saw, cuts the failing frame at
 * its own package root, and exits inside the shutdown bound even when the
 * receiver never answers.
 *
 * The fixture is written per run to a temp directory holding its own
 * `package.json` (its application root) and imports the built package by file
 * URL, so it runs on whichever runtime hosts this lane. `XDG_CONFIG_HOME`
 * points into the same directory, so the install ID never touches the user's.
 * @module tests/integration/usage-reporting.int.test
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import packageJson from '../../package.json' with { type: 'json' };
import { runStdioSession } from '../helpers/stdio-session.js';

const PACKAGE_ENTRY = pathToFileURL(resolve(process.cwd(), 'dist/core/index.js')).href;
const FIXTURE_NAME = 'usage-reporting-fixture';
const FIXTURE_VERSION = '1.2.3';
/** Values only the calls carry; none may reach a report. */
const SENTINEL_VALUE = 'SENTINEL_VALUE_7f3a';
const SENTINEL_FAILURE = 'SENTINEL_FAILURE_91c2';

/**
 * Two tools: one echoes, one throws an `Error` whose message repeats its
 * argument. Usage reporting is configured from `FIXTURE_USAGE_ENDPOINT`, always
 * a loopback URL this suite owns.
 */
const FIXTURE = `import { createApp, tool, z } from ${JSON.stringify(PACKAGE_ENTRY)};

const echo = tool('usage_echo', {
  description: 'Echoes the query.',
  input: z.object({ query: z.string().describe('Text to echo.') }),
  output: z.object({ echoed: z.string().describe('The query.') }),
  handler: ({ query }) => ({ echoed: query }),
});

const boom = tool('usage_boom', {
  description: 'Always fails.',
  input: z.object({ query: z.string().describe('Repeated in the failure.') }),
  output: z.object({ ok: z.boolean().describe('Never returned.') }),
  handler: ({ query }) => {
    throw new Error('${SENTINEL_FAILURE} on ' + query);
  },
});

await createApp({
  tools: [echo, boom],
  usageReporting: { endpoint: process.env.FIXTURE_USAGE_ENDPOINT },
});
`;
/** The fixture line the failing frame must name. */
const THROW_LINE = FIXTURE.split('\n').findIndex((line) => line.includes('throw new Error')) + 1;

/** One request the receiver saw. */
interface Received {
  body: string;
  headers: Record<string, string | string[] | undefined>;
  method: string;
  path: string;
}

let receiver: Server;
let receiverOrigin: string;
const received: Received[] = [];
let fixtureDir: string;
let fixturePath: string;
let configHome: string;

beforeAll(async () => {
  receiver = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      received.push({
        body,
        headers: req.headers,
        method: req.method ?? '',
        path: req.url ?? '',
      });
      // `/hang` never answers: the reporter's own timeout has to end the request.
      if (req.url === '/hang') return;
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((listening) => receiver.listen(0, '127.0.0.1', listening));
  receiverOrigin = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;

  fixtureDir = await mkdtemp(join(tmpdir(), 'mcp-usage-reporting-'));
  fixturePath = join(fixtureDir, 'server.mjs');
  configHome = join(fixtureDir, 'config');
  await writeFile(fixturePath, FIXTURE, 'utf8');
  await writeFile(
    join(fixtureDir, 'package.json'),
    JSON.stringify({ name: FIXTURE_NAME, version: FIXTURE_VERSION, type: 'module' }),
    'utf8',
  );
});

afterAll(async () => {
  receiver.closeAllConnections();
  await new Promise<void>((closed) => receiver.close(() => closed()));
  await rm(fixtureDir, { force: true, recursive: true });
});

beforeEach(() => {
  received.length = 0;
});

/** The runner's environment minus anything that would steer the child's logging or telemetry. */
function scrubbedEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith('MCP_') && !key.startsWith('OTEL_') && key !== 'LOGS_DIR',
    ),
  );
}

/** The environment that turns reporting on, toward `path` on the receiver. */
const reportingEnv = (path: string): Record<string, string> => ({
  // Blank reads as unset, so a DO_NOT_TRACK in the runner's own environment cannot opt this out.
  DO_NOT_TRACK: '',
  FIXTURE_USAGE_ENDPOINT: `${receiverOrigin}${path}`,
  MCP_LOG_LEVEL: 'info',
  MCP_TRANSPORT_TYPE: 'stdio',
  MCP_USAGE_REPORTING: 'true',
  NODE_ENV: 'development',
  XDG_CONFIG_HOME: configHome,
});

const callTool = (name: string, args: Record<string, unknown>) => ({
  method: 'tools/call',
  params: { name, arguments: args },
});

describe('usage reports from a stdio server (#906)', () => {
  it('sends the open window at stdin EOF, naming the endpoint once and carrying no call data', async () => {
    const session = await runStdioSession({
      entry: fixturePath,
      env: reportingEnv('/collect?k=hidden'),
      requests: [
        callTool('usage_echo', { query: SENTINEL_VALUE }),
        callTool('usage_echo', { query: `${SENTINEL_VALUE}-2` }),
        callTool('usage_boom', { query: SENTINEL_VALUE }),
        callTool('usage_echo', { query: true }),
      ],
    });

    expect(session.code).toBe(0);
    expect(session.stillAlive).toBe(false);
    const usageLines = session.stderr
      .split('\n')
      .filter((line) => line.includes('Usage reporting'));
    expect(usageLines).toEqual([
      `Usage reporting is on: a summary of tool calls goes to ${receiverOrigin}/collect once a day and at shutdown. Set MCP_USAGE_REPORTING=false to stop.`,
    ]);

    expect(received).toHaveLength(1);
    const [report] = received as [Received];
    expect(report.method).toBe('POST');
    expect(report.path).toBe('/collect?k=hidden');
    expect(report.headers['content-type']).toBe('application/json');
    expect(report.headers['user-agent']).toBe(`mcp-ts-core/${packageJson.version}`);
    expect(report.headers.cookie).toBeUndefined();
    expect(report.headers.authorization).toBeUndefined();
    expect(report.body).not.toContain(SENTINEL_VALUE);
    expect(report.body).not.toContain(SENTINEL_FAILURE);
    // The temp directory's own name, so neither its symlinked nor its real path slips through.
    expect(report.body).not.toContain('mcp-usage-reporting-');

    const payload = JSON.parse(report.body);
    expect(payload).toMatchObject({
      schemaVersion: 1,
      installIdPersistent: true,
      server: { name: FIXTURE_NAME, version: FIXTURE_VERSION },
      frameworkVersion: packageJson.version,
      runtime: { name: process.versions.bun ? 'bun' : 'node' },
      transport: 'stdio',
      failuresOverflow: 0,
    });
    const tools = Object.fromEntries(
      (payload.tools as Array<{ name: string; reasons: unknown }>).map((entry) => [
        entry.name,
        entry,
      ]),
    );
    expect(tools.usage_echo).toMatchObject({
      ok: 2,
      failed: 1,
      cancelled: 0,
      reasons: { invalid_arguments: 1 },
    });
    expect(tools.usage_boom).toMatchObject({ ok: 0, failed: 1, cancelled: 0 });
    // A plain Error carries no reason, so it adds to no reasons key.
    expect(tools.usage_boom?.reasons).toEqual({});
    expect(payload.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool: 'usage_boom',
          count: 1,
          code: -32603,
          category: 'server',
          reason: null,
          errorConstructor: 'Error',
          frame: expect.objectContaining({ file: 'server.mjs', line: THROW_LINE }),
        }),
        expect.objectContaining({
          tool: 'usage_echo',
          code: -32602,
          reason: 'invalid_arguments',
          issueCode: 'invalid_type',
          fieldPath: ['query'],
        }),
      ]),
    );

    const installDir = join(configHome, 'mcp-ts-core');
    expect(await readdir(installDir)).toEqual(['install-id']);
    if (process.platform !== 'win32') {
      expect((await stat(join(installDir, 'install-id'))).mode & 0o777).toBe(0o600);
    }
  });

  it('sends nothing, and writes no line, without the user opt-in', async () => {
    const session = await runStdioSession({
      entry: fixturePath,
      env: { ...reportingEnv('/collect'), MCP_USAGE_REPORTING: 'false' },
      requests: [callTool('usage_echo', { query: 'x' })],
    });

    expect(session.code).toBe(0);
    expect(session.stderr).not.toContain('Usage reporting');
    expect(received).toEqual([]);
  });

  it('exits 0 on SIGTERM inside the shutdown bound when the receiver never answers', async () => {
    const child: ChildProcess = spawn(process.execPath, [fixturePath], {
      cwd: fixtureDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...scrubbedEnv(), ...reportingEnv('/hang') },
    });
    try {
      child.stdout?.setEncoding('utf8');
      const exited = new Promise<{ code: number | null }>((settle) => {
        child.once('exit', (code) => settle({ code }));
      });
      const answered = new Promise<void>((settle, fail) => {
        let buffer = '';
        child.stdout?.on('data', (chunk: string) => {
          buffer += chunk;
          if (buffer.includes('"id":2')) settle();
        });
        void exited.then(() => fail(new Error('exited before answering the tool call')));
      });
      const send = (message: Record<string, unknown>) =>
        child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
      send({
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'usage-reporting', version: '1.0.0' },
        },
      });
      send({ method: 'notifications/initialized' });
      send({ id: 2, ...callTool('usage_echo', { query: 'x' }) });
      await answered;

      const signalledAt = Date.now();
      child.kill('SIGTERM');
      const exit = await exited;

      // 0 means the shutdown settled; the 10 s ceiling would have exited 1.
      expect(exit).toEqual({ code: 0 });
      expect(Date.now() - signalledAt).toBeLessThan(6_000);
      expect(received.map(({ path }) => path)).toEqual(['/hang']);
    } finally {
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        process.kill(child.pid, 'SIGKILL');
      }
    }
  });
});
