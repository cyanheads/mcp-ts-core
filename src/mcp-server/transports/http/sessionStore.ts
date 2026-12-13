/**
 * @fileoverview In-memory session registry for the HTTP transport's sessionful
 * (2025-era) arm.
 *
 * The SDK's streamable HTTP transport owns the protocol side of a session — it
 * mints the ID, rejects unknown ones, stamps `Mcp-Session-Id`, and answers
 * DELETE. This store owns what the SDK deliberately does not: binding a session
 * to the authenticated identity that created it, capping concurrent sessions,
 * expiring idle ones, and holding the `McpServer` + transport pair that serves
 * the session for its lifetime.
 *
 * The 2026-07-28 revision has no session at all, so nothing here applies to it.
 *
 * @see {@link https://modelcontextprotocol.io/specification/2026-07-28/basic/transports | MCP Transports}
 * @module src/mcp-server/transports/http/sessionStore
 */

import type {
  McpServer,
  RequestId,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';

import { validateSessionIdFormat } from '@/mcp-server/transports/http/sessionIdUtils.js';
import { invalidParams, serviceUnavailable } from '@/types-global/errors.js';
import { logger } from '@/utils/internal/logger.js';
import { requestContextService, withExtra } from '@/utils/internal/requestContext.js';
import { ATTR_MCP_SESSION_EVENT } from '@/utils/telemetry/attributes.js';
import { createCounter, createHistogram } from '@/utils/telemetry/metrics.js';

let sessionEventCounter: ReturnType<typeof createCounter> | undefined;
let sessionDuration: ReturnType<typeof createHistogram> | undefined;

function getSessionMetrics() {
  sessionEventCounter ??= createCounter(
    'mcp.sessions.events',
    'Session lifecycle events',
    '{events}',
  );
  sessionDuration ??= createHistogram(
    'mcp.session.duration',
    'Session duration from creation to termination',
    's',
  );
  return { sessionEventCounter, sessionDuration };
}

/**
 * Identity information for binding sessions to authenticated users.
 * Used to prevent session hijacking across tenants/clients.
 */
export interface SessionIdentity {
  /** Client ID from JWT 'cid'/'client_id' claim */
  clientId?: string;
  /** Subject from JWT 'sub' claim */
  subject?: string;
  /** Tenant ID from JWT 'tid' claim */
  tenantId?: string;
}

/**
 * The live protocol pair serving one session. Persistent for the session's
 * lifetime, which is what gives 2025-era clients working cancellation, negotiated
 * capabilities, and the SDK's multi-round-trip legacy shim.
 */
export interface SessionConnection {
  server: McpServer;
  /**
   * Ids of in-flight requests that each arrived as a single-request POST. Such
   * a request is the sole occupant of the per-POST SSE stream the transport
   * opened for it, so the stream can be closed when the request is cancelled
   * without dropping anyone else's response (#401). An id leaves the set when
   * its stream ends.
   */
  singleRequestIds: Set<RequestId>;
  transport: WebStandardStreamableHTTPServerTransport;
}

/** A stateful MCP session with identity binding and its live connection. */
interface Session {
  connection: SessionConnection;
  createdAt: Date;
  identity: SessionIdentity | undefined;
  lastAccessedAt: Date;
}

/** Copy only the binding fields. The caller may pass a full auth record with a token. */
function snapshotIdentity(identity?: SessionIdentity): SessionIdentity | undefined {
  if (!identity) return;
  const { tenantId, clientId, subject } = identity;
  if (!tenantId && !clientId && !subject) return;
  return {
    ...(tenantId && { tenantId }),
    ...(clientId && { clientId }),
    ...(subject && { subject }),
  };
}

/** Default maximum number of concurrent sessions before new ones are rejected. */
const DEFAULT_MAX_SESSIONS = 10_000;

export class SessionStore {
  private sessions: Map<string, Session> = new Map();
  private pendingCloses: Set<Promise<void>> = new Set();
  private staleTimeout: number;
  private maxSessions: number;
  private cleanupInterval: ReturnType<typeof setInterval>;

  constructor(staleTimeoutMs: number, maxSessions: number = DEFAULT_MAX_SESSIONS) {
    this.staleTimeout = staleTimeoutMs;
    this.maxSessions = maxSessions;
    // Clean up stale sessions every minute. unref() prevents blocking graceful shutdown.
    this.cleanupInterval = setInterval(() => void this.cleanupStaleSessions(), 60_000);
    this.cleanupInterval.unref?.();
  }

  /**
   * Closes a session connection while tracking its promise so {@link destroy}
   * waits for closes started by stale lookups, the cleanup sweep, or
   * concurrent `terminate()` calls to settle before shutdown continues.
   */
  private trackClose(connection: SessionConnection): Promise<void> {
    const closing = closeConnection(connection).finally(() => {
      this.pendingCloses.delete(closing);
    });
    this.pendingCloses.add(closing);
    return closing;
  }

  /**
   * Stops the cleanup interval, closes every live connection, and awaits any
   * in-flight closes. Call this during transport shutdown to prevent resource leaks.
   */
  async destroy(): Promise<void> {
    clearInterval(this.cleanupInterval);
    const connections = [...this.sessions.values()].map((session) => session.connection);
    this.sessions.clear();
    for (const connection of connections) {
      void this.trackClose(connection);
    }
    while (this.pendingCloses.size > 0) {
      await Promise.allSettled([...this.pendingCloses]);
    }
  }

  /**
   * Throws before a new session's protocol instances are built when the server
   * is already at capacity — allocating them first and discarding them is the
   * expensive way to answer 503.
   *
   * @throws {McpError} `ServiceUnavailable` when at `maxSessions`.
   */
  assertCapacity(): void {
    if (this.sessions.size < this.maxSessions) return;
    const context = requestContextService.createRequestContext({
      operation: 'SessionStore.assertCapacity',
      additionalContext: {
        currentSessions: this.sessions.size,
        maxSessions: this.maxSessions,
      },
    });
    logger.warning('Session capacity reached, rejecting new session', context);
    throw serviceUnavailable(
      `Maximum session capacity reached (${this.maxSessions}). Try again later.`,
    );
  }

  /**
   * Records a session the SDK transport just initialized, binding it to the
   * identity that created it.
   *
   * @throws {McpError} `InvalidParams` when the session ID format is invalid,
   *   `ServiceUnavailable` when at capacity.
   */
  register(sessionId: string, connection: SessionConnection, identity?: SessionIdentity): void {
    if (!validateSessionIdFormat(sessionId)) {
      const context = requestContextService.createRequestContext({
        operation: 'SessionStore.register',
        additionalContext: { sessionIdPrefix: sessionId.substring(0, 16) },
      });
      logger.warning('Invalid session ID format rejected', context);
      throw invalidParams(
        'Invalid session ID format. Session IDs must be 64 hexadecimal characters.',
      );
    }
    this.assertCapacity();

    const now = new Date();
    this.sessions.set(sessionId, {
      connection,
      createdAt: now,
      lastAccessedAt: now,
      identity: snapshotIdentity(identity),
    });
    getSessionMetrics().sessionEventCounter.add(1, { [ATTR_MCP_SESSION_EVENT]: 'created' });
    logger.debug(
      'Session created with identity binding',
      requestContextService.createRequestContext({
        operation: 'SessionStore.register',
        parentContext: { sessionId },
        ...(identity?.tenantId && { tenantId: identity.tenantId }),
      }),
    );
  }

  /** Only a successful owner lookup refreshes the idle timeout. */
  getConnection(sessionId: string, identity?: SessionIdentity): SessionConnection | undefined {
    const session = this.sessionFor(sessionId, identity);
    if (!session) return;
    session.lastAccessedAt = new Date();
    return session.connection;
  }

  /** Checks ownership without refreshing the idle timeout. */
  isValidForIdentity(sessionId: string, identity?: SessionIdentity): boolean {
    return this.sessionFor(sessionId, identity) !== undefined;
  }

  /**
   * An anonymous session binds to the first authenticated caller. From then
   * on all three fields must match, with empty strings treated as absent.
   */
  private sessionFor(sessionId: string, identity?: SessionIdentity): Session | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    if (Date.now() - session.lastAccessedAt.getTime() > this.staleTimeout) {
      void this.terminate(sessionId);
      return;
    }

    const bound = session.identity;
    if (!bound) {
      session.identity = snapshotIdentity(identity);
      if (session.identity) {
        logger.debug(
          'Session identity bound atomically on authenticated request',
          requestContextService.createRequestContext({
            operation: 'SessionStore.bindIdentity',
            parentContext: { sessionId },
            ...(session.identity.tenantId && { tenantId: session.identity.tenantId }),
          }),
        );
      }
      return session;
    }

    // Lazy-create context only when a warning is likely
    const reject = (message: string, extra?: Record<string, unknown>): undefined => {
      const context = requestContextService.createRequestContext({
        operation: 'SessionStore.isValidForIdentity',
        parentContext: { sessionId },
      });
      logger.warning(message, extra ? withExtra(context, extra) : context);
      getSessionMetrics().sessionEventCounter.add(1, { [ATTR_MCP_SESSION_EVENT]: 'rejected' });
    };

    if (!identity) {
      return reject('Session requires authentication but request has no identity');
    }

    if ((bound.tenantId ?? '') !== (identity.tenantId ?? '')) {
      return reject('Session tenant mismatch - possible hijacking attempt', {
        sessionTenant: bound.tenantId,
        requestTenant: identity.tenantId,
      });
    }

    if ((bound.clientId ?? '') !== (identity.clientId ?? '')) {
      return reject('Session client mismatch - possible hijacking attempt', {
        sessionClient: bound.clientId,
        requestClient: identity.clientId,
      });
    }

    if ((bound.subject ?? '') !== (identity.subject ?? '')) {
      return reject('Session subject mismatch - possible hijacking attempt', {
        sessionSubject: bound.subject,
        requestSubject: identity.subject,
      });
    }

    return session;
  }

  /**
   * Terminates a session and closes its connection.
   * Idempotent — the SDK transport's own DELETE path also calls this via
   * `onsessionclosed`, after the request that triggered it already removed it.
   */
  async terminate(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    this.sessions.delete(sessionId);
    const metrics = getSessionMetrics();
    metrics.sessionEventCounter.add(1, { [ATTR_MCP_SESSION_EVENT]: 'terminated' });
    metrics.sessionDuration.record((Date.now() - session.createdAt.getTime()) / 1000);
    logger.info(
      'Session terminated',
      requestContextService.createRequestContext({
        operation: 'SessionStore.terminate',
        parentContext: { sessionId },
      }),
    );
    await this.trackClose(session.connection);
  }

  /** Cleans up stale sessions that haven't been accessed recently. */
  private async cleanupStaleSessions(): Promise<void> {
    const now = Date.now();
    const stale: Session[] = [];

    const metrics = getSessionMetrics();
    for (const [id, session] of this.sessions.entries()) {
      if (now - session.lastAccessedAt.getTime() > this.staleTimeout) {
        metrics.sessionDuration.record((now - session.createdAt.getTime()) / 1000);
        this.sessions.delete(id);
        stale.push(session);
      }
    }

    if (stale.length === 0) return;

    metrics.sessionEventCounter.add(stale.length, {
      [ATTR_MCP_SESSION_EVENT]: 'stale_cleanup',
    });
    logger.debug(
      'Cleaned up stale sessions',
      requestContextService.createRequestContext({
        operation: 'SessionStore.cleanup',
        additionalContext: { count: stale.length },
      }),
    );
    await Promise.allSettled(stale.map((session) => this.trackClose(session.connection)));
  }

  /**
   * Gets the current number of active sessions.
   * @returns The number of sessions
   */
  getSessionCount(): number {
    return this.sessions.size;
  }
}

/** Closes a session's server and transport, tolerating either one throwing. */
export async function closeConnection(
  connection: Pick<SessionConnection, 'server' | 'transport'>,
): Promise<void> {
  const results = await Promise.allSettled([
    connection.transport.close(),
    connection.server.close(),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') {
      logger.warning(
        `Failed to close a session surface: ${
          result.reason instanceof Error ? result.reason.message : String(result.reason)
        }`,
      );
    }
  }
}
