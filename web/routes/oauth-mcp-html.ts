/**
 * @module web/routes/oauth-mcp-html
 *
 * Self-contained HTML templates for MCP OAuth 2.1 authorization: error pages, same-site `?s=1` hop,
 * DoorKing sign-in (password/passkey/SSO/social), and scoped per-relay consent.
 */
import { escapeHtml } from '../../src/email.ts';
import { WEBAUTHN_CLIENT_JS } from './oauth-alexa-html.ts';

export interface McpHtmlProvider {
  id: string;
  name: string;
}

export interface McpConsentScopeOption {
  scope: string;
  label: string;
  description: string;
  checked: boolean;
}

export interface McpConsentRelayOption {
  relay: number;
  label: string;
  checked: boolean;
}

export interface McpConsentGateOption {
  phone: string;
  siteName: string;
  role: string;
  requireStrongAdmin: boolean;
  relays: McpConsentRelayOption[];
}

export interface McpRedirectDisplay {
  label: string;
  isNonHttps: boolean;
  warning?: string;
}

export type McpStepUpMode = 'strong' | 'standard' | 'none';

export interface McpDeviceCodePageParams {
  csrfToken: string;
  siteName?: string;
  userCode?: string;
  error?: string;
}

export interface McpDeviceResultPageParams {
  approved: boolean;
  clientName?: string;
  siteName?: string;
}

export interface McpConsentPageParams {
  consentId: string;
  nonce: string;
  clientName: string;
  redirectUri?: string | null;
  siteName?: string;
  signedInUser?: string;
  mustChangePassword?: boolean;
  csrfToken?: string;
  scopes?: McpConsentScopeOption[];
  gates?: McpConsentGateOption[];
  allowActivity?: boolean;
  stepUpMode?: McpStepUpMode;
  ssoProviders?: McpHtmlProvider[];
  socialProviders?: McpHtmlProvider[];
  error?: string;
  errorCode?: string;
}

const BASE_STYLES = `
  :root{color-scheme:dark light;--bg:#0f172a;--card:#1e293b;--fg:#e2e8f0;--muted:#94a3b8;--line:#334155;--accent:#2563eb;--accent-fg:#fff;--danger:#ef4444;--warn-bg:#451a03;--warn-fg:#fde68a}
  @media (prefers-color-scheme: light){:root{--bg:#f1f5f9;--card:#fff;--fg:#0f172a;--muted:#475569;--line:#cbd5e1;--warn-bg:#fef3c7;--warn-fg:#92400e}}
  *{box-sizing:border-box}
  [hidden]{display:none!important}
  body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg);margin:0;padding:16px;min-height:100vh;display:flex;align-items:flex-start;justify-content:center}
  .card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:20px;max-width:500px;width:100%;margin-top:8px;box-shadow:0 8px 24px rgba(0,0,0,.18)}
  h1{margin:0 0 6px;font-size:1.25rem;line-height:1.3}
  h2{margin:14px 0 8px;font-size:.95rem;color:var(--fg)}
  p{margin:0 0 12px;font-size:.92rem;line-height:1.45;color:var(--muted)}
  .err{background:rgba(239,68,68,.14);border:1px solid var(--danger);color:var(--fg);border-radius:10px;padding:10px 12px;margin:0 0 12px;font-size:.88rem}
  .warn{background:var(--warn-bg);color:var(--warn-fg);border-radius:10px;padding:10px 12px;margin:0 0 12px;font-size:.86rem;line-height:1.4}
  .dest{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 12px;border:1px solid var(--line);border-radius:10px;margin:0 0 12px;font-size:.85rem;word-break:break-all}
  .badge{font-size:.72rem;font-weight:600;padding:2px 8px;border-radius:999px;border:1px solid var(--line);color:var(--muted)}
  .badge-warn{background:var(--warn-bg);color:var(--warn-fg);border-color:transparent}
  label.field{display:block;margin-bottom:10px;font-size:.86rem;color:var(--muted)}
  input[type=text],input[type=password]{width:100%;padding:10px 12px;margin-top:4px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--fg);font-size:1rem}
  .btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;width:100%;padding:11px 14px;border-radius:10px;border:1px solid transparent;font-size:.95rem;font-weight:600;cursor:pointer;text-decoration:none}
  .btn-primary{background:var(--accent);color:var(--accent-fg)}
  .btn-secondary{background:transparent;border-color:var(--line);color:var(--fg)}
  .btn:disabled{opacity:.55;cursor:not-allowed}
  .stack{display:flex;flex-direction:column;gap:8px}
  .row{display:flex;gap:8px;margin-top:14px}
  .group{border:1px solid var(--line);border-radius:12px;padding:12px;margin-bottom:10px}
  .group-title{font-weight:600;font-size:.95rem;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;gap:8px}
  .check-item{display:flex;align-items:flex-start;gap:10px;padding:8px 0;border-top:1px solid var(--line);font-size:.9rem}
  .check-item:first-of-type{border-top:none}
  .check-item input[type=checkbox]{width:18px;height:18px;margin-top:2px;flex:0 0 auto}
  .check-meta{display:flex;flex-direction:column;gap:2px}
  .check-name{font-weight:600;color:var(--fg)}
  .check-sub{font-size:.8rem;color:var(--muted)}
  .divider{display:flex;align-items:center;gap:10px;margin:14px 0;color:var(--muted);font-size:.8rem}
  .divider::before,.divider::after{content:"";flex:1;border-top:1px solid var(--line)}
  .user-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border:1px solid var(--line);border-radius:10px;margin-bottom:12px;font-size:.88rem}
  .link-btn{background:none;border:none;color:var(--accent);font:inherit;font-weight:600;cursor:pointer;padding:2px 4px}
  .note{font-size:.78rem;color:var(--muted);margin-top:12px;line-height:1.4}
`;

/** Builds the strict per-response CSP header (omits `form-action` so multi-hop OAuth 302 redirects succeed). */
export function mcpOAuthCsp(nonce: string): string {
  return `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'`;
}

/**
 * Formats an OAuth redirect URI showing its full `scheme://host` and flagging non-HTTPS URIs (`H-20`).
 */
export function formatRedirectHost(redirectUri: string): McpRedirectDisplay {
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol === 'https:') {
      return { label: parsed.origin, isNonHttps: false };
    }
    if (parsed.protocol === 'http:') {
      return {
        label: parsed.origin,
        isNonHttps: true,
        warning: 'Non-HTTPS loopback redirect',
      };
    }
    const base = parsed.host ? `${parsed.protocol}//${parsed.host}` : `${parsed.protocol}//`;
    return {
      label: base,
      isNonHttps: true,
      warning: 'Custom app URI scheme (non-HTTPS)',
    };
  } catch {
    return {
      label: redirectUri.slice(0, 80),
      isNonHttps: true,
      warning: 'Non-HTTPS redirect URI',
    };
  }
}

/** Same-site navigation hop so browsers arriving cross-site send `SameSite=Strict` `sid` cookies. */
export function renderMcpSameSiteHop(consentId: string, nonce: string): string {
  const target = `/oauth/consent/${encodeURIComponent(consentId)}?s=1`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="0;url=${escapeHtml(target)}">
<title>Redirecting…</title></head>
<body><script nonce="${escapeHtml(nonce)}">location.replace(${JSON.stringify(target)});</script></body></html>`;
}

export function renderMcpErrorPage(message: string, title = 'Authorization Error'): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} — DoorKing Gate Manager</title>
<style>${BASE_STYLES}</style></head>
<body><main class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body></html>`;
}

function renderRedirectBanner(redirectUri?: string | null): string {
  if (redirectUri === null || redirectUri === undefined) {
    return `<div class="dest"><span class="badge badge-warn">Unverified client name</span><span>Device authorization</span></div>
  <div class="warn">Only continue if you started this sign-in on your device and the code matched. The client name shown above is unverified and supplied by the requesting client.</div>`;
  }
  const display = formatRedirectHost(redirectUri);
  const badge = display.isNonHttps
    ? `<span class="badge badge-warn">${escapeHtml(display.warning || 'Non-HTTPS')}</span>`
    : '';
  return `<div class="dest"><span>Redirecting to <strong>${escapeHtml(display.label)}</strong></span>${badge}</div>`;
}

export function renderMcpDeviceCodePage(params: McpDeviceCodePageParams): string {
  const { csrfToken, siteName = '', userCode = '', error = '' } = params;
  const heading = siteName.trim() || 'DoorKing Gate Manager';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize a device — ${escapeHtml(heading)}</title>
<style>${BASE_STYLES}</style></head>
<body><main class="card">
  <h1>Authorize a device</h1>
  <div class="warn">Only enter a code if you started this sign-in on your device and confirm that the code matches what your device displays. Never enter a code sent to you by someone else. Any client name shown on the next step is unverified.</div>
  ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
  <form method="POST" action="/oauth/device" class="stack" autocomplete="off">
    <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
    <label class="field">Device code
      <input type="text" id="user_code" name="user_code" value="${escapeHtml(userCode)}" placeholder="BCDF-GHJK" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="16" style="font-family:ui-monospace,monospace;letter-spacing:.12em;text-transform:uppercase" required>
    </label>
    <button type="submit" class="btn btn-primary">Continue</button>
  </form>
  <p class="note">Continue to review permissions before granting access to ${escapeHtml(heading)}.</p>
</main></body></html>`;
}

export function renderMcpDeviceResultPage(params: McpDeviceResultPageParams): string {
  const { approved, clientName, siteName = '' } = params;
  const heading = siteName.trim() || 'DoorKing Gate Manager';
  const title = approved ? 'Device Authorized' : 'Authorization Denied';
  const message = approved
    ? clientName
      ? `You authorized ${escapeHtml(clientName)} (unverified client name). You may close this window and return to your device.`
      : 'Authorization complete. You may close this window and return to your device.'
    : 'Access was denied. You may close this window and return to your device.';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} — ${escapeHtml(heading)}</title>
<style>${BASE_STYLES}</style></head>
<body><main class="card"><h1>${escapeHtml(title)}</h1><p>${message}</p></main></body></html>`;
}

export function renderMcpSignInPage(params: McpConsentPageParams): string {
  const {
    consentId,
    nonce,
    clientName,
    redirectUri,
    siteName = '',
    ssoProviders = [],
    socialProviders = [],
    error = '',
  } = params;
  const heading = siteName.trim() || 'DoorKing Gate Manager';
  const returnToPath = `/oauth/consent/${consentId}`;

  const ssoButtons = ssoProviders
    .map(
      (p) =>
        `<button type="button" class="btn btn-secondary sso-btn" data-provider="${escapeHtml(p.id)}">Continue with ${escapeHtml(p.name)}</button>`,
    )
    .join('');
  const socialButtons = socialProviders
    .map(
      (p) =>
        `<button type="button" class="btn btn-secondary social-btn" data-provider="${escapeHtml(p.id)}">Continue with ${escapeHtml(p.name)}</button>`,
    )
    .join('');
  const altSection =
    ssoButtons || socialButtons
      ? `<div class="divider">or</div><div class="stack">${ssoButtons}${socialButtons}</div>`
      : '';

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in to authorize ${escapeHtml(clientName)} — ${escapeHtml(heading)}</title>
<style>${BASE_STYLES}</style></head>
<body><main class="card">
  <h1>Authorize ${escapeHtml(clientName)}</h1>
  ${renderRedirectBanner(redirectUri)}
  <p>Sign in to <strong>${escapeHtml(heading)}</strong> to review the permissions requested by this client.</p>
  <div id="err" class="err"${error ? '' : ' hidden'}>${escapeHtml(error)}</div>
  <form id="pw-form" class="stack" autocomplete="on">
    <label class="field">Username
      <input type="text" id="username" autocomplete="username" autocapitalize="none" required>
    </label>
    <label class="field">Password
      <input type="password" id="password" autocomplete="current-password" required>
    </label>
    <button type="submit" id="pw-btn" class="btn btn-primary">Sign in with password</button>
  </form>
  <div style="margin-top:8px">
    <button type="button" id="passkey-btn" class="btn btn-secondary">Sign in with passkey</button>
  </div>
  ${altSection}
</main>
<script nonce="${escapeHtml(nonce)}">
(function(){
  const consentUrl = ${JSON.stringify(returnToPath)};
  const errEl = document.getElementById('err');
  function showErr(msg){ errEl.textContent = msg; errEl.hidden = false; }
  function clearErr(){ errEl.hidden = true; errEl.textContent = ''; }
  function setReturnCookie(){
    const sec = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = 'dk_return_to=' + encodeURIComponent(consentUrl) + '; Path=/; Max-Age=600; SameSite=Lax' + sec;
  }
  ${WEBAUTHN_CLIENT_JS}
  document.getElementById('pw-form').addEventListener('submit', async function(e){
    e.preventDefault();
    clearErr();
    const btn = document.getElementById('pw-btn');
    btn.disabled = true;
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user: document.getElementById('username').value.trim(),
          password: document.getElementById('password').value,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { showErr(data.error || 'Sign-in failed.'); btn.disabled = false; return; }
      location.replace(consentUrl + '?s=1');
    } catch {
      showErr('Could not reach the server. Please try again.');
      btn.disabled = false;
    }
  });
  const pkBtn = document.getElementById('passkey-btn');
  if (pkBtn) {
    if (!window.PublicKeyCredential) { pkBtn.hidden = true; }
    pkBtn.addEventListener('click', async function(){
      clearErr();
      pkBtn.disabled = true;
      try {
        const optRes = await fetch('/api/passkey/options', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        const optData = await optRes.json().catch(() => ({}));
        if (!optRes.ok) { showErr(optData.error || 'Passkey sign-in unavailable.'); pkBtn.disabled = false; return; }
        const opts = optData.options || optData;
        const cred = await getWebAuthnAssertion(opts);
        if (!cred) { showErr('Passkey sign-in was cancelled.'); pkBtn.disabled = false; return; }
        const finRes = await fetch('/api/passkey/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ response: serializeAssertion(cred) }),
        });
        const finData = await finRes.json().catch(() => ({}));
        if (!finRes.ok) { showErr(finData.error || 'Passkey sign-in failed.'); pkBtn.disabled = false; return; }
        location.replace(consentUrl + '?s=1');
      } catch {
        showErr('Passkey sign-in failed or was cancelled.');
        pkBtn.disabled = false;
      }
    });
  }
  async function startExternal(url, providerId){
    clearErr();
    setReturnCookie();
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: providerId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.url) { showErr(data.error || 'Could not start sign-in.'); return; }
      location.assign(data.url);
    } catch {
      showErr('Could not reach the sign-in provider.');
    }
  }
  document.querySelectorAll('.sso-btn').forEach(btn => {
    btn.addEventListener('click', () => startExternal('/api/sso/start', btn.dataset.provider || ''));
  });
  document.querySelectorAll('.social-btn').forEach(btn => {
    btn.addEventListener('click', () => startExternal('/api/social/start', btn.dataset.provider || ''));
  });
})();
</script></body></html>`;
}

export function renderMcpConsentPage(params: McpConsentPageParams): string {
  const {
    consentId,
    nonce,
    clientName,
    redirectUri,
    siteName = '',
    signedInUser = '',
    mustChangePassword = false,
    csrfToken = '',
    scopes = [],
    gates = [],
    allowActivity = false,
    stepUpMode = 'none',
    error = '',
    errorCode = '',
  } = params;
  const heading = siteName.trim() || 'DoorKing Gate Manager';
  const consentUrl = `/oauth/consent/${consentId}`;

  const activityCheckbox = scopes.some((s) => s.scope === 'doorking:portal')
    ? `<label class="check-item">
          <input type="checkbox" name="allowActivity" value="1"${allowActivity ? ' checked' : ''}>
          <span class="check-meta">
            <span class="check-name">View gate activity</span>
            <span class="check-sub">Allow reading recent entry and portal activity logs.</span>
          </span>
        </label>`
    : '';
  const scopeSection = scopes.length
    ? `<section class="group">
        <div class="group-title"><span>Permissions</span></div>
        ${scopes
          .map(
            (s) => `<label class="check-item">
          <input type="checkbox" name="scope" value="${escapeHtml(s.scope)}"${s.checked ? ' checked' : ''}>
          <span class="check-meta">
            <span class="check-name">${escapeHtml(s.label)}</span>
            <span class="check-sub">${escapeHtml(s.description)}</span>
          </span>
        </label>`,
          )
          .join('')}
        ${activityCheckbox}
      </section>`
    : '';

  const gateCards = gates
    .map((g) => {
      const strongBadge = g.requireStrongAdmin
        ? '<span class="badge badge-warn">Passkey / MFA required</span>'
        : '';
      const relayRows = g.relays
        .map(
          (r) => `<label class="check-item">
        <input type="checkbox" name="relay" value="${escapeHtml(`${g.phone}:${r.relay}`)}"${r.checked ? ' checked' : ''}>
        <span class="check-meta">
          <span class="check-name">${escapeHtml(r.label)}</span>
          <span class="check-sub">Relay ${escapeHtml(String(r.relay))}</span>
        </span>
      </label>`,
        )
        .join('');
      return `<section class="group">
        <div class="group-title">
          <span>${escapeHtml(g.siteName || g.phone)}</span>
          <span style="display:flex;gap:6px;align-items:center">${strongBadge}<span class="badge">${escapeHtml(g.role)}</span></span>
        </div>
        ${relayRows || '<p class="note" style="margin:4px 0 0">No openable relays on this gate.</p>'}
      </section>`;
    })
    .join('');

  const bodySection = mustChangePassword
    ? '<div class="warn">Please sign in to DoorKing Gate Manager and choose a new password before authorizing this client.</div>'
    : !scopes.length
      ? '<div class="warn">No requested permissions are available for this account.</div>'
      : `${scopeSection}${gates.length ? `<h2>Entrances</h2>${gateCards}` : '<div class="warn">No gates on this account are available for this request.</div>'}`;

  const showStepUp = stepUpMode !== 'none' && !mustChangePassword;
  const allowPasswordFallback = stepUpMode === 'standard';
  const stepUpMessage =
    stepUpMode === 'strong'
      ? 'Strong authentication (passkey or MFA SSO) is required to approve staging or physical control for protected gates.'
      : "Confirm it's you (passkey or password) to approve staging or physical control.";
  const stepUpPwSection = allowPasswordFallback
    ? `<div id="step-up-pw-wrap" class="stack" style="margin-top:8px" hidden>
      <label class="field" style="margin-bottom:0">Password
        <input type="password" id="step-up-pw" autocomplete="current-password">
      </label>
      <button type="button" id="step-up-pw-btn" class="btn btn-primary">Confirm with password</button>
    </div>`
    : '';
  const stepUpSection = showStepUp
    ? `<div id="step-up-box" class="warn">
    <div>${escapeHtml(stepUpMessage)}</div>
    <div id="step-up-err" class="err" style="margin-top:8px" hidden></div>
    <button type="button" id="step-up-btn" class="btn btn-secondary" style="margin-top:8px">${allowPasswordFallback ? "Confirm it's you" : 'Verify with passkey'}</button>
    ${stepUpPwSection}
  </div>`
    : '';

  const stepUpPwScript = allowPasswordFallback
    ? `const suPwWrap = document.getElementById('step-up-pw-wrap');
  const suPw = document.getElementById('step-up-pw');
  const suPwBtn = document.getElementById('step-up-pw-btn');
  function showPwFallback(){ suBtn.hidden = true; suPwWrap.hidden = false; suPw.focus(); }
  async function submitStepUpPw(){
    clearSuErr();
    const pw = suPw.value;
    if (!pw) { showSuErr('Enter your password.'); return; }
    suPwBtn.disabled = true;
    try {
      const res = await fetch('/api/me/step-up', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: pw }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { showSuErr(data.error || 'Confirmation failed.'); suPwBtn.disabled = false; return; }
      stepUpDone();
    } catch {
      showSuErr('Could not reach the server. Please try again.');
      suPwBtn.disabled = false;
    }
  }
  suPwBtn.addEventListener('click', submitStepUpPw);
  suPw.addEventListener('keydown', function(e){
    if (e.key === 'Enter') { e.preventDefault(); submitStepUpPw(); }
  });`
    : '';

  const stepUpScript = showStepUp
    ? `${WEBAUTHN_CLIENT_JS}
  const suBtn = document.getElementById('step-up-btn');
  const suErr = document.getElementById('step-up-err');
  function showSuErr(msg){ suErr.textContent = msg; suErr.hidden = false; }
  function clearSuErr(){ suErr.hidden = true; suErr.textContent = ''; }
  function stepUpDone(){
    const box = document.getElementById('step-up-box');
    if (box) box.remove();
    document.querySelectorAll('.err[data-code$="_REQUIRED"]').forEach(el => el.remove());
    const approveBtn = document.getElementById('approve-btn');
    if (approveBtn && !approveBtn.disabled) approveBtn.focus();
  }
  ${stepUpPwScript}
  suBtn.addEventListener('click', async function(){
    clearSuErr();
    suBtn.disabled = true;
    try {
      const optRes = await fetch('/api/me/step-up/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const optData = await optRes.json().catch(() => ({}));
      ${allowPasswordFallback ? 'if (optRes.status === 409 || optRes.status === 400) { showPwFallback(); return; }' : ''}
      if (!optRes.ok) { showSuErr(optData.error || 'Passkey verification is unavailable.'); suBtn.disabled = false; return; }
      if (!window.PublicKeyCredential) { ${allowPasswordFallback ? 'showPwFallback(); return;' : "showSuErr('Passkey verification is unavailable in this browser.'); suBtn.disabled = false; return;"} }
      const opts = optData.options || optData;
      const cred = await getWebAuthnAssertion(opts);
      if (!cred) { showSuErr('Verification was cancelled.'); suBtn.disabled = false; return; }
      const finRes = await fetch('/api/me/step-up', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ response: serializeAssertion(cred) }),
      });
      const finData = await finRes.json().catch(() => ({}));
      if (!finRes.ok) { showSuErr(finData.error || 'Verification failed.'); suBtn.disabled = false; return; }
      stepUpDone();
    } catch {
      showSuErr('Verification failed or was cancelled.');
      suBtn.disabled = false;
    }
  });`
    : '';

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize ${escapeHtml(clientName)} — ${escapeHtml(heading)}</title>
<style>${BASE_STYLES}</style></head>
<body><main class="card">
  <h1>Authorize ${escapeHtml(clientName)}</h1>
  ${renderRedirectBanner(redirectUri)}
  <div class="user-bar">
    <span>Signed in as <strong>${escapeHtml(signedInUser)}</strong></span>
    <button type="button" id="switch-btn" class="link-btn">Switch account</button>
  </div>
  ${error ? `<div class="err"${errorCode ? ` data-code="${escapeHtml(errorCode)}"` : ''}>${escapeHtml(error)}</div>` : ''}
  ${stepUpSection}
  <p>Choose which permissions and entrances <strong>${escapeHtml(clientName)}</strong> may access.</p>
  <form method="POST" action="/oauth/approve">
    <input type="hidden" name="consentId" value="${escapeHtml(consentId)}">
    <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
    ${bodySection}
    <div class="row">
      <button type="submit" name="decision" value="deny" class="btn btn-secondary">Deny</button>
      <button type="submit" id="approve-btn" name="decision" value="approve" class="btn btn-primary"${mustChangePassword || !scopes.length ? ' disabled' : ''}>Approve</button>
    </div>
  </form>
  <p class="note">You can revoke access at any time from DoorKing Gate Manager account settings.</p>
</main>
<script nonce="${escapeHtml(nonce)}">
(function(){
  const consentUrl = ${JSON.stringify(consentUrl)};
  const btn = document.getElementById('switch-btn');
  if (btn) {
    btn.addEventListener('click', async function(){
      btn.disabled = true;
      try { await fetch('/api/session', { method: 'DELETE' }); } catch {}
      location.replace(consentUrl + '?s=1');
    });
  }
  ${stepUpScript}
})();
</script></body></html>`;
}
