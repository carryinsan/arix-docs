const DEFAULT_UPSTASH_REDIS_REST_URL = 'https://immortal-eagle-36171.upstash.io';
const DEFAULT_UPSTASH_REDIS_REST_TOKEN = 'AY1LAAIgcDE5MjFiMmNkNGQ4M2M0ODQ2YWNhYjU0YmFmMzlhNjliNw';
const REDIS_TIMEOUT_MS = 15_000;

function redisUrl() {
  const raw = process.env.UPSTASH_REDIS_REST_URL || DEFAULT_UPSTASH_REDIS_REST_URL;
  return String(raw).trim().replace(/\/+$/, '');
}

function redisToken() {
  const raw = process.env.UPSTASH_REDIS_REST_TOKEN || DEFAULT_UPSTASH_REDIS_REST_TOKEN;
  return String(raw).trim();
}

export function redisConfigured() {
  return Boolean(redisUrl() && redisToken());
}

function createRedisError(message, code = 'REDIS_UNAVAILABLE', status = 503) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

async function fetchUpstash(endpoint, body) {
  if (!redisConfigured()) {
    throw createRedisError(
      'Upstash Redis is not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.',
      'REDIS_NOT_CONFIGURED',
      503
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REDIS_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redisToken()}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw createRedisError('Upstash Redis request timed out.', 'REDIS_TIMEOUT', 503);
    }
    throw createRedisError(`Upstash Redis network error: ${err?.message || 'connection failed'}`, 'REDIS_UNAVAILABLE', 503);
  } finally {
    clearTimeout(timer);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw createRedisError(`Upstash Redis returned non-JSON response (HTTP ${response.status})`, 'REDIS_UNAVAILABLE', 503);
  }

  if (!response.ok) {
    const detail = payload?.error ? `: ${payload.error}` : '';
    throw createRedisError(`Upstash Redis returned HTTP ${response.status}${detail}`, 'REDIS_UNAVAILABLE', 503);
  }

  return payload;
}

export async function redisCommand(...args) {
  if (!args.length) throw createRedisError('Redis command cannot be empty.', 'REDIS_COMMAND_FAILED', 500);
  const payload = await fetchUpstash(redisUrl(), args.map(v => String(v)));
  if (payload?.error) {
    throw createRedisError(`Upstash Redis error: ${payload.error}`, 'REDIS_COMMAND_FAILED', 503);
  }
  return payload?.result ?? null;
}

export async function redisGet(key) {
  const value = await redisCommand('GET', key);
  return value === null || value === undefined ? null : value;
}

export async function redisSet(key, value, ttlSeconds) {
  const ttl = Number(ttlSeconds);
  if (Number.isFinite(ttl) && ttl > 0) {
    return redisCommand('SET', key, value, 'EX', Math.ceil(ttl));
  }
  return redisCommand('SET', key, value);
}

export async function redisDelete(...keys) {
  const validKeys = keys.filter(Boolean).map(String);
  if (!validKeys.length) return 0;
  return redisCommand('DEL', ...validKeys);
}

export async function redisIncrement(key, ttlSeconds) {
  const value = Number(await redisCommand('INCR', key));
  const ttl = Number(ttlSeconds);
  if (value === 1 && Number.isFinite(ttl) && ttl > 0) {
    await redisCommand('EXPIRE', key, Math.ceil(ttl));
  }
  return value;
}

export async function redisHashIncrement(key, field, amount = 1, ttlSeconds = 60 * 60 * 24 * 90) {
  const delta = Number(amount);
  const value = Number(await redisCommand('HINCRBY', key, field, delta));
  const ttl = Number(ttlSeconds);
  if (value === delta && Number.isFinite(ttl) && ttl > 0) {
    await redisCommand('EXPIRE', key, Math.ceil(ttl));
  }
  return value;
}

export async function redisHashAll(key) {
  const raw = await redisCommand('HGETALL', key);
  if (!raw) return {};
  if (!Array.isArray(raw)) return typeof raw === 'object' ? raw : {};
  const out = {};
  for (let i = 0; i < raw.length; i += 2) {
    out[raw[i]] = raw[i + 1];
  }
  return out;
}

export async function redisPipeline(commands) {
  if (!Array.isArray(commands) || !commands.length) return [];
  const normalized = commands.map(cmd => cmd.map(v => String(v)));
  const payload = await fetchUpstash(`${redisUrl()}/pipeline`, normalized);
  if (!Array.isArray(payload)) {
    throw createRedisError(payload?.error || 'Upstash Redis pipeline failed', 'REDIS_PIPELINE_FAILED', 503);
  }
  return payload.map(item => {
    if (item?.error) {
      throw createRedisError(item.error, 'REDIS_COMMAND_FAILED', 503);
    }
    return item?.result ?? null;
  });
}
