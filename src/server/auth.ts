// HTTP authentication, Host-header DNS-rebinding guard, and bounded JSON body reader.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';

export type AuthMode = 'required' | 'optional' | 'disabled';

export interface AuthConfigOptions {
  token?: string | null;
  authKeyFile?: string | null;
  authMode?: AuthMode;
  allowedHosts?: string[];
  port: number;
  host: string;
}

export interface ResolvedAuth {
  authMode: AuthMode;
  keyDigest: Buffer | null;
  allowedHosts: string[];
}

export function parseAuthMode(raw: string | undefined): AuthMode | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'required' || v === 'optional' || v === 'disabled') return v;
  throw new Error(`Invalid MCP_AUTH_MODE: "${raw}" (expected required|optional|disabled)`);
}

export function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === '') return fallback;
  const v = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return fallback;
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function loadAuthKey(options: AuthConfigOptions): {
  key: string | null;
  source: 'file' | 'env_key' | 'option' | 'legacy_env' | 'none';
} {
  const keyFile = options.authKeyFile !== undefined
    ? options.authKeyFile
    : (process.env.MCP_AUTH_KEY_FILE || null);

  if (keyFile) {
    let raw: string;
    try {
      raw = fs.readFileSync(keyFile, 'utf8').trim();
    } catch (err: any) {
      throw new Error(`Failed to read MCP_AUTH_KEY_FILE (${keyFile}): ${err?.message || err}`);
    }
    if (raw.length < 24) {
      throw new Error(`MCP_AUTH_KEY_FILE (${keyFile}) key must be at least 24 characters`);
    }
    return { key: raw, source: 'file' };
  }

  if (process.env.MCP_AUTH_KEY && process.env.MCP_AUTH_KEY.trim()) {
    const k = process.env.MCP_AUTH_KEY.trim();
    if (k.length < 24) {
      throw new Error('MCP_AUTH_KEY must be at least 24 characters');
    }
    return { key: k, source: 'env_key' };
  }

  if (options.token !== undefined) {
    const k = options.token ? options.token.trim() : null;
    return { key: k || null, source: k ? 'option' : 'none' };
  }

  const legacy = (process.env.MCP_AUTH_TOKEN || process.env.AUTH_TOKEN || '').trim();
  if (legacy) {
    return { key: legacy, source: 'legacy_env' };
  }

  return { key: null, source: 'none' };
}

export function resolveAuthConfig(options: AuthConfigOptions): ResolvedAuth {
  const { key: expectedKey, source: keySource } = loadAuthKey(options);
  const explicitMode = options.authMode ?? parseAuthMode(process.env.MCP_AUTH_MODE);
  const authMode: AuthMode = explicitMode ?? (expectedKey ? 'required' : 'disabled');

  if (authMode === 'required') {
    if (!expectedKey) {
      throw new Error(
        'MCP_AUTH_MODE=required but no auth key configured (set MCP_AUTH_KEY_FILE or MCP_AUTH_KEY)'
      );
    }
    if (keySource !== 'option' && expectedKey.length < 24) {
      throw new Error('Auth key must be at least 24 characters when MCP_AUTH_MODE=required');
    }
  } else if (authMode === 'disabled' && options.host === '0.0.0.0') {
    console.error('[Server] WARNING: MCP HTTP server running with auth disabled on 0.0.0.0');
  }

  const allowedHosts = options.allowedHosts && options.allowedHosts.length > 0
    ? options.allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean)
    : (process.env.MEMORY_MCP_ALLOWED_HOSTS || '').trim()
      ? process.env.MEMORY_MCP_ALLOWED_HOSTS!.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)
      : [
          `127.0.0.1:${options.port}`,
          `localhost:${options.port}`,
          `[::1]:${options.port}`,
          '127.0.0.1:*',
          'localhost:*',
          '[::1]:*',
        ];

  return {
    authMode,
    keyDigest: expectedKey ? sha256Digest(expectedKey) : null,
    allowedHosts,
  };
}

export function isHostAllowed(hostHeader: string | undefined, allowedHosts: string[]): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  if (!h) return false;
  for (const pattern of allowedHosts) {
    if (pattern === '*' || pattern === h) return true;
    if (pattern.endsWith(':*')) {
      const prefix = pattern.slice(0, -1);
      if (h.startsWith(prefix) && /^\d+$/.test(h.slice(prefix.length))) return true;
      if (h === pattern.slice(0, -2)) return true;
    }
  }
  return false;
}

export function verifyBearerAuth(
  req: http.IncomingMessage,
  normalizedPath: string,
  auth: ResolvedAuth,
): boolean {
  if (auth.authMode === 'disabled') return true;

  const authHeader = req.headers['authorization'];
  const bearerMatch = typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader) : null;
  const providedToken = bearerMatch ? bearerMatch[1].trim() : null;

  if (!providedToken) {
    if (auth.authMode === 'optional') {
      const ua = String(req.headers['user-agent'] || 'unknown').slice(0, 120);
      console.error(`[AUTH-AUDIT] unauthenticated ${req.method} ${normalizedPath} ua=${ua}`);
      return true;
    }
    return false;
  }

  if (!auth.keyDigest) return false;
  return crypto.timingSafeEqual(sha256Digest(providedToken), auth.keyDigest);
}

export class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body exceeds limit of ${limit} bytes`);
  }
}

export class InvalidJsonError extends Error {
  constructor() {
    super('Invalid JSON request body');
  }
}

export function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (total === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new InvalidJsonError());
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}
