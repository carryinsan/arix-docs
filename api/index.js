import crypto from 'node:crypto';
import { executeTool, TOOL_CATALOG } from '../src/tools.js';
import {
  redisConfigured, redisCommand, redisGet, redisSet, redisIncrement,
  redisHashAll, redisDelete, redisPipeline
} from '../src/redis.js';

export const config = { api: { bodyParser: false, responseLimit: '8mb' } };

function envPositiveInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_DIRECT_FILE_BYTES = 2_800_000;
const MAX_CHUNK_BYTES = 256 * 1024;
const MAX_UPLOAD_BYTES = envPositiveInt('MAX_FILE_BYTES', 20 * 1024 * 1024);
const FREE_DAILY_CALLS = envPositiveInt('FREE_DAILY_CALLS', 500);
const FREE_PER_MINUTE = envPositiveInt('FREE_PER_MINUTE', 20);
const PLAYGROUND_PER_MINUTE = envPositiveInt('PLAYGROUND_PER_MINUTE', 60);
const KEY_PREFIX = 'arxdoc_live_';
const VALID_TOOLS = new Set(TOOL_CATALOG.map(t => t.id));

function httpError(message, status = 400, code = 'BAD_REQUEST') {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeJsonParse(raw, label = 'record') {
  try {
    return JSON.parse(raw);
  } catch {
    throw httpError(`Stored ${label} is corrupted.`, 500, 'CORRUPTED_STORAGE');
  }
}

function json(res, status, data) {
  let body;
  try {
    body = JSON.stringify(data);
  } catch {
    status = 500;
    body = JSON.stringify({ ok: false, error: { code: 'SERIALIZATION_ERROR', message: 'Failed to serialize response payload.' } });
  }
  if (Buffer.byteLength(body) > 3_800_000) {
    status = 413;
    body = JSON.stringify({
      ok: false,
      error: {
        code: 'RESPONSE_TOO_LARGE',
        message: 'The processor output is too large for a Vercel function response. Narrow the page range, chunk the text, or request a smaller result.'
      }
    });
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function setCors(req, res) {
  const origin = String(req.headers.origin || '').trim();
  const allowed = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim()).filter(Boolean);
  if (allowed.includes('*')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origin && allowed.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else if (!origin && allowed[0]) {
    res.setHeader('Access-Control-Allow-Origin', allowed[0]);
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,X-API-Key');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

async function readBody(req, max = MAX_BODY_BYTES) {
  if (req.readableEnded && req.body !== undefined) {
    const pre = Buffer.isBuffer(req.body)
      ? req.body
      : typeof req.body === 'string'
        ? Buffer.from(req.body, 'utf8')
        : Buffer.from(JSON.stringify(req.body), 'utf8');
    if (pre.length > max) throw httpError(`Request body exceeds ${max} bytes`, 413, 'BODY_TOO_LARGE');
    return pre;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > max) throw httpError(`Request body exceeds ${max} bytes`, 413, 'BODY_TOO_LARGE');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw httpError('Request body must be valid JSON', 400, 'INVALID_JSON_BODY');
  }
  if (!isPlainObject(parsed)) {
    throw httpError('Request body must be a JSON object', 400, 'INVALID_JSON_BODY');
  }
  return parsed;
}

function resolveApiPath(req) {
  if (req.query?.path !== undefined && req.query?.path !== '') {
    const parts = Array.isArray(req.query.path)
      ? req.query.path.filter(Boolean)
      : String(req.query.path).split('/').filter(Boolean);
    if (parts.length) return `/api/${parts.join('/')}`;
  }
  try {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    const trimmed = pathname.replace(/\/+$/, '') || '/';
    return trimmed.startsWith('/api/') ? trimmed : `/api${trimmed.startsWith('/') ? '' : '/'}${trimmed}`;
  } catch {
    return '/api/';
  }
}

function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function randomId(bytes = 12) { return crypto.randomBytes(bytes).toString('hex'); }
function utcDate() { return new Date().toISOString().slice(0, 10).replace(/-/g, ''); }
function utcMinute() { return new Date().toISOString().slice(0, 16).replace(/[-:T]/g, ''); }

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

function bearer(req) {
  const h = String(req.headers.authorization || '');
  if (/^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  return String(req.headers['x-api-key'] || '').trim();
}

async function requireDeveloper(req) {
  const key = bearer(req);
  if (!key.startsWith(KEY_PREFIX) || key.length < 35) {
    throw httpError('A valid Arix-Doc API key is required.', 401, 'API_KEY_REQUIRED');
  }
  const record = await redisGet(`keyhash:${sha256(key)}`);
  if (!record) {
    throw httpError('API key is invalid or has been revoked.', 401, 'INVALID_API_KEY');
  }
  const parsed = safeJsonParse(record, 'API key');
  const developerRaw = await redisGet(`developer:${parsed.developerId}`);
  if (!developerRaw) {
    throw httpError('Developer account is unavailable.', 401, 'DEVELOPER_NOT_FOUND');
  }
  const developer = safeJsonParse(developerRaw, 'developer');
  if (developer.disabled) {
    throw httpError('This developer key is disabled.', 403, 'KEY_DISABLED');
  }
  return { developer, keyId: parsed.keyId };
}

const localRate = new Map();
async function enforceRateLimit(key, limit, ttlSeconds = 120, windowLabel = 'minute') {
  if (key.startsWith('playground:')) {
    const now = Date.now();
    const values = (localRate.get(key) || []).filter(t => now - t < 60_000);
    values.push(now);
    localRate.set(key, values);
    if (localRate.size > 4000) {
      for (const [k, times] of localRate) {
        if (!times.some(t => now - t < 60_000)) localRate.delete(k);
      }
    }
    if (values.length > limit) {
      throw httpError(`Playground burst limit reached (${limit} requests per ${windowLabel}).`, 429, 'RATE_LIMITED');
    }
    return values.length;
  }
  const count = await redisIncrement(key, ttlSeconds);
  if (count > limit) {
    throw httpError(`Rate limit reached (${limit} requests per ${windowLabel}).`, 429, 'RATE_LIMITED');
  }
  return count;
}

async function chargeUsage(developer, tool, inBytes, outBytes, failed = false) {
  const date = utcDate();
  const key = `usage:${developer.id}:${date}`;
  await redisPipeline([
    ['HINCRBY', key, 'requests', 1],
    ['HINCRBY', key, 'bytesIn', Math.max(0, Math.floor(Number(inBytes) || 0))],
    ['HINCRBY', key, 'bytesOut', Math.max(0, Math.floor(Number(outBytes) || 0))],
    ['HINCRBY', key, failed ? 'errors' : 'successes', 1],
    ['HINCRBY', key, `tool:${tool}`, 1],
    ['EXPIRE', key, 7776000]
  ]);
}

async function validateQuota(developer) {
  const count = await redisIncrement(`quota:${developer.id}:${utcDate()}`, 86400 * 2);
  if (count > FREE_DAILY_CALLS) {
    throw httpError(`Free API key daily limit reached (${FREE_DAILY_CALLS} requests/day).`, 429, 'DAILY_QUOTA_EXCEEDED');
  }
  await enforceRateLimit(`rpm:${developer.id}:${utcMinute()}`, FREE_PER_MINUTE, 120, 'minute');
}

function extractOptions(body) {
  if (body.options === undefined || body.options === null) return {};
  if (!isPlainObject(body.options)) {
    throw httpError('options must be a JSON object.', 400, 'INVALID_OPTIONS');
  }
  return body.options;
}

function toolInput(body) {
  if (body.input !== undefined && !isPlainObject(body.input)) {
    throw httpError('input must be a JSON object.', 400, 'INVALID_INPUT');
  }
  const input = body.input ? { ...body.input } : {};
  if (body.filename && !input.filename) input.filename = body.filename;
  if (body.fileName && !input.filename) input.filename = body.fileName;
  if (body.mimeType && !input.mimeType) input.mimeType = body.mimeType;
  if (body.mime && !input.mimeType) input.mimeType = body.mime;
  if (body.dataBase64 && !input.dataBase64) input.dataBase64 = body.dataBase64;
  if (body.base64 && !input.base64 && !input.dataBase64) input.base64 = body.base64;
  if (typeof body.text === 'string' && input.text === undefined) input.text = body.text;
  if (typeof body.content === 'string' && input.content === undefined && input.text === undefined) input.content = body.content;
  return input;
}

function estimateBase64Bytes(raw) {
  if (typeof raw !== 'string') return 0;
  const clean = raw.replace(/^data:[^,]*;base64,/, '').replace(/\s/g, '');
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

async function runExecution(body, developer) {
  const tool = String(body.tool || '').trim();
  if (!VALID_TOOLS.has(tool)) {
    throw httpError(`Unknown tool '${tool}'. Fetch /api/v1/tools for the supported tool IDs.`, 404, 'UNKNOWN_TOOL');
  }
  const input = toolInput(body);
  const options = extractOptions(body);
  const rawB64 = input.dataBase64 ?? input.base64;
  const inBytes = rawB64 !== undefined
    ? estimateBase64Bytes(rawB64)
    : Buffer.byteLength(String(input.text ?? input.content ?? ''), 'utf8');

  if (rawB64 !== undefined && inBytes > MAX_DIRECT_FILE_BYTES) {
    throw httpError(
      `Direct file requests are limited to ${MAX_DIRECT_FILE_BYTES} bytes. Use the resumable upload endpoints for larger files.`,
      413,
      'USE_CHUNKED_UPLOAD'
    );
  }

  const started = Date.now();
  try {
    const result = await executeTool(tool, input, options);
    const serialized = JSON.stringify(result);
    const outBytes = Buffer.byteLength(serialized);
    if (outBytes > 3_700_000) {
      throw httpError(
        'The processor output is too large for a Vercel function response. Narrow the page range, chunk the input, or request a smaller result.',
        413,
        'RESPONSE_TOO_LARGE'
      );
    }
    if (developer) await chargeUsage(developer, tool, inBytes, outBytes, false).catch(() => {});
    return {
      ok: true,
      tool,
      requestId: typeof body.requestId === 'string' && body.requestId.trim() ? body.requestId.trim().slice(0, 64) : randomId(8),
      durationMs: Date.now() - started,
      result
    };
  } catch (error) {
    if (developer) await chargeUsage(developer, tool, inBytes, 0, true).catch(() => {});
    throw error;
  }
}

function apiDocs() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Arix-Doc API',
      version: '1.0.0',
      description: 'AI-first document ingestion, parsing, OCR and preprocessing service.'
    },
    servers: [{ url: '/api/v1' }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'Arix-Doc API key' }
      }
    },
    paths: {
      '/health': { get: { security: [], summary: 'Check service and Redis status' } },
      '/tools': { get: { security: [], summary: 'List all available document tools' } },
      '/playground': { post: { security: [], summary: 'Execute a document tool without an API key' } },
      '/keys': { post: { security: [], summary: 'Create a free developer API key' } },
      '/execute': { post: { summary: 'Execute a document tool', description: 'JSON body: { tool, input, options }. Direct files up to 2.8 MB; larger files use /uploads.' } },
      '/uploads/start': { post: { summary: 'Start a resumable upload session' } },
      '/uploads/{id}/{part}': { put: { summary: 'Upload a 256 KB binary chunk' } },
      '/uploads/{id}/complete': { post: { summary: 'Reassemble and process an uploaded document' } },
      '/uploads/{id}': { delete: { summary: 'Cancel an active upload session and release its lock' } },
      '/usage': { get: { summary: 'Read daily usage metrics for this API key' } },
      '/keys/revoke': { post: { summary: 'Revoke the API key used for this request' } }
    }
  };
}

async function fetchUploadChunks(developerId, uploadId, parts) {
  const chunks = [];
  const batchSize = 10;
  for (let offset = 0; offset < parts; offset += batchSize) {
    const end = Math.min(parts, offset + batchSize);
    const cmds = [];
    for (let i = offset; i < end; i++) {
      cmds.push(['GET', `uploadpart:${developerId}:${uploadId}:${i}`]);
    }
    const results = await redisPipeline(cmds);
    for (let j = 0; j < results.length; j++) {
      const partData = results[j];
      if (!partData) {
        throw httpError(`Upload is missing chunk ${offset + j}.`, 409, 'UPLOAD_INCOMPLETE');
      }
      chunks.push(Buffer.from(partData, 'base64'));
    }
  }
  return Buffer.concat(chunks);
}

async function route(req, res) {
  setCors(req, res);
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }

  const path = resolveApiPath(req);

  if (req.method === 'GET' && path === '/api/v1/health') {
    let redisStatus = redisConfigured() ? 'configured' : 'not_configured';
    try {
      const u = new URL(req.url || '/', 'http://localhost');
      if (u.searchParams.get('check') === 'redis' && redisConfigured()) {
        const pong = await redisCommand('PING');
        redisStatus = pong === 'PONG' ? 'connected' : 'configured';
      }
    } catch {
      redisStatus = 'unreachable';
    }
    return json(res, 200, {
      ok: true,
      service: 'arix-doc',
      version: '1.0.0',
      runtime: process.version,
      redis: redisStatus,
      playground: true,
      tools: TOOL_CATALOG.length,
      timestamp: new Date().toISOString()
    });
  }

  if (req.method === 'GET' && path === '/api/v1/tools') {
    return json(res, 200, {
      ok: true,
      count: TOOL_CATALOG.length,
      tools: TOOL_CATALOG,
      requestSchema: {
        tool: 'processor id',
        input: '{ filename?, mimeType?, dataBase64? OR text? }',
        options: 'processor-specific optional object'
      },
      limits: {
        directFileBytes: MAX_DIRECT_FILE_BYTES,
        chunkedFileBytes: MAX_UPLOAD_BYTES,
        chunkBytes: MAX_CHUNK_BYTES
      }
    });
  }

  if (req.method === 'GET' && path === '/api/v1/openapi.json') {
    return json(res, 200, apiDocs());
  }

  if (req.method === 'POST' && path === '/api/v1/keys') {
    if (!redisConfigured()) {
      throw httpError('Configure Upstash Redis before creating API keys.', 503, 'REDIS_NOT_CONFIGURED');
    }
    const body = await readJson(req);
    if (process.env.SIGNUP_SECRET && body.signupCode !== process.env.SIGNUP_SECRET) {
      throw httpError('A valid invitation code is required to create an API key.', 403, 'SIGNUP_CODE_REQUIRED');
    }
    const email = String(body.email || '').trim().toLowerCase();
    const appName = String(body.appName || body.name || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      throw httpError('Provide a valid developer email address.', 400, 'INVALID_EMAIL');
    }
    if (appName.length < 2 || appName.length > 80) {
      throw httpError('App name must be between 2 and 80 characters.', 400, 'INVALID_APP_NAME');
    }
    const ip = sha256(clientIp(req));
    await enforceRateLimit(`signup:${ip}:${utcDate()}`, 5, 86400, 'day');

    const id = randomId(10);
    const keyId = randomId(6);
    const key = KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
    const now = new Date().toISOString();
    const developer = { id, email, appName, createdAt: now, plan: 'free', disabled: false };
    await redisPipeline([
      ['SET', `developer:${id}`, JSON.stringify(developer)],
      ['SET', `keyhash:${sha256(key)}`, JSON.stringify({ developerId: id, keyId, createdAt: now })]
    ]);
    return json(res, 201, {
      ok: true,
      developer: { id, email, appName, plan: 'free' },
      apiKey: key,
      warning: 'Copy this API key now. It is shown only once; only its hash is stored.'
    });
  }

  if (req.method === 'GET' && path === '/api/v1/usage') {
    const { developer } = await requireDeveloper(req);
    const daily = await redisHashAll(`usage:${developer.id}:${utcDate()}`);
    const calls = Number((await redisGet(`quota:${developer.id}:${utcDate()}`)) || 0);
    return json(res, 200, {
      ok: true,
      developer: { id: developer.id, appName: developer.appName, plan: developer.plan },
      dateUTC: new Date().toISOString().slice(0, 10),
      limits: {
        requestsPerDay: FREE_DAILY_CALLS,
        requestsPerMinute: FREE_PER_MINUTE,
        fileBytes: MAX_UPLOAD_BYTES
      },
      quotaUsed: calls,
      usage: Object.fromEntries(Object.entries(daily).map(([k, v]) => [k, Number(v) || 0]))
    });
  }

  if (req.method === 'POST' && path === '/api/v1/keys/revoke') {
    const key = bearer(req);
    const { developer } = await requireDeveloper(req);
    await redisDelete(`keyhash:${sha256(key)}`);
    return json(res, 200, {
      ok: true,
      revoked: true,
      developerId: developer.id,
      message: 'The presented API key has been revoked.'
    });
  }

  if (req.method === 'POST' && path === '/api/v1/playground') {
    const ip = sha256(clientIp(req));
    await enforceRateLimit(`playground:${ip}:${utcMinute()}`, PLAYGROUND_PER_MINUTE, 120, 'minute');
    const body = await readJson(req);
    return json(res, 200, await runExecution(body, null));
  }

  if (req.method === 'POST' && path === '/api/v1/execute') {
    const { developer } = await requireDeveloper(req);
    const body = await readJson(req);
    await validateQuota(developer);
    return json(res, 200, await runExecution(body, developer));
  }

  if (req.method === 'POST' && path === '/api/v1/uploads/start') {
    const { developer } = await requireDeveloper(req);
    await enforceRateLimit(`uploadstart:${developer.id}:${utcMinute()}`, 10, 120, 'minute');
    const body = await readJson(req);
    const totalBytes = Number(body.totalBytes);
    const filename = String(body.filename || 'document.bin').slice(0, 180);
    const mimeType = String(body.mimeType || 'application/octet-stream').slice(0, 120);
    if (!Number.isInteger(totalBytes) || totalBytes < 1 || totalBytes > MAX_UPLOAD_BYTES) {
      throw httpError(`totalBytes must be an integer between 1 and ${MAX_UPLOAD_BYTES}.`, 413, 'UPLOAD_SIZE_INVALID');
    }
    const id = randomId(12);
    const parts = Math.ceil(totalBytes / MAX_CHUNK_BYTES);
    const lockKey = `uploadlock:${developer.id}`;
    const lock = await redisCommand('SET', lockKey, id, 'NX', 'EX', 3600);
    if (lock !== 'OK') {
      throw httpError(
        'This developer already has an active upload. Complete it, cancel it via DELETE /api/v1/uploads/{id}, or wait for its one-hour expiry.',
        409,
        'UPLOAD_ALREADY_ACTIVE'
      );
    }
    try {
      await redisSet(
        `uploadmeta:${developer.id}:${id}`,
        JSON.stringify({ developerId: developer.id, filename, mimeType, totalBytes, parts, createdAt: Date.now() }),
        3600
      );
    } catch (error) {
      await redisDelete(lockKey).catch(() => {});
      throw error;
    }
    return json(res, 201, { ok: true, uploadId: id, chunkBytes: MAX_CHUNK_BYTES, parts, expiresInSeconds: 3600 });
  }

  const uploadPart = path.match(/^\/api\/v1\/uploads\/([a-f0-9]{24})\/(\d+)$/);
  if (req.method === 'PUT' && uploadPart) {
    const { developer } = await requireDeveloper(req);
    await enforceRateLimit(`uploadpart:${developer.id}:${utcMinute()}`, 120, 120, 'minute');
    const [, id, partStr] = uploadPart;
    const part = Number(partStr);
    const metaRaw = await redisGet(`uploadmeta:${developer.id}:${id}`);
    if (!metaRaw) {
      throw httpError('Upload session not found or expired.', 404, 'UPLOAD_NOT_FOUND');
    }
    const meta = safeJsonParse(metaRaw, 'upload metadata');
    if (!Number.isInteger(part) || part < 0 || part >= meta.parts) {
      throw httpError('Chunk index is out of range.', 400, 'INVALID_CHUNK_INDEX');
    }
    const raw = await readBody(req, MAX_CHUNK_BYTES);
    const expectedBytes = part < meta.parts - 1
      ? MAX_CHUNK_BYTES
      : meta.totalBytes - (meta.parts - 1) * MAX_CHUNK_BYTES;
    if (raw.length !== expectedBytes) {
      throw httpError(`Chunk ${part} must contain exactly ${expectedBytes} bytes.`, 400, 'CHUNK_SIZE_MISMATCH');
    }
    await redisSet(`uploadpart:${developer.id}:${id}:${part}`, raw.toString('base64'), 3600);
    return json(res, 200, { ok: true, uploadId: id, part, bytesReceived: raw.length });
  }

  const uploadDelete = path.match(/^\/api\/v1\/uploads\/([a-f0-9]{24})$/);
  if (req.method === 'DELETE' && uploadDelete) {
    const { developer } = await requireDeveloper(req);
    const [, id] = uploadDelete;
    const metaRaw = await redisGet(`uploadmeta:${developer.id}:${id}`);
    if (!metaRaw) {
      throw httpError('Upload session not found or expired.', 404, 'UPLOAD_NOT_FOUND');
    }
    const meta = safeJsonParse(metaRaw, 'upload metadata');
    const keys = [
      `uploadmeta:${developer.id}:${id}`,
      `uploadlock:${developer.id}`,
      ...Array.from({ length: meta.parts }, (_, i) => `uploadpart:${developer.id}:${id}:${i}`)
    ];
    await redisDelete(...keys);
    return json(res, 200, { ok: true, cancelled: true, uploadId: id });
  }

  const uploadComplete = path.match(/^\/api\/v1\/uploads\/([a-f0-9]{24})\/complete$/);
  if (req.method === 'POST' && uploadComplete) {
    const { developer } = await requireDeveloper(req);
    const [, id] = uploadComplete;
    const body = await readJson(req);
    const tool = String(body.tool || '').trim();
    if (!VALID_TOOLS.has(tool)) {
      throw httpError(`Unknown tool '${tool}'. Fetch /api/v1/tools for the supported tool IDs.`, 404, 'UNKNOWN_TOOL');
    }
    const options = extractOptions(body);
    const metaRaw = await redisGet(`uploadmeta:${developer.id}:${id}`);
    if (!metaRaw) {
      throw httpError('Upload session not found or expired.', 404, 'UPLOAD_NOT_FOUND');
    }
    const meta = safeJsonParse(metaRaw, 'upload metadata');
    await validateQuota(developer);

    const file = await fetchUploadChunks(developer.id, id, meta.parts);
    if (file.length !== meta.totalBytes) {
      throw httpError('Reassembled upload size does not match declared totalBytes.', 400, 'UPLOAD_SIZE_MISMATCH');
    }

    const started = Date.now();
    try {
      const result = await executeTool(
        tool,
        { filename: meta.filename, mimeType: meta.mimeType, bytes: file },
        options
      );
      const outBytes = Buffer.byteLength(JSON.stringify(result));
      if (outBytes > 3_700_000) {
        throw httpError(
          'The processor output is too large for a Vercel function response. Narrow the input or request a smaller result.',
          413,
          'RESPONSE_TOO_LARGE'
        );
      }
      await chargeUsage(developer, tool, file.length, outBytes, false).catch(() => {});
      const keys = [
        `uploadmeta:${developer.id}:${id}`,
        `uploadlock:${developer.id}`,
        ...Array.from({ length: meta.parts }, (_, i) => `uploadpart:${developer.id}:${id}:${i}`)
      ];
      await redisDelete(...keys).catch(() => {});
      return json(res, 200, { ok: true, tool, uploadId: id, durationMs: Date.now() - started, result });
    } catch (e) {
      await chargeUsage(developer, tool || 'unknown', file.length, 0, true).catch(() => {});
      throw e;
    }
  }

  return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Route not found.' } });
}

function publicErrorMessage(error) {
  let message = String(error?.message || error || 'Unexpected processor failure').slice(0, 900);
  return message
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s"']+/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|token|password|secret)\s*[:=]\s*)[^\s,;"']+/gi, '$1[redacted]');
}

export default async function handler(req, res) {
  const requestId = randomId(8);
  try {
    await route(req, res);
  } catch (error) {
    const status = Number(error?.status) || 500;
    const code = typeof error?.code === 'string' && error.code
      ? error.code
      : status >= 500 ? 'PROCESSOR_RUNTIME_ERROR' : 'REQUEST_FAILED';
    const message = publicErrorMessage(error);
    if (status >= 500) {
      console.error('[arix-doc]', JSON.stringify({ requestId, code, message, stack: error?.stack || null }));
    }
    if (res.headersSent) return res.end();
    json(res, status, {
      ok: false,
      error: { code, message, requestId }
    });
  }
}
