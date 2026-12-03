import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { DEFAULT_MAX_CONCURRENT_LOADS } from '@src/constants/mcp.js';
import { InstructionAggregator } from '@src/core/instructions/instructionAggregator.js';
import { ParallelExecutor } from '@src/core/loading/parallelExecutor.js';
import {
  AuthProviderTransport,
  ClientStatus,
  OperationOptions,
  OutboundConnection,
  OutboundConnections,
  ServerCapability,
} from '@src/core/types/index.js';
import logger, { debugIf } from '@src/logger/logger.js';
import { CapabilityError, ClientConnectionError, ClientNotFoundError } from '@src/utils/core/errorTypes.js';
import { executeOperation } from '@src/utils/core/operationExecution.js';

import { ClientFactory } from './clientFactory.js';
import { ConnectionHandler } from './connectionHandler.js';
import { OAuthFlowHandler } from './oauthFlowHandler.js';
import { TransportRecreator } from './transportRecreator.js';
import { OAuthRequiredError } from './types.js';

export { OAuthRequiredError };

export class ClientManager {
  private static instance: ClientManager;
  private outboundConns: OutboundConnections = new Map();
  private transports: Record<string, AuthProviderTransport> = {};
  private connectionSemaphore: Map<string, Promise<void>> = new Map();
  /**
   * Periodic `ping` timers for remote HTTP/SSE clients. Keeps long-lived
   * SSE streams alive across proxy/edge idle timeouts (e.g. Cloudflare in
   * front of mcp.notion.com cuts idle SSE after ~5 min). One entry per
   * connected server; cleared in onclose. stdio transports are exempt.
   */
  private pingIntervals: Map<string, ReturnType<typeof setInterval>> = new Map();
  /**
   * Servers whose upstream session is being re-established, so a burst of
   * failing pings and requests reconnects once instead of once per error.
   */
  private sessionReconnects: Map<string, Promise<void>> = new Map();
  private instructionAggregator?: InstructionAggregator;
  private clientFactory: ClientFactory;
  private connectionHandler: ConnectionHandler;
  private oauthFlowHandler: OAuthFlowHandler;
  private transportRecreator: TransportRecreator;

  private constructor() {
    this.clientFactory = new ClientFactory();
    this.connectionHandler = new ConnectionHandler();
    this.oauthFlowHandler = new OAuthFlowHandler();
    this.transportRecreator = new TransportRecreator();
  }

  public static getOrCreateInstance(): ClientManager {
    if (!ClientManager.instance) {
      ClientManager.instance = new ClientManager();
    }
    return ClientManager.instance;
  }

  public static get current(): ClientManager {
    return ClientManager.instance;
  }

  public static resetInstance(): void {
    ClientManager.instance = undefined as unknown as ClientManager;
  }

  public setInstructionAggregator(aggregator: InstructionAggregator): void {
    this.instructionAggregator = aggregator;
  }

  private extractAndCacheInstructions(name: string, client: Client): void {
    try {
      const instructions = client.getInstructions();
      const connectionInfo = this.outboundConns.get(name);
      if (connectionInfo) {
        connectionInfo.instructions = instructions;
      }

      if (this.instructionAggregator) {
        this.instructionAggregator.setInstructions(name, instructions);
      }

      if (instructions?.trim()) {
        debugIf(() => ({
          message: `Cached instructions for ${name}: ${instructions.length} characters`,
          meta: { name, instructionLength: instructions.length },
        }));
      } else {
        debugIf(() => ({ message: `No instructions available for ${name}`, meta: { name } }));
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.warn(`Failed to extract instructions from ${name}: ${errorMessage}`, {
        error: errorMessage,
        clientName: name,
        transportType: this.outboundConns.get(name)?.transport?.constructor.name,
        connectionStatus: this.outboundConns.get(name)?.status,
      });
    }
  }

  private setupConnectionHandlers(name: string, client: Client): void {
    client.onclose = () => {
      const clientInfo = this.outboundConns.get(name);
      if (clientInfo) {
        clientInfo.status = ClientStatus.Disconnected;
      }
      this.instructionAggregator?.removeServer(name);
      this.stopKeepalivePing(name);
      logger.info(`Client ${name} disconnected`);
    };

    client.onerror = (error) => {
      logger.error(`Client ${name} error: ${error}`);
      if (this.isLostSessionError(error)) {
        void this.reconnectAfterSessionLoss(name, error);
      }
    };

    this.startKeepalivePing(name, client);
  }

  /**
   * The upstream no longer knows our session: a Streamable HTTP server answers 404 for an unknown
   * mcp-session-id (the MCP spec tells the client to start a new session), which happens whenever
   * the upstream process restarts while we keep running. GitHub's remote MCP instead returns
   * HTTP 400 with the plain-text body "invalid session".
   */
  private isLostSessionError(error: unknown): boolean {
    if (error instanceof StreamableHTTPError) {
      if (error.code === 404) {
        return true;
      }
      if (error.code === 400 && /\bError POSTing to endpoint:\s+invalid session\s*$/i.test(error.message)) {
        return true;
      }
      // An upstream 1MCP before the 404 fix answered an unknown session id with
      // 400 {"error":{"message":"Bad Request: Server not initialized"}}.
      if (error.code === 400 && /Server not initialized/i.test(error.message)) {
        return true;
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    return /session not found/i.test(message);
  }

  /**
   * Re-establish a remote client whose session the upstream dropped. Before this, the dead session
   * id was reused forever: every ping and call failed with "Session not found" and the server's
   * tools stayed missing until the whole agent restarted (all platform_redis_* after an a4c-dbhub
   * rollout on 2026-10-30). Reuses the Restart-OAuth path: a fresh transport (same URL, headers and
   * OAuth provider, no session id) and createSingleClient.
   */
  private reconnectAfterSessionLoss(name: string, error: unknown): Promise<void> {
    const inFlight = this.sessionReconnects.get(name);
    if (inFlight) {
      return inFlight;
    }

    const reconnect = (async () => {
      const current = this.outboundConns.get(name);
      const transport = current?.transport ?? this.transports[name];
      if (!(transport instanceof StreamableHTTPClientTransport) && !(transport instanceof SSEClientTransport)) {
        return;
      }

      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`Upstream session lost for ${name}; reconnecting with a new session`, {
        reason: message.slice(0, 200),
      });
      this.stopKeepalivePing(name);

      if (current?.client) {
        // The old client must not report the close below as a disconnect of the new one.
        current.client.onclose = undefined;
        current.client.onerror = undefined;
        try {
          await current.client.close();
        } catch (closeError) {
          debugIf(() => ({ message: `Closing the stale client of ${name} failed: ${closeError}` }));
        }
      }

      const freshTransport = this.transportRecreator.recreateHttpTransport(transport, name);
      this.replaceTransport(name, freshTransport);
      try {
        await this.createSingleClient(name, freshTransport);
        logger.info(`Reconnected ${name} after a lost upstream session`);
      } catch (reconnectError) {
        const reconnectMessage = reconnectError instanceof Error ? reconnectError.message : String(reconnectError);
        logger.error(`Reconnect of ${name} after a lost upstream session failed: ${reconnectMessage}`);
      }
    })();

    this.sessionReconnects.set(name, reconnect);
    return reconnect.finally(() => {
      this.sessionReconnects.delete(name);
    });
  }

  /**
   * Send periodic `ping` to remote HTTP/SSE servers to keep the underlying
   * connection alive across proxy/edge idle timeouts. Skipped for stdio
   * transports (local child processes don't need it). Disabled when the
   * configured interval is 0 or negative.
   */
  private startKeepalivePing(name: string, client: Client): void {
    const transport = this.outboundConns.get(name)?.transport ?? this.transports[name];
    const isRemoteHttp = transport instanceof StreamableHTTPClientTransport || transport instanceof SSEClientTransport;
    if (!isRemoteHttp) {
      return;
    }

    const rawInterval = process.env.ONE_MCP_REMOTE_PING_INTERVAL_MS;
    const intervalMs = Number.isFinite(Number(rawInterval)) ? Number(rawInterval) : 60_000;
    if (intervalMs <= 0) {
      return;
    }

    this.stopKeepalivePing(name);

    const sendPing = async (): Promise<void> => {
      try {
        await client.ping();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const authTransport = transport as AuthProviderTransport;
        if (this.isOAuthCredentialFailure(error) && authTransport.oauthProvider?.tokens() !== undefined) {
          this.markAwaitingOAuth(name, authTransport, error);
          return;
        }
        // -32601 Method not found: the upstream server doesn't implement
        // the MCP `ping` method (Slack, some HTTP shims). Sending it every
        // 60s would spam the warn log forever and, on rate-limited targets
        // like Slack, even contribute to "ratelimited" responses. Stop the
        // interval for this server permanently — keepalive only matters for
        // SSE-style transports that proxies idle-cut, and those that don't
        // accept ping wouldn't be kept alive by it anyway.
        if (message.includes('-32601') || /Method not found/i.test(message)) {
          logger.info(
            `Keepalive ping disabled for ${name}: upstream does not implement ping (${message.slice(0, 120)})`,
          );
          this.stopKeepalivePing(name);
          return;
        }
        if (this.isLostSessionError(error)) {
          void this.reconnectAfterSessionLoss(name, error);
          return;
        }
        logger.warn(`Keepalive ping failed for ${name}: ${message}`);
      }
    };

    // Fire one ping immediately after connect. Reasons:
    // - Exercises stored OAuth tokens early; if access_token is near expiry
    //   (e.g. pod was idle longer than access_token TTL), MCP SDK refreshes
    //   via refresh_token here and saves the rotated tokens to disk before
    //   any external user request races with rotation.
    // - Validates that the loaded session is actually live; a stale
    //   refresh_token surfaces as a warn-level reconnect signal here rather
    //   than as a silent failure on the first real call.
    void sendPing();

    const handle = setInterval(sendPing, intervalMs);

    if (typeof handle.unref === 'function') {
      handle.unref();
    }

    this.pingIntervals.set(name, handle);
    debugIf(() => ({
      message: `Keepalive ping started for ${name}`,
      meta: { intervalMs, firedImmediately: true },
    }));
  }

  private isOAuthCredentialFailure(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /\b401\b|unauthori[sz]ed|invalid[ _-]?(?:grant|token)|expired[ _-]?token|refresh[ _-]?token|grant not found/i.test(
      message,
    );
  }

  private markAwaitingOAuth(name: string, transport: AuthProviderTransport, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    transport.oauthProvider?.invalidateTokens(message);

    const clientInfo = this.outboundConns.get(name);
    if (clientInfo) {
      clientInfo.status = ClientStatus.AwaitingOAuth;
      clientInfo.authorizationUrl = undefined;
      clientInfo.oauthStartTime = new Date();
      clientInfo.lastError = error instanceof Error ? error : new Error(message);
    }

    this.instructionAggregator?.removeServer(name);
    this.stopKeepalivePing(name);
    logger.warn(`OAuth reauthorization required for ${name}: ${message}`);
  }

  private stopKeepalivePing(name: string): void {
    const handle = this.pingIntervals.get(name);
    if (!handle) {
      return;
    }
    clearInterval(handle);
    this.pingIntervals.delete(name);
  }

  /**
   * Create multiple MCP clients in parallel with controlled concurrency
   *
   * @remarks Uses ParallelExecutor to create clients concurrently with a maximum
   * of DEFAULT_MAX_CONCURRENT_LOADS (5) simultaneous connections. Individual
   * client creation failures are captured in the OutboundConnections map with
   * appropriate error status, allowing other clients to continue loading.
   *
   * Error handling details:
   * - OAuthRequiredError: Client status set to AwaitingOAuth
   * - Other errors: Client status set to Error with lastError populated
   *
   * @param transports - Map of server names to their transport configurations
   * @returns Map of all attempted connections (successful, failed, and awaiting OAuth)
   */
  public async createClients(transports: Record<string, AuthProviderTransport>): Promise<OutboundConnections> {
    this.transports = transports;
    this.outboundConns.clear();

    const executor = new ParallelExecutor<[string, AuthProviderTransport], void>();
    const serverEntries = Object.entries(transports);
    const initialCount = serverEntries.length;

    await executor.execute(serverEntries, async ([name, transport]) => this.createClient(name, transport), {
      maxConcurrent: DEFAULT_MAX_CONCURRENT_LOADS,
    });

    // Check for failures and log summary
    let failedClientCount = 0;
    for (const conn of this.outboundConns.values()) {
      if (conn.status === ClientStatus.Error) {
        failedClientCount++;
      }
    }

    if (failedClientCount > 0) {
      logger.error(`Some clients failed to initialize: ${failedClientCount}/${initialCount}`);
    }

    let oauthClientCount = 0;
    for (const conn of this.outboundConns.values()) {
      if (conn.status === ClientStatus.AwaitingOAuth) {
        oauthClientCount++;
      }
    }

    if (oauthClientCount > 0) {
      logger.info(`Clients awaiting OAuth authorization: ${oauthClientCount}/${initialCount}`);
    }

    return this.outboundConns;
  }

  private async createClient(name: string, transport: AuthProviderTransport): Promise<void> {
    logger.info(`Creating client for ${name}`);
    try {
      const client = this.clientFactory.createClient();
      const connectedClient = await this.connectionHandler.connectWithRetry(client, transport, name, undefined, (t) =>
        this.transportRecreator.recreateHttpTransport(t),
      );

      this.outboundConns.set(name, {
        name,
        transport,
        client: connectedClient,
        status: ClientStatus.Connected,
        lastConnected: new Date(),
      });
      logger.info(`Client created for ${name}`);

      this.extractAndCacheInstructions(name, connectedClient);
      this.setupConnectionHandlers(name, connectedClient);
    } catch (error) {
      this.handleClientCreationError(name, transport, error);
    }
  }

  private handleClientCreationError(name: string, transport: AuthProviderTransport, error: unknown): void {
    if (error instanceof OAuthRequiredError) {
      logger.info(`OAuth authorization required for ${name}`, {
        reason: error.message,
        hasAuthorizationUrl: !!this.oauthFlowHandler.extractAuthorizationUrl(transport),
        clientName: name,
        transportType: transport.constructor.name,
      });
      const authorizationUrl = this.oauthFlowHandler.extractAuthorizationUrl(transport);
      this.outboundConns.set(name, {
        name,
        transport,
        client: error.client,
        status: ClientStatus.AwaitingOAuth,
        authorizationUrl,
        oauthStartTime: new Date(),
      });
    } else {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`Failed to create client for ${name}: ${errorMessage}`, {
        error: errorMessage,
        clientName: name,
        transportType: transport.constructor.name,
        connectionStatus: this.outboundConns.get(name)?.status,
        stack: error instanceof Error ? error.stack : undefined,
      });
      this.outboundConns.set(name, {
        name,
        transport,
        client: this.clientFactory.createClient(),
        status: ClientStatus.Error,
        lastError: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  public getClient(clientName: string): OutboundConnection {
    const client = this.outboundConns.get(clientName);
    if (!client) {
      throw new ClientNotFoundError(clientName);
    }
    return client;
  }

  public getClients(): OutboundConnections {
    return this.outboundConns;
  }

  public async createSingleClient(
    name: string,
    transport: AuthProviderTransport,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const existingPromise = this.connectionSemaphore.get(name);
    if (existingPromise) {
      await existingPromise;
      return;
    }

    if (abortSignal?.aborted) {
      throw new Error(`Operation aborted: ${abortSignal.reason || 'Request cancelled'}`);
    }

    const connectionPromise = this.createSingleClientInternal(name, transport, abortSignal);
    this.connectionSemaphore.set(name, connectionPromise);

    try {
      await connectionPromise;
    } finally {
      this.connectionSemaphore.delete(name);
    }
  }

  private async createSingleClientInternal(
    name: string,
    transport: AuthProviderTransport,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    logger.info(`Creating client for ${name}`);
    this.transports[name] = transport;

    try {
      if (abortSignal?.aborted) {
        throw new Error(`Operation aborted: ${abortSignal.reason || 'Request cancelled'}`);
      }

      const client = this.clientFactory.createClient();
      const connectedClient = await this.connectionHandler.connectWithRetry(client, transport, name, abortSignal, (t) =>
        this.transportRecreator.recreateHttpTransport(t),
      );

      this.outboundConns.set(name, {
        name,
        transport,
        client: connectedClient,
        status: ClientStatus.Connected,
        lastConnected: new Date(),
      });
      logger.info(`Client created for ${name}`);

      this.extractAndCacheInstructions(name, connectedClient);
      this.setupConnectionHandlers(name, connectedClient);
    } catch (error) {
      this.handleSingleClientError(name, transport, error);
      throw error;
    }
  }

  private handleSingleClientError(name: string, transport: AuthProviderTransport, error: unknown): void {
    if (error instanceof OAuthRequiredError) {
      logger.info(`OAuth authorization required for ${name}`, {
        reason: error.message,
        hasAuthorizationUrl: !!this.oauthFlowHandler.extractAuthorizationUrl(transport),
        clientName: name,
        transportType: transport.constructor.name,
      });
      const authorizationUrl = this.oauthFlowHandler.extractAuthorizationUrl(transport);
      this.outboundConns.set(name, {
        name,
        transport,
        client: error.client,
        status: ClientStatus.AwaitingOAuth,
        authorizationUrl,
        oauthStartTime: new Date(),
      });
    } else {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`Failed to create client for ${name}: ${errorMessage}`, {
        error: errorMessage,
        clientName: name,
        transportType: transport.constructor.name,
        connectionStatus: this.outboundConns.get(name)?.status,
        stack: error instanceof Error ? error.stack : undefined,
      });
      this.outboundConns.set(name, {
        name,
        transport,
        client: this.clientFactory.createClient(),
        status: ClientStatus.Error,
        lastError: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  public initializeClientsAsync(transports: Record<string, AuthProviderTransport>): OutboundConnections {
    this.transports = transports;
    this.outboundConns.clear();
    logger.info(`Initialized client storage for ${Object.keys(transports).length} transports`);
    return this.outboundConns;
  }

  public getTransport(name: string): AuthProviderTransport | undefined {
    return this.transports[name];
  }

  public getTransportNames(): string[] {
    return Object.keys(this.transports);
  }

  /**
   * Swap the transport instance stored for a server. Used during the
   * Restart-OAuth flow where the old transport's `_abortController` is left
   * in an aborted-but-truthy state by the SDK's close(), so the next start()
   * throws "already started!". Callers should pass a freshly built transport
   * (e.g. via TransportRecreator.recreateHttpTransport) so subsequent
   * connect() and completeOAuthAndReconnect() calls operate on the new
   * instance. Also propagates the swap into the live OutboundConnection
   * entry so observers reading clientInfo.transport see the new one.
   */
  public replaceTransport(serverName: string, transport: AuthProviderTransport): void {
    this.transports[serverName] = transport;
    const clientInfo = this.outboundConns.get(serverName);
    if (clientInfo) {
      clientInfo.transport = transport;
    }
  }

  public async completeOAuthAndReconnect(serverName: string, authorizationCode: string): Promise<void> {
    const clientInfo = this.outboundConns.get(serverName);
    if (!clientInfo) {
      throw new ClientNotFoundError(serverName);
    }

    const oldTransport = clientInfo.transport;
    const newTransport = this.transportRecreator.recreateHttpTransport(oldTransport, serverName);

    const updatedInfo = await this.oauthFlowHandler.completeOAuthAndReconnect(
      serverName,
      oldTransport,
      newTransport,
      authorizationCode,
      clientInfo,
    );

    this.outboundConns.set(serverName, updatedInfo);
    this.transports[serverName] = newTransport;

    this.extractAndCacheInstructions(serverName, updatedInfo.client);
    this.setupConnectionHandlers(serverName, updatedInfo.client);
  }

  public async executeClientOperation<T>(
    clientName: string,
    operation: (clientInfo: OutboundConnection) => Promise<T>,
    options: OperationOptions = {},
    requiredCapability?: ServerCapability,
  ): Promise<T> {
    const outboundConn = this.getClient(clientName);

    if (outboundConn.status !== ClientStatus.Connected || !outboundConn.client.transport) {
      throw new ClientConnectionError(clientName, new Error('Client not connected'));
    }

    if (requiredCapability && !outboundConn.capabilities?.[requiredCapability]) {
      throw new CapabilityError(clientName, String(requiredCapability));
    }

    return executeOperation(() => operation(outboundConn), `client ${clientName}`, options);
  }

  public createClientInstance(): Client {
    return this.clientFactory.createClientInstance();
  }

  public createPooledClientInstance(): Client {
    return this.clientFactory.createPooledClientInstance();
  }

  public async removeClient(name: string): Promise<void> {
    const clientInfo = this.outboundConns.get(name);
    if (!clientInfo) {
      return;
    }

    logger.info(`Removing client ${name}...`);

    try {
      if (clientInfo.transport) {
        try {
          await clientInfo.transport.close();
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          logger.warn(`Error closing transport for ${name}: ${errorMessage}`, {
            error: errorMessage,
            clientName: name,
            transportType: clientInfo.transport?.constructor.name,
          });
        }
      }

      this.outboundConns.delete(name);
      delete this.transports[name];
      this.instructionAggregator?.removeServer(name);

      logger.info(`Client ${name} removed successfully`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`Error removing client ${name}: ${errorMessage}`, {
        error: errorMessage,
        clientName: name,
        stack: error instanceof Error ? error.stack : undefined,
      });
      throw error;
    }
  }
}

export default ClientManager;
