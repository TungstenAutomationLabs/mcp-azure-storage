/**
 * The MCP server built for one request, and the POST /mcp handler.
 *
 * Every request gets a fresh McpServer whose tools and resources are all
 * registered for the request's storage account alone: the account the API
 * key middleware chose from the presented key (accounts/request-account).
 * Kept apart from server.ts, which starts listening when imported, so the
 * request path can be tested as it runs.
 *
 * @module mcp-server
 */

import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { wrapResourceErrorHandler, wrapToolErrorHandler } from "./utils/errors.js";
import { registerBlobTools } from "./tools/blob-tools.js";
import { registerTableTools } from "./tools/table-tools.js";
import { registerQueueTools } from "./tools/queue-tools.js";
import { registerFileShareTools } from "./tools/fileshare-tools.js";
import { registerUtilityTools } from "./tools/utility-tools.js";
import { registerBlobResources } from "./resources/blob-resources.js";
import { registerFileShareResources } from "./resources/fileshare-resources.js";
import { registerQueueResources } from "./resources/queue-resources.js";
import { registerTableResources } from "./resources/table-resources.js";
import { buildDisabledToolError } from "./utils/disabled-tools.js";
import { warn, error as logError } from "./utils/otel-logger.js";
import { recordRequest, recordError, recordStaleSession, sanitiseToolName } from "./utils/metrics.js";
import {
  accountLogAttributes,
  requestAccount,
  type RequestAccount,
} from "./accounts/request-account.js";

/** What every request's MCP server is built with. */
export interface McpServerOptions {
  /** The application version reported to MCP clients. */
  readonly version: string;
  /** Disabled tools (DISABLED_TOOLS), lower case. */
  readonly disabledToolNames: ReadonlySet<string>;
}

/**
 * Create a fresh MCP server instance with all tools and resources.
 *
 * A new instance is created for each incoming request (stateless mode).
 * Every tool and resource is registered for the request's account alone
 * (chosen by authentication from the presented key): their SDK clients,
 * credentials and signed links are built from `account.config` and nothing
 * else.
 *
 * When DISABLED_TOOLS is configured, disabled tool names are silently
 * skipped during registration. The `disabledToolNames` set is used by
 * the pre-dispatch guard in the POST /mcp handler to reject calls to
 * disabled tools with a structured forbidden error.
 *
 * @param account - The request's storage account (accounts/request-account).
 * @param options - The server's version and its disabled tools.
 * @returns A fully-configured McpServer ready to connect to a transport.
 */
export function createMcpServer(account: RequestAccount, options: McpServerOptions): McpServer {
  const config = account.config;
  const { disabledToolNames } = options;
  const server = new McpServer({
    name: "azure-storage-mcp",
    version: options.version,
  });

  // -- Structured error wrapper -----------------------------------------------
  // Patches server.tool() so every handler is wrapped in try/catch.
  // On error the wrapper converts the exception to a StructuredError JSON
  // payload and re-throws, so the MCP SDK returns isError: true with the
  // JSON string as the text content. Must be called before tool registration.
  wrapToolErrorHandler(server);
  // A failed resource read answers a caller-safe message, never the thrown
  // error's own (an identity error's can name the identity).
  wrapResourceErrorHandler(server);

  // -- Disabled-tool gating layer ---------------------------------------------
  // If DISABLED_TOOLS is configured, wrap server.tool() a second time
  // (after the error wrapper) to silently skip registration for any tool
  // whose name appears in the disabled set. This means disabled tools are
  // never registered, so they don't appear in tools/list and can't be
  // invoked through the MCP SDK path. The pre-dispatch guard in the POST
  // /mcp handler provides a belt-and-suspenders safeguard.
  if (disabledToolNames.size > 0) {
    const origTool = server.tool.bind(server);
    (server as any).tool = function gatedTool(...args: unknown[]) {
      // The first argument is always the tool name (string).
      const toolName = args[0];
      if (typeof toolName === "string" && disabledToolNames.has(toolName.toLowerCase())) {
        // Skip registration entirely -- tool will not appear in tools/list
        return;
      }
      return (origTool as Function).apply(server, args);
    };
  }

  // -- Tools -- actions that read or mutate storage --
  registerBlobTools(server, config);
  registerTableTools(server, config);
  registerQueueTools(server, config);
  registerFileShareTools(server, config);
  registerUtilityTools(server, config);

  // -- Resources (12 total) -- read-only, URI-addressable data --
  registerBlobResources(server, config);
  registerFileShareResources(server, config);
  registerQueueResources(server, config);
  registerTableResources(server, config);

  return server;
}

/**
 * The POST /mcp handler (fully stateless).
 *
 * Every request creates a fresh McpServer + StreamableHTTPServerTransport,
 * processes the JSON-RPC message, and disposes the server. No session state
 * survives across requests or replicas.
 *
 * If a client sends an Mcp-Session-Id header (e.g. from a previous stateful
 * deployment), it is ignored gracefully -- the request is processed normally
 * without returning a 404.
 *
 * Mount it after the API key middleware, which chooses the request's account.
 *
 * @param options - The server's version and its disabled tools.
 */
export function createMcpPostHandler(options: McpServerOptions) {
  const { disabledToolNames } = options;
  return async function mcpPost(req: Request, res: Response): Promise<void> {
    // -- Gracefully ignore stale session IDs from clients --
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (sessionId) {
      warn("Stale session ID received (stateless mode)", {
        sessionIdPrefix: sessionId.substring(0, 8),
        replica: process.env.CONTAINER_APP_REPLICA_NAME || "local",
      });
      recordStaleSession();
    }

    // -- Extract JSON-RPC method and tool name for metrics --
    const body = req.body;
    const method: string = body?.method || "unknown";
    const toolName: string | undefined =
      method === "tools/call" ? sanitiseToolName(body?.params?.name) : undefined;

    // Record the request metric (bounded labels only)
    recordRequest(method, toolName);

    // -- Pre-dispatch guard: reject calls to disabled tools --
    // Check before processing so disabled tools are rejected consistently.
    // Only applies to tools/call requests.
    if (disabledToolNames.size > 0) {
      const isToolCall = body?.method === "tools/call";
      if (isToolCall) {
        const targetTool = body?.params?.name;
        if (typeof targetTool === "string" && disabledToolNames.has(targetTool.toLowerCase())) {
          const forbidden = buildDisabledToolError(targetTool);
          res.status(403).json({
            jsonrpc: "2.0",
            id: body?.id ?? null,
            error: {
              code: -32603,
              message: forbidden.error,
              data: forbidden.data,
            },
          });
          return;
        }
      }
    }

    // -- Stateless request: create a fresh server per request --
    // The account authentication chose from the presented key, and only it.
    const account = requestAccount(res);
    const mcpServer = createMcpServer(account, options);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless -- no session ID in responses
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Internal error";
      logError("MCP request error", { error: message, ...accountLogAttributes(account) });
      recordError(method);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message },
        });
      }
    } finally {
      // Clean up one-shot resources to prevent connection/memory leaks
      try { await mcpServer.close(); } catch { /* ignore */ }
    }
  };
}
