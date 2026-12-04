const redisUrl = () => process.env.UPSTASH_REDIS_REST_URL?.replace(/\/+$/, '');
const redisToken = () => process.env.UPSTASH_REDIS_REST_TOKEN;

export function redisConfigured() { return Boolean(redisUrl() && redisToken()); }

export async function redisCommand(...args) {
  if (!redisConfigured()) {
    const error = new Error('Upstash Redis is not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.');
    error.status = 503; error.code = 'REDIS_NOT_CONFIGURED'; throw error;
  }
  const url = `${redisUrl()}/${args.map(v => encodeURIComponent(String(v))).join('/')}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${redisToken()}`, 'Content-Type': 'text/plain' },
    body: ''
  });
  if (!response.ok) {
    const error = new Error(`Upstash Redis returned HTTP ${response.status}`);
    error.status = 503; error.code = 'REDIS_UNAVAILABLE'; throw error;
  }
  const payload = await response.json();
  if (payload.error) {
    const error = new Error(`Upstash Redis error: ${payload.error}`);
    error.status = 503; error.code = 'REDIS_COMMAND_FAILED'; throw error;
  }
  return payload.result;
}

export async function redisGet(key) {
  const value = await redisCommand('GET', key);
  return value === null ? null : value;
}

export async function redisSet(key, value, ttlSeconds) {
  if (ttlSeconds) return redisCommand('SET', key, value, 'EX', ttlSeconds);
  return redisCommand('SET', key, value);
}

export async function redisDelete(...keys) {
  if (!keys.length) return 0;
  return redisCommand('DEL', ...keys);
}

export async function redisIncrement(key, ttlSeconds) {
  const value = Number(await redisCommand('INCR', key));
  if (value === 1 && ttlSeconds) await redisCommand('EXPIRE', key, ttlSeconds);
  return value;
}

export async function redisHashIncrement(key, field, amount = 1, ttlSeconds = 60 * 60 * 24 * 90) {
  const value = Number(await redisCommand('HINCRBY', key, field, amount));
  if (value === amount) await redisCommand('EXPIRE', key, ttlSeconds);
  return value;
}

export async function redisHashAll(key) {
  const raw = await redisCommand('HGETALL', key);
  if (!raw) return {};
  if (!Array.isArray(raw)) return raw;
  const out = {};
  for (let i = 0; i < raw.length; i += 2) out[raw[i]] = raw[i + 1];
  return out;
}

export async function redisPipeline(commands) {
  if (!redisConfigured()) {
    const error = new Error('Upstash Redis is not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.');
    error.status = 503; error.code = 'REDIS_NOT_CONFIGURED'; throw error;
  }
  const response = await fetch(`${redisUrl()}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${redisToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands)
  });
  if (!response.ok) { const error = new Error(`Upstash Redis pipeline returned HTTP ${response.status}`); error.status = 503; error.code = 'REDIS_UNAVAILABLE'; throw error; }
  const payload = await response.json();
  if (!Array.isArray(payload)) {
    const error = new Error(payload.error || 'Upstash Redis pipeline failed'); error.status = 503; error.code = 'REDIS_PIPELINE_FAILED'; throw error;
  }
  return payload.map(item => {
    if (item.error) { const error = new Error(item.error); error.status = 503; error.code = 'REDIS_COMMAND_FAILED'; throw error; }
    return item.result;
  });
}
