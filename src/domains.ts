/**
 * @module src/domains
 *
 * Per-gate custom domain binding (`gate_domains`): strict FQDN validation & anti-homograph/anti-squatting rules,
 * CNAME chain and A/AAAA strict-subset DNS checks, optional `_doorking-verify` TXT ownership verification,
 * transactional promotion to `verified`, and expired pending-claim cleanup.
 */
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { domainToASCII } from 'node:url';
import ipaddr from 'ipaddr.js';
import type { CustomDomainsConfig } from './config.ts';
import { all, one, phoneDigits, run, transaction, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { isValidDnsLabel } from './text.ts';

export interface DomainDnsResolver {
  resolveCname(hostname: string): Promise<string[]>;
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
  resolveTxt(hostname: string): Promise<string[][]>;
}

export interface GateDomainRecord {
  domain: string;
  status: 'pending' | 'verified';
  recordType: 'cname' | 'a' | null;
  verifiedAt: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface GateDomainExpected {
  cnameTarget: string;
  aTargets: string[];
  txtName: string | null;
  txtValue: string | null;
  requireTxt: boolean;
}

export interface GateDomainReply {
  enabled: boolean;
  domain: GateDomainRecord | null;
  expected: GateDomainExpected;
}

export interface VerifyGateDomainReply extends GateDomainReply {
  ok: boolean;
  error?: string;
}

export interface VerifiedGateDomainEntry {
  phone: string;
  domain: string;
  slug: string | null;
}

interface GateDomainRow {
  phone: string;
  domain: string;
  verify_token: string;
  record_type: string | null;
  status: string;
  verified_at: string | Date | null;
  last_checked_at: string | Date | null;
  last_error: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

const RESERVED_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'arpa',
  'home.arpa',
  'example',
  'invalid',
  'test',
];
const NO_DATA_CODES = new Set(['ENODATA', 'ENOTFOUND', 'ERR_DNS_NO_DATA', 'NODATA', 'NOTFOUND']);
const MAX_CNAME_DEPTH = 5;
const TXT_PREFIX = '_doorking-verify.';
const TXT_VALUE_PREFIX = 'doorking-verify=';

/** Default DNS resolver with a 5-second timeout and single try so slow resolvers never hang HTTP workers. */
export function createDefaultDomainResolver(): DomainDnsResolver {
  const resolver = new dns.Resolver({ timeout: 5000, tries: 1 });
  return {
    resolveCname: (hostname) => resolver.resolveCname(hostname),
    resolve4: (hostname) => resolver.resolve4(hostname),
    resolve6: (hostname) => resolver.resolve6(hostname),
    resolveTxt: (hostname) => resolver.resolveTxt(hostname),
  };
}

function isoOrNull(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function isPgUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === '23505');
}

function isNoDataDnsError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && NO_DATA_CODES.has(code);
}

function normalizeIpString(raw: string): string | null {
  const trimmed = raw.trim();
  if (!ipaddr.isValid(trimmed)) return null;
  return ipaddr.parse(trimmed).toString();
}

/**
 * Validates and normalizes a custom domain FQDN, rejecting non-ASCII/punycode homographs, IP literals,
 * schemes/ports/paths, reserved suffixes, and exact matches or subdomains of any reserved server host.
 */
export function normalizeCustomDomain(raw: unknown, reservedHosts: readonly string[]): string {
  if (typeof raw !== 'string') throw httpError('Domain must be a non-empty string', 400);
  const trimmed = raw.trim();
  if (!trimmed) throw httpError('Domain is required', 400);
  if (/[^\x20-\x7e]/.test(trimmed)) {
    throw httpError('Domain must use plain ASCII letters, digits, hyphens, and dots', 400);
  }
  if (/[:/?#@_\s\\]/.test(trimmed) || trimmed.startsWith('.')) {
    throw httpError(
      'Enter a bare domain name without scheme, path, port, or spaces (e.g. gate.example.com)',
      400,
    );
  }
  const stripped = trimmed.replace(/\.$/, '').toLowerCase();
  if (!stripped || stripped.length > 253) {
    throw httpError('Domain must be between 1 and 253 characters', 400);
  }
  const ascii = domainToASCII(stripped);
  if (!ascii || ascii !== stripped) {
    throw httpError('Domain is not a valid ASCII hostname', 400);
  }
  if (ipaddr.isValid(ascii)) {
    throw httpError('IP addresses cannot be used as custom domains', 400);
  }
  const labels = ascii.split('.');
  if (labels.length < 2) {
    throw httpError('Domain must include a top-level domain (e.g. gate.example.com)', 400);
  }
  for (const label of labels) {
    if (!isValidDnsLabel(label)) {
      throw httpError(
        'Each domain label must be 1-63 ASCII letters, digits, or internal hyphens',
        400,
      );
    }
    if (label.startsWith('xn--')) {
      throw httpError('Punycode (xn--) internationalized domains are not allowed', 400);
    }
  }
  if (/^\d+$/.test(labels[labels.length - 1] ?? '')) {
    throw httpError('Domain top-level label cannot be all numeric', 400);
  }
  for (const suffix of RESERVED_SUFFIXES) {
    if (ascii === suffix || ascii.endsWith(`.${suffix}`)) {
      throw httpError(`Domains ending in .${suffix} are reserved and cannot be used`, 400);
    }
  }
  for (const reserved of reservedHosts) {
    const norm = String(reserved || '')
      .trim()
      .toLowerCase()
      .replace(/\.+$/, '');
    if (!norm) continue;
    if (ascii === norm || ascii.endsWith(`.${norm}`)) {
      throw httpError('That domain is reserved by this server and cannot be bound to a gate', 400);
    }
  }
  return ascii;
}

function toDomainRecord(row: GateDomainRow): GateDomainRecord {
  const status: 'pending' | 'verified' = row.status === 'verified' ? 'verified' : 'pending';
  const recordType: 'cname' | 'a' | null =
    row.record_type === 'cname' || row.record_type === 'a' ? row.record_type : null;
  return {
    domain: row.domain.toLowerCase(),
    status,
    recordType,
    verifiedAt: isoOrNull(row.verified_at),
    lastCheckedAt: isoOrNull(row.last_checked_at),
    lastError: row.last_error ?? null,
  };
}

function buildExpected(row: GateDomainRow | null, cfg: CustomDomainsConfig): GateDomainExpected {
  return {
    cnameTarget: cfg.cnameTarget,
    aTargets: [...cfg.aTargets],
    txtName: row ? `${TXT_PREFIX}${row.domain.toLowerCase()}` : null,
    txtValue: row ? `${TXT_VALUE_PREFIX}${row.verify_token}` : null,
    requireTxt: cfg.requireTxt,
  };
}

function toDomainReply(row: GateDomainRow | null, cfg: CustomDomainsConfig): GateDomainReply {
  return {
    enabled: cfg.enabled,
    domain: row ? toDomainRecord(row) : null,
    expected: buildExpected(row, cfg),
  };
}

/** Loads all verified custom domains across verified managed gates along with each gate's optional branding slug. */
export async function loadAllVerifiedGateDomains(store: Store): Promise<VerifiedGateDomainEntry[]> {
  const rows = await all<{ phone: string; domain: string; slug: string | null }>(
    store,
    `SELECT gd.phone, LOWER(gd.domain) AS domain, gl.slug
     FROM gate_domains gd
     JOIN managed_gates mg ON mg.phone = gd.phone AND mg.verified = true
     LEFT JOIN gate_logos gl ON gl.phone = gd.phone
     WHERE gd.status = 'verified'
     ORDER BY gd.phone`,
  );
  return rows.map((row) => ({
    phone: row.phone,
    domain: row.domain,
    slug: row.slug ?? null,
  }));
}

/** Returns the current custom domain configuration and expected DNS records for `phone`. */
export async function getGateDomain(
  store: Store,
  phone: string,
  cfg: CustomDomainsConfig,
): Promise<GateDomainReply> {
  const phoneKey = phoneDigits(phone);
  const row = await one<GateDomainRow>(store, 'SELECT * FROM gate_domains WHERE phone = $1', [
    phoneKey,
  ]);
  return toDomainReply(row ?? null, cfg);
}

/**
 * Sets or updates the custom domain for `phone` in `pending` state. Re-saving the same already-verified domain is an
 * idempotent no-op. Keeps the existing `verify_token` and `created_at` when re-saving the same already-pending domain;
 * issues a fresh 32-hex token when changing domains.
 */
export async function setGateDomain(
  store: Store,
  phone: string,
  rawDomain: unknown,
  reservedHosts: readonly string[],
  cfg: CustomDomainsConfig,
): Promise<GateDomainReply> {
  if (!cfg.enabled) throw httpError('Custom domains are not enabled on this server', 400);
  const phoneKey = phoneDigits(phone);
  if (!phoneKey) throw httpError('Gate phone number required', 400);
  const domain = normalizeCustomDomain(rawDomain, reservedHosts);

  return transaction(store, async (tx) => {
    const existing = await one<GateDomainRow>(
      tx,
      'SELECT * FROM gate_domains WHERE phone = $1 FOR UPDATE',
      [phoneKey],
    );
    if (existing && existing.domain.toLowerCase() === domain && existing.status === 'verified') {
      return toDomainReply(existing, cfg);
    }

    const taken = await one<{ phone: string }>(
      tx,
      "SELECT phone FROM gate_domains WHERE LOWER(domain) = LOWER($1) AND status = 'verified' AND phone <> $2 LIMIT 1",
      [domain, phoneKey],
    );
    if (taken) throw httpError('That domain is already verified on another gate', 409);

    const keepToken = Boolean(
      existing && existing.domain.toLowerCase() === domain && existing.status === 'pending',
    );
    const verifyToken =
      keepToken && existing ? existing.verify_token : crypto.randomBytes(16).toString('hex');
    const now = new Date().toISOString();

    const saved = await one<GateDomainRow>(
      tx,
      `INSERT INTO gate_domains (
         phone, domain, verify_token, record_type, status,
         verified_at, last_checked_at, last_error, created_at, updated_at
       ) VALUES ($1, $2, $3, NULL, 'pending', NULL, NULL, NULL, $4, $4)
       ON CONFLICT (phone) DO UPDATE SET
         domain = EXCLUDED.domain,
         verify_token = EXCLUDED.verify_token,
         record_type = NULL,
         status = 'pending',
         verified_at = NULL,
         last_checked_at = NULL,
         last_error = NULL,
         created_at = CASE
           WHEN LOWER(gate_domains.domain) = LOWER(EXCLUDED.domain) AND gate_domains.status = 'pending'
           THEN gate_domains.created_at
           ELSE EXCLUDED.created_at
         END,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [phoneKey, domain, verifyToken, now],
    );
    if (!saved) throw httpError('Domain record could not be saved', 500);
    return toDomainReply(saved, cfg);
  });
}

async function checkCnameTarget(
  domain: string,
  cnameTarget: string,
  resolver: DomainDnsResolver,
): Promise<{ matched: boolean; error: string | null }> {
  if (!cnameTarget) return { matched: false, error: null };
  const expected = cnameTarget.trim().toLowerCase().replace(/\.+$/, '');
  if (!expected) return { matched: false, error: null };

  let current = domain;
  const visited = new Set<string>([current]);
  for (let depth = 0; depth < MAX_CNAME_DEPTH; depth++) {
    let records: string[];
    try {
      records = await resolver.resolveCname(current);
    } catch (err) {
      if (isNoDataDnsError(err)) return { matched: false, error: null };
      return {
        matched: false,
        error: `CNAME lookup failed for ${current}: ${(err as Error).message}`,
      };
    }
    const first = records[0];
    if (!first) return { matched: false, error: null };
    const next = first.trim().toLowerCase().replace(/\.+$/, '');
    if (next === expected) return { matched: true, error: null };
    if (!next || visited.has(next)) return { matched: false, error: null };
    visited.add(next);
    current = next;
  }
  return { matched: false, error: null };
}

async function checkAddressTargets(
  domain: string,
  cfg: CustomDomainsConfig,
  resolver: DomainDnsResolver,
): Promise<{ matched: boolean; error: string | null }> {
  if (!cfg.aTargets.length) return { matched: false, error: null };
  const allowed = new Set<string>();
  for (const target of cfg.aTargets) {
    const norm = normalizeIpString(target);
    if (norm) allowed.add(norm);
  }

  let v4Error: string | null = null;
  let v6Error: string | null = null;
  let v4Raw: string[] = [];
  let v6Raw: string[] = [];

  try {
    v4Raw = await resolver.resolve4(domain);
  } catch (err) {
    if (!isNoDataDnsError(err)) v4Error = `A lookup failed: ${(err as Error).message}`;
  }
  try {
    v6Raw = await resolver.resolve6(domain);
  } catch (err) {
    if (!isNoDataDnsError(err)) v6Error = `AAAA lookup failed: ${(err as Error).message}`;
  }

  const v4 = v4Raw.map(normalizeIpString).filter((ip): ip is string => ip !== null);
  const v6 = v6Raw.map(normalizeIpString).filter((ip): ip is string => ip !== null);
  const allIps = [...v4, ...v6];

  if (allIps.length > 0 && !v4Error && !v6Error && allIps.every((ip) => allowed.has(ip))) {
    return { matched: true, error: null };
  }

  const v4Ok = v4.length > 0 && v4.every((ip) => allowed.has(ip));
  const badV6 = v6.filter((ip) => !allowed.has(ip));
  if (v4Ok && badV6.length > 0) {
    return {
      matched: false,
      error: `IPv4 (A) record matches (${v4.join(', ')}), but AAAA record points to unexpected IPv6 address(es): ${badV6.join(', ')}. Remove or update the mismatched AAAA record.`,
    };
  }
  if (allIps.length > 0) {
    const expectedList = [...allowed].join(', ');
    const cnameHint = cfg.cnameTarget ? ` or a CNAME to ${cfg.cnameTarget}` : '';
    return {
      matched: false,
      error: `DNS for ${domain} resolves to ${allIps.join(', ')}, expected ${expectedList}${cnameHint}. If you use Cloudflare or another DNS proxy, set the record to "DNS only" (grey cloud).`,
    };
  }
  if (v4Error || v6Error) {
    return { matched: false, error: [v4Error, v6Error].filter(Boolean).join('; ') };
  }
  return { matched: false, error: null };
}

async function checkTxtOwnership(
  domain: string,
  verifyToken: string,
  resolver: DomainDnsResolver,
): Promise<{ matched: boolean; error: string | null }> {
  const txtHost = `${TXT_PREFIX}${domain}`;
  const expectedValue = `${TXT_VALUE_PREFIX}${verifyToken}`;
  let records: string[][];
  try {
    records = await resolver.resolveTxt(txtHost);
  } catch (err) {
    if (!isNoDataDnsError(err)) {
      return {
        matched: false,
        error: `TXT lookup failed for ${txtHost}: ${(err as Error).message}`,
      };
    }
    return {
      matched: false,
      error: `Ownership TXT record not found at ${txtHost}. Add a TXT record with value "${expectedValue}" and try again.`,
    };
  }
  const values = records.map((chunks) => chunks.join('').trim()).filter(Boolean);
  if (values.includes(expectedValue)) return { matched: true, error: null };
  return {
    matched: false,
    error: `Ownership TXT record at ${txtHost} does not match "${expectedValue}"${values.length ? ` (found: ${values.join(', ')})` : ''}.`,
  };
}

async function recordVerificationFailure(
  store: Store,
  phoneKey: string,
  domain: string,
  error: string,
  cfg: CustomDomainsConfig,
): Promise<VerifyGateDomainReply> {
  const now = new Date().toISOString();
  const updated = await one<GateDomainRow>(
    store,
    `UPDATE gate_domains
     SET last_checked_at = $3, last_error = $4
     WHERE phone = $1 AND LOWER(domain) = LOWER($2)
     RETURNING *`,
    [phoneKey, domain, now, error],
  );
  const current =
    updated ??
    (await one<GateDomainRow>(store, 'SELECT * FROM gate_domains WHERE phone = $1', [phoneKey]));
  return { ok: false, error, ...toDomainReply(current ?? null, cfg) };
}

/**
 * Verifies DNS routing (CNAME chain or strict A/AAAA subset) and optional `_doorking-verify` TXT ownership outside
 * the database transaction, then atomically promotes the row to `verified` and clears competing pending claims.
 */
export async function verifyGateDomain(
  store: Store,
  phone: string,
  cfg: CustomDomainsConfig,
  resolver: DomainDnsResolver = createDefaultDomainResolver(),
): Promise<VerifyGateDomainReply> {
  if (!cfg.enabled) throw httpError('Custom domains are not enabled on this server', 400);
  const phoneKey = phoneDigits(phone);
  const row = await one<GateDomainRow>(store, 'SELECT * FROM gate_domains WHERE phone = $1', [
    phoneKey,
  ]);
  if (!row) throw httpError('No custom domain is configured for this gate', 404);
  if (!cfg.cnameTarget && !cfg.aTargets.length) {
    throw httpError(
      'Custom domain DNS targets (cnameTarget or aTargets) are not configured on this server',
      500,
    );
  }

  const domain = row.domain.toLowerCase();
  let matchedType: 'cname' | 'a' | null = null;
  let routeError: string | null = null;

  const cnameCheck = await checkCnameTarget(domain, cfg.cnameTarget, resolver);
  if (cnameCheck.matched) {
    matchedType = 'cname';
  }
  if (!matchedType) {
    const addrCheck = await checkAddressTargets(domain, cfg, resolver);
    if (addrCheck.matched) {
      matchedType = 'a';
    }
    if (!matchedType) {
      routeError = addrCheck.error || cnameCheck.error;
    }
  }

  if (!matchedType) {
    const expectedParts: string[] = [];
    if (cfg.cnameTarget) expectedParts.push(`CNAME -> ${cfg.cnameTarget}`);
    if (cfg.aTargets.length) expectedParts.push(`A/AAAA -> ${cfg.aTargets.join(', ')}`);
    const fallback = `DNS for ${domain} does not point to this server yet. Expected ${expectedParts.join(' or ')}.`;
    return recordVerificationFailure(store, phoneKey, domain, routeError || fallback, cfg);
  }

  if (cfg.requireTxt) {
    const txtCheck = await checkTxtOwnership(domain, row.verify_token, resolver);
    if (!txtCheck.matched) {
      return recordVerificationFailure(
        store,
        phoneKey,
        domain,
        txtCheck.error || `Ownership TXT record at ${TXT_PREFIX}${domain} did not match.`,
        cfg,
      );
    }
  }

  const now = new Date().toISOString();
  const promoted = await transaction(store, async (tx) => {
    const locked = await one<GateDomainRow>(
      tx,
      'SELECT * FROM gate_domains WHERE phone = $1 FOR UPDATE',
      [phoneKey],
    );
    if (
      !locked ||
      locked.domain.toLowerCase() !== domain ||
      locked.verify_token !== row.verify_token
    ) {
      throw httpError('Custom domain settings changed while verifying. Please verify again.', 409);
    }
    let updated: GateDomainRow | undefined;
    try {
      updated = await one<GateDomainRow>(
        tx,
        `UPDATE gate_domains
         SET status = 'verified',
             record_type = $2,
             verified_at = $3,
             last_checked_at = $3,
             last_error = NULL,
             updated_at = $3
         WHERE phone = $1
         RETURNING *`,
        [phoneKey, matchedType, now],
      );
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw httpError('That domain was just verified on another gate', 409);
      }
      throw err;
    }
    await run(
      tx,
      "DELETE FROM gate_domains WHERE LOWER(domain) = LOWER($1) AND phone <> $2 AND status <> 'verified'",
      [domain, phoneKey],
    );
    if (!updated) throw httpError('Domain verification failed to update', 500);
    return updated;
  });

  return { ok: true, ...toDomainReply(promoted, cfg) };
}

/** Deletes the custom domain row for `phone`; returns true when a row was removed. */
export async function deleteGateDomain(store: Store, phone: string): Promise<boolean> {
  const phoneKey = phoneDigits(phone);
  if (!phoneKey) return false;
  return (await run(store, 'DELETE FROM gate_domains WHERE phone = $1', [phoneKey])) > 0;
}

/** Deletes unverified pending domain claims older than `maxAgeMs` (default 7 days). */
export async function sweepExpiredPendingDomains(
  store: Store,
  maxAgeMs = 7 * 86400000,
): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
  return run(store, "DELETE FROM gate_domains WHERE status = 'pending' AND created_at < $1", [
    cutoff,
  ]);
}

/** Batch-loads verified custom domains for a list of gate phones to avoid N+1 queries on `GET /api/gates`. */
export async function getVerifiedDomainsMap(
  store: Store,
  phones: string[],
): Promise<Map<string, string>> {
  const keys = [...new Set(phones.map(phoneDigits).filter(Boolean))];
  if (!keys.length) return new Map();
  const rows = await all<{ phone: string; domain: string }>(
    store,
    "SELECT phone, domain FROM gate_domains WHERE status = 'verified' AND phone = ANY($1::text[])",
    [keys],
  );
  return new Map(rows.map((row) => [row.phone, row.domain]));
}
