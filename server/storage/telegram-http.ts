import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

const NATIVE_FETCH = globalThis.fetch;

const RETRYABLE_NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
]);

const RETRYABLE_STATUS_CODES = new Set([408, 500, 502, 503, 504]);

const ipv4HttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 24,
  maxFreeSockets: 8,
  keepAliveMsecs: 15_000,
  family: 4,
});

const ipv4HttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 24,
  maxFreeSockets: 8,
  keepAliveMsecs: 15_000,
  family: 4,
});

let networkConfigured = false;

/**
 * Configures Node DNS and Happy Eyeballs defaults to prefer IPv4 so hosts without
 * outbound IPv6 routing (such as Render containers) do not stall in `internalConnectMultiple`.
 */
export function configureIpv4PreferredNetwork(): void {
  if (networkConfigured) return;
  networkConfigured = true;
  try {
    dns.setDefaultResultOrder('ipv4first');
  } catch {
    // Ignore on platforms where default result order cannot be changed
  }
  if (typeof net.setDefaultAutoSelectFamily === 'function') {
    try {
      net.setDefaultAutoSelectFamily(false);
    } catch {
      // Ignore if unsupported
    }
  }
}

configureIpv4PreferredNetwork();

function collectErrorCodes(err: unknown, seen = new Set<unknown>()): string[] {
  if (!err || typeof err !== 'object' || seen.has(err)) return [];
  seen.add(err);
  const codes: string[] = [];
  const e = err as Record<string, any>;
  if (typeof e.code === 'string') codes.push(e.code);
  if (typeof e.name === 'string') codes.push(e.name);
  if (Array.isArray(e.errors)) {
    for (const inner of e.errors) {
      codes.push(...collectErrorCodes(inner, seen));
    }
  }
  if (e.cause) {
    codes.push(...collectErrorCodes(e.cause, seen));
  }
  return codes;
}

export function isRetryableNetworkError(err: unknown): boolean {
  if (!err) return false;
  const codes = collectErrorCodes(err);
  if (codes.some((c) => RETRYABLE_NETWORK_CODES.has(c) || c === 'TimeoutError')) {
    return true;
  }
  const msg = String((err as any)?.message || err || '').toLowerCase();
  if (
    msg.includes('fetch failed') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset') ||
    msg.includes('eai_again') ||
    msg.includes('timeout') ||
    msg.includes('socket hang up') ||
    msg.includes('network')
  ) {
    return true;
  }
  return false;
}

export function formatNetworkError(err: unknown): string {
  const codes = collectErrorCodes(err).filter((c) => c !== 'Error' && c !== 'TypeError' && c !== 'AggregateError');
  const base = err instanceof Error ? err.message : String(err || 'Unknown network error');
  return codes.length > 0 ? `${base} (${codes.join(', ')})` : base;
}

function normalizeHeaders(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((v, k) => {
      out[k] = v;
    });
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      out[k] = v;
    }
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined) out[k] = String(v);
    }
  }
  return out;
}

function isSimpleBody(body: BodyInit | null | undefined): boolean {
  if (body == null) return true;
  if (typeof body === 'string') return true;
  if (body instanceof Uint8Array || body instanceof ArrayBuffer || Buffer.isBuffer(body)) return true;
  return false;
}

async function ipv4HttpRequest(
  urlStr: string,
  init: RequestInit = {},
  headerTimeoutMs = 15_000,
  redirectsRemaining = 3
): Promise<Response> {
  const parsed = new URL(urlStr);
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const agent = isHttps ? ipv4HttpsAgent : ipv4HttpAgent;
  const method = (init.method || 'GET').toUpperCase();
  const headers = normalizeHeaders(init.headers);
  if (!headers['accept-encoding'] && !headers['Accept-Encoding']) {
    headers['Accept-Encoding'] = 'identity';
  }

  let bodyBuf: Buffer | null = null;
  if (init.body != null && method !== 'GET' && method !== 'HEAD') {
    if (typeof init.body === 'string') {
      bodyBuf = Buffer.from(init.body, 'utf8');
    } else if (Buffer.isBuffer(init.body)) {
      bodyBuf = init.body;
    } else if (init.body instanceof Uint8Array) {
      bodyBuf = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
    } else if (init.body instanceof ArrayBuffer) {
      bodyBuf = Buffer.from(init.body);
    }
    if (bodyBuf && !headers['content-length'] && !headers['Content-Length']) {
      headers['Content-Length'] = String(bodyBuf.length);
    }
  }

  return new Promise<Response>((resolve, reject) => {
    const signal = init.signal ?? undefined;
    if (signal?.aborted) {
      return reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
    }

    let settled = false;
    const onAbort = () => {
      const reason = signal?.reason || new DOMException('The operation was aborted.', 'AbortError');
      req.destroy(reason instanceof Error ? reason : new Error(String(reason)));
    };

    const req = transport.request(
      parsed,
      {
        method,
        headers,
        agent,
        family: 4,
      },
      (res) => {
        if (settled) return;
        const status = res.statusCode || 500;
        const loc = res.headers.location;
        if (
          loc &&
          redirectsRemaining > 0 &&
          (status === 301 || status === 302 || status === 303 || status === 307 || status === 308)
        ) {
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          res.resume();
          const nextUrl = new URL(loc, parsed).toString();
          const nextMethod = status === 303 || ((status === 301 || status === 302) && method === 'POST') ? 'GET' : method;
          ipv4HttpRequest(
            nextUrl,
            { ...init, method: nextMethod, body: nextMethod === 'GET' ? undefined : init.body },
            headerTimeoutMs,
            redirectsRemaining - 1
          ).then(resolve, reject);
          return;
        }

        settled = true;
        signal?.removeEventListener('abort', onAbort);

        // Keep an idle socket timeout for body reads so stalled streams abort cleanly
        // without capping the total duration of large 20 MB transfers.
        res.setTimeout(Math.max(headerTimeoutMs, 30_000), () => {
          res.destroy(Object.assign(new Error('Telegram stream idle timeout'), { code: 'ETIMEDOUT' }));
        });

        const webHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) webHeaders.append(k, item);
          } else {
            webHeaders.set(k, v);
          }
        }

        const noBody = method === 'HEAD' || status === 204 || status === 205 || status === 304;
        if (noBody) {
          res.resume();
          resolve(new Response(null, { status, statusText: res.statusMessage || '', headers: webHeaders }));
          return;
        }

        const webStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
        resolve(new Response(webStream, { status, statusText: res.statusMessage || '', headers: webHeaders }));
      }
    );

    req.setTimeout(headerTimeoutMs, () => {
      req.destroy(Object.assign(new Error(`Telegram request timeout after ${headerTimeoutMs}ms`), { code: 'ETIMEDOUT' }));
    });

    req.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (bodyBuf && bodyBuf.length > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

export interface TelegramFetchOptions {
  /** Number of attempts for transient network / gateway failures (default: 3). */
  attempts?: number;
  /** Header/connection timeout in milliseconds per attempt (default: 20_000). */
  timeoutMs?: number;
  /** Base retry delay in milliseconds (multiplied linearly/exponentially per attempt, default: 350). */
  retryDelayMs?: number;
  /** Optional custom fetch implementation (useful in deterministic unit tests). */
  fetchImpl?: typeof fetch;
}

/**
 * Resilient HTTP helper for Telegram Bot API & MTProto proxy calls:
 * - Forces IPv4-first keep-alive connections (`family: 4`) in Node runtime so Render IPv6 blackholes never stall.
 * - Retries transient ETIMEDOUT / ECONNRESET / AggregateError / 5xx gateway failures with backoff.
 * - Honors mocked `globalThis.fetch` automatically in automated tests.
 */
export async function telegramFetch(
  url: string,
  init: RequestInit = {},
  options: TelegramFetchOptions = {}
): Promise<Response> {
  configureIpv4PreferredNetwork();

  const maxAttempts = Math.max(1, options.attempts ?? 3);
  const timeoutMs = Math.max(500, options.timeoutMs ?? 20_000);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 350);
  const method = (init.method || 'GET').toUpperCase();
  const isIdempotent = method === 'GET' || method === 'HEAD';

  const customFetch = options.fetchImpl ?? (globalThis.fetch !== NATIVE_FETCH ? globalThis.fetch : undefined);
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (init.signal?.aborted) {
      throw init.signal.reason || new DOMException('The operation was aborted.', 'AbortError');
    }

    try {
      let res: Response;
      if (!customFetch && isSimpleBody(init.body)) {
        res = await ipv4HttpRequest(url, init, timeoutMs);
      } else {
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
        const fetchFn = customFetch ?? NATIVE_FETCH;
        res = await fetchFn(url, { ...init, signal });
      }

      if (isIdempotent && RETRYABLE_STATUS_CODES.has(res.status) && attempt < maxAttempts) {
        await res.body?.cancel?.().catch(() => {});
        if (retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
        }
        continue;
      }

      return res;
    } catch (err) {
      lastError = err;
      if (init.signal?.aborted) {
        throw err;
      }
      const canRetry = attempt < maxAttempts && (isRetryableNetworkError(err) || (isIdempotent && (err as any)?.name !== 'AbortError'));
      if (!canRetry) {
        throw err;
      }
      if (retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Telegram HTTP request failed');
}
