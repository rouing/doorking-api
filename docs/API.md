# REST API

Every action in the web page goes through this API. Scripts and other systems use it with a gate's **API key**
(below); the routes are defined in `web/routes/` (one file per area) and joined in order by `createRoutes` in `web/modules.ts`.

**OpenAPI:** all 143 `/api/*` paths (182 operations: public, user, API-key, and `webOnly`) are described in [`openapi.json`](openapi.json) (OpenAPI 3.1), served at
`GET /api/openapi.json` and browsable at **`/api/docs`** (Swagger UI: **Authorize** with a key or session, then **Try it out**).
Both are public; they contain no data. A test keeps `docs/openapi.json` in step with `ROUTES` (every `/api/*` route, method, scope, and `webOnly` flag); update `docs/openapi.json` with any route change.

## Conventions

- **Address:** `http://localhost:8080/api` (`server.port`). The server listens on `127.0.0.1` only; with
  `server.publicHost` (and verified per-gate custom domains in `gate_domains`) behind the HTTPS proxy, also `https://<name>/api`.
- **Host and Origin:** requests must use host `localhost:<port>`, `127.0.0.1:<port>`, an internal host in `server.internalHosts` (`INTERNAL_HOSTS`), `server.publicHost`, or a verified gate custom domain in `gate_domains`
  (403 `Forbidden host` otherwise). Non-GET requests whose `Origin` header isn't `http://localhost:<port>`,
  `http://127.0.0.1:<port>`, or `https://<allowed public or verified gate host>` get 403 `Forbidden origin`. WebAuthn RP ID / origin checks and OIDC callback URLs (`/api/sso/<id>/callback`) dynamically honor the active allowed public or verified gate request host. When a request arrives on a verified per-gate custom domain (for example `community.example.org`), sign-in branding, initial session gate selection, and SSO discovery/start are automatically scoped to that gate.
- **Bodies:** `POST` and `PUT` need `Content-Type: application/json` (415 otherwise). The body must be a JSON
  object of at most 10,000 bytes by default, or up to the route-specific limit on `PUT /api/gates/{phone}/logo` (1.5 MB) and `POST /api/gates/{phone}/residents/import` (256 KB) (400 `Bad JSON` / `The body must be a JSON object`, 413 `Request body too large`).
- **API keys (scripts):** send `Authorization: Bearer <key>`. A key is created by a gate admin under System
  Settings → API keys (or `POST /api-keys` below), shown once, and belongs to **one gate**, not to a person. It
  works only on that gate's non-`webOnly` routes (`/api/gates/{phone}/…`) and `GET /api/key-info`, with its own role (`admin`, `editor`, or `readonly`) and optional granular `scopes?: ApiKeyScope[]` (`gate:read`, `directory:read`, `directory:write`, `transactions:read`, `insights:read`, `history:read`, `settings:read`, `settings:write`, `gate:pull`, `gate:send`, `relays:read`, `relays:trigger`, `schedules:read`, `schedules:write`, `cameras:read`, `cameras:write`), until it
  expires or is revoked. Routes marked **web only** below (gate login, gate users, API keys, webhooks, branding/domain/email/SSO mutations, admin review queues, deleting the gate's
  data, leaving the gate) and every route outside the gate (except `GET /api/key-info`) refuse keys (403). A wrong, expired or revoked key gets
  401. When a request carries an `Authorization` header, no cookie session is used. History records key actions as
  `api:<key name>`.
- **Web page sign-in:** `POST /api/session` (local account) sets the `sid` cookie (HttpOnly, SameSite=Strict; plus
  Secure through the public name), sent with every later call. A web session ends after **30 minutes idle** (`security.sessionIdleMinutes`, max `sessionMaxHours`: 168 h) or on
  sign-out; native sessions (`X-Client-Auth: bearer`, returning `sessionToken: "dks_<64-hex>"`, or delegated MCP sessions from `POST /api/session/mint-bearer`) use `security.nativeSessionIdleDays` (default 90 days) and `nativeSessionMaxDays` (default 365 days). Every session carries `auth_class: 'full' | 'social_resident'`: consumer social sign-in (`/api/social/*`) always creates a `'social_resident'` session (`strong_at = NULL`, `accountSecurityLocked = true`) restricted to Resident Portal endpoints on gates where the user has a portal unit and `residentPortal.allowSocialLogin !== false` (all `/api/gates/*` staff routes and account security mutations return 403). Delegated MCP sessions carry a server-enforced `mcpGrant` (`clientName`, `scopes` in `doorking:read` | `doorking:portal` | `doorking:stage` | `doorking:physical`, per-gate `relays`, `allowActivity`, and optional `origin`): every request is checked against the route's required MCP scope (`mcpGrantRefusal`), per-relay/activity portal checks, and is blocked from `/api/me/*` or minting further sessions (403); a `'social_resident'` session can only mint `scopes: ["doorking:portal"]`. Sessions survive a server restart.
- **Gate routes** are under `/api/gates/{phone}`; the signed-in user needs a role on `{phone}`, or the key must be
  that gate's (404 / 403 otherwise).
- **Background jobs & foreground SSE:** pulls and sends return 202 and run in the background; poll `GET .../job` or subscribe to the foreground Server-Sent Events stream (`GET /api/gates/{phone}/events` or `GET /api/portal/gates/{phone}/events`, each sending `: keepalive` comments every 25s, re-verifying session/key and gate/portal access every 4th keepalive tick (~100s), and closing immediately on access or user revocation). One gate connection runs at a time per DKS account (409 while one is running). When FCM is configured, the server also coalesces and dispatches a normal-priority silent data push (`type: "gate_sync"`, `collapse_key: "gate-sync-<phone>"`) on job completion (`job_done`), live relay changes (`relay_changed`), and buzz completion (`buzz_done`).
- **Errors:** `{ "error": "message" }` with the status below.

| Status | Meaning |
|---|---|
| 400 | invalid input |
| 401 | not signed in, or DKS Cloud refused the sign-in |
| 403 | wrong host or origin, read-only user on an admin route, wrong setup code, or `{ mustChangePassword: true }` |
| 404 | not found (gate, directory code, schedule, file, …) |
| 405 | wrong method (with an `Allow` header) |
| 409 | conflict (a gate connection or snapshot run is running, duplicate entry code, revert refused, …) |
| 413 | request body over 10,000 bytes (or route-specific limit: 1.5 MB on `PUT /logo`, 256 KB on `POST /residents/import`) |
| 415 | `POST`/`PUT` without a JSON content type |
| 429 | too many failed sign-ins within 15 minutes: 5 for a user name from one client address, 20 from one address, or 50 for a user name from any address; 30 passkey or single sign-on sign-in starts from one address |
| 500 | unexpected server error (a fixed message; the details are only in the server log) |
| 502 | DKS Cloud or the camera recorder failed |

### Access levels

Each route has one of these access levels (the `scope` in `ROUTES`):

| Level | Who may call it |
|---|---|
| public | anyone |
| user | any signed-in user |
| gate | signed in with any role on the gate in `{phone}` (**admin**, **editor** or **read only**); 404 otherwise |
| gate-editor | signed in with the **admin** or **editor** role on that gate, or an **admin** or **editor** API key of that gate; 403 otherwise |
| gate-admin | signed in with the **admin** role on that gate, or an **admin** API key of that gate; 403 "Only a gate admin can do this" otherwise |
| gate-resident | signed in with Resident Portal access (or **admin** role) on that gate; 403 otherwise |

**web only**: refused for API keys whatever their role: everything under "Session and gate list", "Gate login, users
and API keys", plus `POST /delete-data`.

A user whose password was set by someone else (a new account, or the CLI's `reset-password`) gets 403
`{ mustChangePassword: true }` from every non-public route except `PUT /api/me/password` until they choose their own.

## Session and gate list

| Method | Path | Level | Body | Result |
|---|---|---|---|---|
| GET | `/api/health` | public | | database connectivity and service liveness check: `{ ok: true, service: "doorking-api", version }` |
| GET | `/api/version` | public | | service version and validation limits: `{ service: "doorking-api", version, apiVersion: "v1", passwordMinLength, noteMaxLength, maxCardsPerEntry, apiKeyScopes }` |
| GET | `/api/key-info` | public | (`Authorization: Bearer <key>`) | introspects a gate API key so clients and remote MCP discover its gate, role, and scopes: `{ id, name, phone, role, scopes }` (401 when missing, invalid, or expired) |
| GET | `/.well-known/assetlinks.json` | public | | Android Digital Asset Links statement list (`config.android.packageName` and `sha256CertFingerprints`) for App Links and Credential Manager passkeys |
| GET | `/download`, `/api/download` | public | | downloads the signed Android APK (`doorking-gate.apk`, `application/vnd.android.package-archive`, configured via `android.apkPath`; 404 when not configured) |
| GET | `/help` | public | | the user guide (`MANUAL.md`) as an HTML page (not under `/api`) |
| GET | `/privacy` | public | | the privacy policy (`PRIVACY.md`) as an HTML page (not under `/api`) |
| GET | `/api/openapi.json` | public | | OpenAPI 3.1 specification (`docs/openapi.json`) |
| GET | `/api/docs`, `/api/docs/{file}` | public | | interactive Swagger UI page and its local assets (`swagger-ui.css`, `swagger-ui-bundle.js`, `init.js`, `openapi.json`, favicons) |
| GET | `/internal/caddy/ask` | public (internal only) | `?domain=<host>` | O(1) in-memory Caddy On-Demand TLS `ask` check (restricted to `127.0.0.1`, `::1`, or `server.internalHosts` with no `X-Forwarded-For` header; never publicly routed): returns `200` (empty `text/plain`) when `domain` is an allowed public host or a verified gate custom domain, else `403` |
| GET | `/internal/allowed-hosts` | public (internal only) | | internal snapshot for `doorking-mcp` (restricted to loopback or `server.internalHosts` with no `X-Forwarded-For`): returns `200 { hosts: string[], gateDomains: [{ phone, domain, slug }] }` |
| GET | `/api/session` | public | `?gate=<slug>&domain=<host>` | `{ loggedIn: false, setup?, emailEnabled, sso, social, apps, branding }` (`setup`: no account exists yet; `sso`: visible login single sign-on providers `[{ id, name, googleClientId? }]`; `social`: enabled consumer social login providers `[{ id, kind, name, googleClientId? }]`, or `[]` when social login is disabled for the resolved gate; `apps`: `{ androidPlayUrl, androidDownloadUrl, windowsStoreUrl, windowsDownloadUrl }`; `branding`: `{ siteName, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, slug } \| null` resolved from the request `Host` when bound to a verified gate custom domain, internal `?domain=<host>`, `?gate=<slug>`, or single-gate auto-branding), or `{ loggedIn: true, user, email, pendingEmail, phone, dark, notifyAccess, notifyAlerts, alertPrefs, mustChangePassword, emailEnabled, sso, social, apps, branding: null, hubOrigin, verifiedGateCount, hasPassword, passwordAllowed, hasPasskey, stepUpMinutes, strongUntil, authClass, accountSecurityLocked, hasHiddenStaffGates, isResidentOnly, hasPortalUnit, transports?, mcpGrant?, gate, defaults, holidayList }` (`hubOrigin`: `https://<server.publicHost>` or `null`; `verifiedGateCount`: total verified managed gates on the server; `strongUntil`: until when this session's passkey/biometric/MFA-SSO confirmation covers the sensitive actions, ISO, or null; `authClass`: `"full" \| "social_resident"`; `accountSecurityLocked`: `true` when `authClass === "social_resident"`; `hasHiddenStaffGates`: `true` when a hybrid staff+resident user is signed in with `authClass === "social_resident"`; `hasPassword`: false for an account that signs in with single sign-on only; `passwordAllowed`: false when blocked by a per-gate SSO provider; `transports`: `{ networkEnabled: boolean, allowedPorts: number[], serialEnabled: boolean }` returned for non-resident staff sessions so clients know whether direct TCP/RS-232 transports are enabled on the server; `gate`: `{ phoneNumber, siteName, addedAt, role, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, logoSlug, customDomain, connType, capabilities } \| null`, where `connType` is `"dks_cellular" \| "dks_data_ip" \| "dks_voip" \| "im_server_modem" \| "network_tcp" \| "rs232"` and `capabilities` is `{ liveRelays, fullImageSync, incrementalTransactions }`) |
| POST | `/api/auth/lookup` | public | `{ identifier }` (username or email) | pre-authentication NinjaRMM-style lookup (rate-limited to 30/IP and 15/identifier per 15m): always returns 200 `{ branding, providers, ssoRequired }`, resolving gate custom branding (`branding: { siteName, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, slug } \| null`, using the host-bound gate on a verified custom domain or single-gate user lookup) and staff-only SSO discovery (`providers: [{ id, name, googleClientId? }]`, `ssoRequired: boolean`; resident-only accounts always receive `providers: [], ssoRequired: false`) |
| POST | `/api/sso/discover` | public | `{ identifier }` (username or email) | dedicated pre-authentication staff-only SSO discovery (rate-limited to 30/IP and 15/identifier per 15m): always returns 200 `{ providers, ssoRequired }` (scoped to the host-bound gate when called on a verified custom domain; resident-only accounts always receive `{ providers: [], ssoRequired: false }`) |
| GET | `/api/branding/{token}` | public | | serves a gate's validated custom branding image (`image/png`, `image/jpeg`, or `image/webp`, for `icon`, `icon_dark`, `banner`, or `banner_dark` slots) by opaque 32-hex token (via `logoUrl`, `logoDarkUrl`, `bannerUrl`, or `bannerDarkUrl` from `GET /api/session?gate=<slug>`, `POST /api/auth/lookup`, `GET /api/gates`, and `GET /api/portal/gates/{phone}/me`) with `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, `Content-Security-Policy: default-src 'none'; sandbox`, and `Cache-Control: public, max-age=31536000, immutable` |
| POST | `/api/session` | public | `{ user, password }` | local account; 200 `{ ok: true }` and the `sid` cookie; 401 wrong username or password, also when password sign-in is off for the account (it must use its single sign-on provider; the same answer, so an old password can't be confirmed); 429 too many failures |
| DELETE | `/api/session` | public | | sign out: `{ ok: true }` |
| POST | `/api/session/mint-bearer` | user | `{ clientName?, scopes?, relays?, allowActivity?, origin? }` | mints an independent long-lived native bearer token (`dks_<64-hex>`) with validated `mcpGrant` (`{ clientName, scopes, relays, allowActivity, origin? }`, where `scopes` is a subset of `["doorking:read", "doorking:portal", "doorking:stage", "doorking:physical"]`—`doorking:stage` and `doorking:physical` refused for resident-only accounts, and `authClass === "social_resident"` sessions restricted strictly to `["doorking:portal"]` on eligible social-login gates—and optional `origin` must be an allowed server or verified custom-domain origin; 400 otherwise) intersected against the user's authorized gates and relays; refused with 403 if called by an existing `mcpGrant` session: `{ token, user, mcpGrant }` |
| POST | `/api/setup` | public | `{ setupCode, username, password, email? }` | only while no account exists: creates the first account (admin of every gate without an admin) and signs it in: 201 `{ ok, gates }`; 403 wrong setup code (printed in the server's console at start); 409 once an account exists |
| GET | `/api/me` | user | | `{ username, email, pendingEmail, phone, dark, notifyAccess, notifyAlerts, alertPrefs, hiddenRelays, portalRelays, linkedUnits? }` (`phone`: E.164 such as `+12145550100`, or `""`; `alertPrefs`: per-category `{ email, push }` booleans for `gateFailures`, `suspiciousReports`, `residentRequests`, `residentChanges`, `repeatedDenied`, and `adminAudit`; `hiddenRelays`: `{ "<gatePhone>": [relay, ...] }`; `portalRelays`: `[{ phone, siteName, relays: [{ relay, name, hidden }] }]`) |
| PUT | `/api/me` | user | `{ email?, password?, phone?, dark?, notifyAccess?, notifyAlerts?, alertPrefs?, hiddenRelays? }` | your own settings; `phone` is stored in international form (10 digits = US/Canada, else `+` and the country code; `""` removes it; 400 when it doesn't look like a number); `alertPrefs` updates per-category `{ email, push }` toggles across the 6 alert categories (`adminAudit` defaults to `{ email: false, push: false }`, others default to `notifyAlerts`); `hiddenRelays` saves per-gate hidden relay numbers (`0`–`18`) for the Resident Portal; a new `email` becomes `pendingEmail` and gets a confirmation link (the old confirmed address is told); `""` removes it; changing or removing `email` needs `password` (your current one), or a passkey confirmation within `security.stepUpMinutes`, or (no password) a sign-in within that time: 403 otherwise (wrong passwords count like sign-ins); confirming a new address ends reset links sent to the old one; `warning` in the reply when the new address was saved but its confirmation email couldn't be queued; 409 when another account has confirmed it |
| POST | `/api/me/email/resend` | user | | sends the confirmation link again; 503 when email is off |
| POST | `/api/email/verify` | public | `{ token }` | confirms the email from a link (`#verify=<token>`): `{ username, email }`; 400 invalid, used or expired |
| POST | `/api/password-reset/request` | public | `{ identifier }` (username or confirmed email) | always 200 with the same message; a reset link (`#reset=`, 1 hour) goes to the account's confirmed email if there is one. 3 per account and 50 in total per 15 minutes; 503 when email is off |
| POST | `/api/password-reset` | public | `{ token, password }` | sets the new password, ends all the account's sessions, sends a security alert: `{ username }` |
| POST | `/api/invite/check` | public | `{ token }` | `{ username, email, isResident, allowSocialLogin }` of an invitation link (`#invite=`), without using it up (`allowSocialLogin`: true when the invite is for a resident-only account on a gate with `allowSocialLogin` enabled and consumer social providers configured) |
| POST | `/api/invite` | public | `{ token, password }` | accepts the invitation: sets the password, confirms the email, signs in (`sid` cookie) |
| PUT | `/api/me/password` | user | `{ current, password }` | change your own password (12+ characters); ends your other sessions; 403 wrong current password, or password sign-in is off for the account (linked to a provider with `passwords: false`); wrong current passwords count like sign-ins (5 per 15 minutes, then 429) |
| GET | `/api/me/passkeys` | user | | `{ passkeys: [{ id, name, site, synced, createdAt, lastUsedAt }], userHandle, pushApprovalAvailable }` (`userHandle`: the account's WebAuthn user handle, base64url, null before its first passkey; `pushApprovalAvailable`: true when FCM is enabled and the user has at least one registered FCM token and hardware biometric key; the same reply comes from POST, PUT and DELETE) |
| POST | `/api/me/passkeys/options` | user | `{ password }` (your current one; not asked when the account has none, or for its first passkey within 2 minutes of signing in), `{ approval }` (8-char one-time code), or `{ auto: true }` (the browser saving one without a prompt right after a password sign-in: 409 unless it's the first passkey within 2 minutes of signing in; the password isn't checked) | WebAuthn creation options for `startRegistration()` (with `auto`: user verification preferred); with a passkey already, 403 `{ stepUp }` unless you confirmed with one, or signed in after a password reset by email link, within `security.stepUpMinutes` (the way back for a lost passkey); for an account with no password, 403 unless it signed in or confirmed with a passkey within that time; 403 wrong password (5 tries per 15 minutes, then 429); 400 when the page isn't on the public name or `localhost` |
| POST | `/api/me/passkeys` | user | `{ name?, response, auto? }` (the browser's registration answer; `auto: true` for an answer to auto options) | 201 `{ passkeys, userHandle, pushApprovalAvailable }`; 400 when the check fails; 409 already registered |
| POST | `/api/me/passkeys/approval` | user | | needs a passkey confirmation (step-up): a one-time code that lets another session of your account add a passkey without confirming with one, for 10 minutes: 201 `{ code, expiresAt }` (a new code replaces the old one). That session sends it as `{ approval }` to `POST /api/me/passkeys/options` (case and dashes ignored; 403 when wrong or expired, and 5 wrong codes drop it); adding a passkey uses it up |
| POST | `/api/me/passkey-approval-requests` | user | `{ deviceLabel? }` | starts a 3-minute push-notification passkey approval request with a 2-digit number match (`10`–`99`) and sends an FCM push to the user's Android devices: 201 `{ id, numberMatch, expiresAt }` |
| GET | `/api/me/passkey-approval-requests/pending` | user | | lists pending push approval requests for the signed-in user: `{ requests: [{ id, deviceLabel, ip, createdAt, expiresAt, choices, challenge }] }` |
| GET | `/api/me/passkey-approval-requests/{id}` | user | | polls a push approval request created by this session: `{ id, status: "pending"\|"approved"\|"denied"\|"expired", approvalCode?, expiresAt }` |
| POST | `/api/me/passkey-approval-requests/{id}/respond` | user | `{ decision: "approve"\|"deny", pickedNumber?, biometricKeyId?, signature? }` | approves (verifying the 2-digit `pickedNumber` and ECDSA P-256 `signature` over the request's `challenge` with `biometricKeyId`, issuing a one-time `approvalCode` to the requester) or denies the request: `{ ok: true, status }` |
| PUT | `/api/me/passkeys/{id}` | user | `{ name }` | rename: `{ passkeys, userHandle, pushApprovalAvailable }` |
| DELETE | `/api/me/passkeys/{id}` | user | | remove: `{ passkeys, userHandle, pushApprovalAvailable }`; 409 when it is your only way to sign in (no password, other passkey or linked sign-in); 403 `{ stepUp }` unless you confirmed with a passkey, or signed in after a password reset by email link, within `security.stepUpMinutes` |
| GET | `/api/me/biometric-keys` | user | | lists registered Android Keystore ECDSA P-256 public keys: `{ keys: [{ id, label, createdAt, lastUsedAt }] }` |
| POST | `/api/me/biometric-keys` | user | `{ keyId?, publicKeySpki, label?, password? }` | registers a device-bound ECDSA P-256 SPKI public key (requires step-up or password confirmation) and sends a security alert email: 201 `{ key, keys }` |
| DELETE | `/api/me/biometric-keys/{id}` | user | | removes a registered hardware biometric key (requires strong passkey or biometric step-up within `security.stepUpMinutes`, 403 `{ stepUp }` otherwise) and sends a security alert email: `{ keys }` |
| GET | `/api/me/push` | user | | lists the user's browser/PWA Web Push subscriptions and VAPID public key: `{ publicKey, subscriptions: [{ id, endpoint, label, createdAt, lastUsedAt }] }` |
| POST | `/api/me/push` | user | `{ endpoint, keys: { p256dh, auth }, label? }` | registers or updates a Web Push subscription: `{ subscriptions }` |
| DELETE | `/api/me/push/{id}` | user | | removes a Web Push subscription: `{ subscriptions }` |
| POST | `/api/me/push/test` | user | `{}` | sends a test Web Push notification to the user's subscriptions (rate-limited to 5 per 15m): `{ sent, failed }` |
| GET | `/api/me/fcm` | user | | lists the user's registered Android Firebase Cloud Messaging (FCM) tokens: `{ enabled, tokens: [{ id, token, label, createdAt, lastUsedAt }] }` |
| POST | `/api/me/fcm` | user | `{ token, label? }` | registers or updates an Android FCM token tied to the current session: `{ enabled, tokens }` |
| POST | `/api/me/fcm/unregister` | user | `{ token?, id? }` | removes an Android FCM token by token value or ID: `{ enabled, tokens }` |
| DELETE | `/api/me/fcm/{id}` | user | | removes an Android FCM token by ID: `{ enabled, tokens }` |
| POST | `/api/me/fcm/test` | user | `{}` | sends a test FCM notification to the user's Android devices (rate-limited to 5 per 15m): `{ sent, failed }` |
| GET | `/api/me/ai-clients` | user | | lists active delegated MCP / AI client sessions: `{ clients: [{ id, clientName, scopes, relays, allowActivity, origin?, createdAt, lastSeen, relaySummary }] }` |
| DELETE | `/api/me/ai-clients/{id}` | user | | revokes a delegated MCP / AI client session by its 16-hex prefix ID: `{ clients }` |
| POST | `/api/me/step-up/options` | user | | WebAuthn request options for `startAuthentication()`, limited to your passkeys for this site; 409 when you have none; 400 when the page isn't on the public name or `localhost` |
| POST | `/api/me/step-up/biometric/options` | user | `{ keyId }` | issues a single-use 2-minute challenge for a registered hardware biometric key: `{ challenge, keyId }` |
| POST | `/api/me/step-up` | user | `{ response }`, `{ password }`, or `{ biometricKeyId, challenge, signature }` | confirms the session for `security.stepUpMinutes`: `{ strongUntil }`; supports WebAuthn assertion (`response`), hardware ECDSA P-256 `signature` over `challenge`, or account `password` (only when the account has no registered passkeys and password sign-in is enabled; 403 if a passkey exists) |
| POST | `/api/passkey/options` | public | | WebAuthn request options for `startAuthentication()` (no username: any passkey for this site) |
| POST | `/api/passkey/session` | public | `{ response }` (the browser's answer) | signs in like `POST /api/session`: 200 and the `sid` cookie; 401 unknown passkey (with `unknownCredential: true`), bad signature, used or expired challenge, or a counter that went back |
| POST | `/api/sso/start` | public | `{ provider, invite?, native? }` (`invite`: an invitation link's token, to accept it with the provider; `native: true` for Android Custom Tabs / browser PKCE-style handoff) | single sign-on: `{ url, nativeVerifier? }` to open (the provider's sign-in page) and, for web flows, the `dk_sso` cookie tying the attempt to this browser (10 minutes); 404 unknown provider; 403 if the provider belongs to another gate than the verified custom domain; 400 when the page isn't on the public name or `localhost` |
| POST | `/api/sso/native-exchange` | public | `{ code, verifier }` | exchanges a one-time native SSO callback `code` (`doorking://sso/callback?code=...`) and `verifier` for a signed-in session: `{ ok: true, sessionToken? }` |
| POST | `/api/sso/google-nonce` | public | `{ provider }` | issues a single-use nonce for native Android Google Credential Manager ID-token sign-in (`nativeGoogle: true` on the provider; rate-limited to 30/IP per 15m): `{ nonce, clientId, hostedDomain? }` |
| POST | `/api/sso/google-id-token` | public | `{ provider, idToken, nonce }` | verifies a Google Credential Manager `idToken` and single-use `nonce` against Google's OIDC JWKS, completes staff SSO sign-in/linking/invite acceptance, and creates a session: `{ ok: true, sessionToken? }` |
| POST | `/api/me/sso/start` | user | `{ provider, password? }` (your current password; not asked when the account has none) | like `/api/sso/start` (requires step-up), to link the provider account to yours; 403 for resident-only accounts or wrong password (5 tries per 15 minutes, then 429) |
| GET | `/api/sso/{provider}/callback` | public | (the provider's redirect) | finishes the sign-in and redirects: to `/` with the `sid` cookie (or `doorking://sso/callback?code=...` for native flows), to `/#sso=linked` after linking, or to `/#sso-error=<message>` (no account for that work account, a domain that isn't allowed, an expired or reused attempt, …) |
| GET | `/api/me/sso` | user | | `{ identities: [{ provider, providerName, subject, email, linkedAt, lastUsedAt }] }`: your linked single sign-on accounts |
| DELETE | `/api/me/sso/{provider}/{subject}` | user | | unlinks one (requires step-up): `{ identities }`; 409 when it's your only way left to sign in (no other link, passkey or usable password) |
| POST | `/api/social/start` | public | `{ provider, invite?, native?, gateSlug? }` | starts a consumer social sign-in or resident-only invitation acceptance flow (`google`, `microsoft`, `apple`, `facebook`, or `linkedin`): sets the return-host `dk_social_init` binding cookie (web flows) and issues a 60s single-use ticket to the canonical hub `/api/social/begin?t=...` URL: `{ url, nativeVerifier? }` (403 if social login is disabled on the gate or if `invite` is for a staff role) |
| GET | `/api/social/begin` | public | `?t=<ticket>` | hub hop that consumes the single-use init ticket, sets the hub-scoped `dk_social_flow` cookie (`SameSite=None` for Apple `form_post`, `SameSite=Lax` for others), and redirects (302) to the social identity provider |
| GET, POST | `/api/social/{id}/callback` | public | (`GET` query or Apple `POST` `form_post` body `{ code, state, user?, error? }`) | canonical hub callback (`/api/social/<id>/callback`): verifies OIDC/OAuth tokens and `dk_social_flow` binding, links/authenticates the resident identity (`user_social_identities`), and redirects (303) to `https://<returnHost>/api/social/finish?c=<code>` (or `doorking://social/callback` for `native: true`) |
| GET | `/api/social/finish` | public | `?c=<code>` | return-host finish hop: verifies `returnHost` and the `dk_social_init` cookie hash, issues a `SameSite=Strict` `sid` cookie with `auth_class = 'social_resident'` (`strong = false`), and returns a 200 HTML meta-refresh trampoline to `/` (or `/oauth/consent/<id>` when `dk_return_to` is present, or `/#social-linked=<id>` after linking) |
| POST | `/api/social/native-exchange` | public | `{ code, verifier }` | exchanges a single-use PKCE-bound native social callback `code` and `verifier` for a native `social_resident` session: `{ ok: true, sessionToken: "dks_<64-hex>", authClass: "social_resident" }` |
| POST | `/api/social/google-nonce` | public | `{ provider? }` | issues a single-use 5-minute nonce for native Android Google Credential Manager social sign-in (`nativeGoogle: true` on the Google social provider): `{ nonce, provider, clientId }` |
| POST | `/api/social/google-id-token` | public | `{ provider?, idToken, nonce, invite? }` | verifies a native Android Google `idToken` and single-use `nonce`, completes resident social sign-in or resident invite acceptance, and creates a native `social_resident` session: `{ ok: true, sessionToken: "dks_<64-hex>", authClass: "social_resident" }` |
| GET | `/api/me/social` | user | | lists configured consumer social login providers (`PublicSocialProviderInfo[]`), the user's linked `identities` (`[{ provider, providerKind, providerName, subject, email, linkedAt, lastUsedAt }]`), `enabled`, `canLink`, and optional `lockReason`: `{ enabled, providers, identities, canLink, lockReason }` |
| POST | `/api/me/social/start` | user | `{ provider, password?, native? }` | starts linking a consumer social account to the signed-in user (requires Resident Portal eligibility; hybrid staff+resident users must be in a `'full'` session with step-up confirmation, whereas pure-resident accounts confirm with password/step-up or a recent social sign-in): `{ url }` |
| DELETE | `/api/me/social/{provider}/{subject}` | user | | unlinks a consumer social identity (blocked on hybrid accounts in a `'social_resident'` session; requires step-up on `'full'` hybrid accounts; 409 anti-lockout if it is the user's last remaining sign-in method): `{ identities }` |
| PUT | `/api/session/gate` | user | `{ phoneNumber }` | the gate the page shows (kept across reloads): `{ gate: { phoneNumber, siteName, addedAt, role, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, logoSlug, customDomain, connType, capabilities } }` |
| DELETE | `/api/session/gate` | user | | back to the gate list |
| GET | `/api/gates` | user | | `{ gates: [{ phoneNumber, siteName, addedAt, role, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, logoSlug, customDomain, connType, capabilities }] }`: the gates you have access to (`customDomain` is the gate's verified domain or `null`; `connType`: `"dks_cellular" \| "dks_data_ip" \| "dks_voip" \| "im_server_modem" \| "network_tcp" \| "rs232"`; `capabilities`: `{ liveRelays, fullImageSync, incrementalTransactions }`; never master codes, DKS logins, or direct-link target fields `dksPhone`/`netHost`/`netPort`/`serialDevice`/`serialBaud`) |
| POST | `/api/gates` | user | `{ phoneNumber?, masterCode, connType?, dksUser?, dksPassword?, dksPhone?, netHost?, netPort?, serialDevice?, serialBaud?, gateConfig }` | adds a gate (`connType` defaults to `"dks_cellular"`): for DKS Cloud types (`dks_cellular`, `dks_data_ip`, `dks_voip`, `im_server_modem`), verifies `dksUser`/`dksPassword` with DKS Cloud; for direct types (`network_tcp`, `rs232`), validates the target against `config.transports` (requiring no DKS Cloud credentials). When `phoneNumber` is omitted on a direct gate—or when adding a second panel in a dual-panel setup that shares an existing gate's DKS System Phone via `dksPhone`—the server allocates a synthetic 10-digit `900...` gate key (`phoneNumber`). Returns 409 when already managed here; else 202 `{ ok: true, phoneNumber }` and starts a verification residents pull (saved with you as admin only when the pull succeeds) |
| GET | `/api/gate-add` | user | | `{ job }`: the pull checking the gate you are adding (as `/job` below), or `{ job: null }` |
| GET | `/api/gates/{phone}` | gate | | one gate: `{ phoneNumber, siteName, addedAt, role, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, logoSlug, customDomain, connType, capabilities }` |
| DELETE | `/api/gates/{phone}` | gate (web only) | | leave the gate (remove your own access); 409 for its last admin |

### Connection types & capabilities matrix

| `connType` | Label | Transport | `liveRelays` | `fullImageSync` (`FULLHTTP.BIN`) | `incrementalTransactions` (`last_tx_marker`) |
|---|---|---|---|---|---|
| `dks_cellular` | DKS Cellular | DKS Cloud SOAP (`/cellular`) | `true` | `false` (`names.bin`/`phone.bin`/`cards.bin` + `.map`) | `false` |
| `dks_data_ip` | DKS Data over IP | DKS Cloud SOAP (`/client`) | `true` | `true` (`131,072`-byte `FULLHTTP.BIN`) | `false` |
| `dks_voip` | DKS VoIP Voice + Data | DKS Cloud SOAP (`/client`) | `true` | `true` (`131,072`-byte `FULLHTTP.BIN`) | `false` |
| `im_server_modem` | IM Server Modem | DKS Cloud SOAP (`/modem`, 20s dial delay) | `false` | `false` | `true` (`ReceiveTransactionData` 12-byte cursor) |
| `network_tcp` | Network (TCP) | Direct Series-30 TCP stream (e.g. 1830-185, default port `1040`) | `true` | `true` (`131,072`-byte `FULLHTTP.BIN`) | `false` |
| `rs232` | RS-232 Direct | Direct Series-30 serial port (`9600` or `19200` baud, 8N1 RTS/CTS) | `true` | `true` (`131,072`-byte `FULLHTTP.BIN`) | `false` |

### Gate login, users and API keys (prefix `/api/gates/{phone}`; web only)

| Method | Path | Level | Body | Result |
|---|---|---|---|---|
| GET | `/login` | gate-admin | | `{ dksUser, dksPasswordSet, connType, capabilities, dksPhone?, netHost?, netPort?, serialDevice?, serialBaud? }` (admin-only; passwords and master codes are never returned, and target fields `dksPhone`, `netHost`, `netPort`, `serialDevice`, `serialBaud` are never returned outside `/login`) |
| PUT | `/login` | gate-admin | `{ dksUser?, dksPassword? (empty keeps), masterCode? (empty keeps), connType? ("dks_cellular" \| "dks_data_ip" \| "dks_voip" \| "im_server_modem" \| "network_tcp" \| "rs232"), dksPhone?, netHost?, netPort?, serialDevice?, serialBaud? }` | a new DKS login (with unchanged `masterCode`, `connType`, and target fields) is checked with DKS Cloud, then saved: 200 `{ dksUser, dksPasswordSet: true, connType, capabilities, dksPhone?, netHost?, netPort?, serialDevice?, serialBaud?, changed }`; changing `masterCode`, `connType`, or any connection target field (`dksPhone`, `netHost`, `netPort`, `serialDevice`, `serialBaud`) validates the target against `config.transports` and starts an asynchronous verification residents pull: 202 `{ checking: true }`, saved only when the pull succeeds (progress via `/job`) |
| GET | `/users` | gate-admin | | `{ users: [{ username, email, pendingEmail, phone, invited, role, grantedBy, grantedAt, lastSignIn, ssoMode, ssoProviderId, ssoProviderName, ssoLinked }] }` |
| POST | `/users` | gate-admin | `{ username, password?, email?, role? ("readonly" default \| "editor" \| "admin"), ssoMode? ("off" \| "optional" \| "required"), ssoProviderId? }` | creates an account with access to this gate: with `email` and no `password` (and email on), an **invitation** link goes to the email; otherwise `password` is a temporary one (changed at first sign-in) and an `email` gets a confirmation link. If `ssoMode`/`ssoProviderId` are omitted and the gate has a `defaultForNew` SSO provider, new staff users automatically get `ssoMode: "optional"` for that provider. 201 `{ users, invited }`; 409 `{ exists: true }` when the username is taken (share instead); 502 `{ error, users }` when the account was created but its email couldn't be queued |
| POST | `/users/{username}/invite` | gate-admin | | sends the invitation again (new link): `{ users }`; 409 already accepted; 502 the email couldn't be queued |
| POST | `/share` | gate-admin | `{ username, role? }` | gives an existing account access: `{ users }`; 404 no such user; 409 already has access |
| PUT | `/users/{username}` | gate-admin | `{ role?, email?, phone?, ssoMode? ("off" \| "optional" \| "required"), ssoProviderId? ("g-<8-hex>" \| null) }` | updates a user's gate role, contact details, or per-gate staff SSO assignment (`ssoMode`/`ssoProviderId` are rejected with 400 for `resident` role): `{ users, warning? }`; 409 when it would leave the gate without an admin or when assigning a disabled SSO provider |
| POST | `/users/{username}/force-password-reset` | gate-admin | `{ password? }` | forces a password reset for `{username}` (requires step-up; revokes all active sessions for that user, sets `must_change = true`, and either sets `password` as a temporary password or sends a password-reset email when omitted): `{ users, resetEmailSent, sessionsRevoked, warning? }` |
| DELETE | `/users/{username}/mfa` | gate-admin | | clears all registered passkeys and hardware biometric keys for `{username}` (requires step-up) and sends a security alert email: `{ users, passkeysRemoved, biometricKeysRemoved }` |
| DELETE | `/users/{username}` | gate-admin | | takes the user off this gate (the account stays unless it was a single-gate resident-only portal account): `{ users, portalDeactivated, userDeleted }`; 409 for the last admin |
| PUT | `/logo` | gate-admin | `{ data, contentType ("image/png" \| "image/jpeg" \| "image/webp"), slot? ("icon" default \| "icon_dark" \| "banner" \| "banner_dark"), logoMode? ("with_name" \| "replace_name"), slug? }` | uploads or replaces a gate branding image slot (requires step-up; JSON body limit `1.5 MB`; base64 `data` up to `512 KB` for `icon`/`icon_dark` normalized to `<= 256x256` PNG, or up to `1 MB` for `banner`/`banner_dark` normalized to `<= 1024x256` PNG via `ffmpeg` when available; SVG and mismatched magic bytes rejected), rotates that slot's opaque 32-hex token, and optionally sets `logoMode` and `slug`: `{ ok: true, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, logoSlug }` (409 if `slug` is already used by another gate) |
| PUT | `/logo/settings` | gate-admin | `{ logoMode? ("with_name" \| "replace_name"), slug? }` | updates the gate's branding display mode (`with_name` or `replace_name`) and/or URL `slug` (`[a-z0-9][a-z0-9-]{0,63}` or `null`, requires step-up): `{ ok: true, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, logoSlug }` |
| DELETE | `/logo` | gate-admin | `?slot=` (`"icon"` \| `"icon_dark"` \| `"banner"` \| `"banner_dark"`) | removes the specified branding `slot` (or all branding slots when `?slot` is omitted; requires step-up): `{ ok: true, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, logoSlug }` |
| GET | `/domain` | gate-admin | | returns the gate's custom domain binding, expected DNS targets (`server.customDomains`), canonical platform `hubOrigin`, and `verifiedGateCount`: `{ enabled, domain: { domain, status: "pending"\|"verified", recordType: "cname"\|"a"\|null, verifiedAt, lastCheckedAt, lastError } \| null, expected: { cnameTarget, aTargets, txtName, txtValue, requireTxt }, hubOrigin, verifiedGateCount }` |
| PUT | `/domain` | gate-admin | `{ domain }` | sets or updates the gate's custom domain FQDN in `pending` state (validating ASCII hostname rules, blocking IP literals, punycode `xn--`, reserved TLDs, and server public hosts, and generating a 32-hex `_doorking-verify.<domain>` TXT token; idempotent no-op if already `verified` on this gate; 409 if verified on another gate; rate-limited to 10 per 15m): `{ enabled, domain, expected, hubOrigin, verifiedGateCount }` |
| POST | `/domain/verify` | gate-admin | `{}` | checks live DNS (CNAME chain up to 5 hops to `cnameTarget` or strict A/AAAA subset in `aTargets`, plus `_doorking-verify.<domain>` TXT ownership when `requireTxt` is true; 5-second resolver timeout; rate-limited to 10 per 15m) and atomically promotes the domain to `verified`, immediately activating it for `Host`/`Origin`, Caddy On-Demand TLS (`/internal/caddy/ask`), WebAuthn passkeys, OIDC `redirectUris`, and gate emails: `{ ok, error?, enabled, domain, expected, hubOrigin, verifiedGateCount }` |
| DELETE | `/domain` | gate-admin | | removes the gate's custom domain binding and reloads the in-memory host registry: `{ ok: true, hubOrigin, verifiedGateCount }` |
| GET | `/sso` | gate-admin | | lists the gate's configured OIDC SSO providers (never returning `client_secret`, only `hasClientSecret: boolean`, `redirectUri`, and `redirectUris` covering the active request host, primary `PUBLIC_HOST`, and the gate's verified custom domain), plus `callbackBaseUrl`: `{ providers, callbackBaseUrl }` |
| POST | `/sso` | gate-admin | `{ name, issuer, clientId, clientSecret, allowedDomains?, autoCreate?, roleMap?, strongAcrs?, maxAgeHours?, passwords?, defaultForNew?, showOnLogin?, nativeGoogle?, enabled? }` | creates a per-gate OIDC SSO provider (`id: "g-<8-hex>"`, max 10 per gate; `showOnLogin` and `nativeGoogle` default to `false`; tenantless Entra `/common`, `/organizations`, `/consumers` blocked; `roleMap` wildcard `"*"` forbidden): 201 `{ provider }` (with `redirectUri` and `redirectUris`) |
| PUT | `/sso/{id}` | gate-admin | partial provider fields (blank/omitted `clientSecret` preserves saved secret) | updates a per-gate SSO provider; changing `issuer` or `clientId` resets `testedAt` to `null`; disabling verifies lockout protection (409 if any linked user would have zero remaining sign-in methods): `{ provider }` (with `redirectUri` and `redirectUris`) |
| DELETE | `/sso/{id}` | gate-admin | | deletes a per-gate SSO provider after verifying lockout protection (409 if any linked user would be locked out), resetting affected `gate_access` rows to `sso_mode = 'off'` and removing linked `user_identities`: `{ ok: true, affectedUsers }` |
| POST | `/sso/{id}/test` | gate-admin | `{}` | tests OIDC discovery (`<issuer>/.well-known/openid-configuration`) and `jwks_uri` through the SSRF-hardened DNS-pinned fetch wrapper, verifies exact `issuer` match and signing keys, and records `testedAt`: `{ ok: true, issuerMatch: true, issuer, authorizationEndpoint, tokenEndpoint, jwksUri, jwksCount, supportsAuthTime, testedAt }` (or `{ ok: false, error }`) |
| POST | `/sso/{id}/apply-all` | gate-admin | `{ ssoMode: "optional" \| "required" }` | bulk-assigns this enabled provider to all non-resident staff/admin users on this gate; `"required"` demands both a successful `POST /sso/{id}/test` (`testedAt != null`) and at least one gate admin already linked to this provider (409 otherwise): `{ ok: true, updatedCount, users }` |
| GET | `/email` | gate-admin | | returns the gate's outbound email configuration (never returning `smtp_password`, only `hasPassword: boolean`): `{ mode: "default" \| "smtp", fromName, replyTo, smtp: { host, port, security: "smtps" \| "starttls" \| "auto", username, hasPassword, fromAddress } \| null, testedAt, updatedBy, updatedAt, platformEmailEnabled, platformFromAddress }` |
| PUT | `/email` | gate-admin | `{ mode ("default" \| "smtp"), fromName?, replyTo?, smtp?: { host, port (25 \| 465 \| 587 \| 2525), security ("smtps" \| "starttls" \| "auto"), username?, password?, fromAddress } }` | saves the gate's outbound email settings (requires step-up; validates SSRF/DNS-pinned public unicast `host`, allowed `port`, and header-injection guards; preserves the existing encrypted `smtp_password` when `password` is blank/omitted **only** if `host`, `port`, `security`, and `username` are all unchanged; resets `testedAt` to `null` when any SMTP transport or `fromAddress` field changes): `{ mode, fromName, replyTo, smtp, testedAt, updatedBy, updatedAt, platformEmailEnabled, platformFromAddress }` |
| DELETE | `/email` | gate-admin | | resets the gate's outbound email configuration to the platform default (requires step-up): `{ ok: true, email }` |
| POST | `/email/test` | gate-admin | `{}` | sends a test email using the gate's saved outbound email settings (`default` or `smtp`, with DNS-pinned IP delivery) to the signed-in admin's own verified account email (requires step-up; rate-limited to 5 per 15m per gate and per user; 400 if the admin has no verified account email) and records `testedAt` on success: `{ ok: true, mode, sentTo, testedAt }` (or `{ ok: false, mode, error }`) |
| GET | `/api-keys` | gate-admin | | `{ apiKeys: [{ id, name, role, scopes, createdBy, createdAt, expiresAt, lastUsedAt }] }` (never the keys) |
| POST | `/api-keys` | gate-admin | `{ name (1-40 characters), role? ("readonly" default \| "editor" \| "admin"), expiresDays? (0 never, 30, 90, 365), scopes?: ApiKeyScope[] }` | creates a gate API key (requires step-up): 201 `{ key, apiKey }`, where `key` (`dkg_<id>_<secret>`) is shown only here |
| DELETE | `/api-keys/{id}` | gate-admin | | revokes the key at once (requires step-up): `{ apiKeys }` |
| GET | `/webhooks` | gate-admin | | lists the gate's outbound webhooks, recent deliveries, and supported event names: `{ webhooks: [{ id, name, url, events, enabled, createdBy, createdAt }], deliveries: [{ id, webhookId, event, status, attempts, nextTry, lastStatus, lastError, createdAt, sentAt }], availableEvents }` |
| POST | `/webhooks` | gate-admin | `{ name, url, events, enabled?, secret? }` | creates an outbound HMAC-SHA256 signed webhook for this gate (requires step-up; `events` is a non-empty subset of `["relay.changed", "pull.completed", "send.completed", "suspicious.reported"]`): 201 `{ webhook, secret }` |
| PUT | `/webhooks/{id}` | gate-admin | `{ name?, url?, events?, enabled?, secret? }` | updates an outbound webhook (requires step-up): `{ webhook }` |
| DELETE | `/webhooks/{id}` | gate-admin | | deletes an outbound webhook (requires step-up): `{ ok: true }` |
| POST | `/webhooks/{id}/test` | gate-admin | `{}` | sends a signed `webhook.test` payload to the webhook URL: 200/502 `{ ok, status, error? }` |
| POST | `/alerts/test` | gate-admin | `{ category? }` (`"gateFailures"` default, or `"suspiciousReports"`, `"residentRequests"`, `"residentChanges"`, `"repeatedDenied"`, `"adminAudit"`) | sends a test gate alert (email and push according to admin `alertPrefs` and gate `alerts.extraRecipients`): `{ ok: true, emailed, pushed }` |
| GET | `/emails?limit=` | gate-admin | | recent outbox emails attributed to this gate (`limit`: 1–100, default 50), newest first, without bodies: `{ emailEnabled, emails: [{ id, to, subject, kind, category, status, attempts, error, createdAt, sentAt }] }` |
| GET | `/login-audit?limit=&outcome=` | gate-admin | | recent sign-in audit entries for this gate's users (`limit` default 100; optional `outcome=failed`): `{ entries: [{ id, username, identifier, role, method, outcome, reason, ip, userAgent, createdAt }] }` |
| GET | `/suspicious-reports` | gate | | lists resident-flagged suspicious activity reports on this gate: `{ reports: [{ id, phone, directoryCode, residentName, username, txSource, txKey, txTs, txSummary, note, status, createdAt, reviewedBy, reviewedAt, reviewNote }] }` |
| POST | `/suspicious-reports/{id}/resolve` | gate-admin | `{ reviewNote? }` | resolves a resident suspicious activity report: `{ report }` |
| GET | `/resident-requests` | gate | | lists resident self-service change requests (`phone`, `directory`, `remote`, `other`) on this gate: `{ requests: [{ id, phone, directoryCode, residentName, username, kind, payload, note, status, createdAt, reviewedBy, reviewedAt, reviewNote }] }` |
| POST | `/resident-requests/{id}/review` | gate-editor | `{ decision: "approved" \| "rejected", reviewNote?, apply? }` | approves or rejects a resident change request (when `decision === "approved"` and `apply !== false` on a `phone` request, applies the new call-box phone to the working copy and records History) and notifies the resident: `{ request }` |

`defaults` are the gate-match defaults (`gateDefaults` in `config.json` plus flags); `holidayList` is the built-in
fixed-date holiday list.

## Gate connection (prefix `/api/gates/{phone}`)

| Method | Path | Level | Body | Result |
|---|---|---|---|---|
| POST | `/pull` | gate | `{ what: "residents" \| "transactions" }` | 202, starts a pull |
| GET | `/job` | gate | | `{ state: idle\|running\|done\|failed, what, phoneNumber, user, startedAt, finishedAt, log, error? }`; a job for another gate (or the pull checking a gate someone is adding) shows as `{ state: "idle", busyElsewhere }` |
| GET | `/events` | gate | | `text/event-stream` Server-Sent Events stream emitting `job` (`{ job, status }`), `status` (`{ available, busyReason?, percent, phase? }`), `relay` (`{ reason }`), and `snapshot` (`{ run }`) events in real time with 25-second `: keepalive` comments |
| GET | `/send` | gate | | send preview: `{ changedBlocks: { "<file>.bin": [blocks] }, residentCounts, changes }` |
| POST | `/send` | gate-admin | `{ confirm: true }` | 202, sends the working copy, then pulls residents to check the gate holds it |
| GET | `/audit?days=` | gate | | access hygiene and traffic audit over the last `days` (`1`–`730`, default `90`): `{ days, generatedAt, totals, dormantResidents, unassignedCards, sharedEntryCodes, highDenialCodes, peakHours }` |

Read-only users may pull. A send (and its preview) is
refused (409) when the working copy is missing files, conflicts with the gate aren't decided yet (below), or two or
more entries share a directory code, entry code or card (the error lists them; see `duplicates` below).

A residents pull updates the working copy at once: its files become what the gate holds, and unsent changes are put
back on top (resident by directory code, card by card number, setting by key). An item changed differently at the gate and
here is a **conflict**: the working copy keeps its value until someone decides. When the directory code digits or the
area-code mode changed (at the gate or in the working copy), the gate's version is taken and unsent changes are
dropped. The pull's job log says which happened.

## Residents and vendors (working copy; prefix `/api/gates/{phone}`)

`{code}` is the directory code; shorter codes get leading zeros to the gate's digit count.

| Method | Path | Level | Body | Result |
|---|---|---|---|---|
| GET | `/residents` | gate | | `{ rows, unassignedCards, areaCodes, emptyCodes, dirDigits, duplicates, cache, pulled, saved }`; each row has its `note`; `duplicates: [{ kind: directoryCode\|entryCode\|card, value, holders, text }]` lists values held by more than one entry |
| POST | `/residents/instructions.pdf` | gate | `{ directoryCode?, code?, residentName?, name?, entryCode?, adminPhone?, saveAdminPhone?, grantAccessDigit? }` | generates and downloads a pre-filled `ResidentInstructions.pdf` handout (`application/pdf`) for a unit |
| GET | `/residents/{code}` | gate | | one row |
| GET | `/residents/{code}/history` | gate | | `{ changes: [{ id, time, user, action, summary, change, fields: [{ field, from, to }], revertedBy }] }`: what History recorded for this directory code (its fields and note), newest first; pulls and sends that list it are included |
| POST | `/residents` | gate-editor | `{ directoryCode, name, vendor?, email?, portalEnabled?, …fields }` | 201; fills a vacant code or inserts a new one (and optionally provisions/updates Resident Portal access when `email` or `portalEnabled` is given) |
| POST | `/residents/bulk` | gate-editor | `{ action: "setSecurityLevel" \| "delete" \| "removeCode", codes: string[] (1-500), securityLevel?: 0-30 }` | applies a bulk action across `codes` in a single History entry: `{ action, count, changed, cache }` |
| POST | `/residents/import` | gate-editor | `{ rows: [...] (1-500), dryRun?: boolean }` | bulk CSV/JSON import (JSON body limit `256 KB`): with `dryRun: true`, previews `{ dryRun: true, added, updated, errors, changes }` without saving; otherwise imports all rows in one History entry: `{ added, updated, changed, cache }` (400 `{ error, errors }` when validation fails) |
| PUT | `/residents/{code}` | gate-editor | any of `name, vendor, hidden, areaCode, phone, entryCode, securityLevel, elevatorRef, floor, cards[], email, portalEnabled` | only the given fields change |
| POST | `/residents/{code}/resend-invite` | gate-editor (web only) | `{}` | resends a pending Resident Portal invitation email for unit `{code}`: `{ ok: true }` (404 when no pending portal invitation exists) |
| PUT | `/residents/{code}/note` | gate-editor | `{ note }` | local note, at most 500 characters (blank clears it): `{ note }` |
| DELETE | `/residents/{code}` | gate-editor | | blanks the slot; the code stays as an empty unit (the code may omit its leading zeros) |
| DELETE | `/directory-codes/{code}` | gate-editor | | removes the code from the gate entirely (the code may omit its leading zeros) |
| PUT | `/dir-digits` | gate-editor | `{ digits: 1-4, confirm? }` | Num of digits in dir code; decreasing wipes all residents and needs `confirm: true` |

Edits return `{ changed: { "<file>.bin": [blocks] }, cache }`. An entry code or card number already held by
another directory code is refused with 409. `areaCode` is 3 digits, or 4 as 1 + area code for long distance;
card numbers are 00001–65405 (65406 and up are reserved for board status events).

## Settings, working copy, preferences, history and relays (prefix `/api/gates/{phone}`)

| Method | Path | Level | Body | Result |
|---|---|---|---|---|
| GET | `/settings` | gate | | `{ fields: [{ key, group, name, offset, size, value, gate, editable, secret, note, maxLength }], pulled, saved, cache }`; secret values are masked. Read-only fields (`editable: false`) include `dialType` (`Tone`/`Rotary`), `multipleSystems` (`Yes`/`No`), `systemMemory` (e.g. `3000`), `memoryChips` (`Standard`/`MemPLUS`/`Anti-pass back`) and `downloadStamp1`/`2` (`2026-11-05 17:40:00 UTC`); a value that doesn't fit shows as `? (<hex>)` |
| PUT | `/settings` | gate-editor | `{ "<field key>": value, … }` | saves editable fields to the working copy: `{ changed, changedBlocks }`; 400 when nothing changed, or when it changes a tone-open digit (`relay{0-2}Tone…`) and two tones of relays 0–2 would share a digit (Tracker command relays are left out) |
| GET | `/data?limit=&before=` | gate | | `{ transactions }`: `{ updated, rows, next }` from the transaction history, one page at a time (the newest `limit`, default 2000, at most 10000; `next`: the `before` for the older page, `null` when there is none), `updated` = the last transactions pull, `null` before the first; names looked up in the working copy's values (`gate_residents`, `gate_cards`) (until 2026-11-12 also `residents`, `holdOpen`, `holidays`, `securityLevels`, `facilityCodes`, `elevator`; use `/residents` and `/settings` for those) |
| GET | `/working-copy` | gate | | `{ exists, edited, conflicts: [{ kind, key, label, gate, mine }], files }`; `kind` is `resident`, `card` or `setting`, `gate`/`mine` say in words how the two values differ |
| DELETE | `/working-copy` | gate-editor | | Reset to gate: unsent changes and conflicts are dropped; the working copy becomes what the gate holds |
| POST | `/working-copy/conflicts` | gate-editor | `{ kind, key, choice: "mine" \| "gate" }` | decides a conflict: keep the working copy's value, or take the gate's (saved like an edit, in History); returns the status; 404 for no such conflict |
| GET | `/files/{name}` | gate-admin | | download the working copy's `names.bin`, `phone.bin`, `cards.bin` or their `.map` (built from the database) |
| GET | `/prefs` | gate | | the gate's preferences (see below) |
| PUT | `/prefs` | gate-editor | any preference keys | saves; changing `gateConfig.areaCodes` converts the working copy (409 when it can't) |
| GET | `/history` | gate | | `{ events, users }` (`users`: `{ username, role, lastSignIn }`): up to 500 events, newest first, `{ id, time, user, action, summary, result?, error?, details, revertible, revertedBy }` |
| POST | `/history/{id}/revert` | gate-editor | | undoes that change in the working copy (and prefs); 409 if already reverted or a later change touched the same data |
| GET | `/pull-archive` | gate | | lists point-in-time archived residents pulls: `{ pulls: [{ id, pulledAt, actor, hash, residentsCount, cardsCount }] }` |
| GET | `/pull-archive/{id}/diff` | gate | | compares archived pull `{id}` against the current working copy: `{ pull, changes }` |
| POST | `/pull-archive/{id}/restore` | gate-editor | `{}` | restores the working copy from archived pull `{id}` (recorded in History): `{ pull, status, changed, cache }` |
| GET | `/relays` | gate | | live relay state (DKS `GetRelays`) and active auto-release timers: `{ checkedAt, relays, timers }`, all 19 relays; 409 for `im_server_modem` gates (`capabilities.liveRelays === false`) |
| PUT | `/relays` | gate-admin | `{ "<relay>": true\|false, …, holdMinutes?: 1-1440, releaseAt?: ISO }` | **changes the gate now** (DKS `SetRelays`); `true` = Active (held open), optionally arming a timed hold-open auto-release (`holdMinutes` `1`–`1440` or `releaseAt` ISO timestamp): `{ checkedAt, relays, changed, timers }`. Allowed: relays 0–2 except a Tracker command relay, plus 3–10 with Tracker 2 and 11–18 with Tracker 1 (400 otherwise; 409 for `im_server_modem` gates) |
| DELETE | `/relays/{relay}/timer` | gate-admin | | cancels an active hold-open auto-release timer on relay `0`–`18` without changing the physical relay state: `{ timers }` (404 when no timer is set) |
| POST | `/delete-data` | gate-admin (web only) | `{ confirm: true }` | **deletes everything stored about the gate**: its rows in every table keyed by phone (the gate itself with its DKS login, everyone's access to it, prefs, history, schedules, camera settings, snapshot log, notes, transaction history) and its `media/<phone>/` folder: `{ removed: { <table>: rows }, filesError? }`. Nothing on the gate changes. Runs after the gate's queued edits. 409 while a gate connection or relay call on its DKS login, a snapshot run, picture refresh or clean-up, or a scheduled transfer for the gate is running |

**Preferences** (`PUT /prefs`, any of these keys; they are kept in the local database, never sent to the gate):

| Key | Value |
|---|---|
| `gateConfig` | `{ siteName, memorySize, areaCodes, modelNumber, antiPassBack, interface1816 }`: the values DKS Cloud needs to connect; they must match the gate. `areaCodes` is `10 Area Codes` or `255 Area Codes` |
| `relayLabels` | `{ "<relay>": name, … }`, up to 24 characters each; only the relays given change (relays 3–18 are kept only when named) |
| `deviceAssociation` | up to 10 rows `[{ name, from, to }]`: name up to 12 characters, device codes 00001–65407, no overlapping ranges |
| `features` | `{ floors, elevators }`: which floor/elevator columns and pages the web page shows |
| `tracker` | `{ enabled, tracker1, tracker2, prevTime1?, prevTime2? }`: Tracker expansion boxes; `prevTimeN` is the command relay's strike time to restore |
| `residentPortal` | `{ enabled, buzzEnabled, buzzRelays, pulseSeconds, maxRerollsPerDay, autoSendReroll, autoSendVisibility, showSnapshots, allowRequests, requirePasskeyForBuzz, allowSocialLogin }`: per-gate Resident Self-Service Portal settings (`allowSocialLogin` defaults to `true` and controls whether consumer social sign-in is permitted for residents of this gate) |
| `alerts` | `{ extraRecipients: [{ email, label?, categories: [category, ...] }], repeatedDenied: { enabled, threshold, windowMinutes } }`: up to 10 extra email recipients (each subscribed to one or more of `gateFailures`, `suspiciousReports`, `residentRequests`, `residentChanges`, `repeatedDenied`, `adminAudit`) and the repeated denied entry code alert rule (`threshold`: 2–20, default 3; `windowMinutes`: 1–120, default 10) |

**History actions:** `change` (working-copy or prefs change), `revert`, `note`, `pull`, `send`, `relay`, `camera`,
`access` (users created, shared, changed, removed or leaving), `login` (the gate's DKS login or master code changed),
`apikey` (API key created or revoked), `webhook`, `logo.upload`, `logo.settings`, `logo.delete`, `domain.set`,
`domain.verify`, `domain.delete`, `sso.create`, `sso.update`, `sso.delete`, `sso.test`, `sso.apply_all`,
`email.update`, `email.delete`.
Working-copy and prefs changes are recorded with what changed (as values) and can be reverted, including directory-code digit
and area-code changes; a revert is itself recorded and can be reverted. A revert is refused while a later change
touched the same resident, card, setting or layout value. Pulls, sends, relay changes
and camera changes are recorded but not revertible.

Setting field keys (for example `talkTime`, `systemMessage`, `facilityEnabled`, `apbMode`, `relay2Elevators`) are
listed in `src/gate-settings.ts`; [`BITMAP.md`](BITMAP.md) lists each key's address in `names.bin`.

## Scheduled transfers (prefix `/api/gates/{phone}`)

| Method | Path | Level | Body | Result |
|---|---|---|---|---|
| GET | `/schedules` | gate | | `{ schedules: [{ id, phoneNumber, user, days, time, actions, enabled, createdAt, nextRun, lastRun, lastResult, lastError, queued }] }`; entries run with the gate's DKS login |
| POST | `/schedules` | gate-admin | `{ days: [0-6, Sun = 0], time: "HH:MM", actions: ["send"\|"residents"\|"transactions"\|"snapshots"], enabled? }` | 201; you become its owner ("Saved by") |
| PUT | `/schedules/{id}` | gate-admin | same as POST | replaces the entry; you become its owner ("Saved by") |
| DELETE | `/schedules/{id}` | gate-admin | | deletes the entry |
| POST | `/schedules/{id}/run` | gate-admin | `{}` | 202, queues the entry now; 409 if already queued |

## Cameras and snapshots (prefix `/api/gates/{phone}`)

| Method | Path | Level | Body | Result |
|---|---|---|---|---|
| GET | `/cameras` | gate | | `{ settings }`: `{ enabled, serial, username, channels: [{ channel, name, relays? }], clockOffset, mode, frames, framesAfter, clipTries, events, backfillHours, keepDays, savedBy, savedAt }` or `null`; never the password (`relays`: optional array of gate relay numbers `0`–`18` linked to that channel) |
| PUT | `/cameras` | gate-admin | `{ serial, username, password?, channels: [{ channel, name, relays? }], clockOffset?, mode? ("snapshots"\|"video"), frames? (1-6), framesAfter? (0-6), clipTries? (1-5), events? ("access"\|"all"), backfillHours? (0-720), keepDays? (15, 30, 60, 90; 0 = forever), enabled? }` | saves; a blank password keeps the saved one |
| DELETE | `/cameras` | gate-admin | | removes the settings (pictures are kept): `{ removed }` |
| POST | `/cameras/test` | gate-admin | `{}` | a live picture per channel: `{ channels: [{ channel, name, file?, error? }] }` |
| GET | `/cameras/live/{channel}` | gate | | live MJPEG stream for an `<img>`; `?quality=high` for the main stream; 502 when no picture comes |
| GET | `/snapshots` | gate | | `{ snapshots: { "<YYYYMMDD-HHMM>": { status (done, partial, failed, removed), files, error, attempts, at, … } }, run }`; match a transaction's `minute` |
| POST | `/snapshots/run` | gate | `{}` or `{ minute }` | 202, fetches pictures for pending transactions (or only that minute; 409 during a run; 400 when every transaction at that minute is one that never gets footage: gate data transfers (RS232, modem), hold-open events (Hold Begin / Hold End), anti-pass back maintenance (Re-Sync, Counter) and System relay commands other than a momentary open (System Admit)) |
| POST | `/snapshots/stop` | gate | `{}` | stops the running snapshot run: `{ stopped }` |
| DELETE | `/snapshots` | gate-admin | | deletes every saved picture and the snapshot log: `{ minutes, files }` (409 during a run) |
| GET | `/snapshots/{minute}/{file}` | gate | | the JPEG, or the `.mp4` (supports `Range`); `{minute}` may be `live` |
| POST | `/snapshots/{minute}/{file}/refresh` | gate | `{}` | fetches that picture (or video) again: `{ snapshot }`; 502 when none was saved, 409 during a run |

`run` is `{ state: running|done|stopped|failed, startedAt, finishedAt?, progress: { minutes, minutesDone, frames,
framesDone, current, byMinute }, result, log, error?, stopping? }`, or `null`.

## Resident Self-Service Portal (prefix `/api/portal/gates/{phone}`; web only)

| Method | Path | Level | Body | Result |
|---|---|---|---|---|
| GET | `/me` | gate-resident | `?code=` | `{ gate, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, units, unit, portal, reroll }`: the resident's unit overview, gate branding and capabilities (`gate` includes `{ phoneNumber, siteName, adminPhone, grantAccessDigit, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, connType, capabilities }`), openable/visible `buzzRelayLabels` (`portal.buzzEnabled` is `false` when `capabilities.liveRelays === false`, such as `im_server_modem`), and daily code-reroll quota |
| GET | `/status` | gate-resident | | `{ available, busyReason?, percent, phase?, cooldownSeconds, liveRelaysSupported }`: live gate availability, `%` job progress, per-user Buzz Me In cooldown, and whether the gate's connection type supports live relays |
| GET | `/events` | gate-resident | | `text/event-stream` Server-Sent Events stream emitting `status` (`{ available, busyReason?, percent, phase?, cooldownSeconds, liveRelaysSupported }`) on initial connect and whenever gate jobs or relays change, with 25-second `: keepalive` comments |
| POST | `/buzz` | gate-resident | `{ relay?, code? }` | fast non-blocking momentary pulse (~1.5–2.2s response; 409 for `im_server_modem` gates where `capabilities.liveRelays === false`): checks `GetRelays` first (never touching an already-held relay), arms a `relay_timers` auto-release safety net, sends `SetRelays('1')` without waiting on a readback `GetRelays`, and immediately returns `{ ok: true, alreadyOpen, cooldownSeconds, event }` while a background task holds the DKS account slot, waits `pulseSeconds`, releases the relay, clears `relay_timers`, emits SSE updates, and sends a collapsed normal-priority silent FCM `gate_sync` push (`collapse_key: "gate-sync-<phone>"`) |
| POST | `/reroll-code` | gate-resident | `{ code? }` | generates a non-colliding 4-digit entry code (within daily cap `maxRerollsPerDay`): `{ entryCode, syncedToGate, nextScheduledSend, remainingToday }` |
| POST | `/visibility` | gate-resident | `{ hidden: boolean, code? }` | toggles whether the resident's unit is hidden from the physical gate entry-panel directory: `{ ok: true, hidden, syncedToGate, nextScheduledSend }` |
| GET | `/activity` | gate-resident | `?code=` | `{ rows, showSnapshots }`: the resident's own unit transactions merged with `Portal Open` events and snapshot filenames |
| GET | `/snapshots/{minute}/{file}` | gate-resident | `?code=` | downloads a JPEG or `.mp4` belonging to the resident's own unit activity (403 otherwise) |
| POST | `/activity/report` | gate-resident | `{ txSource?, txKey, note?, code? }` | flags an unfamiliar transaction on the resident's unit and alerts gate admins: 201/200 `{ report, created }` |
| GET | `/requests` | gate-resident | | `{ requests }`: the resident's submitted self-service change requests |
| POST | `/requests` | gate-resident | `{ kind, payload?, note?, code? }` | submits a self-service change request (`phone`, `directory`, `remote`, `other`): 201 `{ request }` |
| POST | `/instructions.pdf` | gate-resident | `{ code? }` | downloads a pre-filled `ResidentInstructions.pdf` for the resident's unit |

## Example (`curl`)

Bash quoting; in Windows PowerShell use `curl.exe` and put JSON bodies in files (`-d "@body.json"`). Keep the key in a
file readable only by you, not on the command line:
```
printf 'Authorization: Bearer %s\n' "<your API key>" > key.hdr && chmod 600 key.hdr   # once, from a password manager
J='Content-Type: application/json'; G=https://gate.example.com/api/gates/2145550100
curl -H @key.hdr $G/residents/101
curl -H @key.hdr -X PUT -H "$J" -d '{"name":"Smith, J"}' $G/residents/101        # admin key
curl -H @key.hdr -X POST -H "$J" -d '{"what":"transactions"}' $G/pull
curl -H @key.hdr $G/job
curl -H @key.hdr $G/data
```
