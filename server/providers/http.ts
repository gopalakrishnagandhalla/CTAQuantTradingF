import type { ProviderFailureEvent, ProviderHealthMetric } from '../../src/types/market.ts';

const ALLOWED_HOSTS = new Set<string>([
  'api.coingecko.com',
  'fapi.binance.com',
  'api.bybit.com',
  'api.bitget.com',
  'www.okx.com',
  'api.telegram.org',
]);

const DEFAULT_TIMEOUT_MS = 9000;
const MAX_RETRIES = 2;
const MAX_FAILURE_LOG = 50;

const healthStore = new Map<string, ProviderHealthMetric>();
const failureLog: ProviderFailureEvent[] = [];

let fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args);

export function setFetchImplementation(fn: typeof fetch | null): void {
  fetchImpl = fn ?? ((...args) => globalThis.fetch(...args));
}

/**
 * Strips Telegram bot tokens and any configured server-side API keys from
 * error messages before logging, storing, or returning to API consumers.
 */
export function redactSensitiveTokens(raw: string): string {
  let sanitized = raw.replace(/\/bot[^/\s?&#]+/gi, '/bot[REDACTED]');
  sanitized = sanitized.replace(/bot\d{5,}:[A-Za-z0-9_-]{10,}/g, 'bot[REDACTED]');

  const secretCandidates = [
    process.env.TELEGRAM_BOT_TOKEN?.trim(),
    process.env.COINGECKO_API_KEY?.trim(),
    process.env.GEMINI_API_KEY?.trim(),
  ].filter((v): v is string => Boolean(v && v.length >= 6));

  for (const secret of secretCandidates) {
    if (sanitized.includes(secret)) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && sanitized.includes(encoded)) {
      sanitized = sanitized.split(encoded).join('[REDACTED]');
    }
  }
  return sanitized;
}

function recordFailure(provider: string, httpStatus: number | null, latencyMs: number, error: string): void {
  const safeError = redactSensitiveTokens(error);
  failureLog.unshift({
    id: `PFAIL-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`,
    timestamp: new Date().toISOString(),
    provider,
    httpStatus,
    latencyMs,
    error: safeError,
  });
  if (failureLog.length > MAX_FAILURE_LOG) {
    failureLog.length = MAX_FAILURE_LOG;
  }
}

function createInitialMetric(provider: string): ProviderHealthMetric {
  return {
    provider,
    status: 'NOT_CHECKED',
    lastRequestAt: null,
    lastSuccessAt: null,
    lastLatencyMs: null,
    lastHttpStatus: null,
    lastError: null,
    rateLimitRemaining: null,
    rateLimitErrors: 0,
    failedRequests: 0,
    totalRequests: 0,
  };
}

function ensureMetric(provider: string): ProviderHealthMetric {
  let existing = healthStore.get(provider);
  if (!existing) {
    existing = createInitialMetric(provider);
    healthStore.set(provider, existing);
  }
  return existing;
}

const KNOWN_PROVIDERS = ['coingecko', 'binance', 'bybit', 'bitget', 'okx', 'telegram'];

// Pre-register known providers so System Status shows honest NOT_CHECKED before first fetch
for (const p of KNOWN_PROVIDERS) {
  ensureMetric(p);
}

export function resetProviderHealthForTests(): void {
  healthStore.clear();
  failureLog.length = 0;
  for (const p of KNOWN_PROVIDERS) {
    ensureMetric(p);
  }
}

export function getProviderHealthSnapshot(): ProviderHealthMetric[] {
  return Array.from(healthStore.values()).map((m) => ({ ...m }));
}

export function getProviderHealth(provider: string): ProviderHealthMetric {
  return { ...ensureMetric(provider) };
}

export function getProviderFailureLog(limit = 30): ProviderFailureEvent[] {
  return failureLog.slice(0, Math.max(1, Math.min(limit, MAX_FAILURE_LOG))).map((e) => ({ ...e }));
}

export interface FetchJsonOptions {
  provider: string;
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  retries?: number;
  retryBaseDelayMs?: number;
}

export interface FetchJsonResult<T> {
  ok: boolean;
  data: T | null;
  status: number | null;
  latencyMs: number;
  fetchedAt: string;
  error: string | null;
}

function validateAllowedUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Disallowed protocol: ${parsed.protocol}`);
  }
  if (!ALLOWED_HOSTS.has(parsed.hostname)) {
    throw new Error(`Disallowed outbound host: ${parsed.hostname}`);
  }
  return parsed;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 2500);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), 2500);
  }
  return null;
}

async function extractProviderErrorDetail(response: Response): Promise<string | null> {
  try {
    const raw = (await response.text()).trim();
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const code = parsed.code ?? parsed.retCode ?? parsed.status;
      const msg = parsed.msg ?? parsed.retMsg ?? parsed.message ?? parsed.description ?? parsed.error;
      if (msg !== undefined && code !== undefined) {
        return redactSensitiveTokens(`code ${String(code)}: ${String(msg).slice(0, 140)}`);
      }
      if (msg !== undefined) {
        return redactSensitiveTokens(String(msg).slice(0, 140));
      }
    } catch {
      // Non-JSON error body
    }
    const sanitized = redactSensitiveTokens(raw.replace(/\s+/g, ' ').slice(0, 120));
    return sanitized.startsWith('<') ? 'HTML error response' : sanitized;
  } catch {
    return null;
  }
}

export async function safeFetchJson<T>(options: FetchJsonOptions): Promise<FetchJsonResult<T>> {
  const {
    provider,
    url,
    method = 'GET',
    headers = {},
    body,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = MAX_RETRIES,
    retryBaseDelayMs = 350,
  } = options;

  const metric = ensureMetric(provider);
  const parsed = validateAllowedUrl(url);

  let attempt = 0;
  let lastError = 'Unknown network error';
  let lastStatus: number | null = null;
  const startedAt = Date.now();

  while (attempt <= retries) {
    attempt += 1;
    const reqStart = Date.now();
    metric.totalRequests += 1;
    metric.lastRequestAt = new Date(reqStart).toISOString();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchImpl(parsed.toString(), {
        method,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'CTAQuantTrading-ResearchTerminal/1.0',
          ...headers,
        },
        body,
        signal: controller.signal,
      });

      clearTimeout(timer);
      const latencyMs = Date.now() - reqStart;
      lastStatus = response.status;
      metric.lastLatencyMs = latencyMs;
      metric.lastHttpStatus = response.status;

      const rlRemaining =
        response.headers.get('x-mbx-used-weight-1m') ??
        response.headers.get('x-bapi-limit-status') ??
        response.headers.get('x-ratelimit-remaining') ??
        response.headers.get('ratelimit-remaining');
      if (rlRemaining !== null) {
        metric.rateLimitRemaining = rlRemaining;
      }

      if (response.status === 429 || response.status === 418) {
        metric.rateLimitErrors += 1;
        metric.failedRequests += 1;
        const detail = await extractProviderErrorDetail(response);
        lastError = redactSensitiveTokens(
          detail
            ? `Rate limited by ${provider} (HTTP ${response.status}: ${detail})`
            : `Rate limited by ${provider} (HTTP ${response.status})`
        );
        metric.lastError = lastError;
        metric.status = 'DEGRADED';
        recordFailure(provider, response.status, latencyMs, lastError);
        if (attempt <= retries) {
          const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'));
          const backoffMs = Math.min(3_000, retryBaseDelayMs * Math.pow(2, attempt - 1)) + Math.round(Math.random() * 120);
          await sleep(retryAfter ?? backoffMs);
          continue;
        }
        return {
          ok: false,
          data: null,
          status: response.status,
          latencyMs,
          fetchedAt: new Date().toISOString(),
          error: lastError,
        };
      }

      if (!response.ok) {
        metric.failedRequests += 1;
        const detail = await extractProviderErrorDetail(response);
        lastError = redactSensitiveTokens(
          detail
            ? `${provider} HTTP ${response.status} (${detail})`
            : `${provider} responded with HTTP ${response.status}`
        );
        metric.lastError = lastError;
        metric.status =
          response.status >= 500 || response.status === 451 || response.status === 403 ? 'UNAVAILABLE' : 'DEGRADED';
        recordFailure(provider, response.status, latencyMs, lastError);
        if (response.status >= 500 && attempt <= retries) {
          const jitter = Math.round(Math.random() * 120);
          await sleep(retryBaseDelayMs * Math.pow(2, attempt - 1) + jitter);
          continue;
        }
        return {
          ok: false,
          data: null,
          status: response.status,
          latencyMs,
          fetchedAt: new Date().toISOString(),
          error: lastError,
        };
      }

      const MAX_PROVIDER_RESPONSE_BYTES = 5 * 1024 * 1024;
      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > MAX_PROVIDER_RESPONSE_BYTES) {
          metric.failedRequests += 1;
          lastError = `Provider ${provider} response exceeded ${MAX_PROVIDER_RESPONSE_BYTES} byte safety cap (declared=${declared})`;
          metric.lastError = lastError;
          metric.status = 'DEGRADED';
          recordFailure(provider, response.status, latencyMs, lastError);
          return {
            ok: false,
            data: null,
            status: response.status,
            latencyMs,
            fetchedAt: new Date().toISOString(),
            error: lastError,
          };
        }
      }

      const rawText = await response.text();
      if (Buffer.byteLength(rawText, 'utf-8') > MAX_PROVIDER_RESPONSE_BYTES) {
        metric.failedRequests += 1;
        lastError = `Provider ${provider} response body exceeded ${MAX_PROVIDER_RESPONSE_BYTES} byte safety cap`;
        metric.lastError = lastError;
        metric.status = 'DEGRADED';
        recordFailure(provider, response.status, latencyMs, lastError);
        return {
          ok: false,
          data: null,
          status: response.status,
          latencyMs,
          fetchedAt: new Date().toISOString(),
          error: lastError,
        };
      }

      let json: T;
      try {
        json = JSON.parse(rawText) as T;
      } catch {
        metric.failedRequests += 1;
        lastError = `Malformed JSON response from ${provider} (HTTP ${response.status})`;
        metric.lastError = lastError;
        metric.status = 'DEGRADED';
        recordFailure(provider, response.status, latencyMs, lastError);
        return {
          ok: false,
          data: null,
          status: response.status,
          latencyMs,
          fetchedAt: new Date().toISOString(),
          error: lastError,
        };
      }

      if (json === null || (typeof json !== 'object' && !Array.isArray(json))) {
        metric.failedRequests += 1;
        lastError = `Malformed non-object JSON payload from ${provider}`;
        metric.lastError = lastError;
        metric.status = 'DEGRADED';
        recordFailure(provider, response.status, latencyMs, lastError);
        return {
          ok: false,
          data: null,
          status: response.status,
          latencyMs,
          fetchedAt: new Date().toISOString(),
          error: lastError,
        };
      }

      const fetchedAt = new Date().toISOString();
      metric.lastSuccessAt = fetchedAt;
      metric.lastError = null;
      metric.status = 'OPERATIONAL';

      return {
        ok: true,
        data: json,
        status: response.status,
        latencyMs,
        fetchedAt,
        error: null,
      };
    } catch (err: unknown) {
      clearTimeout(timer);
      const latencyMs = Date.now() - reqStart;
      metric.failedRequests += 1;
      const rawMsg =
        err instanceof Error
          ? err.name === 'AbortError'
            ? `Request timeout after ${timeoutMs}ms`
            : err.message
          : 'Network failure';
      lastError = redactSensitiveTokens(`${provider} fetch error: ${rawMsg}`);
      metric.lastError = lastError;
      metric.status = 'UNAVAILABLE';
      recordFailure(provider, null, latencyMs, lastError);
      if (attempt <= retries) {
        await sleep(retryBaseDelayMs * attempt);
        continue;
      }
    }
  }

  return {
    ok: false,
    data: null,
    status: lastStatus,
    latencyMs: Date.now() - startedAt,
    fetchedAt: new Date().toISOString(),
    error: redactSensitiveTokens(lastError),
  };
}
