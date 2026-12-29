/**
 * @module src/net-safety
 *
 * Shared SSRF-safe DNS resolution and IP-pinning outbound HTTP(S) fetch helper.
 * Resolves all DNS records, rejects private/loopback/link-local/reserved addresses, and pins
 * the validated IP(s) inside Node's `http`/`https` socket `lookup` callback to close
 * DNS-rebinding TOCTOU windows. Preserves TLS SNI (`servername`) and the `Host` header.
 */
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import ipaddr from 'ipaddr.js';
import { httpError } from './errors.ts';

export type DnsLookupFn = (
  hostname: string,
  opts: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface ResolvedTarget {
  url: URL;
  addresses: ResolvedAddress[];
}

export interface ResolveSafeTargetOptions {
  allowLocal?: boolean;
  dnsLookup?: DnsLookupFn;
  dnsTimeoutMs?: number;
  signal?: AbortSignal;
  label?: string;
  validateUrl?: (url: URL, host: string) => void;
}

export interface SafeFetchOptions extends ResolveSafeTargetOptions {
  /** Optional custom fetch override (primarily for tests with mock servers). */
  baseFetch?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  /** When `false`, disables following 3xx redirects internally (returns the 3xx Response directly). */
  followRedirects?: boolean;
}

export const BLOCKED_HOSTNAME_RE = /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_DNS_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;

async function resolveWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onCancel?: () => void,
): Promise<T> {
  if (signal?.aborted) {
    onCancel?.();
    throw signal.reason instanceof Error ? signal.reason : new Error('DNS resolution aborted');
  }
  const boundMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_DNS_TIMEOUT_MS;
  const { promise: cancelRace, reject } = Promise.withResolvers<never>();
  const onAbort = () => {
    onCancel?.();
    reject(signal?.reason instanceof Error ? signal.reason : new Error('DNS resolution aborted'));
  };
  const timer = setTimeout(() => {
    onCancel?.();
    reject(new Error(`DNS resolution timed out after ${boundMs} ms`));
  }, boundMs);
  timer.unref?.();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([work, cancelRace]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function resolveHostRecords(
  host: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  dnsLookup?: DnsLookupFn,
): Promise<Array<{ address: string; family: number }>> {
  if (dnsLookup) {
    return resolveWithTimeout(dnsLookup(host, { all: true }), timeoutMs, signal);
  }
  const resolver = new dns.Resolver();
  const lookupPromise = Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]).then(
    ([v4, v6]) => {
      const records: Array<{ address: string; family: number }> = [];
      if (v4.status === 'fulfilled') {
        for (const address of v4.value) records.push({ address, family: 4 });
      }
      if (v6.status === 'fulfilled') {
        for (const address of v6.value) records.push({ address, family: 6 });
      }
      if (!records.length) throw new Error(`No DNS records found for ${host}`);
      return records;
    },
  );
  return resolveWithTimeout(lookupPromise, timeoutMs, signal, () => resolver.cancel());
}

// Returns true for non-IP strings, zone-qualified IPv6, and any non-unicast IP address (fail-closed).
export function isBlockedIp(raw: string): boolean {
  const ip = raw.trim().replace(/^\[|\]$/g, '');
  if (!ip || ip.includes('%')) return true;
  if (!ipaddr.isValid(ip)) return true;
  return ipaddr.process(ip).range() !== 'unicast';
}

// Returns true for empty, zone-qualified, or reserved local/internal hostnames.
export function isBlockedHostname(hostname: string): boolean {
  const host = hostname
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (!host || host.includes('%')) return true;
  return BLOCKED_HOSTNAME_RE.test(host);
}

// Returns true when `host` (IP literal or hostname, with or without IPv6 brackets) is blocked for outbound requests.
export function isBlockedHost(host: string): boolean {
  const clean = host.trim().replace(/^\[|\]$/g, '');
  if (!clean || clean.includes('%')) return true;
  if (ipaddr.isValid(clean)) return isBlockedIp(clean);
  return isBlockedHostname(clean);
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/**
 * Creates a Node `net.LookupFunction` that only returns pre-validated IP addresses.
 */
export function createPinnedLookup(addresses: ResolvedAddress[]): net.LookupFunction | undefined {
  if (!addresses.length) return undefined;
  return (_hostname, options, callback) => {
    const opts = typeof options === 'number' ? { family: options } : options || {};
    const family = opts.family;
    const matching =
      family === 4 || family === 6 ? addresses.filter((addr) => addr.family === family) : addresses;
    if (!matching.length) {
      const err = Object.assign(new Error(`No validated IPv${family} address available`), {
        code: 'ENOTFOUND',
      });
      if (opts.all) {
        (
          callback as (
            e: NodeJS.ErrnoException | null,
            res: Array<{ address: string; family: number }>,
          ) => void
        )(err, []);
      } else {
        callback(err, '', 0);
      }
      return;
    }
    if (opts.all) {
      (
        callback as (
          e: NodeJS.ErrnoException | null,
          res: Array<{ address: string; family: number }>,
        ) => void
      )(
        null,
        matching.map((addr) => ({ address: addr.address, family: addr.family })),
      );
    } else {
      const first = matching[0];
      if (!first) {
        callback(new Error('No matching resolved address'), '', 0);
        return;
      }
      callback(null, first.address, first.family);
    }
  };
}

/**
 * Resolves and validates an outbound URL against SSRF and DNS rebinding, returning the validated URL
 * together with the exact resolved public IP(s) so the HTTP(S) transport can pin them in its socket `lookup`.
 */
export async function resolveSafeTarget(
  rawUrl: string | URL,
  {
    allowLocal = false,
    dnsLookup,
    dnsTimeoutMs = DEFAULT_DNS_TIMEOUT_MS,
    signal,
    label = 'Outbound',
    validateUrl,
  }: ResolveSafeTargetOptions = {},
): Promise<ResolvedTarget> {
  let url: URL;
  try {
    url = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
  } catch {
    throw httpError(`${label} endpoint URL is invalid`, 400);
  }
  if (url.username || url.password) {
    throw httpError(`${label} endpoint URL must not include credentials`, 400);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host.includes('%')) {
    throw httpError(`${label} endpoint URL has an invalid hostname`, 400);
  }
  validateUrl?.(url, host);
  const localHttp = allowLocal && url.protocol === 'http:' && isLoopbackHost(host);
  if (url.protocol !== 'https:' && !localHttp) {
    throw httpError(`${label} endpoints must use https://`, 400);
  }
  const literalFamily = net.isIP(host);
  if (allowLocal) {
    if (literalFamily === 4 || literalFamily === 6) {
      return { url, addresses: [{ address: host, family: literalFamily }] };
    }
    if (dnsLookup) {
      let records: Array<{ address: string; family: number }>;
      try {
        records = await resolveHostRecords(host, dnsTimeoutMs, signal, dnsLookup);
      } catch {
        throw httpError(`Could not resolve ${label} host ${host}`, 502);
      }
      if (!records.length) throw httpError(`Could not resolve ${label} host ${host}`, 502);
      return {
        url,
        addresses: records.map((rec) => ({
          address: rec.address,
          family: rec.family === 6 ? 6 : 4,
        })),
      };
    }
    return { url, addresses: [] };
  }
  if (BLOCKED_HOSTNAME_RE.test(host)) {
    throw httpError(`${label} endpoint cannot target localhost or internal hostnames`, 400);
  }
  if (literalFamily) {
    if (isBlockedIp(host)) {
      throw httpError(
        `${label} endpoint cannot target a private, loopback, or link-local IP address`,
        400,
      );
    }
    return { url, addresses: [{ address: host, family: literalFamily === 6 ? 6 : 4 }] };
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await resolveHostRecords(host, dnsTimeoutMs, signal, dnsLookup);
  } catch {
    throw httpError(`Could not resolve ${label} host ${host}`, 502);
  }
  if (!records.length || records.some((rec) => isBlockedIp(rec.address))) {
    throw httpError(
      `${label} endpoint resolves to a private, loopback, or link-local address`,
      400,
    );
  }
  return {
    url,
    addresses: records.map((rec) => ({
      address: rec.address,
      family: rec.family === 6 || net.isIP(rec.address) === 6 ? 6 : 4,
    })),
  };
}

/**
 * Asynchronously validates an outbound URL against SSRF and DNS rebinding.
 */
export async function assertSafeUrl(
  rawUrl: string | URL,
  opts: ResolveSafeTargetOptions = {},
): Promise<URL> {
  return (await resolveSafeTarget(rawUrl, opts)).url;
}

async function normalizeFetchBody(
  body: RequestInit['body'],
  maxBytes: number,
  label: string,
): Promise<{ buffer?: Buffer; defaultContentType?: string }> {
  if (body === undefined || body === null) return {};
  if (typeof body === 'string') return { buffer: Buffer.from(body, 'utf8') };
  if (body instanceof URLSearchParams) {
    return {
      buffer: Buffer.from(body.toString(), 'utf8'),
      defaultContentType: 'application/x-www-form-urlencoded;charset=UTF-8',
    };
  }
  if (Buffer.isBuffer(body)) return { buffer: body };
  if (ArrayBuffer.isView(body)) {
    return { buffer: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
  }
  if (body instanceof ArrayBuffer) return { buffer: Buffer.from(body) };
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return {
      buffer: Buffer.from(await body.arrayBuffer()),
      defaultContentType: body.type || undefined,
    };
  }
  if (body instanceof ReadableStream) {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const step = await reader.read();
        if (step.done) break;
        const chunk = step.value;
        if (!(chunk instanceof Uint8Array)) continue;
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw httpError(`${label} request body exceeded maximum allowed size`, 400);
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    return { buffer: Buffer.concat(chunks) };
  }
  throw httpError(`Unsupported ${label} request body type`, 400);
}

function decodeBoundedEncoding(
  rawBody: Buffer,
  encoding: string,
  maxBytes: number,
  label: string,
): Buffer {
  const enc = encoding.trim().toLowerCase();
  if (!enc || enc === 'identity') return rawBody;
  const maxKb = Math.round(maxBytes / 1024);
  try {
    const opts = { maxOutputLength: maxBytes };
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(rawBody, opts);
    if (enc === 'deflate') return zlib.inflateSync(rawBody, opts);
    if (enc === 'br') return zlib.brotliDecompressSync(rawBody, opts);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw httpError(
        `${label} response exceeded maximum allowed size (${maxKb} KB)`,
        502,
        'RESPONSE_TOO_LARGE',
      );
    }
    throw httpError(`${label} response decompression failed`, 502);
  }
  return rawBody;
}

/**
 * Executes an HTTP/HTTPS request via Node's native `http`/`https` modules while pinning the validated IP address(es)
 * in a custom `lookup` callback to close DNS-rebinding TOCTOU windows. Preserves TLS SNI (`servername`) and the
 * original `Host` header for certificate verification and virtual hosting.
 */
export async function pinnedNodeFetch(
  url: URL,
  addresses: ResolvedAddress[],
  init: RequestInit,
  signal: AbortSignal,
  {
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    label = 'Outbound',
  }: { maxResponseBytes?: number; label?: string } = {},
): Promise<Response> {
  const { buffer: bodyBuffer, defaultContentType } = await normalizeFetchBody(
    init.body,
    maxResponseBytes,
    label,
  );
  const method = (init.method || 'GET').toUpperCase();
  const headersObj: Record<string, string> = {};
  if (init.headers) {
    new Headers(init.headers).forEach((value, key) => {
      headersObj[key] = value;
    });
  }
  if (!('host' in headersObj)) headersObj.host = url.host;
  if (!('accept-encoding' in headersObj)) headersObj['accept-encoding'] = 'identity';
  if (bodyBuffer !== undefined) {
    headersObj['content-length'] = String(bodyBuffer.byteLength);
    if (defaultContentType && !('content-type' in headersObj)) {
      headersObj['content-type'] = defaultContentType;
    }
  }

  const unbracketedHost = url.hostname.replace(/^\[|\]$/g, '');
  const isHttps = url.protocol === 'https:';
  const pinnedLookup = createPinnedLookup(addresses);
  const maxKb = Math.round(maxResponseBytes / 1024);

  const reqOptions: https.RequestOptions = {
    protocol: url.protocol,
    hostname: unbracketedHost,
    port: url.port ? Number(url.port) : isHttps ? 443 : 80,
    path: `${url.pathname}${url.search}`,
    method,
    headers: headersObj,
    agent: false,
    signal,
    ...(pinnedLookup && { lookup: pinnedLookup }),
    ...(isHttps && net.isIP(unbracketedHost) === 0 && { servername: unbracketedHost }),
  };

  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  let settled = false;
  const finish = (fn: () => void) => {
    if (settled) return;
    settled = true;
    fn();
  };

  const req = (isHttps ? https : http).request(reqOptions, (res) => {
    const status = res.statusCode ?? 502;
    const statusText = res.statusMessage ?? '';
    const resHeaders = new Headers();
    for (const [key, val] of Object.entries(res.headers)) {
      if (val === undefined) continue;
      if (Array.isArray(val)) {
        for (const item of val) resHeaders.append(key, item);
      } else {
        resHeaders.append(key, val);
      }
    }

    if (status >= 300 && status < 400) {
      res.resume();
      finish(() => resolve(new Response(null, { status, statusText, headers: resHeaders })));
      return;
    }

    const declared = Number(res.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > maxResponseBytes) {
      req.destroy();
      finish(() =>
        reject(
          httpError(
            `${label} response exceeded maximum allowed size (${maxKb} KB)`,
            502,
            'RESPONSE_TOO_LARGE',
          ),
        ),
      );
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    res.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxResponseBytes) {
        req.destroy();
        finish(() =>
          reject(
            httpError(
              `${label} response exceeded maximum allowed size (${maxKb} KB)`,
              502,
              'RESPONSE_TOO_LARGE',
            ),
          ),
        );
        return;
      }
      chunks.push(buf);
    });
    res.on('end', () => {
      try {
        const rawBody = Buffer.concat(chunks);
        const contentEncoding = String(res.headers['content-encoding'] || '');
        const decoded = decodeBoundedEncoding(rawBody, contentEncoding, maxResponseBytes, label);
        if (decoded.byteLength > maxResponseBytes) {
          finish(() =>
            reject(
              httpError(
                `${label} response exceeded maximum allowed size (${maxKb} KB)`,
                502,
                'RESPONSE_TOO_LARGE',
              ),
            ),
          );
          return;
        }
        resHeaders.delete('content-encoding');
        resHeaders.set('content-length', String(decoded.byteLength));
        const nullBodyStatus =
          status === 204 || status === 205 || status === 304 || method === 'HEAD';
        finish(() =>
          resolve(
            new Response(nullBodyStatus ? null : new Uint8Array(decoded), {
              status,
              statusText,
              headers: resHeaders,
            }),
          ),
        );
      } catch (err) {
        finish(() => reject(err));
      }
    });
    res.on('error', (err) => finish(() => reject(err)));
    res.on('close', () => {
      if (!settled && !res.complete) {
        finish(() => reject(new Error(`${label} response connection closed prematurely`)));
      }
    });
  });

  req.on('error', (err) => finish(() => reject(err)));
  if (bodyBuffer !== undefined) req.write(bodyBuffer);
  req.end();
  return promise;
}

async function readBoundedResponse(
  res: Response,
  maxResponseBytes: number,
  label: string,
): Promise<Response> {
  const maxKb = Math.round(maxResponseBytes / 1024);
  const declared = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxResponseBytes) {
    await res.body?.cancel().catch(() => {});
    throw httpError(
      `${label} response exceeded maximum allowed size (${maxKb} KB)`,
      502,
      'RESPONSE_TOO_LARGE',
    );
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    try {
      while (true) {
        const step = await reader.read();
        if (step.done) break;
        const chunk = step.value;
        if (!(chunk instanceof Uint8Array)) continue;
        total += chunk.byteLength;
        if (total > maxResponseBytes) {
          await reader.cancel().catch(() => {});
          throw httpError(
            `${label} response exceeded maximum allowed size (${maxKb} KB)`,
            502,
            'RESPONSE_TOO_LARGE',
          );
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const body = Buffer.concat(chunks);
  const headers = new Headers(res.headers);
  headers.delete('content-encoding');
  headers.set('content-length', String(body.byteLength));
  const nullBodyStatus = res.status === 204 || res.status === 205 || res.status === 304;
  return new Response(nullBodyStatus ? null : body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Returns a Fetch implementation that enforces HTTPS, DNS/IP anti-SSRF checks with IP pinning in the socket `lookup`
 * callback (closing DNS-rebinding TOCTOU) on the initial request and every redirect hop, a configurable timeout, and
 * a response size cap. Uses `baseFetch` directly when a test injects a custom fetch override.
 */
export function createSafeFetch({
  allowLocal = false,
  baseFetch,
  dnsLookup,
  dnsTimeoutMs = DEFAULT_DNS_TIMEOUT_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  followRedirects = true,
  label = 'Outbound',
  validateUrl,
}: SafeFetchOptions = {}): typeof fetch {
  const useCustomFetch = Boolean(baseFetch && baseFetch !== globalThis.fetch);
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let currentUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let currentInit: RequestInit =
      input instanceof Request
        ? {
            method: input.method,
            headers: input.headers,
            body: input.body,
            signal: input.signal,
            ...(init || {}),
          }
        : { ...(init || {}) };
    const limit = followRedirects ? maxRedirects : 0;
    for (let hop = 0; hop <= limit; hop++) {
      const { url: safeUrl, addresses } = await resolveSafeTarget(currentUrl, {
        allowLocal,
        dnsLookup,
        dnsTimeoutMs,
        signal: currentInit.signal ?? undefined,
        label,
        validateUrl,
      });
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = currentInit.signal
        ? AbortSignal.any([currentInit.signal, timeoutSignal])
        : timeoutSignal;
      const res =
        useCustomFetch && baseFetch
          ? await baseFetch(safeUrl.href, { ...currentInit, redirect: 'manual', signal })
          : await pinnedNodeFetch(safeUrl, addresses, currentInit, signal, {
              maxResponseBytes,
              label,
            });
      if (followRedirects && res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location) return res;
        if (hop === maxRedirects) {
          throw httpError(`${label} endpoint exceeded maximum redirects`, 502);
        }
        const nextUrl = new URL(location, safeUrl.href);
        currentUrl = nextUrl.href;
        const nextHeaders = new Headers(currentInit.headers);
        nextHeaders.delete('host');
        if (nextUrl.origin !== safeUrl.origin) {
          nextHeaders.delete('authorization');
          nextHeaders.delete('proxy-authorization');
          nextHeaders.delete('cookie');
        }
        if (
          res.status === 303 ||
          ((res.status === 301 || res.status === 302) &&
            (currentInit.method || 'GET').toUpperCase() === 'POST')
        ) {
          nextHeaders.delete('content-length');
          nextHeaders.delete('content-type');
          currentInit = { ...currentInit, method: 'GET', body: undefined, headers: nextHeaders };
        } else {
          currentInit = { ...currentInit, headers: nextHeaders };
        }
        continue;
      }
      return useCustomFetch ? readBoundedResponse(res, maxResponseBytes, label) : res;
    }
    throw httpError(`${label} endpoint exceeded maximum redirects`, 502);
  };
}
