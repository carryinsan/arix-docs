import crypto from 'node:crypto';
import { executeTool, TOOL_CATALOG, inputBytes } from '../src/tools.js';
import {
  redisConfigured, redisCommand, redisGet, redisSet, redisIncrement,
  redisHashIncrement, redisHashAll, redisDelete, redisPipeline
} from '../src/redis.js';

export const config = { api: { bodyParser: false, responseLimit: '8mb' } };

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_DIRECT_FILE_BYTES = 2_800_000;
const MAX_CHUNK_BYTES = 256 * 1024;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const FREE_DAILY_CALLS = Number(process.env.FREE_DAILY_CALLS || 500);
const FREE_PER_MINUTE = Number(process.env.FREE_PER_MINUTE || 20);
const PLAYGROUND_PER_MINUTE = Number(process.env.PLAYGROUND_PER_MINUTE || 60);
const KEY_PREFIX = 'arxdoc_live_';
const VALID_TOOLS = new Set(TOOL_CATALOG.map(t => t.id));

function json(res, status, data) {
  let body = JSON.stringify(data);
  if (Buffer.byteLength(body) > 3_800_000) {
    status = 413;
    body = JSON.stringify({ ok: false, error: { code: 'RESPONSE_TOO_LARGE', message: 'The processor output is too large for a Vercel function response. Narrow the page range, chunk the text, or request a smaller result.' } });
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function setCors(req, res) {
  const origin = req.headers.origin || '';
  const allowed = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim()).filter(Boolean);
  const allow = allowed.includes('*') ? '*' : allowed.includes(origin) ? origin : (allowed[0] || 'null');
  res.setHeader('Access-Control-Allow-Origin', allow);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,X-API-Key');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

async function readBody(req, max = MAX_BODY_BYTES) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) { const error = new Error(`Request body exceeds ${max} bytes`); error.status = 413; error.code = 'BODY_TOO_LARGE'; throw error; }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString('utf8')); }
  catch { const error = new Error('Request body must be valid JSON'); error.status = 400; error.code = 'INVALID_JSON_BODY'; throw error; }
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
    const error = new Error('A valid Arix-Doc API key is required.'); error.status = 401; error.code = 'API_KEY_REQUIRED'; throw error;
  }
  const record = await redisGet(`keyhash:${sha256(key)}`);
  if (!record) { const error = new Error('API key is invalid or has been revoked.'); error.status = 401; error.code = 'INVALID_API_KEY'; throw error; }
  const parsed = JSON.parse(record);
  const developerRaw = await redisGet(`developer:${parsed.developerId}`);
  if (!developerRaw) { const error = new Error('Developer account is unavailable.'); error.status = 401; error.code = 'DEVELOPER_NOT_FOUND'; throw error; }
  const developer = JSON.parse(developerRaw);
  if (developer.disabled) { const error = new Error('This developer key is disabled.'); error.status = 403; error.code = 'KEY_DISABLED'; throw error; }
  return { developer, keyId: parsed.keyId };
}

const localRate = new Map();
async function enforceRateLimit(key, limit) {
  if (key.startsWith('playground:')) {
    const now = Date.now();
    const values = (localRate.get(key) || []).filter(t => now - t < 60_000);
    values.push(now); localRate.set(key, values);
    if (localRate.size > 4000) for (const [k, times] of localRate) if (!times.some(t => now - t < 60_000)) localRate.delete(k);
    if (values.length > limit) { const error = new Error(`Playground burst limit reached (${limit} requests per minute).`); error.status = 429; error.code = 'RATE_LIMITED'; throw error; }
    return values.length;
  }
  const count = await redisIncrement(key, 120);
  if (count > limit) { const error = new Error(`Rate limit reached (${limit} requests per minute).`); error.status = 429; error.code = 'RATE_LIMITED'; throw error; }
  return count;
}

async function chargeUsage(developer, tool, inBytes, outBytes, failed = false) {
  const date = utcDate();
  const key = `usage:${developer.id}:${date}`;
  await redisPipeline([
    ['HINCRBY', key, 'requests', 1],
    ['HINCRBY', key, 'bytesIn', Number(inBytes || 0)],
    ['HINCRBY', key, 'bytesOut', Number(outBytes || 0)],
    ['HINCRBY', key, failed ? 'errors' : 'successes', 1],
    ['HINCRBY', key, `tool:${tool}`, 1],
    ['EXPIRE', key, 7776000]
  ]);
}

async function validateQuota(developer) {
  const count = await redisIncrement(`quota:${developer.id}:${utcDate()}`, 86400 * 2);
  if (count > FREE_DAILY_CALLS) {
    const error = new Error(`Free API key daily limit reached (${FREE_DAILY_CALLS} requests/day).`);
    error.status = 429; error.code = 'DAILY_QUOTA_EXCEEDED'; throw error;
  }
  await enforceRateLimit(`rpm:${developer.id}:${utcMinute()}`, FREE_PER_MINUTE);
}

function toolInput(body) {
  const input = body.input && typeof body.input === 'object' ? body.input : {};
  if (body.filename && !input.filename) input.filename = body.filename;
  if (body.fileName && !input.filename) input.filename = body.fileName;
  if (body.dataBase64 && !input.dataBase64) input.dataBase64 = body.dataBase64;
  if (body.text && !input.text) input.text = body.text;
  return input;
}

async function runExecution(body, developer, isPlayground = false) {
  const tool = String(body.tool || '').trim();
  if (!VALID_TOOLS.has(tool)) { const error = new Error(`Unknown tool '${tool}'. Fetch /api/v1/tools for the supported tool IDs.`); error.status = 404; error.code = 'UNKNOWN_TOOL'; throw error; }
  const input = toolInput(body);
  const inBytes = input.dataBase64 ? Math.floor(input.dataBase64.length * 3 / 4) : Buffer.byteLength(String(input.text || input.content || ''));
  if (input.dataBase64 && inBytes > MAX_DIRECT_FILE_BYTES) { const error = new Error(`Direct file requests are limited to ${MAX_DIRECT_FILE_BYTES} bytes. Use the resumable upload endpoints for larger files.`); error.status = 413; error.code = 'USE_CHUNKED_UPLOAD'; throw error; }
  const started = Date.now();
  try {
    const result = await executeTool(tool, input, body.options || {});
    const serialized = JSON.stringify(result);
    const outBytes = Buffer.byteLength(serialized);
    if (outBytes > 3_700_000) { const error = new Error('The processor output is too large for a Vercel function response. Narrow the page range, chunk the input, or request a smaller result.'); error.status = 413; error.code = 'RESPONSE_TOO_LARGE'; throw error; }
    if (developer) await chargeUsage(developer, tool, inBytes, outBytes, false);
    return { ok: true, tool, requestId: body.requestId || randomId(8), durationMs: Date.now() - started, result };
  } catch (error) {
    if (developer) await chargeUsage(developer, tool, inBytes, 0, true).catch(() => {});
    throw error;
  }
}

function apiDocs() {
  return {
    openapi: '3.1.0', info: { title: 'Arix-Doc API', version: '1.0.0', description: 'AI-first document ingestion, parsing, OCR and preprocessing service.' },
    servers: [{ url: '/api/v1' }],
    security: [{ bearerAuth: [] }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'Arix-Doc API key' } } },
    paths: {
      '/tools': { get: { security: [], summary: 'List all available document tools' } },
      '/execute': { post: { summary: 'Execute a document tool', description: 'JSON body: { tool, input, options }. Direct files up to 2.8 MB; larger files use /uploads.' } },
      '/uploads/start': { post: { summary: 'Start a resumable upload session' } },
      '/uploads/{id}/{part}': { put: { summary: 'Upload a 256 KB binary chunk' } },
      '/uploads/{id}/complete': { post: { summary: 'Reassemble and process an uploaded document' } },
      '/usage': { get: { summary: 'Read daily usage metrics for this API key' } },
      '/keys/revoke': { post: { summary: 'Revoke the API key used for this request' } }
    }
  };
}

async function route(req, res) {
  setCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  const pathParts = Array.isArray(req.query?.path) ? req.query.path : String(req.query?.path || '').split('/').filter(Boolean);
  const path = `/api/${pathParts.join('/')}`;

  if (req.method === 'GET' && path === '/api/v1/health') {
    return json(res, 200, { ok: true, service: 'arix-doc', version: '1.0.0', runtime: process.version, redis: redisConfigured() ? 'configured' : 'not_configured', playground: true, tools: TOOL_CATALOG.length, timestamp: new Date().toISOString() });
  }
  if (req.method === 'GET' && path === '/api/v1/tools') return json(res, 200, { ok: true, count: TOOL_CATALOG.length, tools: TOOL_CATALOG, requestSchema: { tool: 'processor id', input: '{ filename?, mimeType?, dataBase64? OR text? }', options: 'processor-specific optional object' }, limits: { directFileBytes: MAX_DIRECT_FILE_BYTES, chunkedFileBytes: MAX_UPLOAD_BYTES, chunkBytes: MAX_CHUNK_BYTES } });
  if (req.method === 'GET' && path === '/api/v1/openapi.json') return json(res, 200, apiDocs());

  if (req.method === 'POST' && path === '/api/v1/keys') {
    if (!redisConfigured()) { const e = new Error('Configure Upstash Redis before creating API keys.'); e.status = 503; e.code = 'REDIS_NOT_CONFIGURED'; throw e; }
    const ip = sha256(clientIp(req));
    await enforceRateLimit(`signup:${ip}:${utcDate()}`, 5);
    const body = await readJson(req);
    if (process.env.SIGNUP_SECRET && body.signupCode !== process.env.SIGNUP_SECRET) { const e = new Error('A valid invitation code is required to create an API key.'); e.status = 403; e.code = 'SIGNUP_CODE_REQUIRED'; throw e; }
    const email = String(body.email || '').trim().toLowerCase();
    const appName = String(body.appName || body.name || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) { const e = new Error('Provide a valid developer email address.'); e.status = 400; e.code = 'INVALID_EMAIL'; throw e; }
    if (appName.length < 2 || appName.length > 80) { const e = new Error('App name must be between 2 and 80 characters.'); e.status = 400; e.code = 'INVALID_APP_NAME'; throw e; }
    const id = randomId(10), keyId = randomId(6), key = KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
    const developer = { id, email, appName, createdAt: new Date().toISOString(), plan: 'free', disabled: false };
    await redisSet(`developer:${id}`, JSON.stringify(developer));
    await redisSet(`keyhash:${sha256(key)}`, JSON.stringify({ developerId: id, keyId, createdAt: new Date().toISOString() }));
    return json(res, 201, { ok: true, developer: { id, email, appName, plan: 'free' }, apiKey: key, warning: 'Copy this API key now. It is shown only once; only its hash is stored.' });
  }

  if (req.method === 'GET' && path === '/api/v1/usage') {
    const { developer } = await requireDeveloper(req);
    const daily = await redisHashAll(`usage:${developer.id}:${utcDate()}`);
    const calls = Number(await redisGet(`quota:${developer.id}:${utcDate()}`) || 0);
    return json(res, 200, { ok: true, developer: { id: developer.id, appName: developer.appName, plan: developer.plan }, dateUTC: new Date().toISOString().slice(0, 10), limits: { requestsPerDay: FREE_DAILY_CALLS, requestsPerMinute: FREE_PER_MINUTE, fileBytes: MAX_UPLOAD_BYTES }, quotaUsed: calls, usage: Object.fromEntries(Object.entries(daily).map(([k, v]) => [k, Number(v)])) });
  }

  if (req.method === 'POST' && path === '/api/v1/keys/revoke') {
    const key = bearer(req);
    const { developer } = await requireDeveloper(req);
    await redisDelete(`keyhash:${sha256(key)}`);
    return json(res, 200, { ok: true, revoked: true, developerId: developer.id, message: 'The presented API key has been revoked.' });
  }

  if (req.method === 'POST' && path === '/api/v1/playground') {
    const ip = sha256(clientIp(req));
    await enforceRateLimit(`playground:${ip}:${utcMinute()}`, PLAYGROUND_PER_MINUTE);
    const body = await readJson(req);
    return json(res, 200, await runExecution(body, null, true));
  }

  if (req.method === 'POST' && path === '/api/v1/execute') {
    const { developer } = await requireDeveloper(req);
    await validateQuota(developer);
    const body = await readJson(req);
    return json(res, 200, await runExecution(body, developer));
  }

  const uploadStart = path === '/api/v1/uploads/start';
  if (req.method === 'POST' && uploadStart) {
    const { developer } = await requireDeveloper(req);
    await enforceRateLimit(`uploadstart:${developer.id}:${utcMinute()}`, 10);
    const body = await readJson(req);
    const totalBytes = Number(body.totalBytes);
    const filename = String(body.filename || 'document.bin').slice(0, 180);
    const mimeType = String(body.mimeType || 'application/octet-stream').slice(0, 120);
    if (!Number.isInteger(totalBytes) || totalBytes < 1 || totalBytes > MAX_UPLOAD_BYTES) { const e = new Error(`totalBytes must be between 1 and ${MAX_UPLOAD_BYTES}.`); e.status = 413; e.code = 'UPLOAD_SIZE_INVALID'; throw e; }
    const id = randomId(12);
    const parts = Math.ceil(totalBytes / MAX_CHUNK_BYTES);
    const lockKey = `uploadlock:${developer.id}`;
    const lock = await redisCommand('SET', lockKey, id, 'NX', 'EX', 3600);
    if (lock !== 'OK') { const e = new Error('This developer already has an active upload. Complete it or wait for its one-hour expiry.'); e.status = 409; e.code = 'UPLOAD_ALREADY_ACTIVE'; throw e; }
    try {
      await redisSet(`uploadmeta:${developer.id}:${id}`, JSON.stringify({ developerId: developer.id, filename, mimeType, totalBytes, parts, createdAt: Date.now() }), 3600);
    } catch (error) {
      await redisDelete(lockKey).catch(() => {});
      throw error;
    }
    return json(res, 201, { ok: true, uploadId: id, chunkBytes: MAX_CHUNK_BYTES, parts, expiresInSeconds: 3600 });
  }

  const uploadPart = path.match(/^\/api\/v1\/uploads\/([a-f0-9]{24})\/(\d+)$/);
  if (req.method === 'PUT' && uploadPart) {
    const { developer } = await requireDeveloper(req);
    await enforceRateLimit(`uploadpart:${developer.id}:${utcMinute()}`, 120);
    const [, id, partStr] = uploadPart; const part = Number(partStr);
    const metaRaw = await redisGet(`uploadmeta:${developer.id}:${id}`);
    if (!metaRaw) { const e = new Error('Upload session not found or expired.'); e.status = 404; e.code = 'UPLOAD_NOT_FOUND'; throw e; }
    const meta = JSON.parse(metaRaw);
    if (part < 0 || part >= meta.parts) { const e = new Error('Chunk index is out of range.'); e.status = 400; e.code = 'INVALID_CHUNK_INDEX'; throw e; }
    const raw = await readBody(req, MAX_CHUNK_BYTES);
    const expectedBytes = part < meta.parts - 1 ? MAX_CHUNK_BYTES : meta.totalBytes - (meta.parts - 1) * MAX_CHUNK_BYTES;
    if (raw.length !== expectedBytes) { const e = new Error(`Chunk ${part} must contain exactly ${expectedBytes} bytes.`); e.status = 400; e.code = 'CHUNK_SIZE_MISMATCH'; throw e; }
    await redisSet(`uploadpart:${developer.id}:${id}:${part}`, raw.toString('base64'), 3600);
    return json(res, 200, { ok: true, uploadId: id, part, bytesReceived: raw.length });
  }

  const uploadComplete = path.match(/^\/api\/v1\/uploads\/([a-f0-9]{24})\/complete$/);
  if (req.method === 'POST' && uploadComplete) {
    const { developer } = await requireDeveloper(req);
    const [, id] = uploadComplete;
    const metaRaw = await redisGet(`uploadmeta:${developer.id}:${id}`);
    if (!metaRaw) { const e = new Error('Upload session not found or expired.'); e.status = 404; e.code = 'UPLOAD_NOT_FOUND'; throw e; }
    const meta = JSON.parse(metaRaw);
    await validateQuota(developer);
    const chunks = [];
    for (let i = 0; i < meta.parts; i++) {
      const part = await redisGet(`uploadpart:${developer.id}:${id}:${i}`);
      if (!part) { const e = new Error(`Upload is missing chunk ${i}.`); e.status = 409; e.code = 'UPLOAD_INCOMPLETE'; throw e; }
      chunks.push(Buffer.from(part, 'base64'));
    }
    const file = Buffer.concat(chunks);
    if (file.length !== meta.totalBytes) { const e = new Error('Reassembled upload size does not match declared totalBytes.'); e.status = 400; e.code = 'UPLOAD_SIZE_MISMATCH'; throw e; }
    const body = await readJson(req);
    const tool = String(body.tool || '').trim();
    const data = { tool, options: body.options || {}, input: { filename: meta.filename, mimeType: meta.mimeType, bytes: file } };
    const started = Date.now();
    try {
      if (!VALID_TOOLS.has(tool)) { const e = new Error(`Unknown tool '${tool}'.`); e.status = 404; e.code = 'UNKNOWN_TOOL'; throw e; }
      const result = await executeTool(tool, data.input, data.options);
      const outBytes = Buffer.byteLength(JSON.stringify(result));
      if (outBytes > 3_700_000) { const e = new Error('The processor output is too large for a Vercel function response. Narrow the input or request a smaller result.'); e.status = 413; e.code = 'RESPONSE_TOO_LARGE'; throw e; }
      await chargeUsage(developer, tool, file.length, outBytes, false);
      const keys = [`uploadmeta:${developer.id}:${id}`, `uploadlock:${developer.id}`, ...Array.from({ length: meta.parts }, (_, i) => `uploadpart:${developer.id}:${id}:${i}`)];
      await redisDelete(...keys);
      return json(res, 200, { ok: true, tool, uploadId: id, durationMs: Date.now() - started, result });
    } catch (e) {
      await chargeUsage(developer, tool || 'unknown', file.length, 0, true).catch(() => {});
      throw e;
    }
  }

  return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Route not found.' } });
}

export default async function handler(req, res) {
  try { await route(req, res); }
  catch (error) {
    const status = Number(error.status) || 500;
    if (status >= 500) console.error('[arix-doc]', error.code || 'INTERNAL_ERROR', error.message);
    if (res.headersSent) return res.end();
    json(res, status, { ok: false, error: { code: error.code || 'INTERNAL_ERROR', message: status >= 500 && !error.code ? 'The document operation failed. Check the service logs for details.' : error.message } });
  }
}
