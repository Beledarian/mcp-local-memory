// Stateless Streamable HTTP (/mcp) + optional Legacy SSE (/sse) MCP server
import http from 'node:http';
import { createRequire } from 'node:module';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  AuthMode,
  InvalidJsonError,
  PayloadTooLargeError,
  isHostAllowed,
  parseBoolEnv,
  readJsonBody,
  resolveAuthConfig,
  verifyBearerAuth,
} from './auth.js';

const require = createRequire(import.meta.url);
const PKG_VERSION: string = (() => {
  try {
    return require('../../package.json').version || '2.3.0';
  } catch {
    return '2.3.0';
  }
})();

export type { AuthMode };

export interface SseServerOptions {
  port?: number;
  host?: string;
  token?: string | null;
  authKeyFile?: string | null;
  authMode?: AuthMode;
  enableLegacySse?: boolean;
  allowedHosts?: string[];
  maxBodyBytes?: number;
  corsOrigin?: string | null;
}

export function startSseServer(
  serverFactory: () => Server,
  options: SseServerOptions = {}
): http.Server {
  const port = options.port ?? (Number(process.env.PORT) || Number(process.env.MCP_PORT) || 8320);
  const host = options.host ?? (process.env.HOST || '0.0.0.0');
  const maxBodyBytes = options.maxBodyBytes
    ?? (Number(process.env.MCP_MAX_BODY_BYTES) || 4 * 1024 * 1024);
  const corsOrigin = options.corsOrigin !== undefined
    ? options.corsOrigin
    : (process.env.MCP_CORS_ORIGIN?.trim() || null);

  const auth = resolveAuthConfig({ ...options, port, host });
  const transportEnv = (process.env.MCP_TRANSPORT || '').trim().toLowerCase();
  const defaultLegacySse = transportEnv === 'sse' || transportEnv === '';
  const enableLegacySse = options.enableLegacySse !== undefined
    ? options.enableLegacySse
    : parseBoolEnv(process.env.MCP_ENABLE_LEGACY_SSE, defaultLegacySse);

  const legacySessions = new Map<string, { transport: SSEServerTransport; server: Server }>();

  async function handleStatelessMcpPost(req: http.IncomingMessage, res: http.ServerResponse) {
    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req, maxBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: err.message }), () => {
          req.destroy();
        });
        return;
      }
      if (err instanceof InvalidJsonError) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32700, message: 'Parse error: Invalid JSON' },
          id: null,
        }));
        return;
      }
      throw err;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const serverInstance = serverFactory();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      transport.close().catch(() => {});
      serverInstance.close().catch(() => {});
    };

    res.on('close', cleanup);

    try {
      await serverInstance.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      if (!res.writableEnded) cleanup();
      throw err;
    }
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      if (corsOrigin) {
        res.setHeader('Access-Control-Allow-Origin', corsOrigin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID');
        res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
        res.setHeader('Vary', 'Origin');
      }

      if (req.method === 'OPTIONS') {
        res.writeHead(corsOrigin ? 204 : 405);
        res.end();
        return;
      }

      if (!isHostAllowed(req.headers.host, auth.allowedHosts)) {
        res.writeHead(421, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Misdirected Request: Host not allowed' }));
        return;
      }

      const hostHeader = req.headers.host || `localhost:${port}`;
      const protocol = (req.socket as any).encrypted ? 'https' : 'http';
      const url = new URL(req.url || '/', `${protocol}://${hostHeader}`);
      const normalizedPath = url.pathname.replace(/\/+$/, '') || '/';

      if (req.method === 'GET' && (normalizedPath === '/health' || normalizedPath === '/healthz')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          service: 'mcp-local-memory',
          version: PKG_VERSION,
          transport: 'streamable-http',
          legacySseEnabled: enableLegacySse,
          authMode: auth.authMode,
          activeSessions: legacySessions.size,
          legacySessions: legacySessions.size,
          streamableSessions: 0,
          timestamp: new Date().toISOString(),
        }));
        return;
      }

      if (!verifyBearerAuth(req, normalizedPath, auth)) {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': 'Bearer',
        });
        res.end(JSON.stringify({ error: 'Unauthorized: Invalid or missing bearer token' }));
        return;
      }

      if (normalizedPath === '/mcp') {
        if (req.method === 'POST') {
          await handleStatelessMcpPost(req, res);
          return;
        }
        if (req.method === 'GET' || req.method === 'DELETE') {
          res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
          res.end(JSON.stringify({ error: 'Stateless Streamable HTTP server: POST /mcp only' }));
          return;
        }
      }

      if (normalizedPath === '/sse' || normalizedPath === '/messages' || normalizedPath === '/message') {
        if (!enableLegacySse) {
          res.writeHead(410, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: 'Legacy SSE transport retired; use POST /mcp (Streamable HTTP)',
          }));
          return;
        }

        if (req.method === 'GET' && normalizedPath === '/sse') {
          console.error('[DEPRECATION] legacy GET /sse connection — migrate client to POST /mcp');
          const transport = new SSEServerTransport('/messages', res);
          const legacyId = transport.sessionId;
          const serverInstance = serverFactory();
          legacySessions.set(legacyId, { transport, server: serverInstance });

          transport.onclose = () => {
            const entry = legacySessions.get(legacyId);
            legacySessions.delete(legacyId);
            entry?.server.close().catch(() => {});
          };

          await serverInstance.connect(transport);
          return;
        }

        if (req.method === 'POST' && (normalizedPath === '/messages' || normalizedPath === '/message')) {
          const querySessionId = (url.searchParams.get('sessionId') || '').trim();
          const entry = querySessionId ? legacySessions.get(querySessionId) : undefined;
          if (!entry) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32001, message: `Session not found: ${querySessionId || 'unspecified'}` },
              id: null,
            }));
            return;
          }
          await entry.transport.handlePostMessage(req, res);
          return;
        }

        if (req.method === 'POST' && normalizedPath === '/sse') {
          console.error('[DEPRECATION] POST /sse — migrate client to POST /mcp');
          await handleStatelessMcpPost(req, res);
          return;
        }

        if (req.method === 'DELETE' && normalizedPath === '/sse') {
          res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'GET, POST' });
          res.end(JSON.stringify({ error: 'Method Not Allowed' }));
          return;
        }
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
    } catch (err: any) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error: ' + (err?.message || 'Unknown error') },
          id: null,
        }));
      }
    }
  });

  const heartbeatInterval = setInterval(() => {
    for (const entry of legacySessions.values()) {
      try {
        entry.transport.send({ jsonrpc: '2.0', method: 'ping' } as any).catch(() => {});
      } catch {}
    }
  }, 25000);
  heartbeatInterval.unref();

  httpServer.on('close', () => {
    clearInterval(heartbeatInterval);
    for (const entry of legacySessions.values()) {
      try { entry.transport.close(); } catch {}
      try { entry.server.close().catch(() => {}); } catch {}
    }
    legacySessions.clear();
  });

  httpServer.listen(port, host, () => {
    console.error(
      `[Server] Memory MCP Server v${PKG_VERSION} listening on http://${host}:${port}/mcp ` +
      `(auth=${auth.authMode}, legacySse=${enableLegacySse}, health=/health)`
    );
  });

  return httpServer;
}

export const startHttpServer = startSseServer;
