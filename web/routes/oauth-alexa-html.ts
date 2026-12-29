/**
 * @module web/routes/oauth-alexa-html
 *
 * Self-contained mobile-WebView HTML templates for Alexa Smart Home v3 OAuth 2.0 Account Linking:
 * error pages, same-site `?s=1` hop, DoorKing sign-in (password/passkey/SSO/social), and per-relay consent.
 */
import { sanitizeAlexaFriendlyName } from '../../src/alexa-endpoints.ts';
import { escapeHtml } from '../../src/email.ts';
import type { AlexaGateAuthorization } from '../context.ts';

export interface AlexaHtmlProvider {
  id: string;
  name: string;
}

export interface AlexaConsentPageParams {
  consentId: string;
  nonce: string;
  siteName?: string;
  signedInUser?: string;
  mustChangePassword?: boolean;
  csrfToken?: string;
  hasPhysicalScope?: boolean;
  stepUpActive?: boolean;
  gates?: AlexaGateAuthorization[];
  ssoProviders?: AlexaHtmlProvider[];
  socialProviders?: AlexaHtmlProvider[];
  error?: string;
}

export const WEBAUTHN_CLIENT_JS = `function b64uToBuf(s){
    const pad = s.replace(/-/g,'+').replace(/_/g,'/');
    const bin = atob(pad + '='.repeat((4 - pad.length % 4) % 4));
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return buf;
  }
  function bufToB64u(b){
    const bytes = new Uint8Array(b);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
  }
  function serializeAssertion(cred){
    return {
      id: cred.id,
      rawId: bufToB64u(cred.rawId),
      type: cred.type,
      response: {
        authenticatorData: bufToB64u(cred.response.authenticatorData),
        clientDataJSON: bufToB64u(cred.response.clientDataJSON),
        signature: bufToB64u(cred.response.signature),
        userHandle: cred.response.userHandle ? bufToB64u(cred.response.userHandle) : null,
      },
    };
  }
  async function getWebAuthnAssertion(opts){
    const pub = {
      challenge: b64uToBuf(opts.challenge),
      rpId: opts.rpId,
      timeout: opts.timeout,
      userVerification: opts.userVerification,
      allowCredentials: (opts.allowCredentials || []).map(c => ({
        type: c.type, id: b64uToBuf(c.id), transports: c.transports
      })),
    };
    return navigator.credentials.get({ publicKey: pub });
  }`;

const BASE_STYLES = `
  :root{color-scheme:dark light;--bg:#0f172a;--card:#1e293b;--fg:#e2e8f0;--muted:#94a3b8;--line:#334155;--accent:#2563eb;--accent-fg:#fff;--danger:#ef4444;--warn-bg:#451a03;--warn-fg:#fde68a}
  @media (prefers-color-scheme: light){:root{--bg:#f1f5f9;--card:#fff;--fg:#0f172a;--muted:#475569;--line:#cbd5e1;--warn-bg:#fef3c7;--warn-fg:#92400e}}
  *{box-sizing:border-box}
  [hidden]{display:none!important}
  body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg);margin:0;padding:16px;min-height:100vh;display:flex;align-items:flex-start;justify-content:center}
  .card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:20px;max-width:460px;width:100%;margin-top:8px;box-shadow:0 8px 24px rgba(0,0,0,.18)}
  h1{margin:0 0 6px;font-size:1.25rem;line-height:1.3}
  p{margin:0 0 12px;font-size:.92rem;line-height:1.45;color:var(--muted)}
  .err{background:rgba(239,68,68,.14);border:1px solid var(--danger);color:var(--fg);border-radius:10px;padding:10px 12px;margin:0 0 12px;font-size:.88rem}
  .warn{background:var(--warn-bg);color:var(--warn-fg);border-radius:10px;padding:10px 12px;margin:0 0 12px;font-size:.86rem;line-height:1.4}
  label.field{display:block;margin-bottom:10px;font-size:.86rem;color:var(--muted)}
  input[type=text],input[type=password]{width:100%;padding:10px 12px;margin-top:4px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--fg);font-size:1rem}
  .btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;width:100%;padding:11px 14px;border-radius:10px;border:1px solid transparent;font-size:.95rem;font-weight:600;cursor:pointer;text-decoration:none}
  .btn-primary{background:var(--accent);color:var(--accent-fg)}
  .btn-secondary{background:transparent;border-color:var(--line);color:var(--fg)}
  .btn:disabled{opacity:.55;cursor:not-allowed}
  .stack{display:flex;flex-direction:column;gap:8px}
  .row{display:flex;gap:8px;margin-top:14px}
  .gate{border:1px solid var(--line);border-radius:12px;padding:12px;margin-bottom:10px}
  .gate-title{font-weight:600;font-size:.95rem;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;gap:8px}
  .badge{font-size:.72rem;font-weight:600;padding:2px 8px;border-radius:999px;border:1px solid var(--line);color:var(--muted)}
  .relay-item{display:flex;align-items:flex-start;gap:10px;padding:8px 0;border-top:1px solid var(--line);font-size:.9rem}
  .relay-item:first-of-type{border-top:none}
  .relay-item input[type=checkbox]{width:18px;height:18px;margin-top:2px;flex:0 0 auto}
  .relay-meta{display:flex;flex-direction:column;gap:2px}
  .relay-name{font-weight:600;color:var(--fg)}
  .relay-sub{font-size:.8rem;color:var(--muted)}
  .divider{display:flex;align-items:center;gap:10px;margin:14px 0;color:var(--muted);font-size:.8rem}
  .divider::before,.divider::after{content:"";flex:1;border-top:1px solid var(--line)}
  .user-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border:1px solid var(--line);border-radius:10px;margin-bottom:12px;font-size:.88rem}
  .link-btn{background:none;border:none;color:var(--accent);font:inherit;font-weight:600;cursor:pointer;padding:2px 4px}
  .note{font-size:.78rem;color:var(--muted);margin-top:12px;line-height:1.4}
`;

/** Builds the strict per-response CSP header for Alexa OAuth HTML (omits `form-action` so 302 redirects to Amazon succeed). */
export function alexaOAuthCsp(nonce: string): string {
  return `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'`;
}

/** Same-site navigation hop so browsers arriving cross-site send `SameSite=Strict` `sid` cookies. */
export function renderAlexaSameSiteHop(consentId: string, nonce: string): string {
  const target = `/api/oauth/alexa/consent/${encodeURIComponent(consentId)}?s=1`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="0;url=${escapeHtml(target)}">
<title>Redirecting…</title></head>
<body><script nonce="${escapeHtml(nonce)}">location.replace(${JSON.stringify(target)});</script></body></html>`;
}

export function renderAlexaErrorPage(message: string, title = 'Account Linking Error'): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} — DoorKing Gate Manager</title>
<style>${BASE_STYLES}</style></head>
<body><main class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body></html>`;
}

export function renderAlexaSignInPage(params: AlexaConsentPageParams): string {
  const {
    consentId,
    nonce,
    siteName = '',
    ssoProviders = [],
    socialProviders = [],
    error = '',
  } = params;
  const heading = siteName.trim() || 'DoorKing Gate Manager';
  const returnToPath = `/api/oauth/alexa/consent/${consentId}`;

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
<title>Sign in to link Amazon Alexa — ${escapeHtml(heading)}</title>
<style>${BASE_STYLES}</style></head>
<body><main class="card">
  <h1>Link Amazon Alexa</h1>
  <p>Sign in to <strong>${escapeHtml(heading)}</strong> to choose which entrances Alexa may unlock.</p>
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
  <p class="note">For security, Alexa voice unlock uses a 4-digit PIN managed in the Alexa app. No phone numbers or entry codes are sent to Amazon.</p>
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

export function renderAlexaConsentPage(params: AlexaConsentPageParams): string {
  const {
    consentId,
    nonce,
    siteName = '',
    signedInUser = '',
    mustChangePassword = false,
    csrfToken = '',
    hasPhysicalScope = false,
    stepUpActive = false,
    gates = [],
    error = '',
  } = params;
  const heading = siteName.trim() || 'DoorKing Gate Manager';
  const consentUrl = `/api/oauth/alexa/consent/${consentId}`;

  let anySelectable = false;
  let anyStaffEligible = false;
  let anyStaffNeedsStepUp = false;
  const gateCards = gates
    .map((gate) => {
      const roleLabel = gate.actuationPath === 'staff' ? 'Staff control' : 'Resident portal';
      const relayRows = gate.relays
        .map((r) => {
          const staffNeedsStepUp =
            gate.actuationPath === 'staff' && r.eligible && hasPhysicalScope && !stepUpActive;
          if (staffNeedsStepUp) anyStaffNeedsStepUp = true;
          const canSelect = r.eligible && !staffNeedsStepUp;
          if (canSelect) {
            anySelectable = true;
            if (gate.actuationPath === 'staff') anyStaffEligible = true;
          }
          const value = `${gate.phone}:${r.relay}`;
          const note = staffNeedsStepUp
            ? 'Recent passkey or password confirmation is required for staff voice control.'
            : r.disabledMessage
              ? r.disabledMessage
              : `Alexa name: "${r.friendlyName}"`;
          return `<label class="relay-item">
            <input type="checkbox" name="relay" value="${escapeHtml(value)}"${canSelect ? ' checked' : ' disabled'}>
            <span class="relay-meta">
              <span class="relay-name">${escapeHtml(r.friendlyName)}</span>
              <span class="relay-sub">${escapeHtml(note)}</span>
            </span>
          </label>`;
        })
        .join('');
      return `<section class="gate">
        <div class="gate-title">
          <span>${escapeHtml(sanitizeAlexaFriendlyName(gate.siteName))}</span>
          <span class="badge">${escapeHtml(roleLabel)}</span>
        </div>
        ${relayRows}
      </section>`;
    })
    .join('');

  const bodySection = mustChangePassword
    ? `<div class="warn">Please sign in to DoorKing Gate Manager and choose a new password before linking Amazon Alexa.</div>`
    : gates.length === 0
      ? `<div class="warn">No gates on this account are currently eligible for Amazon Alexa access.</div>`
      : gateCards;

  const showStepUp = anyStaffNeedsStepUp && !mustChangePassword;
  const stepUpSection = showStepUp
    ? `<div id="step-up-box" class="warn">
    <div>Confirm it's you to authorize staff entrance control.</div>
    <div id="step-up-err" class="err" style="margin-top:8px" hidden></div>
    <button type="button" id="step-up-btn" class="btn btn-secondary" style="margin-top:8px">Confirm it's you</button>
    <div id="step-up-pw-wrap" class="stack" style="margin-top:8px" hidden>
      <label class="field" style="margin-bottom:0">Password
        <input type="password" id="step-up-pw" autocomplete="current-password">
      </label>
      <button type="button" id="step-up-pw-btn" class="btn btn-primary">Confirm with password</button>
    </div>
  </div>`
    : '';

  const stepUpScript = showStepUp
    ? `${WEBAUTHN_CLIENT_JS}
  const suBtn = document.getElementById('step-up-btn');
  const suErr = document.getElementById('step-up-err');
  const suPwWrap = document.getElementById('step-up-pw-wrap');
  const suPw = document.getElementById('step-up-pw');
  const suPwBtn = document.getElementById('step-up-pw-btn');
  function showSuErr(msg){ suErr.textContent = msg; suErr.hidden = false; }
  function clearSuErr(){ suErr.hidden = true; suErr.textContent = ''; }
  function showPwFallback(){ suBtn.hidden = true; suPwWrap.hidden = false; suPw.focus(); }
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
      if (optRes.status === 409 || optRes.status === 400) { showPwFallback(); return; }
      if (!optRes.ok) { showSuErr(optData.error || 'Could not start confirmation.'); suBtn.disabled = false; return; }
      if (!window.PublicKeyCredential) { showSuErr('Passkey confirmation is unavailable in this browser.'); suBtn.disabled = false; return; }
      const opts = optData.options || optData;
      const cred = await getWebAuthnAssertion(opts);
      if (!cred) { showSuErr('Confirmation was cancelled.'); suBtn.disabled = false; return; }
      const finRes = await fetch('/api/me/step-up', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ response: serializeAssertion(cred) }),
      });
      const finData = await finRes.json().catch(() => ({}));
      if (!finRes.ok) { showSuErr(finData.error || 'Confirmation failed.'); suBtn.disabled = false; return; }
      location.replace(consentUrl + '?s=1');
    } catch {
      showSuErr('Confirmation failed or was cancelled.');
      suBtn.disabled = false;
    }
  });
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
      location.replace(consentUrl + '?s=1');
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

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize Amazon Alexa — ${escapeHtml(heading)}</title>
<style>${BASE_STYLES}</style></head>
<body><main class="card">
  <h1>Authorize Amazon Alexa</h1>
  <div class="user-bar">
    <span>Signed in as <strong>${escapeHtml(signedInUser)}</strong></span>
    <button type="button" id="switch-btn" class="link-btn">Switch account</button>
  </div>
  ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
  ${stepUpSection}
  <p>Select the entrances Amazon Alexa may discover and unlock (momentary pulse only; lock commands never pulse the gate).</p>
  <form method="POST" action="/api/oauth/alexa/approve">
    <input type="hidden" name="consentId" value="${escapeHtml(consentId)}">
    <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
    ${anyStaffEligible ? '<input type="hidden" name="allowStaffPhysical" value="1">' : ''}
    ${bodySection}
    <div class="row">
      <button type="submit" name="decision" value="deny" class="btn btn-secondary">Deny</button>
      <button type="submit" name="decision" value="approve" class="btn btn-primary"${mustChangePassword || !anySelectable ? ' disabled' : ''}>Approve</button>
    </div>
  </form>
  <p class="note">Only the entrance names shown above, opaque endpoint IDs, and relay state/timing are shared with Amazon. Gate phone numbers, directory data, and entry codes are never sent.</p>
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
