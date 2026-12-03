import { randomUUID } from 'node:crypto';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ErrorCode, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { AUTH_CONFIG, STREAMABLE_HTTP_ENDPOINT } from '@src/constants.js';
import { AsyncLoadingOrchestrator } from '@src/core/capabilities/asyncLoadingOrchestrator.js';
import { ServerManager } from '@src/core/server/serverManager.js';
import logger from '@src/logger/logger.js';
import {
  getPresetName,
  getTagExpression,
  getTagFilterMode,
  getTagQuery,
  getValidatedTags,
} from '@src/transport/http/middlewares/scopeAuthMiddleware.js';
import tagsExtractor from '@src/transport/http/middlewares/tagsExtractor.js';
import { RestorableStreamableHTTPServerTransport } from '@src/transport/http/restorableStreamableTransport.js';
import { StreamableSessionRepository } from '@src/transport/http/storage/streamableSessionRepository.js';
import { extractContextFromMeta } from '@src/transport/http/utils/contextExtractor.js';
import { SessionService } from '@src/transport/http/utils/sessionService.js';

import { Request, RequestHandler, Response, Router } from 'express';

/**
 * Builds the inbound connection config from request data.
 *
 * @param res - Express response object containing validated middleware data
 * @param req - Express request object
 * @param customTemplate - Optional custom template to include
 * @returns The inbound connection configuration
 */
function buildConfigFromRequest(res: Response, req: Request, customTemplate?: string) {
  return {
    tags: getValidatedTags(res),
    tagExpression: getTagExpression(res),
    tagFilterMode: getTagFilterMode(res),
    tagQuery: getTagQuery(res),
    presetName: getPresetName(res),
    enablePagination: req.query.pagination === 'true',
    customTemplate,
  };
}

/**
 * Sets up client disconnect detection for a request/response pair.
 * Cleans up the transport when the client disconnects, but preserves the session.
 */
function setupDisconnectDetection(req: Request, res: Response, sessionId: string, serverManager: ServerManager): void {
  let responseClosed = false;

  // Mark response as closed when it ends normally
  res.on('finish', () => {
    responseClosed = true;
  });

  // Detect abnormal client disconnect (connection closed before response finished)
  res.on('close', () => {
    if (!responseClosed && !res.writableEnded) {
      // Client disconnected without calling DELETE
      logger.debug(`Client disconnected for session ${sessionId}, cleaning up transport`);
      serverManager.disconnectTransport(sessionId);
      // Note: Session persists in repository for reconnection
    }
  });

  // Also detect socket-level close
  req.socket?.on('close', () => {
    if (!responseClosed && !res.writableEnded) {
      logger.debug(`Socket closed for session ${sessionId}, cleaning up transport`);
      serverManager.disconnectTransport(sessionId);
      // Note: Session persists in repository for reconnection
    }
  });
}

/** Default idle TTL of an in-memory Streamable HTTP session: well above any keepalive interval. */
const DEFAULT_SESSION_IDLE_TTL_MINUTES = 12 * 60;

/** ONE_MCP_SESSION_IDLE_TTL_MINUTES: unset or invalid = 12 h, 0 = never close idle sessions. */
export function resolveSessionIdleTtlMs(raw: string | undefined): number {
  const minutes = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  const effective = Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_SESSION_IDLE_TTL_MINUTES;
  return effective * 60 * 1000;
}

/** True when the POST body (a single JSON-RPC message or a batch) holds an `initialize` request. */
function containsInitializeRequest(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some((message) => isInitializeRequest(message));
}

export function setupStreamableHttpRoutes(
  router: Router,
  serverManager: ServerManager,
  sessionRepository: StreamableSessionRepository,
  authMiddleware: RequestHandler,
  availabilityMiddleware?: RequestHandler,
  asyncOrchestrator?: AsyncLoadingOrchestrator,
  customTemplate?: string,
  injectedSessionService?: SessionService,
): void {
  const middlewares = [tagsExtractor, authMiddleware];

  // Add availability middleware if provided
  if (availabilityMiddleware) {
    middlewares.push(availabilityMiddleware);
  }

  const sessionService =
    injectedSessionService || new SessionService(serverManager, sessionRepository, asyncOrchestrator);
  if (!injectedSessionService) {
    sessionService.startIdleSweep(resolveSessionIdleTtlMs(process.env.ONE_MCP_SESSION_IDLE_TTL_MINUTES));
  }

  router.post(STREAMABLE_HTTP_ENDPOINT, ...middlewares, async (req: Request, res: Response) => {
    try {
      let transport: StreamableHTTPServerTransport | RestorableStreamableHTTPServerTransport | null;
      const sessionId = req.headers['mcp-session-id'] as string | undefined;

      if (!sessionId) {
        // Generate new session ID
        const id = AUTH_CONFIG.SERVER.STREAMABLE_SESSION.ID_PREFIX + randomUUID();

        const config = buildConfigFromRequest(res, req, customTemplate);

        // Extract context from _meta field (from STDIO proxy)
        const context = extractContextFromMeta(req);

        const createResult = await sessionService.createSession(config, context || undefined, id);
        transport = createResult.transport;

        // Log warning if session was not persisted
        if (!createResult.persisted) {
          logger.warn(`New session ${id} was created but not persisted: ${createResult.persistenceError}`);
        }
      } else {
        transport = await sessionService.getSession(sessionId);

        if (!transport && !containsInitializeRequest(req.body)) {
          // A session we neither hold nor can restore (we restarted, or it expired). A new transport
          // for anything but `initialize` can only answer 400 "Server not initialized", which clients
          // do not treat as a lost session, so they retried the dead id forever; and each such id left
          // a connected, never-initialized session in memory. The MCP spec answer is 404, which makes
          // the client start a new session.
          logger.warn(`POST /mcp 404: unknown session ${sessionId}`);
          res.status(404).json({
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Session not found' },
            id: null,
          });
          return;
        }

        if (!transport) {
          // Session restoration failed on an initialize request - create the session with the provided
          // ID (handles the proxy use case).
          logger.error(`Session restoration failed for ${sessionId}, creating new session as fallback`);

          const config = buildConfigFromRequest(res, req, customTemplate);

          // Extract context from _meta field (from STDIO proxy)
          const context = extractContextFromMeta(req);

          const createResult = await sessionService.createSession(config, context || undefined, sessionId);
          transport = createResult.transport;

          // Log warning if session was not persisted
          if (!createResult.persisted) {
            logger.warn(
              `Fallback session ${sessionId} was created but not persisted: ${createResult.persistenceError}`,
            );
          }
        }
      }

      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('Streamable HTTP POST error:', { error: errorMessage, sessionId: req.headers['mcp-session-id'] });
      res.status(500).json({
        error: {
          code: ErrorCode.InternalError,
          message: 'An internal server error occurred while processing the request',
        },
      });
    }
  });

  router.get(STREAMABLE_HTTP_ENDPOINT, ...middlewares, async (req: Request, res: Response) => {
    let sessionId: string | undefined;
    try {
      // Session id: header (preferred) or query (e.g. EventSource which cannot set custom headers on GET)
      sessionId =
        (req.headers['mcp-session-id'] as string | undefined)?.trim() ||
        (req.query['mcp-session-id'] as string | undefined)?.trim() ||
        (req.query.sessionId as string | undefined)?.trim();
      if (!sessionId) {
        logger.warn('GET /mcp 400: missing mcp-session-id', {
          hasHeader: 'mcp-session-id' in (req.headers as Record<string, unknown>),
          queryKeys: Object.keys(req.query),
        });
        res.status(400).json({
          error: {
            code: ErrorCode.InvalidParams,
            message: 'Invalid params: sessionId is required (header mcp-session-id or query mcp-session-id/sessionId)',
          },
        });
        return;
      }

      const transport = await sessionService.getSession(sessionId);

      if (!transport) {
        res.status(404).json({
          error: {
            code: ErrorCode.InvalidParams,
            message: 'No active streamable HTTP session found for the provided sessionId',
          },
        });
        return;
      }

      // SDK validateSession() only reads mcp-session-id from request headers. If we resolved
      // sessionId from query (e.g. EventSource reconnect), ensure the header is set so the SDK
      // does not reject with 400.
      if (!req.headers['mcp-session-id']) {
        req.headers['mcp-session-id'] = sessionId;
      }

      // Set up disconnect detection for SSE stream (GET endpoint maintains persistent connection)
      setupDisconnectDetection(req, res, sessionId, serverManager);

      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('Streamable HTTP GET error:', { error: errorMessage, sessionId });
      res.status(500).json({
        error: {
          code: ErrorCode.InternalError,
          message: 'An internal server error occurred while processing the request',
        },
      });
    }
  });

  router.delete(STREAMABLE_HTTP_ENDPOINT, ...middlewares, async (req: Request, res: Response) => {
    let sessionId: string | undefined;
    try {
      sessionId =
        (req.headers['mcp-session-id'] as string | undefined)?.trim() ||
        (req.query['mcp-session-id'] as string | undefined)?.trim() ||
        (req.query.sessionId as string | undefined)?.trim();
      if (!sessionId) {
        logger.warn('DELETE /mcp 400: missing mcp-session-id', {
          hasHeader: 'mcp-session-id' in (req.headers as Record<string, unknown>),
          queryKeys: Object.keys(req.query),
        });
        res.status(400).json({
          error: {
            code: ErrorCode.InvalidParams,
            message: 'Invalid params: sessionId is required (header mcp-session-id or query mcp-session-id/sessionId)',
          },
        });
        return;
      }

      const transport = await sessionService.getSession(sessionId);

      if (!transport) {
        res.status(404).json({
          error: {
            code: ErrorCode.InvalidParams,
            message: 'No active streamable HTTP session found for the provided sessionId',
          },
        });
        return;
      }

      await transport.handleRequest(req, res);
      // Delete session from storage after explicit delete request
      await sessionService.deleteSession(sessionId);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('Streamable HTTP DELETE error:', { error: errorMessage, sessionId });
      res.status(500).json({
        error: {
          code: ErrorCode.InternalError,
          message: 'An internal server error occurred while processing the request',
        },
      });
    }
  });
}
