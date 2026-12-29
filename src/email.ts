/**
 * @module src/email
 *
 * Email: an outbox (table emails) that a background sender delivers over SMTP (nodemailer), retrying failures, and
 * single-use link tokens (table email_tokens) for verifying an address, resetting a password and accepting an
 * invitation. Bodies hold links, so they are encrypted with the key and removed once an email is sent or given up;
 * tokens are stored only as SHA-256 hashes and expire. Links use the URL fragment (#reset=…), which browsers never
 * send to the server, so tokens don't end up in proxy logs.
 */
import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { all, decrypt, encrypt, one, phoneDigits, run, transaction, type Store } from './db.ts';
import { getGateLogoByPhone } from './branding.ts';
import {
  extractEmailAddress,
  formatFromHeader,
  getGateEmailSettingsRuntime,
  sendViaGateSmtp,
  type GateEmailOptions,
  type GateEmailRuntimeConfig,
} from './gate-email.ts';
import { userKey } from './users.ts';
import type { ServerConfig } from './config.ts';
import type { LogoMode, OutboxEmailInfo } from './types.ts';

export type { OutboxEmailInfo };

type TokenKind = 'verify' | 'reset' | 'invite';
const TOKEN_HOURS: Record<TokenKind, number> = { verify: 24, reset: 1, invite: 72 };
const RETRY_MINUTES = [1, 5, 15, 60, 240]; // after each failed try; then given up
const BATCH = 20;
const DEFAULT_EMAIL_LEASE_MS = 60_000;

export interface QueuedEmailRow {
  id: number;
  to_addr: string;
  subject: string;
  body: string;
  body_html: string | null;
  attempts: number;
  kind: string;
  gate_phone: string | null;
}
interface OutboxEmailRow {
  id: number | string;
  to_addr: string;
  subject: string;
  kind: string;
  category: string | null;
  status: string;
  attempts: number;
  error: string | null;
  created_at: string;
  sent_at: string | null;
}
export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
  cid: string;
  contentDisposition?: 'inline' | 'attachment';
}
export interface AppLinks {
  androidPlayUrl?: string;
  androidDownloadUrl?: string;
  windowsStoreUrl?: string;
  windowsDownloadUrl?: string;
}
export interface InviteData {
  email: string;
  phone: string;
  kind: 'staff' | 'resident';
}
export interface Mailer {
  sendMail(message: {
    from: string;
    replyTo?: string;
    to: string;
    subject: string;
    text: string;
    html?: string;
    attachments?: EmailAttachment[];
  }): Promise<unknown>;
}

/**
 * Encodes invite token metadata (email, gate phone, and staff/resident kind) as JSON for `email_tokens.data`.
 *
 * @param info - Invite metadata to store alongside the one-time token.
 * @returns Serialized JSON string.
 */
export function encodeInviteData(info: {
  email: string;
  phone?: string;
  kind?: 'staff' | 'resident';
}): string {
  return JSON.stringify({
    email: String(info.email || '')
      .trim()
      .toLowerCase(),
    phone: info.phone ? phoneDigits(info.phone) : '',
    kind: info.kind === 'resident' ? 'resident' : 'staff',
  });
}

// Parses JSON `email_tokens.data` for an invite token, returning null on invalid or incomplete payloads.
export function parseInviteData(raw: string): InviteData | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw ?? ''));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.email !== 'string') return null;
  const email = obj.email.trim().toLowerCase();
  if (!email) return null;
  if (obj.kind !== 'staff' && obj.kind !== 'resident') return null;
  return {
    email,
    phone: typeof obj.phone === 'string' ? phoneDigits(obj.phone) : '',
    kind: obj.kind,
  };
}

const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * A new link token for the user (earlier unused ones of the same kind stop working). data: e.g. the address being
 * verified. Returns the token (for the link only).
 *
 * @param store - Database store handle.
 * @param kind - Item or operation kind.
 * @param username - Local account username.
 * @param [data] - Binary or structured payload.
 * @returns Promise resolving to `string`.
 */
export async function createToken(
  store: Store,
  kind: TokenKind,
  username: string,
  data = '',
): Promise<string> {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  await transaction(store, async (tx) => {
    await run(tx, 'DELETE FROM email_tokens WHERE username = $1 AND kind = $2', [
      userKey(username),
      kind,
    ]);
    await run(
      tx,
      'INSERT INTO email_tokens (token_hash, kind, username, data, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [
        sha(token),
        kind,
        userKey(username),
        data,
        new Date(now).toISOString(),
        new Date(now + TOKEN_HOURS[kind] * 3600000).toISOString(),
      ],
    );
  });
  return token;
}

type TokenUse = { username: string; data: string } | null;

/**
 * The token's user and data if it is valid, unexpired and of this kind; a token of this kind is used up either way
 * when found (one of another kind, e.g. an invitation opened as a password reset, is left as it is).
 *
 * @param store - Database store handle.
 * @param kind - Item or operation kind.
 * @param token - One-time link token or session token.
 * @returns Promise resolving to `TokenUse`.
 */
export function useToken(store: Store, kind: TokenKind, token: unknown): Promise<TokenUse> {
  return findToken(
    store,
    kind,
    token,
    'DELETE FROM email_tokens WHERE token_hash = $1 AND kind = $2 RETURNING username, data, expires_at',
  );
}

/**
 * The same, without using it up (to show whose invitation it is).
 *
 * @param store - Database store handle.
 * @param kind - Item or operation kind.
 * @param token - One-time link token or session token.
 * @returns Promise resolving to `TokenUse`.
 */
export function peekToken(store: Store, kind: TokenKind, token: unknown): Promise<TokenUse> {
  return findToken(
    store,
    kind,
    token,
    'SELECT username, data, expires_at FROM email_tokens WHERE token_hash = $1 AND kind = $2',
  );
}

async function findToken(
  store: Store,
  kind: TokenKind,
  token: unknown,
  sql: string,
): Promise<TokenUse> {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const row = await one<{ username: string; data: string; expires_at: string }>(store, sql, [
    sha(token),
    kind,
  ]);
  if (!row || new Date(row.expires_at).getTime() < Date.now()) return null;
  return { username: row.username, data: row.data };
}

/**
 * Delete expired tokens.
 *
 * @param store - Database store handle.
 * @returns Promise resolving to `number`.
 */
export async function deleteExpiredTokens(store: Store): Promise<number> {
  return run(store, 'DELETE FROM email_tokens WHERE expires_at < now()');
}

/**
 * Queues an email (kind: what it is, for the log). The body is stored encrypted until it is sent.
 *
 * @param store - Database store handle.
 * @param options - Options object.
 * @param options.to - Recipient email address.
 * @param options.subject - Provider subject identifier (`sub` claim).
 * @param options.text - Input text string.
 * @param options.kind - What it is, for the log.
 * @returns Promise resolving to `number`.
 */
export async function queueEmail(
  store: Store,
  {
    to,
    subject,
    text,
    html,
    kind,
    gatePhone = null,
    category = null,
  }: {
    to: string;
    subject: string;
    text: string;
    html?: string;
    kind: string;
    gatePhone?: string | null;
    category?: string | null;
  },
): Promise<number> {
  const phoneKey = gatePhone ? phoneDigits(gatePhone) || null : null;
  const row = await one<{ id: number }>(
    store,
    `INSERT INTO emails (to_addr, subject, kind, gate_phone, category, body, body_html, status, attempts, next_try, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', 0, now(), now()) RETURNING id`,
    [
      to,
      subject,
      kind,
      phoneKey,
      category || null,
      encrypt(store, text),
      html ? encrypt(store, html) : null,
    ],
  );
  if (!row) throw new Error('Failed to queue email');
  return Number(row.id);
}

/**
 * Claims up to `limit` due queued emails using `FOR UPDATE SKIP LOCKED` with a worker lease.
 */
export async function claimQueuedEmails(
  store: Store,
  workerId: string,
  limit = BATCH,
  leaseMs = DEFAULT_EMAIL_LEASE_MS,
): Promise<QueuedEmailRow[]> {
  return all<QueuedEmailRow>(
    store,
    `WITH due AS (
       SELECT id FROM emails
       WHERE status = 'queued'
         AND next_try <= now()
         AND (locked_until IS NULL OR locked_until < now())
       ORDER BY next_try, id
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE emails e
     SET locked_by = $2,
         locked_until = now() + ($3 * interval '1 millisecond')
     FROM due
     WHERE e.id = due.id
     RETURNING e.id, e.to_addr, e.subject, e.body, e.body_html, e.attempts, e.kind, e.gate_phone`,
    [limit, workerId, leaseMs],
  );
}

/** Extends a worker's active lease on a queued email row. Returns `false` if the lease was lost. */
export async function renewEmailLease(
  store: Store,
  id: number,
  workerId: string,
  leaseMs = DEFAULT_EMAIL_LEASE_MS,
): Promise<boolean> {
  return (
    (await run(
      store,
      `UPDATE emails
       SET locked_until = now() + ($3 * interval '1 millisecond')
       WHERE id = $1 AND status = 'queued' AND locked_by = $2`,
      [id, workerId, leaseMs],
    )) > 0
  );
}

/** Marks an email sent, clearing its encrypted body and lease. Fences on `workerId` when provided. */
export async function markEmailSent(store: Store, id: number, workerId?: string): Promise<boolean> {
  const params: unknown[] = [id];
  const fence = workerId !== undefined ? ` AND locked_by = $${params.push(workerId)}` : '';
  return (
    (await run(
      store,
      `UPDATE emails
       SET status = 'sent', attempts = attempts + 1, sent_at = now(),
           body = NULL, body_html = NULL, error = NULL, locked_until = NULL, locked_by = NULL
       WHERE id = $1${fence}`,
      params,
    )) > 0
  );
}

/** Schedules a retry for an email and clears its lease. Fences on `workerId` when provided. */
export async function markEmailRetry(
  store: Store,
  id: number,
  nextTry: Date | string,
  error: string,
  workerId?: string,
): Promise<boolean> {
  const params: unknown[] = [
    id,
    nextTry instanceof Date ? nextTry.toISOString() : nextTry,
    error.slice(0, 300),
  ];
  const fence = workerId !== undefined ? ` AND locked_by = $${params.push(workerId)}` : '';
  return (
    (await run(
      store,
      `UPDATE emails
       SET attempts = attempts + 1, next_try = $2, error = $3, locked_until = NULL, locked_by = NULL
       WHERE id = $1${fence}`,
      params,
    )) > 0
  );
}

/** Marks an email permanently failed, clearing its encrypted body and lease. Fences on `workerId` when provided. */
export async function markEmailFailed(
  store: Store,
  id: number,
  error: string,
  workerId?: string,
): Promise<boolean> {
  const params: unknown[] = [id, error.slice(0, 300)];
  const fence = workerId !== undefined ? ` AND locked_by = $${params.push(workerId)}` : '';
  return (
    (await run(
      store,
      `UPDATE emails
       SET status = 'failed', attempts = attempts + 1, error = $2,
           body = NULL, body_html = NULL, locked_until = NULL, locked_by = NULL
       WHERE id = $1${fence}`,
      params,
    )) > 0
  );
}

/**
 * Sends the queued emails that are due using fenced `FOR UPDATE SKIP LOCKED` claims and lease heartbeats.
 * A failure is tried again after RETRY_MINUTES; after the last it is given up.
 */
export async function sendQueued(
  store: Store,
  mailer: Mailer | null,
  from: string,
  log: (message: string) => void = () => {},
  opts?: GateEmailOptions,
): Promise<{ sent: number; failed: number }> {
  const workerId = crypto.randomUUID();
  const out = { sent: 0, failed: 0 };
  for (let i = 0; i < BATCH; i++) {
    const [email] = await claimQueuedEmails(store, workerId, 1, DEFAULT_EMAIL_LEASE_MS);
    if (!email) break;
    const heartbeat = setInterval(
      () => {
        void renewEmailLease(store, email.id, workerId, DEFAULT_EMAIL_LEASE_MS).catch(() => {});
      },
      Math.max(1000, Math.floor(DEFAULT_EMAIL_LEASE_MS / 3)),
    );
    heartbeat.unref();
    let deliverError: string | null = null;
    try {
      const text = decrypt(store, email.body);
      let html = email.body_html !== null ? decrypt(store, email.body_html) : undefined;
      let attachments: EmailAttachment[] | undefined;
      let siteName = '';
      let gateEmail: GateEmailRuntimeConfig | null = null;
      if (email.gate_phone) {
        const [siteRow, loadedGateEmail] = await Promise.all([
          one<{ site_name: string | null }>(
            store,
            `SELECT COALESCE(data->'gateConfig'->>'siteName', '') AS site_name FROM prefs WHERE phone = $1`,
            [email.gate_phone],
          ),
          getGateEmailSettingsRuntime(store, email.gate_phone),
        ]);
        // eslint-disable-next-line no-control-regex -- intentionally strips ASCII control chars from email header/template site name
        siteName = (siteRow?.site_name || '').replace(/[\x00-\x1f\x7f]/g, '').trim();
        gateEmail = loadedGateEmail;
        const logo =
          html && BRAND_HEADER_RE.test(html)
            ? await getGateLogoByPhone(store, email.gate_phone)
            : null;
        if (html && logo && (logo.mime === 'image/png' || logo.mime === 'image/jpeg')) {
          const brandName = siteName || 'DoorKing Gate Manager';
          html = html.replace(
            BRAND_HEADER_RE,
            renderBrandHeader(brandName, 'gate-logo', logo.logoMode, logo.isBanner),
          );
          attachments = [
            {
              filename: logo.mime === 'image/png' ? 'gate-logo.png' : 'gate-logo.jpg',
              content: logo.bytes,
              contentType: logo.mime,
              cid: 'gate-logo',
              contentDisposition: 'inline',
            },
          ];
        }
      }
      if (gateEmail?.mode === 'smtp' && gateEmail.smtp) {
        const fromHeader = formatFromHeader(
          gateEmail.fromName || siteName || 'DoorKing Gate Manager',
          gateEmail.smtp.fromAddress,
        );
        const deliverGate = opts?.sendGateSmtp ?? ((cfg, msg) => sendViaGateSmtp(cfg, msg, opts));
        await deliverGate(gateEmail.smtp, {
          from: fromHeader,
          ...(gateEmail.replyTo && { replyTo: gateEmail.replyTo }),
          to: email.to_addr,
          subject: email.subject,
          text,
          ...(html !== undefined && { html }),
          ...(attachments && { attachments }),
        });
      } else {
        if (!mailer) throw new Error('Email is not configured on this server');
        const platformAddr = extractEmailAddress(from);
        const displayName = email.gate_phone ? gateEmail?.fromName || siteName : '';
        const fromHeader =
          displayName && platformAddr ? formatFromHeader(displayName, platformAddr) : from;
        await mailer.sendMail({
          from: fromHeader,
          ...(gateEmail?.replyTo && { replyTo: gateEmail.replyTo }),
          to: email.to_addr,
          subject: email.subject,
          text,
          ...(html !== undefined && { html }),
          ...(attachments && { attachments }),
        });
      }
    } catch (err) {
      deliverError = String((err as Error).message || err).slice(0, 300);
    } finally {
      clearInterval(heartbeat);
    }
    let statusPersisted = false;
    try {
      if (deliverError === null) {
        if (await markEmailSent(store, email.id, workerId)) out.sent++;
        statusPersisted = true;
        continue;
      }
      const wait = RETRY_MINUTES[email.attempts];
      const updated =
        wait === undefined
          ? await markEmailFailed(store, email.id, deliverError, workerId)
          : await markEmailRetry(
              store,
              email.id,
              new Date(Date.now() + wait * 60_000),
              deliverError,
              workerId,
            );
      statusPersisted = true;
      if (updated) {
        log(
          `Email ${email.id} (${email.kind}) to ${email.to_addr} not sent${wait === undefined ? ', given up' : `, trying again in ${wait} min`}: ${deliverError}`,
        );
        out.failed++;
      }
    } finally {
      if (!statusPersisted) {
        await run(
          store,
          'UPDATE emails SET locked_until = NULL, locked_by = NULL WHERE id = $1 AND locked_by = $2',
          [email.id, workerId],
        ).catch(() => {});
      }
    }
  }
  return out;
}

/**
 * The most recent emails (without bodies), newest first. Accepts a numeric limit (all emails) or `{ phone?, limit? }`
 * to filter by gate.
 *
 * @param store - Database store handle.
 * @param [opts] - Maximum number of rows, or filter options `{ phone?, limit? }`.
 * @returns Promise resolving to `OutboxEmailInfo[]`.
 */
export async function listEmails(
  store: Store,
  opts: number | { phone?: string; limit?: number } = 100,
): Promise<OutboxEmailInfo[]> {
  const isNumber = typeof opts === 'number';
  const limit = Math.min(200, Math.max(1, Math.trunc(isNumber ? opts : (opts.limit ?? 50))));
  const phoneKey = !isNumber && opts.phone ? phoneDigits(opts.phone) : '';
  const rows = phoneKey
    ? await all<OutboxEmailRow>(
        store,
        `SELECT id, to_addr, subject, kind, category, status, attempts, error, created_at, sent_at
       FROM emails WHERE gate_phone = $1 ORDER BY id DESC LIMIT $2`,
        [phoneKey, limit],
      )
    : await all<OutboxEmailRow>(
        store,
        `SELECT id, to_addr, subject, kind, category, status, attempts, error, created_at, sent_at
       FROM emails ORDER BY id DESC LIMIT $1`,
        [limit],
      );
  return rows.map((row) => ({
    id: Number(row.id),
    to: row.to_addr,
    subject: row.subject,
    kind: row.kind,
    category: row.category ?? null,
    status: row.status,
    attempts: row.attempts,
    error: row.error,
    createdAt: row.created_at,
    sentAt: row.sent_at,
  }));
}

/**
 * The SMTP sender for config.email, or null when email is off (no host).
 *
 * @param cfg - Configuration or settings object.
 * @returns `Mailer | null` result.
 */
export function createMailer(cfg: ServerConfig['email']): Mailer | null {
  if (!cfg.host) return null;
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.security === 'tls',
    requireTLS: cfg.security === 'starttls',
    ignoreTLS: cfg.security === 'none',
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    ...(cfg.user && { auth: { user: cfg.user, pass: cfg.password } }),
  });
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * Escapes HTML special characters (`& < > " '`) for safe interpolation in email templates.
 *
 * @param text - Raw plain text or URL.
 * @returns HTML-escaped string.
 */
export function escapeHtml(text: string): string {
  return String(text).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

const escapeMultiline = (text: string): string => escapeHtml(text).replace(/\r?\n/g, '<br>');

interface EmailAction {
  label: string;
  url: string;
}

interface EmailListItem {
  label?: string;
  text?: string;
  url?: string;
  linkText?: string;
}

export interface HtmlEmailOptions {
  title: string;
  preheader?: string;
  greeting?: string;
  paragraphs: string[];
  callout?: { label?: string; text: string };
  primaryAction?: EmailAction;
  secondaryAction?: EmailAction;
  items?: { heading: string; list: EmailListItem[] };
  note?: string;
  fallbackLinks?: { label: string; url: string }[];
  footer?: string;
  brandName?: string;
  logoCid?: string;
  logoMode?: LogoMode;
  logoIsBanner?: boolean;
}

const BRAND_HEADER_RE = /<!--DK_BRAND_HEADER-->[\s\S]*?<!--\/DK_BRAND_HEADER-->/;

function renderBrandHeader(
  brandName: string,
  logoCid?: string,
  logoMode: LogoMode = 'with_name',
  isBanner = false,
): string {
  if (logoCid) {
    if (isBanner) {
      const img = `<img src="cid:${escapeHtml(logoCid)}" alt="${escapeHtml(brandName)}" height="48" style="max-height:48px;max-width:320px;width:auto;height:auto;display:block;border:0;" />`;
      return `<!--DK_BRAND_HEADER--><tr><td style="background-color:#FFFFFF;border-bottom:3px solid #1F5E94;padding:16px 24px;">${img}</td></tr><!--/DK_BRAND_HEADER-->`;
    }
    const img = `<img src="cid:${escapeHtml(logoCid)}" alt="${escapeHtml(brandName)}" height="32" style="max-height:32px;max-width:160px;width:auto;height:auto;display:inline-block;vertical-align:middle;border:0;" />`;
    const label =
      logoMode === 'replace_name'
        ? ''
        : `<span style="display:inline-block;vertical-align:middle;margin-left:12px;color:#0F172A;font-size:17px;font-weight:700;letter-spacing:0.2px;">${escapeHtml(brandName)}</span>`;
    return `<!--DK_BRAND_HEADER--><tr><td style="background-color:#FFFFFF;border-bottom:3px solid #1F5E94;padding:16px 24px;">${img}${label}</td></tr><!--/DK_BRAND_HEADER-->`;
  }
  return `<!--DK_BRAND_HEADER--><tr><td style="background-color:#1F5E94;padding:18px 24px;color:#FFFFFF;font-size:17px;font-weight:700;letter-spacing:0.2px;">${escapeHtml(brandName)}</td></tr><!--/DK_BRAND_HEADER-->`;
}

/**
 * Renders a responsive table-based HTML email with inline CSS only. All interpolated values are HTML-escaped.
 *
 * @param opts - Structured email content.
 * @returns Complete HTML document string.
 */
export function renderHtmlEmail(opts: HtmlEmailOptions): string {
  const sections: string[] = [];
  sections.push(
    `<h1 style="margin:0 0 16px 0;font-size:20px;line-height:1.3;font-weight:700;color:#0F172A;">${escapeHtml(opts.title)}</h1>`,
  );
  if (opts.greeting) {
    sections.push(
      `<p style="margin:0 0 14px 0;font-size:15px;line-height:1.55;color:#1A202C;">${escapeHtml(opts.greeting)}</p>`,
    );
  }
  for (const para of opts.paragraphs) {
    sections.push(
      `<p style="margin:0 0 14px 0;font-size:15px;line-height:1.55;color:#1A202C;">${escapeMultiline(para)}</p>`,
    );
  }
  if (opts.callout) {
    const labelHtml = opts.callout.label
      ? `<div style="margin:0 0 6px 0;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.4px;color:#1F5E94;">${escapeHtml(opts.callout.label)}</div>`
      : '';
    sections.push(
      `<div style="margin:16px 0;padding:12px 16px;background-color:#F8FAFC;border-left:4px solid #1F5E94;border-radius:4px;font-size:14px;line-height:1.55;color:#334155;">${labelHtml}${escapeMultiline(opts.callout.text)}</div>`,
    );
  }
  if (opts.primaryAction || opts.secondaryAction) {
    const buttons: string[] = [];
    if (opts.primaryAction) {
      buttons.push(
        `<td style="padding:0 10px 10px 0;"><a href="${escapeHtml(opts.primaryAction.url)}" style="display:inline-block;background-color:#1F5E94;color:#FFFFFF;text-decoration:none;font-weight:600;font-size:15px;line-height:1.2;padding:12px 22px;border-radius:6px;border:1.5px solid #1F5E94;">${escapeHtml(opts.primaryAction.label)}</a></td>`,
      );
    }
    if (opts.secondaryAction) {
      buttons.push(
        `<td style="padding:0 10px 10px 0;"><a href="${escapeHtml(opts.secondaryAction.url)}" style="display:inline-block;background-color:#FFFFFF;color:#1F5E94;text-decoration:none;font-weight:600;font-size:15px;line-height:1.2;padding:12px 20px;border-radius:6px;border:1.5px solid #1F5E94;">${escapeHtml(opts.secondaryAction.label)}</a></td>`,
      );
    }
    sections.push(
      `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 8px 0;"><tr>${buttons.join('')}</tr></table>`,
    );
  }
  if (opts.items && opts.items.list.length) {
    const rows = opts.items.list
      .map((item) => {
        const parts: string[] = [];
        if (item.label)
          parts.push(`<strong style="color:#0F172A;">${escapeHtml(item.label)}:</strong>`);
        if (item.url) {
          parts.push(
            `<a href="${escapeHtml(item.url)}" style="color:#1F5E94;text-decoration:underline;font-weight:600;">${escapeHtml(item.linkText || item.url)}</a>`,
          );
        }
        if (item.text) parts.push(escapeMultiline(item.text));
        return `<li style="margin:0 0 8px 0;font-size:14px;line-height:1.5;color:#334155;">${parts.join(' ')}</li>`;
      })
      .join('');
    sections.push(
      `<div style="margin:16px 0 0 0;padding:14px 16px;background-color:#F8F9FB;border:1px solid #E2E8F0;border-radius:8px;">` +
        `<div style="margin:0 0 10px 0;font-size:14px;font-weight:700;color:#0F172A;">${escapeHtml(opts.items.heading)}</div>` +
        `<ul style="margin:0;padding-left:18px;">${rows}</ul>` +
        `</div>`,
    );
  }
  if (opts.note) {
    sections.push(
      `<p style="margin:16px 0 0 0;font-size:13px;line-height:1.5;color:#475569;">${escapeMultiline(opts.note)}</p>`,
    );
  }
  if (opts.fallbackLinks && opts.fallbackLinks.length) {
    const linkRows = opts.fallbackLinks
      .map((link) => {
        const escapedUrl = escapeHtml(link.url);
        const rendered = /^https?:\/\//i.test(link.url)
          ? `<a href="${escapedUrl}" style="color:#1F5E94;text-decoration:underline;word-break:break-all;">${escapedUrl}</a>`
          : `<code style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#334155;word-break:break-all;">${escapedUrl}</code>`;
        return `<div style="margin:0 0 6px 0;"><span style="color:#475569;font-weight:600;">${escapeHtml(link.label)}:</span> ${rendered}</div>`;
      })
      .join('');
    sections.push(
      `<div style="margin:20px 0 0 0;padding-top:14px;border-top:1px solid #E2E8F0;font-size:12px;line-height:1.5;color:#64748B;word-break:break-all;">${linkRows}</div>`,
    );
  }
  const preheaderHtml = opts.preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;font-size:1px;line-height:1px;">${escapeHtml(opts.preheader)}</div>`
    : '';
  const rawBrand = (opts.brandName || '').trim();
  const brandName = rawBrand || 'DoorKing Gate Manager';
  const defaultFooter =
    rawBrand && rawBrand !== 'DoorKing Gate Manager'
      ? `Sent by ${brandName} via DoorKing Gate Manager`
      : 'Sent by DoorKing Gate Manager';
  const footerText = opts.footer || defaultFooter;
  return (
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(opts.title)}</title></head>` +
    `<body style="margin:0;padding:0;background-color:#F8F9FB;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1A202C;">` +
    preheaderHtml +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F8F9FB;width:100%;">` +
    `<tr><td align="center" style="padding:28px 16px;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;background-color:#FFFFFF;border:1px solid #E2E8F0;border-radius:10px;overflow:hidden;">` +
    renderBrandHeader(brandName, opts.logoCid, opts.logoMode, opts.logoIsBanner) +
    `<tr><td style="padding:28px 24px 24px 24px;">${sections.join('')}</td></tr>` +
    `<tr><td style="padding:14px 24px;background-color:#F8FAFC;border-top:1px solid #E2E8F0;font-size:12px;line-height:1.5;color:#64748B;text-align:center;">${escapeHtml(footerText)}</td></tr>` +
    `</table></td></tr></table></body></html>`
  );
}

/** The message templates (plain text + responsive HTML). app: the base URL links point to. */
const SIGN = '\n\n— DoorKing Gate Manager';
const androidInviteLink = (app: string, token: string): string =>
  `doorking://invite?server=${encodeURIComponent(app)}&token=${encodeURIComponent(token)}`;
const resolveAppUrl = (app: string, url?: string): string => {
  const trimmed = String(url || '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('/') ? `${app}${trimmed}` : trimmed;
};

export const messages = {
  verify: (app: string, user: string, token: string) => {
    const url = `${app}/#verify=${token}`;
    return {
      subject: 'Confirm your email address',
      text: `Hello ${user},\n\nPlease confirm this email address for your DoorKing Gate Manager account by opening this link (valid for ${TOKEN_HOURS.verify} hours):\n\n${url}\n\nIf you didn't ask for this, ignore this email.${SIGN}`,
      html: renderHtmlEmail({
        title: 'Confirm your email address',
        preheader: `Confirm your email address within ${TOKEN_HOURS.verify} hours.`,
        greeting: `Hello ${user},`,
        paragraphs: [
          `Please confirm this email address for your DoorKing Gate Manager account. This link is valid for ${TOKEN_HOURS.verify} hours.`,
        ],
        primaryAction: { label: 'Confirm Email Address', url },
        note: "If you didn't ask for this, you can safely ignore this email.",
        fallbackLinks: [{ label: 'Confirmation link', url }],
      }),
    };
  },
  emailChanged: (user: string, next: string) => ({
    subject: 'Your account email is being changed',
    text: `Hello ${user},\n\nSomeone signed in as you asked to change your account's email address to ${next}. It changes once that address is confirmed.\n\nIf this wasn't you, sign in and change your password straight away.${SIGN}`,
    html: renderHtmlEmail({
      title: 'Your account email is being changed',
      greeting: `Hello ${user},`,
      paragraphs: [
        `Someone signed in as you asked to change your account's email address to ${next}. It changes once that address is confirmed.`,
      ],
      callout: {
        label: 'Security notice',
        text: "If this wasn't you, sign in and change your password straight away.",
      },
    }),
  }),
  reset: (app: string, user: string, token: string) => {
    const url = `${app}/#reset=${token}`;
    return {
      subject: 'Reset your password',
      text: `Hello ${user},\n\nTo choose a new password, open this link (valid for ${TOKEN_HOURS.reset} hour, usable once):\n\n${url}\n\nIf you didn't ask for this, ignore this email; your password stays the same.${SIGN}`,
      html: renderHtmlEmail({
        title: 'Reset your password',
        preheader: `Reset your password within ${TOKEN_HOURS.reset} hour.`,
        greeting: `Hello ${user},`,
        paragraphs: [
          `To choose a new password, select the button below. This link is valid for ${TOKEN_HOURS.reset} hour and can be used once.`,
        ],
        primaryAction: { label: 'Reset Password', url },
        note: "If you didn't ask for this, ignore this email; your password stays the same.",
        fallbackLinks: [{ label: 'Reset link', url }],
      }),
    };
  },
  invite: (
    app: string,
    user: string,
    by: string,
    gate: string,
    token: string,
    opts?: { brandName?: string },
  ) => {
    const webUrl = `${app}/#invite=${token}`;
    const appLauncherUrl = `${app}/open-app#invite=${token}`;
    const deepLink = androidInviteLink(app, token);
    const brandName = opts && 'brandName' in opts ? opts.brandName : gate;
    return {
      subject: 'You have been invited to DoorKing Gate Manager',
      text: `Hello,\n\n${by} created an account for you (username: ${user}) with access to ${gate}.\n\nSet up your account by opening this link (valid for ${TOKEN_HOURS.invite} hours):\n\n${webUrl}\n\nOpen in the DoorKing App:\n${appLauncherUrl}\n\nHave the DoorKing Gate Android app installed? Direct app link:\n${deepLink}\n\nThen sign in at ${app}.${SIGN}`,
      html: renderHtmlEmail({
        title: `You're invited to ${gate}`,
        brandName,
        preheader: `${by} invited you to DoorKing Gate Manager for ${gate}.`,
        greeting: 'Hello,',
        paragraphs: [
          `${by} created an account for you (username: ${user}) with access to ${gate}.`,
          `Choose your password to finish setting up your account. This invitation link is valid for ${TOKEN_HOURS.invite} hours.`,
        ],
        primaryAction: { label: 'Set Up Account', url: webUrl },
        secondaryAction: { label: 'Open in DoorKing App', url: appLauncherUrl },
        note: `After setup, you can sign in anytime at ${app}.`,
        fallbackLinks: [
          { label: 'Set up on the web', url: webUrl },
          { label: 'Open in DoorKing App', url: appLauncherUrl },
          { label: 'Direct app link', url: deepLink },
        ],
      }),
    };
  },
  residentInvite: (
    app: string,
    email: string,
    gate: string,
    code: string,
    token: string,
    opts?: { brandName?: string },
  ) => {
    const webUrl = `${app}/#invite=${token}`;
    const appLauncherUrl = `${app}/open-app#invite=${token}`;
    const deepLink = androidInviteLink(app, token);
    const brandName = opts && 'brandName' in opts ? opts.brandName : gate;
    return {
      subject: `Set up your ${gate} Resident Portal`,
      text: `Hello,\n\nYour Resident Portal for ${gate} (Directory Code ${code}) is ready.\n\nSet up your account by opening this link (valid for ${TOKEN_HOURS.invite} hours):\n\n${webUrl}\n\nOpen in the DoorKing App:\n${appLauncherUrl}\n\nHave the DoorKing Gate Android app installed? Direct app link:\n${deepLink}\n\nAfter setting your password, sign in anytime at ${app} using your email address (${email}) or a passkey.\n\nInstall on your phone for quick access & push alerts:\n• iPhone (Safari): open ${app}, tap Share → Add to Home Screen, then open the app icon.\n• Android (Chrome): open ${app}, tap ⋮ → Install app (or install DoorKing Gate from Google Play).\n\nOnce installed, you can turn on Push Notifications and Passkey sign-in under the Account tab.${SIGN}`,
      html: renderHtmlEmail({
        title: `Set up your ${gate} Resident Portal`,
        brandName,
        preheader: `Your Resident Portal for ${gate} (Directory Code ${code}) is ready.`,
        greeting: 'Hello,',
        paragraphs: [
          `Your Resident Portal for ${gate} (Directory Code ${code}) is ready.`,
          `Choose a password to activate your account (valid for ${TOKEN_HOURS.invite} hours). After setup, sign in anytime using ${email} or a passkey.`,
        ],
        primaryAction: { label: 'Set Up Account', url: webUrl },
        secondaryAction: { label: 'Open in DoorKing App', url: appLauncherUrl },
        items: {
          heading: 'Install on your phone for quick access & push alerts',
          list: [
            {
              label: 'iPhone (Safari)',
              text: `Open ${app}, tap Share → Add to Home Screen, then open the app icon.`,
            },
            {
              label: 'Android',
              text: `Open ${app} in Chrome and tap ⋮ → Install app, or install DoorKing Gate from Google Play.`,
            },
          ],
        },
        note: 'Once installed, you can turn on Push Notifications and Passkey sign-in under the Account tab.',
        fallbackLinks: [
          { label: 'Set up on the web', url: webUrl },
          { label: 'Open in DoorKing App', url: appLauncherUrl },
          { label: 'Direct app link', url: deepLink },
        ],
      }),
    };
  },
  welcome: (
    app: string,
    user: string,
    gate: string,
    apps: AppLinks = {},
    opts?: { isResident?: boolean; brandName?: string },
  ) => {
    const isResident = opts?.isResident === true;
    const brandName = opts && 'brandName' in opts ? opts.brandName : gate;
    const appLauncherUrl = `${app}/open-app`;
    const androidPlayUrl = resolveAppUrl(app, apps.androidPlayUrl);
    const androidDownloadUrl = resolveAppUrl(app, apps.androidDownloadUrl);
    const windowsStoreUrl = resolveAppUrl(app, apps.windowsStoreUrl);
    const windowsDownloadUrl = resolveAppUrl(app, apps.windowsDownloadUrl);

    const subject = isResident ? `Welcome to ${gate} Resident Portal` : `Welcome to ${gate}`;
    const intro = isResident
      ? `Your Resident Portal account for ${gate} is all set. You can buzz open the gate, view your entry code, and manage your preferences anytime.`
      : `Your DoorKing Gate Manager account for ${gate} is all set and ready to use.`;

    const textLines: string[] = [
      `Hello ${user},`,
      '',
      intro,
      '',
      `Open DoorKing App: ${appLauncherUrl}`,
      `Open Web App: ${app}`,
      '',
      'Get the DoorKing app on your devices:',
    ];
    const installItems: EmailListItem[] = [];
    if (androidPlayUrl) {
      textLines.push(`• Android (Google Play): ${androidPlayUrl}`);
      installItems.push({
        label: 'Android (Google Play)',
        url: androidPlayUrl,
        linkText: 'Install from Google Play',
      });
    }
    if (androidDownloadUrl) {
      textLines.push(`• Android (Direct APK): ${androidDownloadUrl}`);
      installItems.push({
        label: 'Android (Direct APK)',
        url: androidDownloadUrl,
        linkText: 'Download Android APK',
      });
    }
    if (windowsStoreUrl) {
      textLines.push(`• Windows (Microsoft Store): ${windowsStoreUrl}`);
      installItems.push({
        label: 'Windows (Microsoft Store)',
        url: windowsStoreUrl,
        linkText: 'Get from Microsoft Store',
      });
    }
    if (windowsDownloadUrl) {
      textLines.push(`• Windows (Installer): ${windowsDownloadUrl}`);
      installItems.push({
        label: 'Windows (Installer)',
        url: windowsDownloadUrl,
        linkText: 'Download for Windows',
      });
    }
    textLines.push(
      `• iPhone (Safari): Open ${app} in Safari, then tap Share → Add to Home Screen.`,
    );
    installItems.push({
      label: 'iPhone (Safari)',
      text: `Open ${app} in Safari, then tap Share → Add to Home Screen.`,
    });
    textLines.push(
      '',
      'Tip: Turn on Push Notifications and Passkey sign-in in Settings for faster, more secure access.',
    );

    return {
      subject,
      text: `${textLines.join('\n')}${SIGN}`,
      html: renderHtmlEmail({
        title: subject,
        brandName,
        preheader: `Your account for ${gate} is ready.`,
        greeting: `Hello ${user},`,
        paragraphs: [intro],
        primaryAction: { label: 'Open DoorKing App', url: appLauncherUrl },
        secondaryAction: { label: 'Open Web App', url: app },
        items: { heading: 'Get DoorKing on your devices', list: installItems },
        note: 'Tip: Turn on Push Notifications and Passkey sign-in in Settings for faster, more secure access.',
        fallbackLinks: [
          { label: 'DoorKing App', url: appLauncherUrl },
          { label: 'Web App', url: app },
        ],
      }),
    };
  },
  accessGranted: (
    app: string,
    user: string,
    by: string,
    gate: string,
    role: string,
    opts?: { brandName?: string },
  ) => ({
    subject: `You now have access to ${gate}`,
    text: `Hello ${user},\n\n${by} gave you ${role} access to ${gate}. Sign in at ${app} to open it.${SIGN}`,
    html: renderHtmlEmail({
      title: `Access granted to ${gate}`,
      brandName: opts && 'brandName' in opts ? opts.brandName : gate,
      greeting: `Hello ${user},`,
      paragraphs: [`${by} gave you ${role} access to ${gate}. Sign in to open it.`],
      primaryAction: { label: 'Open DoorKing Gate Manager', url: app },
      fallbackLinks: [{ label: 'Sign in', url: app }],
    }),
  }),
  roleChanged: (
    app: string,
    user: string,
    by: string,
    gate: string,
    role: string,
    opts?: { brandName?: string },
  ) => ({
    subject: `Your access to ${gate} changed`,
    text: `Hello ${user},\n\n${by} changed your access to ${gate} to ${role}. ${app}${SIGN}`,
    html: renderHtmlEmail({
      title: `Your access to ${gate} changed`,
      brandName: opts && 'brandName' in opts ? opts.brandName : gate,
      greeting: `Hello ${user},`,
      paragraphs: [`${by} changed your access to ${gate} to ${role}.`],
      primaryAction: { label: 'Open DoorKing Gate Manager', url: app },
      fallbackLinks: [{ label: 'Open app', url: app }],
    }),
  }),
  accessRemoved: (user: string, by: string, gate: string, opts?: { brandName?: string }) => ({
    subject: `Your access to ${gate} was removed`,
    text: `Hello ${user},\n\n${by} removed your access to ${gate}. If you think this is a mistake, contact one of the gate's admins.${SIGN}`,
    html: renderHtmlEmail({
      title: `Access removed for ${gate}`,
      brandName: opts && 'brandName' in opts ? opts.brandName : gate,
      greeting: `Hello ${user},`,
      paragraphs: [`${by} removed your access to ${gate}.`],
      note: "If you think this is a mistake, contact one of the gate's admins.",
    }),
  }),
  security: (app: string, user: string, what: string) => {
    const when = new Date().toUTCString();
    return {
      subject: `Security alert: ${what}`,
      text: `Hello ${user},\n\n${what} on your DoorKing Gate Manager account (${when}).\n\nIf this wasn't you, sign in at ${app} and change your password, or ask for a password reset.${SIGN}`,
      html: renderHtmlEmail({
        title: 'Security alert',
        preheader: what,
        greeting: `Hello ${user},`,
        paragraphs: [
          `This security event occurred on your DoorKing Gate Manager account on ${when}.`,
        ],
        callout: { label: 'Event', text: what },
        primaryAction: { label: 'Review Account', url: app },
        note: "If this wasn't you, sign in and change your password, or ask for a password reset.",
        fallbackLinks: [{ label: 'DoorKing Gate Manager', url: app }],
      }),
    };
  },
  gateAlert: (
    app: string,
    user: string,
    gate: string,
    what: string,
    detail: string,
    opts?: { brandName?: string },
  ) => ({
    subject: `Gate alert: ${what} (${gate})`,
    text: `Hello ${user},\n\n${what} for ${gate}.\n\n${detail}\n\nOpen the gate at ${app} for details (History, Scheduled Transfers). You get this as a gate admin; turn it off in User Settings.${SIGN}`,
    html: renderHtmlEmail({
      title: `Gate alert: ${what}`,
      brandName: opts && 'brandName' in opts ? opts.brandName : gate,
      preheader: `${what} (${gate})`,
      greeting: `Hello ${user},`,
      paragraphs: [`${what} for ${gate}.`],
      callout: { label: 'Details', text: detail },
      primaryAction: { label: 'Open Gate', url: app },
      note: 'Open the gate for details (History, Scheduled Transfers). You get this as a gate admin; adjust alert preferences in User Settings.',
      fallbackLinks: [{ label: 'DoorKing Gate Manager', url: app }],
    }),
  }),
};
