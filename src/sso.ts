/**
 * @module src/sso
 *
 * Single sign-on with OpenID Connect providers (Entra ID, Google Workspace, Okta, …; config.json sso.providers). A
 * provider identity (provider id + the provider's permanent subject) is linked to a local account (user_identities);
 * the app keeps deciding what each account may do (gate roles). A sign-in attempt is kept in memory for 10 minutes and
 * tied to the browser that started it (a cookie holds its binding); it uses state, nonce and PKCE, and openid-client
 * checks the ID token (issuer, audience, expiry, nonce).
 *
 * Session age: with maxAgeHours, the authentication at the provider (the ID token's auth_time) must be at most that
 * old; linking from User Settings always needs a fresh one (made after the attempt started). Providers are asked with
 * max_age; Entra with prompt=login for a fresh one (its max_age handling isn't dependable; its own limit is a
 * Conditional Access sign-in frequency). auth_time is checked here either way, and a missing one is refused.
 *
 * Which account an identity signs in to: the one it is linked to; else, only for providers with allowedDomains and a
 * trusted email from one of them (see trustedEmail), the invited account waiting on that email (the invitation is
 * accepted), else the account with that confirmed email (linked), else a new account when autoCreate is on. Anyone
 * else is told to ask a gate admin for an invitation. Linking from User Settings and accepting an invitation link
 * with a provider work for any provider.
 */
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import ipaddr from 'ipaddr.js';
import * as oidc from 'openid-client';
import type { SsoProvider } from './config.ts';
import { all, one, phoneDigits, run, transaction, type Store } from './db.ts';
import { parseInviteData, peekToken, useToken } from './email.ts';
import { acceptInviteWithSso, createSsoUser, getUser, recordSignIn, userKey } from './users.ts';
import { isResidentOnlyUser } from './gate-list.ts';
import { httpError } from './errors.ts';
import { TtlMap } from './shared.ts';
import type { GateRole, SsoAccessMode, SsoProviderInfo } from './types.ts';

export type { SsoAccessMode, SsoProviderInfo };

export type DnsLookupFn = (hostname: string, opts: { all: true }) => Promise<Array<{ address: string; family: number }>>;

export interface SsoFlowsOptions {
  /** Optional custom fetch override (primarily for tests with mock OIDC servers). */
  customFetch?: typeof fetch;
  /** Optional DNS lookup override (for deterministic SSRF/DNS-rebinding tests). */
  dnsLookup?: DnsLookupFn;
  /** Test-only escape hatch allowing private/localhost discovery for gate-scoped providers. Never enable in production. */
  allowPrivateDiscoveryForTest?: boolean;
}

const MAX_OIDC_REDIRECTS = 3;
const MAX_OIDC_RESPONSE_BYTES = 512 * 1024;
const OIDC_TIMEOUT_MS = 10_000;
const BLOCKED_OIDC_HOST_RE = /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i;
const TENANTLESS_ENTRA_PATH_RE = /^\/(common|organizations|consumers)(\/|$)/i;

function isBlockedOidcIp(raw: string): boolean {
  const ip = raw.trim().replace(/^\[|\]$/g, '');
  if (!ip || ip.includes('%')) return true;
  if (!ipaddr.isValid(ip)) return false;
  return ipaddr.process(ip).range() !== 'unicast';
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/**
 * Synchronously validates an OIDC issuer URL (HTTPS-only when `!allowLocal`, no query/fragment/userinfo, blocks
 * tenantless Microsoft Entra endpoints `/common`, `/organizations`, `/consumers`, and blocks literal private/loopback
 * addresses when `!allowLocal`).
 */
export function validateOidcIssuerUrl(raw: unknown, { allowLocal = false }: { allowLocal?: boolean } = {}): string {
  const text = String(raw ?? '').trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw httpError('Issuer must be a valid URL', 400);
  }
  if (url.username || url.password) {
    throw httpError('Issuer URL must not include credentials', 400);
  }
  if (url.search || url.hash) {
    throw httpError('Issuer URL must not include a query string or fragment', 400);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host.includes('%')) {
    throw httpError('Issuer URL has an invalid hostname', 400);
  }
  if (host === 'login.microsoftonline.com' && TENANTLESS_ENTRA_PATH_RE.test(url.pathname)) {
    throw httpError('Microsoft Entra issuer must specify a tenant ID (not /common, /organizations, or /consumers)', 400);
  }
  const localHttp = allowLocal && url.protocol === 'http:' && isLoopbackHost(host);
  if (url.protocol !== 'https:' && !localHttp) {
    throw httpError('Issuer URL must use https://', 400);
  }
  if (!allowLocal) {
    if (BLOCKED_OIDC_HOST_RE.test(host)) {
      throw httpError('Issuer URL cannot target localhost or internal hostnames', 400);
    }
    if (net.isIP(host) && (!ipaddr.isValid(host) || isBlockedOidcIp(host))) {
      throw httpError('Issuer URL cannot target a private, loopback, or link-local IP address', 400);
    }
  }
  return url.href.replace(/\/+$/, '');
}

interface ResolvedOidcTarget {
  url: URL;
  addresses: Array<{ address: string; family: 4 | 6 }>;
}

/**
 * Resolves and validates any outbound OIDC URL against SSRF and DNS rebinding, returning the validated URL together
 * with the exact resolved public IP(s) so the HTTP(S) transport can pin them in its socket `lookup` callback.
 */
async function resolveSafeOidcTarget(
  rawUrl: string | URL,
  { allowLocal = false, dnsLookup }: { allowLocal?: boolean; dnsLookup?: DnsLookupFn } = {},
): Promise<ResolvedOidcTarget> {
  let url: URL;
  try {
    url = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
  } catch {
    throw httpError('OIDC endpoint URL is invalid', 400);
  }
  if (url.username || url.password) {
    throw httpError('OIDC endpoint URL must not include credentials', 400);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host.includes('%')) {
    throw httpError('OIDC endpoint URL has an invalid hostname', 400);
  }
  if (host === 'login.microsoftonline.com' && TENANTLESS_ENTRA_PATH_RE.test(url.pathname)) {
    throw httpError('Microsoft Entra issuer must specify a tenant ID (not /common, /organizations, or /consumers)', 400);
  }
  const localHttp = allowLocal && url.protocol === 'http:' && isLoopbackHost(host);
  if (url.protocol !== 'https:' && !localHttp) {
    throw httpError('OIDC endpoints must use https://', 400);
  }
  const literalFamily = net.isIP(host);
  if (allowLocal) {
    if (literalFamily === 4 || literalFamily === 6) {
      return { url, addresses: [{ address: host, family: literalFamily }] };
    }
    if (dnsLookup) {
      let records: Array<{ address: string; family: number }>;
      try {
        records = await dnsLookup(host, { all: true });
      } catch {
        throw httpError(`Could not resolve OIDC host ${host}`, 502);
      }
      if (!records.length) throw httpError(`Could not resolve OIDC host ${host}`, 502);
      return {
        url,
        addresses: records.map((rec) => ({ address: rec.address, family: rec.family === 6 ? 6 : 4 })),
      };
    }
    return { url, addresses: [] };
  }
  if (BLOCKED_OIDC_HOST_RE.test(host)) {
    throw httpError('OIDC endpoint cannot target localhost or internal hostnames', 400);
  }
  if (literalFamily) {
    if (!ipaddr.isValid(host) || isBlockedOidcIp(host)) {
      throw httpError('OIDC endpoint cannot target a private, loopback, or link-local IP address', 400);
    }
    return { url, addresses: [{ address: host, family: literalFamily === 6 ? 6 : 4 }] };
  }
  const lookupFn: DnsLookupFn = dnsLookup ?? ((h, o) => dns.lookup(h, o));
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupFn(host, { all: true });
  } catch {
    throw httpError(`Could not resolve OIDC host ${host}`, 502);
  }
  if (!records.length || records.some((rec) => !ipaddr.isValid(rec.address) || isBlockedOidcIp(rec.address))) {
    throw httpError('OIDC endpoint resolves to a private, loopback, or link-local address', 400);
  }
  return {
    url,
    addresses: records.map((rec) => ({
      address: rec.address,
      family: (rec.family === 6 || net.isIP(rec.address) === 6) ? 6 : 4,
    })),
  };
}

/**
 * Asynchronously validates any outbound OIDC URL (discovery, JWKS, token, redirect hop) against SSRF and DNS rebinding.
 * Resolves all DNS records and rejects any private, loopback, link-local, unique-local, CGNAT, multicast, or
 * unspecified IPv4/IPv6 address before any network request is made.
 */
export async function assertSafeOidcUrl(
  rawUrl: string | URL,
  { allowLocal = false, dnsLookup }: { allowLocal?: boolean; dnsLookup?: DnsLookupFn } = {},
): Promise<URL> {
  return (await resolveSafeOidcTarget(rawUrl, { allowLocal, dnsLookup })).url;
}

async function normalizeFetchBody(body: RequestInit['body']): Promise<{ buffer?: Buffer; defaultContentType?: string }> {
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
    return { buffer: Buffer.from(await body.arrayBuffer()), defaultContentType: body.type || undefined };
  }
  if (body instanceof ReadableStream) {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_OIDC_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            throw httpError('OIDC request body exceeded maximum allowed size', 400);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return { buffer: Buffer.concat(chunks) };
  }
  return { buffer: Buffer.from(String(body), 'utf8') };
}

function decodeBoundedEncoding(rawBody: Buffer, encoding: string): Buffer {
  const enc = encoding.trim().toLowerCase();
  if (!enc || enc === 'identity') return rawBody;
  try {
    const opts = { maxOutputLength: MAX_OIDC_RESPONSE_BYTES };
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(rawBody, opts);
    if (enc === 'deflate') return zlib.inflateSync(rawBody, opts);
    if (enc === 'br') return zlib.brotliDecompressSync(rawBody, opts);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw httpError('OIDC response exceeded maximum allowed size (512 KB)', 502);
    }
    throw httpError('OIDC response decompression failed', 502);
  }
  return rawBody;
}

/**
 * Executes an HTTP/HTTPS request via Node's native `http`/`https` modules while pinning the validated IP address(es)
 * in a custom `lookup` callback to close DNS-rebinding TOCTOU windows. Preserves TLS SNI (`servername`) and the
 * original `Host` header for certificate verification and virtual hosting.
 */
async function pinnedNodeFetch(
  url: URL,
  addresses: Array<{ address: string; family: 4 | 6 }>,
  init: RequestInit,
  signal: AbortSignal,
): Promise<Response> {
  const { buffer: bodyBuffer, defaultContentType } = await normalizeFetchBody(init.body);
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
  const pinnedLookup: net.LookupFunction | undefined = addresses.length > 0
    ? (_hostname, options, callback) => {
        const opts = typeof options === 'number' ? { family: options } : (options || {});
        const family = opts.family;
        const matching = family === 4 || family === 6
          ? addresses.filter((addr) => addr.family === family)
          : addresses;
        if (!matching.length) {
          const err = Object.assign(new Error(`No validated IPv${family} address available`), { code: 'ENOTFOUND' });
          if (opts.all) {
            (callback as (e: NodeJS.ErrnoException | null, res: Array<{ address: string; family: number }>) => void)(err, []);
          } else {
            callback(err, '', 0);
          }
          return;
        }
        if (opts.all) {
          (callback as (e: NodeJS.ErrnoException | null, res: Array<{ address: string; family: number }>) => void)(
            null,
            matching.map((addr) => ({ address: addr.address, family: addr.family })),
          );
        } else {
          callback(null, matching[0].address, matching[0].family);
        }
      }
    : undefined;

  const reqOptions: https.RequestOptions = {
    protocol: url.protocol,
    hostname: unbracketedHost,
    port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
    path: `${url.pathname}${url.search}`,
    method,
    headers: headersObj,
    agent: false,
    signal,
    ...(pinnedLookup && { lookup: pinnedLookup }),
    ...(isHttps && net.isIP(unbracketedHost) === 0 && { servername: unbracketedHost }),
  };

  return new Promise<Response>((resolve, reject) => {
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
      if (Number.isFinite(declared) && declared > MAX_OIDC_RESPONSE_BYTES) {
        req.destroy();
        finish(() => reject(httpError('OIDC response exceeded maximum allowed size (512 KB)', 502)));
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > MAX_OIDC_RESPONSE_BYTES) {
          req.destroy();
          finish(() => reject(httpError('OIDC response exceeded maximum allowed size (512 KB)', 502)));
          return;
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        try {
          const rawBody = Buffer.concat(chunks);
          const contentEncoding = String(res.headers['content-encoding'] || '');
          const decoded = decodeBoundedEncoding(rawBody, contentEncoding);
          if (decoded.byteLength > MAX_OIDC_RESPONSE_BYTES) {
            finish(() => reject(httpError('OIDC response exceeded maximum allowed size (512 KB)', 502)));
            return;
          }
          resHeaders.delete('content-encoding');
          resHeaders.set('content-length', String(decoded.byteLength));
          const nullBodyStatus = status === 204 || status === 205 || status === 304 || method === 'HEAD';
          finish(() => resolve(new Response(
            nullBodyStatus ? null : new Uint8Array(decoded),
            { status, statusText, headers: resHeaders },
          )));
        } catch (err) {
          finish(() => reject(err));
        }
      });
      res.on('error', (err) => finish(() => reject(err)));
      res.on('close', () => {
        if (!settled && !res.complete) {
          finish(() => reject(new Error('OIDC response connection closed prematurely')));
        }
      });
    });

    req.on('error', (err) => finish(() => reject(err)));
    if (bodyBuffer !== undefined) req.write(bodyBuffer);
    req.end();
  });
}

async function readBoundedResponse(res: Response): Promise<Response> {
  const declared = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > MAX_OIDC_RESPONSE_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw httpError('OIDC response exceeded maximum allowed size (512 KB)', 502);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_OIDC_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            throw httpError('OIDC response exceeded maximum allowed size (512 KB)', 502);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
  const body = Buffer.concat(chunks);
  const headers = new Headers(res.headers);
  headers.delete('content-encoding');
  headers.set('content-length', String(body.byteLength));
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * Returns a Fetch implementation that enforces HTTPS, DNS/IP anti-SSRF checks with IP pinning in the socket `lookup`
 * callback (closing DNS-rebinding TOCTOU) on the initial request and every redirect hop (up to 3 hops), a 10-second
 * timeout, and a 512 KB response size cap. Uses `baseFetch` directly when a test injects a custom fetch override.
 */
export function createSafeOidcFetch({ allowLocal = false, baseFetch, dnsLookup }: {
  allowLocal?: boolean;
  baseFetch?: typeof fetch;
  dnsLookup?: DnsLookupFn;
} = {}): typeof fetch {
  const useCustomFetch = Boolean(baseFetch && baseFetch !== globalThis.fetch);
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let currentUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let currentInit: RequestInit = input instanceof Request
      ? {
          method: input.method,
          headers: input.headers,
          body: input.body,
          signal: input.signal,
          ...(init || {}),
        }
      : { ...(init || {}) };
    for (let hop = 0; hop <= MAX_OIDC_REDIRECTS; hop++) {
      const { url: safeUrl, addresses } = await resolveSafeOidcTarget(currentUrl, { allowLocal, dnsLookup });
      const timeoutSignal = AbortSignal.timeout(OIDC_TIMEOUT_MS);
      const signal = currentInit.signal ? AbortSignal.any([currentInit.signal, timeoutSignal]) : timeoutSignal;
      const res = useCustomFetch
        ? await baseFetch!(safeUrl.href, { ...currentInit, redirect: 'manual', signal })
        : await pinnedNodeFetch(safeUrl, addresses, currentInit, signal);
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location) return res;
        if (hop === MAX_OIDC_REDIRECTS) {
          throw httpError('OIDC endpoint exceeded maximum redirects', 502);
        }
        currentUrl = new URL(location, safeUrl.href).href;
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && (currentInit.method || 'GET').toUpperCase() === 'POST')) {
          const nextHeaders = new Headers(currentInit.headers);
          nextHeaders.delete('content-length');
          nextHeaders.delete('content-type');
          currentInit = { ...currentInit, method: 'GET', body: undefined, headers: nextHeaders };
        }
        continue;
      }
      return useCustomFetch ? readBoundedResponse(res) : res;
    }
    throw httpError('OIDC endpoint exceeded maximum redirects', 502);
  }) as typeof fetch;
}

type SsoMode = 'signin' | 'link' | 'invite';
/** Auth strength claims recorded from the verified ID token (`amr`, `acr`/`acrs`, `auth_time`). */
interface SsoAuthClaims { amr: string[]; acr: string; authTime: number | null }
/**
 * email: '' when the provider gave none; emailVerified: null when it didn't say; hd: Google Workspace domain ('' none).
 */
interface SsoClaims {
  subject: string; email: string; emailVerified: boolean | null; name: string; hd: string;
  auth: SsoAuthClaims;
  groups: string[];
}
interface SsoResult {
  mode: SsoMode; username?: string; inviteToken?: string; identity: SsoClaims; strong: boolean;
  native?: boolean; nativeVerifierHash?: Buffer;
}
interface SsoIdentity { provider: string; providerName: string; subject: string; email: string; linkedAt: string; lastUsedAt: string | null }
type SsoOutcome = 'signed-in' | 'linked' | 'created' | 'invite-accepted';

const FLOW_MS = 10 * 60000;
const NATIVE_CODE_MS = 2 * 60000;
const NATIVE_CALLBACK_MS = 60_000;
const GOOGLE_NONCE_MS = 5 * 60000;
const JWKS_MS = 3600_000;
const SKEW_MS = 2 * 60000;
const MAX_FLOWS = 500;

const CONFIG_MS = 24 * 3600000; // a provider's discovered configuration is fetched again after this

interface Flow {
  provider: string; nonce: string; verifier: string; binding: string; redirectUri: string; mode: SsoMode;
  username?: string; inviteToken?: string; native?: boolean; nativeVerifierHash?: Buffer; at: number;
}
interface NativeExchange { username: string; strong: boolean; verifierHash: Buffer }

interface ProviderDiscovery {
  issuer: string;
  authorization: string;
  token: string;
  authTime: boolean | null;
}

interface StartSsoOptions {
  mode: SsoMode;
  redirectUri: string;
  username?: string;
  inviteToken?: string;
  native?: boolean;
  now?: number;
}

interface StartSsoReply {
  url: string;
  binding: string;
  nativeVerifier?: string;
}

interface IssueNativeSsoOptions {
  username: string;
  strong: boolean;
  verifierHash: Buffer;
  now?: number;
}

/**
 * Encapsulates in-flight OIDC sign-in states, native exchange codes, and cached provider discovery metadata.
 */
export class SsoFlows {
  private readonly flows = new TtlMap<Flow>(FLOW_MS, MAX_FLOWS);
  private readonly nativeCodes = new TtlMap<NativeExchange>(NATIVE_CODE_MS, MAX_FLOWS);
  private readonly nativeCallbacks = new TtlMap<string>(NATIVE_CALLBACK_MS, MAX_FLOWS);
  private readonly googleNonces = new TtlMap<string>(GOOGLE_NONCE_MS, MAX_FLOWS);
  private readonly jwksCache = new TtlMap<crypto.JsonWebKey[]>(JWKS_MS);
  private readonly configs = new TtlMap<Promise<oidc.Configuration>>(CONFIG_MS);
  private readonly opts: SsoFlowsOptions;

  constructor(opts: SsoFlowsOptions = {}) {
    this.opts = opts;
  }

  /** Test-hook options forwarded to `testGateSsoDiscovery` so integration tests can mock OIDC endpoints cleanly. */
  discoveryTestOptions(): { allowLocal?: boolean; customFetch?: typeof fetch; dnsLookup?: DnsLookupFn } {
    return {
      ...(this.opts.allowPrivateDiscoveryForTest && { allowLocal: true }),
      ...(this.opts.customFetch && { customFetch: this.opts.customFetch }),
      ...(this.opts.dnsLookup && { dnsLookup: this.opts.dnsLookup }),
    };
  }

  /**
   * Evicts cached OIDC discovery configs, in-flight OAuth states, and pending Google nonces for `providerId`.
   * Must be called whenever a per-gate SSO provider is created, updated, deleted, or disabled.
   */
  invalidate(providerId: string): void {
    const prefix = `${providerId}|`;
    this.configs.deleteWhere((_val, key) => key.startsWith(prefix));
    this.flows.deleteWhere((flow) => flow.provider === providerId);
    this.googleNonces.deleteWhere((pid) => pid === providerId);
  }

  private safeFetch(allowLocal: boolean): typeof fetch {
    return createSafeOidcFetch({
      allowLocal,
      ...(this.opts.customFetch && { baseFetch: this.opts.customFetch }),
      dnsLookup: this.opts.dnsLookup,
    });
  }

  isNativeState(state: string | null | undefined): boolean {
    return Boolean(state && this.flows.get(state)?.native);
  }

  rememberNativeCallback(state: string, url: string, now = Date.now()): void {
    if (state) this.nativeCallbacks.set(state, url, now);
  }

  getNativeCallback(state: string | null | undefined, now = Date.now()): string | undefined {
    return state ? this.nativeCallbacks.get(state, now) : undefined;
  }

  issueGoogleNonce(providerId: string, now = Date.now()): string {
    const nonce = crypto.randomBytes(32).toString('base64url');
    this.googleNonces.set(nonce, providerId, now);
    return nonce;
  }

  consumeGoogleNonce(nonce: unknown, providerId: string, now = Date.now()): boolean {
    const key = typeof nonce === 'string' ? nonce.trim() : '';
    return Boolean(key && this.googleNonces.take(key, now) === providerId);
  }

  async getJwks(uri: string, { forceRefresh = false, now = Date.now() }: { forceRefresh?: boolean; now?: number } = {}): Promise<crypto.JsonWebKey[]> {
    if (!forceRefresh) {
      const cached = this.jwksCache.get(uri, now);
      if (cached) return cached;
    }
    const allowLocal = Boolean(this.opts.allowPrivateDiscoveryForTest) || /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(uri);
    const res = await this.safeFetch(allowLocal)(uri);
    if (!res.ok) throw httpError(`Failed to fetch signing keys (HTTP ${res.status})`, 502);
    const data = await res.json() as { keys?: unknown };
    if (!Array.isArray(data?.keys)) throw httpError('Signing key response was invalid', 502);
    const keys = data.keys as crypto.JsonWebKey[];
    this.jwksCache.set(uri, keys, now);
    return keys;
  }

  getConfig(provider: SsoProvider, now = Date.now()): Promise<oidc.Configuration> {
    const isGateScoped = Boolean(provider.scopePhone);
    const allowLocal = isGateScoped
      ? Boolean(this.opts.allowPrivateDiscoveryForTest)
      : (Boolean(this.opts.allowPrivateDiscoveryForTest) || /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(provider.issuer));
    validateOidcIssuerUrl(provider.issuer, { allowLocal });
    const key = `${provider.id}|${provider.issuer}|${provider.clientId}|${provider.clientSecret}`;
    const cached = this.configs.get(key, now);
    if (cached) return cached;
    const isLocalHttp = allowLocal && /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(provider.issuer);
    const safeFetch = this.safeFetch(allowLocal);
    const config = oidc.discovery(
      new URL(provider.issuer),
      provider.clientId,
      undefined,
      provider.clientSecret ? oidc.ClientSecretPost(provider.clientSecret) : oidc.None(),
      {
        timeout: Math.floor(OIDC_TIMEOUT_MS / 1000),
        [oidc.customFetch]: safeFetch as oidc.CustomFetch,
        ...(isLocalHttp && { execute: [oidc.allowInsecureRequests] }),
      },
    );
    config.catch(() => { if (this.configs.get(key, -Infinity) === config) this.configs.delete(key); });
    this.configs.set(key, config, now);
    return config;
  }

  putFlow(state: string, flow: Flow, now = Date.now()): void {
    this.flows.sweep(now);
    if (this.flows.size >= MAX_FLOWS) throw httpError('Too many sign-ins are in progress. Try again in a few minutes.', 429);
    this.flows.set(state, flow, now);
  }

  takeFlow(state: string, now = Date.now()): Flow | undefined {
    return this.flows.take(state, now);
  }

  issueNativeCode({ username, strong, verifierHash, now = Date.now() }: IssueNativeSsoOptions): string {
    const code = crypto.randomBytes(32).toString('base64url');
    this.nativeCodes.set(code, { username, strong, verifierHash }, now);
    return code;
  }

  consumeNativeCode(code: unknown, verifier: unknown, now = Date.now()): { username: string; strong: boolean } {
    const key = String(code || '').trim();
    const rawVerifier = String(verifier || '').trim();
    const entry = this.nativeCodes.take(key, now);
    if (!entry || !rawVerifier) {
      throw httpError('This sign-in code has expired or was already used. Try signing in again.', 401);
    }
    const givenHash = crypto.createHash('sha256').update(rawVerifier).digest();
    if (givenHash.length !== entry.verifierHash.length || !crypto.timingSafeEqual(givenHash, entry.verifierHash)) {
      throw httpError('Sign-in verification failed. Try signing in again.', 401);
    }
    return { username: entry.username, strong: entry.strong };
  }
}

export const isGoogleProvider = (provider: SsoProvider): boolean => new URL(provider.issuer).hostname === 'accounts.google.com';
const isGoogle = isGoogleProvider;
const isEntra = (provider: SsoProvider): boolean => new URL(provider.issuer).hostname === 'login.microsoftonline.com';

/** Whether native Google Credential Manager / ID token sign-in is allowed for `provider`. */
export function isNativeGoogleAllowed(provider: SsoProvider): boolean {
  if (!isGoogleProvider(provider)) return false;
  return provider.scopePhone ? provider.nativeGoogle === true : provider.nativeGoogle !== false;
}

/** Public login-button metadata emitted by `/api/session`, `/api/auth/lookup`, and `/api/sso/discover`. */
export function toPublicSsoInfo(provider: SsoProvider): SsoProviderInfo {
  const nativeGoogleOn = isNativeGoogleAllowed(provider);
  return {
    id: provider.id,
    name: provider.name,
    ...(nativeGoogleOn && {
      googleClientId: provider.clientId,
      ...(provider.allowedDomains.length === 1 && { hostedDomain: provider.allowedDomains[0] }),
    }),
  };
}

function freshSignIn(provider: SsoProvider, mode: SsoMode): Record<string, string> {
  if (mode === 'link') return isEntra(provider) ? { prompt: 'login' } : { max_age: '0' };
  if (provider.maxAgeHours && !isEntra(provider)) return { max_age: String(provider.maxAgeHours * 3600) };
  return {};
}

export async function discoverProvider(sso: SsoFlows, provider: SsoProvider): Promise<ProviderDiscovery> {
  const metadata = (await sso.getConfig(provider)).serverMetadata();
  const claims = Array.isArray(metadata.claims_supported) ? metadata.claims_supported : null;
  return {
    issuer: metadata.issuer,
    authorization: String(metadata.authorization_endpoint || ''),
    token: String(metadata.token_endpoint || ''),
    authTime: claims ? claims.includes('auth_time') : null,
  };
}

export async function startSso(
  sso: SsoFlows,
  provider: SsoProvider,
  { mode, redirectUri, username, inviteToken, native = false, now = Date.now() }: StartSsoOptions,
): Promise<StartSsoReply> {
  const config = await sso.getConfig(provider, now);
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const binding = crypto.randomBytes(32).toString('base64url');
  const nativeVerifier = native ? crypto.randomBytes(32).toString('base64url') : undefined;
  const nativeVerifierHash = nativeVerifier ? crypto.createHash('sha256').update(nativeVerifier).digest() : undefined;
  const params: Record<string, string> = {
    redirect_uri: redirectUri, scope: 'openid email profile', state, nonce, prompt: 'select_account',
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
  };
  if (isGoogle(provider) && provider.allowedDomains.length === 1) params.hd = provider.allowedDomains[0];
  Object.assign(params, freshSignIn(provider, mode));
  sso.putFlow(state, { provider: provider.id, nonce, verifier, binding, redirectUri, mode, username, inviteToken, native, nativeVerifierHash, at: now }, now);
  return { url: oidc.buildAuthorizationUrl(config, params).href, binding, ...(nativeVerifier && { nativeVerifier }) };
}

export function issueNativeSsoCode(sso: SsoFlows, opts: IssueNativeSsoOptions): string {
  return sso.issueNativeCode(opts);
}

export function consumeNativeSsoCode(sso: SsoFlows, code: unknown, verifier: unknown, now = Date.now()): { username: string; strong: boolean } {
  return sso.consumeNativeCode(code, verifier, now);
}

const sameText = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const STRONG_AMR = new Set(['mfa', 'hwk', 'fido', 'otp', 'swk', 'rsa', 'pop', 'sms', 'tel', 'bio', 'fpt', 'eye', 'face']);

/**
 * Extracts verified identity, MFA/auth-strength claims (`amr`, `acr`/`acrs`, `auth_time`), and optional group/role claims.
 *
 * @param claims - Verified ID token claims.
 * @param [groupClaim] - Claim name containing group/role values (default `'groups'`).
 * @returns Normalized `SsoClaims`.
 */
export function claimsOf(claims: Record<string, unknown>, groupClaim = 'groups'): SsoClaims {
  const address = (value: unknown) => (typeof value === 'string' && value.includes('@') ? value : '');
  const email = address(claims.email) || address(claims.preferred_username);
  const verified = claims.email_verified;
  const amr = Array.isArray(claims.amr) ? claims.amr.filter((item): item is string => typeof item === 'string').map((item) => item.toLowerCase()) : [];
  const acr = typeof claims.acr === 'string' ? claims.acr
    : Array.isArray(claims.acrs) ? claims.acrs.filter((item): item is string => typeof item === 'string').join(' ') : '';
  const authTime = typeof claims.auth_time === 'number' ? claims.auth_time : null;
  const rawGroups = claims[groupClaim];
  const groups = Array.isArray(rawGroups) ? rawGroups.filter((item): item is string => typeof item === 'string')
    : typeof rawGroups === 'string' ? [rawGroups] : [];
  return {
    subject: String(claims.sub ?? ''), email: userKey(email),
    emailVerified: !address(claims.email) || verified === undefined ? null : verified === true || verified === 'true',
    name: typeof claims.name === 'string' ? claims.name : '', hd: typeof claims.hd === 'string' ? claims.hd.toLowerCase() : '',
    auth: { amr, acr, authTime },
    groups,
  };
}

/**
 * True when an SSO sign-in proves recent MFA/phishing-resistant authentication (`auth_time` within `windowMs`, plus
 * strong `amr` or a configured `strongAcrs` match), so the session may count toward step-up.
 *
 * @param provider - Configured SSO provider.
 * @param auth - Verified `amr`, `acr`, and `authTime` claims.
 * @param [now] - Current time in milliseconds.
 * @param [windowMs] - Step-up validity window in milliseconds (default 3 hours).
 * @returns True when the SSO sign-in counts as strong authentication.
 */
export function isStrongSso(provider: SsoProvider, auth: SsoAuthClaims, now = Date.now(), windowMs = 180 * 60000): boolean {
  if (auth.authTime === null) return false;
  if (auth.authTime * 1000 < now - windowMs - SKEW_MS) return false;
  if (auth.amr.some((method) => STRONG_AMR.has(method))) return true;
  if (auth.amr.length >= 2) return true;
  if (provider.strongAcrs?.length && auth.acr) {
    const tokens = auth.acr.split(/\s+/);
    if (provider.strongAcrs.some((wanted) => tokens.includes(wanted))) return true;
  }
  return false;
}

/**
 * Checks the session age (see the top): link needs an authentication made after the attempt started; otherwise
 * maxAgeHours, when set, bounds it. A small clock skew is allowed.
 *
 * @param provider - Configured OpenID Connect SSO provider.
 * @param authTime - `unknown` value.
 * @param flow - `Flow` value.
 * @param now - Reference timestamp in milliseconds (defaults to `Date.now()`).
 * @throws HTTP 400 error on invalid input or conflict.
 */
function checkAuthTime(provider: SsoProvider, authTime: unknown, flow: Pick<Flow, 'mode' | 'at'>, now: number): void {
  if (flow.mode !== 'link' && !provider.maxAgeHours) return;
  if (typeof authTime !== 'number') {
    throw httpError(`${provider.name} didn't say when you signed in (auth_time), which this server requires.${isEntra(provider)
      ? ' An administrator must add the auth_time optional claim to the ID token in the Entra app registration.' : ''}`);
  }
  const ms = authTime * 1000;
  if (flow.mode === 'link' && ms < flow.at - SKEW_MS) throw httpError(`Sign in to ${provider.name} again to link it: linking needs a fresh sign-in. Try again.`);
  if (flow.mode !== 'link' && ms < now - provider.maxAgeHours * 3600000 - SKEW_MS) {
    throw httpError(`Your ${provider.name} sign-in is more than ${provider.maxAgeHours} hours old. Sign out of ${provider.name}, then sign in again.`);
  }
}

/**
 * Finishes a sign-in from the provider's answer (query: the callback's query string; binding: from the browser's
 * cookie). The attempt must exist, be unexpired, belong to this provider and browser, and is used up either way; the
 * code is exchanged with the PKCE verifier and the ID token checked against the nonce.
 *
 * @param sso - Per-server SSO flow and discovery cache.
 * @param provider - Configured OpenID Connect SSO provider.
 * @param query - The callback's query string.
 * @param binding - From the browser's cookie.
 * @param [now] - Reference timestamp in milliseconds (defaults to `Date.now()`).
 * @returns Promise resolving to `SsoResult`.
 * @throws HTTP 200/400 error on invalid input or conflict.
 */
export async function finishSso(
  sso: SsoFlows,
  provider: SsoProvider,
  query: URLSearchParams,
  binding: string,
  now = Date.now(),
  stepUpMs = 180 * 60000,
): Promise<SsoResult> {
  const state = query.get('state') || '';
  const flow = sso.takeFlow(state, now);
  const error = query.get('error');
  if (error) throw httpError(`${provider.name} didn't sign you in: ${(query.get('error_description') || error).slice(0, 200)}`);
  if (!flow || flow.provider !== provider.id) throw httpError('This sign-in has expired or was already used. Try again.');
  if (!flow.native && (!binding || !sameText(binding, flow.binding))) throw httpError('This sign-in was started in another browser or tab. Try again.');
  const url = new URL(flow.redirectUri);
  url.search = query.toString();
  const tokens = await oidc.authorizationCodeGrant(await sso.getConfig(provider, now), url,
    { pkceCodeVerifier: flow.verifier, expectedState: state, expectedNonce: flow.nonce, idTokenExpected: true });
  const claims = tokens.claims();
  if (!claims || !claims.sub) throw httpError(`${provider.name} didn't say who you are`);
  checkAuthTime(provider, claims.auth_time, flow, now);
  const identity = claimsOf(claims as Record<string, unknown>, provider.roleMap?.claim || 'groups');
  const strong = isStrongSso(provider, identity.auth, now, stepUpMs);
  return {
    mode: flow.mode, username: flow.username, inviteToken: flow.inviteToken, identity, strong,
    ...(flow.native && { native: true, nativeVerifierHash: flow.nativeVerifierHash }),
  };
}

const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

function decodeJwtObject(segment: string): Record<string, unknown> {
  if (!segment || !B64URL_RE.test(segment)) throw httpError('Invalid Google ID token', 401);
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    throw httpError('Invalid Google ID token', 401);
  }
}

function findMatchingJwk(keys: crypto.JsonWebKey[], kid: string, alg: 'RS256' | 'ES256'): crypto.JsonWebKey | undefined {
  const expectedKty = alg === 'RS256' ? 'RSA' : 'EC';
  return keys.find((key) => {
    const k = key as crypto.JsonWebKey & { kid?: string; use?: string };
    if (k.kty !== expectedKty) return false;
    if (k.use && k.use !== 'sig') return false;
    if (kid && k.kid !== kid) return false;
    return true;
  });
}

type JwtAlg = 'RS256' | 'ES256';

interface ParsedGoogleJwt {
  alg: JwtAlg;
  kid: string;
  payload: Record<string, unknown>;
  signingInput: Buffer;
  signature: Buffer;
}

function parseGoogleJwt(idToken: string): ParsedGoogleJwt {
  const parts = typeof idToken === 'string' ? idToken.split('.') : [];
  if (parts.length !== 3 || parts.some((p) => !p)) throw httpError('Invalid Google ID token', 401);
  const [headerB64, payloadB64, sigB64] = parts;
  if (!B64URL_RE.test(sigB64)) throw httpError('Invalid Google ID token', 401);
  const header = decodeJwtObject(headerB64);
  if (header.alg !== 'RS256' && header.alg !== 'ES256') throw httpError('Unsupported Google ID token algorithm', 401);
  return {
    alg: header.alg,
    kid: typeof header.kid === 'string' ? header.kid : '',
    payload: decodeJwtObject(payloadB64),
    signingInput: Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
    signature: Buffer.from(sigB64, 'base64url'),
  };
}

async function resolveGoogleJwk(
  sso: SsoFlows,
  provider: SsoProvider,
  kid: string,
  alg: JwtAlg,
  now: number,
  jwksOverride?: { keys: crypto.JsonWebKey[] },
): Promise<crypto.JsonWebKey> {
  if (jwksOverride) {
    const found = findMatchingJwk(jwksOverride.keys, kid, alg);
    if (!found) throw httpError('Google ID token signing key not found', 401);
    return found;
  }
  const jwksUri = (await sso.getConfig(provider, now)).serverMetadata().jwks_uri;
  if (!jwksUri) throw httpError(`${provider.name} is missing a JWKS URI`, 502);
  const keys = await sso.getJwks(jwksUri, { now });
  const jwk = findMatchingJwk(keys, kid, alg)
    || findMatchingJwk(await sso.getJwks(jwksUri, { forceRefresh: true, now }), kid, alg);
  if (!jwk) throw httpError('Google ID token signing key not found', 401);
  return jwk;
}

function verifyGoogleJwtSignature(jwk: crypto.JsonWebKey, alg: JwtAlg, signingInput: Buffer, signature: Buffer): void {
  let validSig = false;
  try {
    const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    validSig = alg === 'ES256'
      ? crypto.verify('sha256', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)
      : crypto.verify('sha256', signingInput, publicKey, signature);
  } catch {
    validSig = false;
  }
  if (!validSig) throw httpError('Google ID token signature is invalid', 401);
}

function validateGooglePayload(provider: SsoProvider, payload: Record<string, unknown>, nonce: string, now: number): void {
  const nowSec = now / 1000;
  if (typeof payload.iss !== 'string' || !GOOGLE_ISSUERS.has(payload.iss)) {
    throw httpError('Google ID token issuer is invalid', 401);
  }
  const audOk = typeof payload.aud === 'string'
    ? payload.aud === provider.clientId
    : Array.isArray(payload.aud) && payload.aud.includes(provider.clientId);
  if (!audOk) throw httpError('Google ID token audience does not match this server', 401);
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || nowSec >= payload.exp + 60) {
    throw httpError('Google ID token has expired', 401);
  }
  if (payload.iat !== undefined && (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat > nowSec + 300)) {
    throw httpError('Google ID token issued-at time is invalid', 401);
  }
  if (typeof payload.nonce !== 'string' || !sameText(payload.nonce, nonce)) {
    throw httpError('Google ID token nonce mismatch', 401);
  }
  if (typeof payload.sub !== 'string' || !payload.sub) {
    throw httpError(`${provider.name} didn't say who you are`, 401);
  }
  if (provider.maxAgeHours > 0) {
    checkAuthTime(provider, payload.auth_time, { mode: 'signin', at: now }, now);
  }
}

/**
 * Verifies a Google ID token obtained natively (e.g. via Android Credential Manager) against Google's JWKS and a
 * single-use server-issued nonce.
 */
export async function verifyGoogleIdToken(
  sso: SsoFlows,
  provider: SsoProvider,
  idToken: string,
  nonce: string,
  now = Date.now(),
  stepUpMs = 180 * 60000,
  jwksOverride?: { keys: crypto.JsonWebKey[] },
): Promise<SsoResult> {
  if (!isNativeGoogleAllowed(provider)) throw httpError(`${provider.name} does not support native Google ID token sign-in`, 400);
  if (!sso.consumeGoogleNonce(nonce, provider.id, now)) {
    throw httpError('This sign-in has expired or was already used. Try again.', 401);
  }
  const parsed = parseGoogleJwt(idToken);
  const jwk = await resolveGoogleJwk(sso, provider, parsed.kid, parsed.alg, now, jwksOverride);
  verifyGoogleJwtSignature(jwk, parsed.alg, parsed.signingInput, parsed.signature);
  validateGooglePayload(provider, parsed.payload, nonce, now);
  const identity = claimsOf(parsed.payload, provider.roleMap?.claim || 'groups');
  if (identity.email && identity.emailVerified !== true) {
    throw httpError(`${provider.name} says ${identity.email} isn't verified, so it can't sign in here.`, 403);
  }
  checkTrusted(provider, identity);
  const strong = isStrongSso(provider, identity.auth, now, stepUpMs);
  return { mode: 'signin', identity, strong, native: true };
}

/**
 * The identity's email when it can be matched to accounts for this provider: not marked unverified (and strictly
 * `emailVerified === true` when `requireVerified` is enabled, e.g. for gate-scoped third-party IdPs) and, when the
 * provider has allowedDomains, from one of them (Google: also its Workspace domain, so a personal Google account made
 * with a work address doesn't count). '' when it can't.
 *
 * @param provider - Configured OpenID Connect SSO provider.
 * @param id - Verified identity claims.
 * @param [requireVerified] - Require explicit `emailVerified === true` (default: `Boolean(provider.scopePhone)`).
 * @returns `string` result.
 */
function trustedEmail(provider: SsoProvider, id: SsoClaims, requireVerified = Boolean(provider.scopePhone)): string {
  if (!id.email) return '';
  if (requireVerified ? id.emailVerified !== true : id.emailVerified === false) return '';
  if (!provider.allowedDomains.length) return id.email;
  if (!provider.allowedDomains.includes(id.email.split('@')[1])) return '';
  if (isGoogle(provider) && !provider.allowedDomains.includes(id.hd)) return '';
  return id.email;
}

/**
 * Why an identity's email can't be matched to accounts (trustedEmail gave ''), for the person signing in.
 *
 * @param provider - Configured OpenID Connect SSO provider.
 * @param id - Verified identity claims.
 * @param [requireVerified] - Whether explicit `emailVerified === true` was required.
 * @returns `string` result.
 */
function untrustedReason(provider: SsoProvider, id: SsoClaims, requireVerified = Boolean(provider.scopePhone)): string {
  const ask = `Ask a gate admin to invite you, then accept the invitation with ${provider.name}; or sign in another way and link it in User Settings.`;
  if (!id.email) return `${provider.name} didn't give an email address, and this ${provider.name} account isn't linked to an account here. ${ask}`;
  if (id.emailVerified === false) return `${provider.name} says ${id.email} isn't verified, so it can't be matched to an account here. ${ask}`;
  if (requireVerified && id.emailVerified !== true) {
    return `${provider.name} didn't verify ${id.email} (email_verified is required), so it can't be matched to an account here. ${ask}`;
  }
  if (provider.allowedDomains.length && !provider.allowedDomains.includes(id.email.split('@')[1])) {
    return `${id.email} can't sign in here: only accounts from ${provider.allowedDomains.join(', ')} can.`;
  }
  return `${id.email} isn't a ${provider.allowedDomains.join(' or ')} Google Workspace account. Sign in with your Workspace account.`;
}

/**
 * The account an identity is linked to, or null.
 *
 * @param store - Database store handle.
 * @param provider - Configured OpenID Connect SSO provider.
 * @param subject - Provider subject identifier (`sub` claim).
 * @returns Promise resolving to `string | null`.
 */
async function linkedUser(store: Store, provider: string, subject: string): Promise<string | null> {
  const row = await one<{ username: string }>(store, 'SELECT username FROM user_identities WHERE provider = $1 AND subject = $2', [provider, subject]);
  return row ? row.username : null;
}

/**
 * Links an identity to an account (409 when it belongs to another one).
 *
 * @param store - Database store handle.
 * @param provider - Configured OpenID Connect SSO provider.
 * @param username - Local account username.
 * @param id - Unique record identifier.
 * @throws HTTP 409 error on invalid input or conflict.
 */
async function link(store: Store, provider: SsoProvider, username: string, id: SsoClaims): Promise<void> {
  const owner = await linkedUser(store, provider.id, id.subject);
  if (owner && owner !== username) throw httpError(`This ${provider.name} account is already linked to another user`, 409);
  if (owner) return;
  await run(store, `INSERT INTO user_identities (provider, subject, username, email, linked_at) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (provider, subject) DO NOTHING`, [provider.id, id.subject, userKey(username), id.email, new Date().toISOString()]);
  if (await linkedUser(store, provider.id, id.subject) !== userKey(username)) throw httpError(`This ${provider.name} account is already linked to another user`, 409);
}

const checkTrusted = (provider: SsoProvider, id: SsoClaims): void => {
  if (provider.allowedDomains.length && !trustedEmail(provider, id)) throw httpError(untrustedReason(provider, id), 403);
};

async function assertStaffSsoAllowed(store: Store, username: string, message: string): Promise<void> {
  if (await isResidentOnlyUser(store, username)) throw httpError(message, 403);
}

async function completeLink(store: Store, provider: SsoProvider, result: SsoResult): Promise<{ username: string; outcome: SsoOutcome }> {
  const name = userKey(result.username);
  if (!name || !await getUser(store, name)) throw httpError('Sign in again, then link the account from User Settings', 401);
  await assertStaffSsoAllowed(store, name, 'Single sign-on is not available for Resident Portal accounts. Use your password or a passkey instead.');
  if (provider.scopePhone) {
    const scopePhone = phoneDigits(provider.scopePhone);
    const access = await one<{ role: GateRole }>(store,
      "SELECT role FROM gate_access WHERE phone = $1 AND username = $2 AND role <> 'resident'",
      [scopePhone, name]);
    if (!access) {
      throw httpError('You must be a staff member or admin of this gate to link its SSO provider.', 403);
    }
  }
  checkTrusted(provider, result.identity);
  await link(store, provider, name, result.identity);
  return { username: name, outcome: 'linked' };
}

async function completeInvite(store: Store, provider: SsoProvider, result: SsoResult, touch: (username: string) => Promise<unknown>):
  Promise<{ username: string; outcome: SsoOutcome; invitePhone?: string }> {
  const id = result.identity;
  const invalid = 'This invitation link is invalid, used or expired. Ask the gate admin to send a new one.';
  const token = await peekToken(store, 'invite', result.inviteToken);
  if (!token) throw httpError(invalid);
  const parsed = parseInviteData(token.data);
  if (parsed.kind === 'resident') {
    throw httpError('Single sign-on is not available for Resident Portal invitations. Set a password using the invitation link instead.', 403);
  }
  if (provider.scopePhone) {
    const scopePhone = phoneDigits(provider.scopePhone);
    if (!parsed.phone || phoneDigits(parsed.phone) !== scopePhone) {
      throw httpError('This invitation is for a different gate and cannot be accepted with this sign-in provider.', 403);
    }
  }
  const user = await getUser(store, token.username);
  if (!user || !user.invited) throw httpError('This invitation was already used. Sign in instead.', 409);
  await assertStaffSsoAllowed(store, user.username, 'Single sign-on is not available for Resident Portal invitations. Set a password using the invitation link instead.');
  if (provider.scopePhone) {
    const scopePhone = phoneDigits(provider.scopePhone);
    const staffRow = await one<{ role: GateRole }>(store,
      "SELECT role FROM gate_access WHERE phone = $1 AND username = $2 AND role <> 'resident'",
      [scopePhone, user.username]);
    if (!staffRow) {
      throw httpError('This invitation does not grant staff access to this gate.', 403);
    }
  }
  checkTrusted(provider, id);
  if (await linkedUser(store, provider.id, id.subject)) throw httpError(`This ${provider.name} account is already linked to another user`, 409);
  await transaction(store, async (tx) => {
    if (!await useToken(tx, 'invite', result.inviteToken)) throw httpError(invalid);
    await acceptInviteWithSso(tx, user.username, parsed.email);
    await link(tx, provider, user.username, id);
  });
  await touch(user.username);
  return { username: user.username, outcome: 'invite-accepted', ...(parsed.phone && { invitePhone: parsed.phone }) };
}

/**
 * What a finished sign-in means for the accounts (see the module comment). Sign-ins and accepted invitations are
 * recorded as sign-ins. Returns the account and what happened; throws (403/409) with a message for the user.
 *
 * @param store - Database store handle.
 * @param provider - Configured OpenID Connect SSO provider.
 * @param result - Verified operation result.
 * @returns Promise resolving to `{ username: string; outcome: SsoOutcome }`.
 * @throws HTTP 400/403 error on invalid input or conflict.
 */
const ROLE_RANK: Record<GateRole, number> = { resident: 0, readonly: 1, editor: 2, admin: 3 };
const isStaffRole = (value: unknown): value is 'admin' | 'editor' | 'readonly' => value === 'admin' || value === 'editor' || value === 'readonly';

/**
 * Applies `provider.roleMap` to grant or upgrade `gate_access` roles based on the user's verified SSO groups/roles.
 * Never removes existing access or the last admin of a gate.
 *
 * For gate-scoped providers (`provider.scopePhone` set), strictly operates ONLY on `provider.scopePhone`, never
 * expands `'*'`, never reads phone keys from `roleMap`, and only accepts `'admin' | 'editor' | 'readonly'`.
 *
 * @param store - Database store handle.
 * @param provider - Configured SSO provider.
 * @param username - Local account username.
 * @param groups - Group/role values from the verified ID token.
 */
export async function syncSsoGateRoles(store: Store, provider: SsoProvider, username: string, groups: string[]): Promise<void> {
  if (!provider.roleMap || !groups.length) return;
  const desired = new Map<string, 'admin' | 'editor' | 'readonly'>();
  if (provider.scopePhone) {
    const scopePhone = phoneDigits(provider.scopePhone);
    const verifiedGate = await one<{ phone: string }>(store, 'SELECT phone FROM managed_gates WHERE phone = $1 AND verified = true', [scopePhone]);
    if (!verifiedGate) return;
    for (const group of groups) {
      if (group === '*') continue;
      const mapped = provider.roleMap.map[group];
      // Gate-scoped providers only accept flat staff roles; ignore nested objects, wildcards, or 'resident'.
      if (!isStaffRole(mapped)) continue;
      const prev = desired.get(scopePhone);
      if (!prev || ROLE_RANK[mapped] > ROLE_RANK[prev]) desired.set(scopePhone, mapped);
    }
  } else {
    const allGates = (await all<{ phone: string }>(store, 'SELECT phone FROM managed_gates WHERE verified = true')).map((row) => row.phone);
    const gateSet = new Set(allGates);
    for (const group of groups) {
      const rules = provider.roleMap.map[group];
      if (!rules || typeof rules !== 'object') continue;
      for (const [target, role] of Object.entries(rules)) {
        if (!isStaffRole(role)) continue;
        const phones = target === '*' ? allGates : [phoneDigits(target)].filter((p) => gateSet.has(p));
        for (const phone of phones) {
          const prev = desired.get(phone);
          if (!prev || ROLE_RANK[role] > ROLE_RANK[prev]) desired.set(phone, role);
        }
      }
    }
  }
  if (!desired.size) return;
  const name = userKey(username);
  const now = new Date().toISOString();
  for (const [phone, role] of desired) {
    const existing = await one<{ role: GateRole }>(store, 'SELECT role FROM gate_access WHERE phone = $1 AND username = $2', [phone, name]);
    if (!existing) {
      await run(store, 'INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
        [phone, name, role, `sso:${provider.id}`, now]);
    } else if (ROLE_RANK[role] > ROLE_RANK[existing.role]) {
      await run(store, 'UPDATE gate_access SET role = $3 WHERE phone = $1 AND username = $2', [phone, name, role]);
    }
  }
}

async function completeGateScopedSso(
  store: Store,
  provider: SsoProvider,
  id: SsoClaims,
  touch: (username: string) => Promise<void>,
): Promise<{ username: string; outcome: SsoOutcome; invitePhone?: string }> {
  const scopePhone = phoneDigits(provider.scopePhone);
  // 1. Existing (provider.id, subject) identity: require active staff access on scopePhone.
  const linked = await linkedUser(store, provider.id, id.subject);
  if (linked) {
    await assertStaffSsoAllowed(store, linked, 'Single sign-on is not available for Resident Portal accounts. Sign in with your email and password or passkey.');
    const staffAccess = await one<{ role: GateRole }>(store,
      "SELECT role FROM gate_access WHERE phone = $1 AND username = $2 AND role <> 'resident'",
      [scopePhone, linked]);
    if (!staffAccess) {
      throw httpError(`Your account does not have staff access to this gate for ${provider.name}.`, 403);
    }
    await touch(linked);
    return { username: linked, outcome: 'signed-in' };
  }

  // Require verified email claim (and allowedDomains/hd match whenever allowedDomains is configured).
  const email = trustedEmail(provider, id);
  if (!email) throw httpError(untrustedReason(provider, id), 403);

  // 2. Pending invite matching confirmed/pending email: ONLY redeem if invite is for THIS gate and NOT a resident invite.
  const inviteRows = await all<{
    username: string;
    invite_data: string;
    role: GateRole | null;
    sso_provider_id: string | null;
    sso_mode: string | null;
  }>(store,
    `SELECT u.username, et.data AS invite_data, ga.role, ga.sso_provider_id, ga.sso_mode
     FROM users u
     JOIN email_tokens et ON et.username = u.username AND et.kind = 'invite'
     LEFT JOIN gate_access ga ON ga.phone = $2 AND ga.username = u.username
     WHERE LOWER(u.pending_email) = LOWER($1) AND u.password_hash = '!'`,
    [email, scopePhone]);
  for (const row of inviteRows) {
    const parsed = parseInviteData(row.invite_data);
    if (parsed.kind === 'resident') continue;
    if (!parsed.phone || phoneDigits(parsed.phone) !== scopePhone) continue;
    if (!row.role || row.role === 'resident') continue;
    const assignedHere = row.sso_provider_id === provider.id && (row.sso_mode === 'optional' || row.sso_mode === 'required');
    if (!provider.allowedDomains.length && !assignedHere) continue;
    await assertStaffSsoAllowed(store, row.username, 'Single sign-on is not available for Resident Portal invitations. Use the invitation link to set your password.');
    await transaction(store, async (tx) => {
      await acceptInviteWithSso(tx, row.username, parsed.email || '');
      await run(tx, "DELETE FROM email_tokens WHERE username = $1 AND kind = 'invite'", [row.username]);
      await link(tx, provider, row.username, id);
    });
    await touch(row.username);
    return { username: row.username, outcome: 'invite-accepted', invitePhone: scopePhone };
  }

  // 3. Admin-assigned gate_access.sso_provider_id = provider.id with sso_mode IN ('optional', 'required').
  //    CRITICAL (B6): only auto-link when the user holds ZERO staff rows on any OTHER gate Q !== P.
  const owner = await one<{ username: string }>(store,
    "SELECT username FROM users WHERE email IS NOT NULL AND email <> '' AND LOWER(email) = LOWER($1)",
    [email]);
  if (owner) {
    await assertStaffSsoAllowed(store, owner.username, 'Single sign-on is not available for Resident Portal accounts. Sign in with your email and password or passkey.');
    const assigned = await one<{ role: GateRole; sso_provider_id: string | null; sso_mode: string }>(store,
      "SELECT role, sso_provider_id, sso_mode FROM gate_access WHERE phone = $1 AND username = $2 AND role <> 'resident'",
      [scopePhone, owner.username]);
    if (assigned && assigned.sso_provider_id === provider.id && (assigned.sso_mode === 'optional' || assigned.sso_mode === 'required')) {
      const otherStaff = await one<{ n: number }>(store,
        "SELECT COUNT(*)::int AS n FROM gate_access WHERE username = $1 AND role <> 'resident' AND phone <> $2",
        [owner.username, scopePhone]);
      if ((otherStaff?.n ?? 0) > 0) {
        throw httpError('This account manages multiple gates. Sign in with your existing method and link this SSO provider from Account Settings.', 409);
      }
      await link(store, provider, owner.username, id);
      await touch(owner.username);
      return { username: owner.username, outcome: 'linked' };
    }
    // 4. NEVER perform silent cross-gate or unassigned email matching.
    if (provider.autoCreate) {
      throw httpError('An account with this email already exists. Sign in with your existing method and link this SSO provider from Account Settings.', 409);
    }
    throw httpError(`There is no account linked to this ${provider.name} account. Ask a gate admin to enable SSO for your account or invite you, or sign in with your existing method and link it in Account Settings.`, 403);
  }

  // 5. auto_create = true: requires non-empty allowedDomains (verified above) and verified gate; creates staff user on scopePhone ONLY.
  if (provider.autoCreate && provider.allowedDomains.length > 0) {
    const verifiedGate = await one<{ phone: string }>(store, 'SELECT phone FROM managed_gates WHERE phone = $1 AND verified = true', [scopePhone]);
    if (!verifiedGate) throw httpError('This gate is no longer active.', 403);
    let initialRole: 'admin' | 'editor' | 'readonly' = 'readonly';
    if (provider.roleMap && id.groups.length) {
      for (const group of id.groups) {
        if (group === '*') continue;
        const mapped = provider.roleMap.map[group];
        if (isStaffRole(mapped) && ROLE_RANK[mapped] > ROLE_RANK[initialRole]) initialRole = mapped;
      }
    }
    const user = await transaction(store, async (tx) => {
      const created = await createSsoUser(tx, { email, createdBy: `sso:${provider.id}` });
      await run(tx,
        `INSERT INTO gate_access (phone, username, role, granted_by, granted_at, sso_provider_id, sso_mode)
         VALUES ($1, $2, $3, $4, $5, $6, 'optional')`,
        [scopePhone, created.username, initialRole, `sso:${provider.id}`, new Date().toISOString(), provider.id]);
      await link(tx, provider, created.username, id);
      return created;
    });
    await touch(user.username);
    return { username: user.username, outcome: 'created' };
  }

  throw httpError(`There is no account for ${email} on this gate. Ask a gate admin to invite you or enable SSO for your account.`, 403);
}

export async function completeSso(store: Store, provider: SsoProvider, result: SsoResult): Promise<{ username: string; outcome: SsoOutcome; invitePhone?: string }> {
  const id = result.identity;
  const touch = async (username: string) => {
    await run(store, 'UPDATE user_identities SET last_used_at = $3, email = $4, last_claims = $5 WHERE provider = $1 AND subject = $2',
      [provider.id, id.subject, new Date().toISOString(), id.email || '', JSON.stringify(id.auth)]);
    await syncSsoGateRoles(store, provider, username, id.groups);
    await recordSignIn(store, username);
  };
  if (result.mode === 'link') return completeLink(store, provider, result);
  if (result.mode === 'invite') return completeInvite(store, provider, result, touch);
  if (provider.scopePhone) return completeGateScopedSso(store, provider, id, touch);

  // Global config.json provider flow (unchanged).
  const linked = await linkedUser(store, provider.id, id.subject);
  if (linked) {
    await assertStaffSsoAllowed(store, linked, 'Single sign-on is not available for Resident Portal accounts. Sign in with your email and password or passkey.');
    await touch(linked);
    return { username: linked, outcome: 'signed-in' };
  }
  const email = trustedEmail(provider, id);
  if (!email || !provider.allowedDomains.length) {
    throw httpError(!email ? untrustedReason(provider, id) : `There is no account linked to this ${provider.name} account. Ask a gate admin to invite you, then accept the invitation with ${provider.name}; or sign in another way and link it in User Settings.`, 403);
  }
  const invited = await one<{ username: string }>(store, "SELECT username FROM users WHERE pending_email = $1 AND password_hash = '!'", [email]);
  if (invited) {
    await assertStaffSsoAllowed(store, invited.username, 'Single sign-on is not available for Resident Portal invitations. Use the invitation link to set your password.');
    const inviteTokenRow = await one<{ data: string }>(store, "SELECT data FROM email_tokens WHERE username = $1 AND kind = 'invite' LIMIT 1", [invited.username]);
    const parsed = inviteTokenRow ? parseInviteData(inviteTokenRow.data) : null;
    await transaction(store, async (tx) => {
      await acceptInviteWithSso(tx, invited.username, parsed?.email || '');
      await run(tx, "DELETE FROM email_tokens WHERE username = $1 AND kind = 'invite'", [invited.username]);
      await link(tx, provider, invited.username, id);
    });
    await touch(invited.username);
    return { username: invited.username, outcome: 'invite-accepted', ...(parsed?.phone && { invitePhone: parsed.phone }) };
  }
  const owner = await one<{ username: string }>(store, 'SELECT username FROM users WHERE email = $1', [email]);
  if (owner) {
    await assertStaffSsoAllowed(store, owner.username, 'Single sign-on is not available for Resident Portal accounts. Sign in with your email and password or passkey.');
    await link(store, provider, owner.username, id);
    await touch(owner.username);
    return { username: owner.username, outcome: 'linked' };
  }
  if (provider.autoCreate) {
    const user = await transaction(store, async (tx) => {
      const created = await createSsoUser(tx, { email, createdBy: `sso:${provider.id}` });
      await link(tx, provider, created.username, id);
      return created;
    });
    await touch(user.username);
    return { username: user.username, outcome: 'created' };
  }
  throw httpError(`There is no account for ${email} here. Ask a gate admin to invite you.`, 403);
}

/**
 * The account's linked identities (providerName: the configured name, or the id when the provider was removed).
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @param providers - List of configured OpenID Connect SSO providers.
 * @returns Promise resolving to `SsoIdentity[]`.
 */
export async function listIdentities(store: Store, username: string, providers: SsoProvider[]): Promise<SsoIdentity[]> {
  return (await all<{ provider: string; subject: string; email: string; linked_at: string; last_used_at: string | null }>(store,
    'SELECT provider, subject, email, linked_at, last_used_at FROM user_identities WHERE username = $1 ORDER BY linked_at', [userKey(username)]))
    .map((row) => ({ provider: row.provider, providerName: providers.find((provider) => provider.id === row.provider)?.name || row.provider, subject: row.subject,
      email: row.email, linkedAt: row.linked_at, lastUsedAt: row.last_used_at }));
}

/**
 * False when the account is linked to a provider set to passwords: false (it must sign in with that provider).
 * Whether the account keeps a way to sign in once passkey `passkeyId` is removed: another passkey, a linked provider
 * that is configured, or a password (a provider that turns passwords off is linked, so that counts already).
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @param passkeyId - `string` value.
 * @param providers - List of configured OpenID Connect SSO providers.
 * @returns Promise resolving to `true` when the condition holds.
 */
export async function signInLeftWithoutPasskey(store: Store, username: string, passkeyId: string, providers: SsoProvider[]): Promise<boolean> {
  const name = userKey(username);
  if (await one(store, 'SELECT 1 AS x FROM passkeys WHERE username = $1 AND id <> $2', [name, String(passkeyId)])) return true;
  const linked = await all<{ provider: string }>(store, 'SELECT provider FROM user_identities WHERE username = $1', [name]);
  if (linked.some((row) => providers.some((provider) => provider.id === row.provider))) return true;
  return Boolean((await getUser(store, name))?.hasPassword);
}

/**
 * The providers that keep the account from using a password (their names), [] when none.
 *
 * - Resident-only accounts ALWAYS return `[]` (SSO never locks out residents).
 * - Global providers (`!scopePhone`) with `passwords === false` linked to the user block passwords.
 * - For per-gate SSO (B8), passwords are blocked ONLY when the user has >= 1 staff gate AND EVERY staff gate
 *   requires SSO (either `gate_access.sso_mode = 'required'` pointing to an enabled provider on that gate, OR a
 *   linked identity for an enabled gate provider on that gate with `passwords === false`). If even one staff gate
 *   still allows passwords, `[]` is returned.
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @param providers - List of active/enabled SSO providers (global + per-gate).
 * @returns Promise resolving to `string[]`.
 */
export async function passwordBlockers(store: Store, username: string, providers: SsoProvider[]): Promise<string[]> {
  const name = userKey(username);
  if (!name) return [];
  const [identities, staffGates] = await Promise.all([
    all<{ provider: string }>(store, 'SELECT provider FROM user_identities WHERE username = $1', [name]),
    all<{ phone: string; sso_provider_id: string | null; sso_mode: string }>(store,
      `SELECT ga.phone, ga.sso_provider_id, ga.sso_mode
       FROM gate_access ga
       JOIN managed_gates mg ON mg.phone = ga.phone AND mg.verified = true
       WHERE ga.username = $1 AND ga.role <> 'resident'`,
      [name]),
  ]);
  const linkedIds = new Set(identities.map((row) => row.provider));

  // Resident-only accounts are never blocked from password sign-in by SSO.
  if (!staffGates.length && await isResidentOnlyUser(store, name)) return [];

  // Global config.json providers with passwords: false linked to user.
  const globalBlockers = providers
    .filter((provider) => !provider.scopePhone && !provider.passwords && linkedIds.has(provider.id))
    .map((provider) => provider.name);
  if (globalBlockers.length) return globalBlockers;

  // Per-gate SSO: block passwords ONLY when every staff gate requires SSO.
  if (!staffGates.length) return [];
  const byId = new Map(providers.map((p) => [p.id, p]));
  const gateBlockers = new Set<string>();
  for (const gate of staffGates) {
    const reqForGate: SsoProvider[] = [];
    if (gate.sso_mode === 'required' && gate.sso_provider_id) {
      const assigned = byId.get(gate.sso_provider_id);
      if (assigned && assigned.scopePhone && phoneDigits(assigned.scopePhone) === gate.phone) {
        reqForGate.push(assigned);
      }
    }
    for (const p of providers) {
      if (p.scopePhone && phoneDigits(p.scopePhone) === gate.phone && !p.passwords && linkedIds.has(p.id)) {
        reqForGate.push(p);
      }
    }
    if (!reqForGate.length) return [];
    for (const p of reqForGate) gateBlockers.add(p.name);
  }
  return [...gateBlockers];
}

/**
 * Unlinks one identity; refused (409) when the account would be left with no way to sign in: another identity of a
 * configured provider, a passkey, or a usable password (one it has and may still use).
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @param options - Options object.
 * @param options.provider - Configured OpenID Connect SSO provider.
 * @param options.subject - Provider subject identifier (`sub` claim).
 * @param providers - List of configured OpenID Connect SSO providers.
 * @throws HTTP 400/404 error on invalid input or conflict.
 */
export async function unlinkIdentity(store: Store, username: string, { provider, subject }: { provider: unknown; subject: unknown }, providers: SsoProvider[]): Promise<void> {
  const name = userKey(username);
  const rest = await all<{ provider: string; subject: string }>(store, 'SELECT provider, subject FROM user_identities WHERE username = $1', [name]);
  if (!rest.some((row) => row.provider === provider && row.subject === subject)) throw httpError('That sign-in is not linked to your account', 404);
  const others = rest.filter((row) => !(row.provider === provider && row.subject === subject));
  const user = (await getUser(store, name))!;
  const globalPasswordsOff = new Set(providers.filter((configured) => !configured.scopePhone && !configured.passwords).map((configured) => configured.id));
  let canPassword = user.hasPassword && !others.some((other) => globalPasswordsOff.has(other.provider));
  if (canPassword) {
    // Also check whether per-gate SSO would still block passwords even after removing this identity.
    const staffGates = await all<{ phone: string; sso_provider_id: string | null; sso_mode: string }>(store,
      `SELECT ga.phone, ga.sso_provider_id, ga.sso_mode
       FROM gate_access ga
       JOIN managed_gates mg ON mg.phone = ga.phone AND mg.verified = true
       WHERE ga.username = $1 AND ga.role <> 'resident'`,
      [name]);
    if (staffGates.length > 0) {
      const otherIds = new Set(others.map((o) => o.provider));
      const byId = new Map(providers.map((p) => [p.id, p]));
      const allRequireSso = staffGates.every((gate) => {
        if (gate.sso_mode === 'required' && gate.sso_provider_id) {
          const assigned = byId.get(gate.sso_provider_id);
          if (assigned && assigned.scopePhone && phoneDigits(assigned.scopePhone) === gate.phone) return true;
        }
        return providers.some((p) => p.scopePhone && phoneDigits(p.scopePhone) === gate.phone && !p.passwords && otherIds.has(p.id));
      });
      if (allRequireSso) canPassword = false;
    }
  }
  const passkeys = await one(store, 'SELECT 1 AS x FROM passkeys WHERE username = $1', [name]);
  if (!canPassword && !passkeys && !others.some((other) => providers.some((configured) => configured.id === other.provider))) {
    throw httpError('This is your only way to sign in. Add a passkey, set a password or link another account first.', 409);
  }
  await run(store, 'DELETE FROM user_identities WHERE username = $1 AND provider = $2 AND subject = $3', [name, provider, subject]);
}
