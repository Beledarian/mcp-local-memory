import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { startSseServer } from '../src/server/sse.js';

const PKG_VERSION: string = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const TEST_KEY = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4'; // 32 chars (>=24)

function createDummyServer(): Server {
  const server = new Server(
    { name: 'mcp-local-memory-test', version: PKG_VERSION },
    { capabilities: { tools: {} } }
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'test_tool',
        description: 'a test tool',
        inputSchema: { type: 'object' },
      },
    ],
  }));
  return server;
}

async function waitListen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => {
    if (server.listening) resolve();
    else server.on('listening', () => resolve());
  });
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

test('Stateless Streamable HTTP (/mcp), Auth Hardening, Host Guard, and Legacy SSE Toggle', async () => {
  const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-auth-'));
  const keyFile = path.join(keyDir, 'auth-key');
  fs.writeFileSync(keyFile, `${TEST_KEY}\n`, 'utf8');

  const server = startSseServer(createDummyServer, {
    port: 0,
    host: '127.0.0.1',
    authKeyFile: keyFile,
    authMode: 'required',
    enableLegacySse: true,
    maxBodyBytes: 4096,
  });

  const baseUrl = await waitListen(server);
  const authHeaders = {
    Authorization: `Bearer ${TEST_KEY}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };

  try {
    // 1. Open health check
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthData = (await healthRes.json()) as any;
    assert.equal(healthData.status, 'ok');
    assert.equal(healthData.version, PKG_VERSION);
    assert.equal(healthData.transport, 'streamable-http');
    assert.equal(healthData.authMode, 'required');
    assert.equal(healthData.legacySseEnabled, true);

    // 2. Host header DNS-rebinding guard -> 421
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const addr = server.address() as { port: number };
      const req = http.request(
        { hostname: '127.0.0.1', port: addr.port, path: '/health', method: 'GET', headers: { Host: 'evil.example' } },
        (res) => { res.resume(); resolve(res.statusCode || 0); },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHostStatus, 421);

    // 3. Unauthenticated POST /mcp -> 401 + WWW-Authenticate: Bearer
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.headers.get('www-authenticate'), 'Bearer');

    // 4. Query-param ?token= is rejected -> 401
    const queryTokenRes = await fetch(`${baseUrl}/mcp?token=${TEST_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(queryTokenRes.status, 401);

    // 5. Stateless POST /mcp initialize -> 200 application/json, NO Mcp-Session-Id
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.headers.get('mcp-session-id'), null);
    assert.match(initRes.headers.get('content-type') || '', /application\/json/);
    const initJson = (await initRes.json()) as any;
    assert.equal(initJson.result.serverInfo.name, 'mcp-local-memory-test');

    // 6. Stateless tools/list with stale Mcp-Session-Id succeeds without prior initialize
    const toolsRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': 'stale-pre-restart-id' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(toolsRes.status, 200);
    const toolsJson = (await toolsRes.json()) as any;
    assert.equal(toolsJson.result.tools[0].name, 'test_tool');

    // 7. GET /mcp and DELETE /mcp -> 405 Allow: POST
    const getMcp = await fetch(`${baseUrl}/mcp`, { headers: { Authorization: `Bearer ${TEST_KEY}` } });
    assert.equal(getMcp.status, 405);
    assert.equal(getMcp.headers.get('allow'), 'POST');
    const delMcp = await fetch(`${baseUrl}/mcp`, { method: 'DELETE', headers: { Authorization: `Bearer ${TEST_KEY}` } });
    assert.equal(delMcp.status, 405);
    assert.equal(delMcp.headers.get('allow'), 'POST');

    // 8. Oversized body -> 413
    const bigRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', pad: 'x'.repeat(5000) }),
    });
    assert.equal(bigRes.status, 413);

    // 9. Legacy GET /sse still works when enableLegacySse=true (Bearer header auth)
    let legacySseRes: http.IncomingMessage | null = null;
    const legacySessionId = await new Promise<string>((resolve, reject) => {
      const sseReq = http.request(
        `${baseUrl}/sse`,
        { method: 'GET', headers: { Accept: 'text/event-stream', Authorization: `Bearer ${TEST_KEY}` } },
        (sseRes) => {
          legacySseRes = sseRes;
          assert.equal(sseRes.statusCode, 200);
          sseRes.on('data', (chunk) => {
            const match = chunk.toString().match(/sessionId=([a-f0-9-]+)/);
            if (match) resolve(match[1]);
          });
          sseRes.on('error', reject);
        },
      );
      sseReq.on('error', reject);
      sseReq.end();
    });
    assert.ok(legacySessionId);
    legacySseRes?.destroy();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(keyDir, { recursive: true, force: true });
  }
});

test('Strict mode retires /sse with 410 Gone and rejects short auth keys fail-closed', async () => {
  const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-auth-short-'));
  const shortFile = path.join(keyDir, 'short-key');
  fs.writeFileSync(shortFile, 'too-short\n', 'utf8');

  try {
    assert.throws(() => {
      startSseServer(createDummyServer, {
        port: 0,
        host: '127.0.0.1',
        authKeyFile: shortFile,
        authMode: 'required',
      });
    }, /at least 24 characters/);
  } finally {
    fs.rmSync(keyDir, { recursive: true, force: true });
  }

  const server = startSseServer(createDummyServer, {
    port: 0,
    host: '127.0.0.1',
    token: TEST_KEY,
    authMode: 'optional',
    enableLegacySse: false,
  });
  const baseUrl = await waitListen(server);
  try {
    // Optional mode allows unauthenticated call, rejects wrong token with 401
    const openTools = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(openTools.status, 200);

    const wrongTok = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer wrong-token-value-1234567890',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(wrongTok.status, 401);

    // Retired /sse returns 410 Gone
    const retired = await fetch(`${baseUrl}/sse`, {
      headers: { Authorization: `Bearer ${TEST_KEY}` },
    });
    assert.equal(retired.status, 410);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
