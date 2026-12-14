# REST API

Every action in the web page goes through this API. Scripts and other systems use it with a gate's **API key**
(below); the routes are defined in `web/routes/` (one file per area) and joined in order by `createRoutes` in `web/modules.ts`.

**OpenAPI:** all 167 `/api/*` paths (211 operations: public, user, API-key, and `webOnly`) are described in [`openapi.json`](openapi.json) (OpenAPI 3.1), served at
`GET /api/openapi.json` and browsable at **`/api/docs`** (Swagger UI: **Authorize** with a key or session, then **Try it out**).
Both are public; they contain no data. A test keeps `docs/openapi.json` in step with `ROUTES` (every `/api/*` route, method, scope, and `webOnly` flag); update `docs/openapi.json` with any route change.

## Conventions

- **Address:** `http://localhost:8080/api` (`server.port`). The server listens on `127.0.0.1` only; with
  `server.publicHost` (and verified per-gate custom domains in `gate_domains`) behind the HTTPS proxy, also `https://<name>/api`.
- **Host and Origin:** requests must use host `localhost:<port>`, `127.0.0.1:<port>`, an internal host in `server.internalHosts` (`INTERNAL_HOSTS`), `server.publicHost`, or a verified gate custom domain in `gate_domains`
  (403 `Forbidden host` otherwise). Non-GET requests whose `Origin` header isn't `http://localhost:<port>`,
  `http://127.0.0.1:<port>`, or `https://<allowed public or verified gate host>` get 403 `Forbidden origin`. WebAuthn RP ID / origin checks and OIDC callback URLs (`/api/sso/<id>/callback`) dynamically honor the active allowed public or verified gate request host. When a request arrives on a verified per-gate custom domain (for example `community.example.org`), sign-in branding, initial session gate selection, and SSO discovery/start are automatically scoped to that gate.
- **Bodies:** `POST` and `PUT` need `Content-Type: application/json` (415 otherwise). The body must be a JSON
  object of at most 10,000 bytes by default, or up to the route-specific limit on `PUT /api/gates/{phone}/logo` (1.5 MB), `POST /api/gates/local-serial` (512 KB), `POST /api/gates/{phone}/login/local-serial` (512 KB), `POST /api/gates/{phone}/local-sync/{leaseId}/complete` (512 KB), and `POST /api/gates/{phone}/residents/import` (256 KB) (400 `Bad JSON` / `The body must be a JSON object`, 413 `Request body too large`).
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
- **Background jobs & foreground SSE:** pulls and sends return 202 and run in the background; poll `GET .../job` or subscribe to the foreground Server-Sent Events stream (`GET /api/gates/{phone}/events` or `GET /api/portal/gates/{phone}/events`, each sending `: keepalive` comments every 25s, re-verifying session/key and gate/portal access every 4th keepalive tick (~100s), and closing immediately on access or user revocation). One gate connection runs at a time per gate, and per DKS login or direct-link target that gates share (409 while one is running). When FCM is configured, the server also coalesces and dispatches a normal-priority silent data push (`type: "gate_sync"`, `collapse_key: "gate-sync-<phone>"`) on job completion (`job_done`), live relay changes (`relay_changed`), and buzz completion (`buzz_done`).
- **Errors:** `{ "error": "message" }` with the status below.

| Status | Meaning |
|---|---|
| 400 | invalid input |
| 401 | not signed in, or DKS Cloud refused the sign-in |
| 403 | wrong host or origin, read-only user on an admin route, wrong setup code, or `{ mustChangePassword: true }` |
| 404 | not found (gate, directory code, schedule, file, …) |
| 405 | wrong method (with an `Allow` header) |
| 409 | conflict (a gate connection or snapshot run is running, duplicate entry code, revert refused, bridge in use or remote admin unsupported/unverified, …) |
| 413 | request body over 10,000 bytes (or route-specific limit: 1.5 MB on `PUT /logo`, 512 KB on `POST /gates/local-serial`, `POST /login/local-serial`, and `POST /local-sync/{leaseId}/complete`, 256 KB on `POST /residents/import`) |
| 415 | `POST`/`PUT` without a JSON content type |
| 422 | unprocessable entity: a Serial Bridge radio AT command is not allowed by the `RC-9` grammar (`BRIDGE_RADIO_REJECTED`, with `index`) |
| 429 | too many failed sign-ins within 15 minutes: 5 for a user name from one client address, 20 from one address, or 50 for a user name from any address; 30 passkey or single sign-on sign-in starts from one address; or too many Serial Bridge registration, claim-code, or remote-admin requests (`BRIDGE_ADMIN_RATE`) |
| 500 | unexpected server error (a fixed message; the details are only in the server log) |
| 502 | DKS Cloud, the camera recorder, or a Serial Bridge remote-administration operation failed (`BRIDGE_RADIO_NO_ENTRY`, `BRIDGE_RADIO_NO_REPLY`, `BRIDGE_SAVE_FAILED`, `BRIDGE_ADMIN_REFUSED`, `BRIDGE_ADMIN_LOST`) |
| 503 | service unavailable: email is off, optional `serialport` addon is missing for `rs232`, or a gate's Serial Bridge device is offline, its USB serial adapter is not ready, or it is busy (`BRIDGE_OFFLINE`, `BRIDGE_NOT_READY`, `BRIDGE_BUSY`, `BRIDGE_RADIO_LINE_BUSY`, `BRIDGE_USB_UNPLUGGED`, `BRIDGE_OFFLINE_RESIDENT`) |
| 504 | gateway timeout: a Serial Bridge did not answer a remote-administration request within 30 seconds (`BRIDGE_ADMIN_TIMEOUT`) |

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
| GET | `/api/bridge/v1` | public | | ESP32-P4 Serial Bridge WebSocket upgrade endpoint (`AC-1`, `DC-1`–`DC-21`, `DC-27`; handled outside Fastify on `Upgrade: websocket` over `wss://<PUBLIC_HOST>/api/bridge/v1`): a plain HTTP `GET` without a WebSocket upgrade always returns `426` `{ error: "This address accepts bridge devices over a WebSocket only." }` and never `3xx` |
| GET | `/api/bridge/v1/ota/{releaseId}` | public | (`Authorization: Bearer <otaToken>`) | streams the bridge firmware `.bin` (`200`, `Content-Type: application/octet-stream`, `Content-Length`, `Cache-Control: no-store`, `X-DKS-OTA-SHA256`, no redirects) after consuming the single-use `otaToken` (`AC-34`, `SB-31`; 401 when missing, invalid, or expired; 404 when the release or artifact is missing) |
| GET | `/api/bridge/console-auth/{code}` | user (web only) | | inspects an 8-character Crockford Base32 USB-C console sign-in challenge code (`XXXX-XXXX`, `AC-33`, `DB-8`, non-resident staff/admin): returns `200 { code, deviceId, deviceName, boardVariant, linked, gatePhone, status: "pending" \| "approved" \| "denied" \| "expired", expiresAt }` |
| POST | `/api/bridge/console-auth/{code}/approve` | user (web only) | `{ approve: boolean, gatePhone?, name? }` | approves or denies a USB-C console sign-in challenge (`AC-33`, `SB-30`, `SB-33`, **requires step-up**, non-resident staff/admin; when the bridge is unlinked and `approve === true`, claims the bridge to `gatePhone` in one step, pushes its offline break-glass user via `local_user_set`, and sends the admin's gate list to the console menu): returns `200 { status: "approved" \| "denied", claimed: boolean, gatesSent: number }` (410 when expired) |
| GET | `/api/bridge/ota-releases/github-latest` | user (web only) | `?refresh=1` | checks the latest GitHub release for `BRIDGE_OTA_GITHUB_REPO` (default `rouing/doorking-lora-bridge`, non-resident staff/admin), parses `ota-manifest.json` (with a 5-minute in-memory cache unless `refresh=1`), and cross-checks local stored `bridge_ota_releases` rows by `(boardVariant, sha256)`: returns `200 { repo, tag, version, publishedAt, releaseUrl, notes, variants: [{ boardVariant: "p4-eth" \| "p4-wifi6", version, filename, size, sha256, pqSig, alreadyImported, releaseId }] }` |
| POST | `/api/bridge/ota-releases/github-import` | user (web only) | `{ tag?, boardVariant? ("p4-eth" \| "p4-wifi6") }` | pulls and imports bridge OTA firmware binaries from the latest or specified GitHub release `tag` (**requires step-up**, `STEP_UP`, non-resident staff/admin), verifies SHA-256 against `ota-manifest.json` (and `SHA256SUMS` when present), deduplicates already-imported `(boardVariant, sha256)` releases, and stores new releases: returns `200 { repo, tag, version, imported: BridgeOtaRelease[], skipped: BridgeOtaRelease[] }` |
| GET | `/api/admin/bridge-ota/releases` | user (web only) | `?boardVariant=` (`"p4-eth"` \| `"p4-wifi6"`) | lists stored bridge firmware OTA releases newest-first (`AC-35`, `DB-9`, `DB-10`, requires admin role on at least one gate): returns `200 { releases: BridgeOtaRelease[] }` |
| POST | `/api/admin/bridge-ota/releases` | user (web only) | `{ binaryBase64, version, boardVariant ("p4-eth" \| "p4-wifi6"), sha256?, pqSig?, notes?, id? }` (or raw binary body + `X-DKS-OTA-*` headers) | uploads and stores a bridge firmware OTA release (`AC-35`, `DB-9`, `DB-10`, **requires step-up**, `STEP_UP`, body limit `6 MB`, binary size `1..4,194,304` bytes, requires admin role on at least one gate): returns `201 { release: BridgeOtaRelease }` |
| GET | `/internal/caddy/ask` | public (internal only) | `?domain=<host>` | O(1) in-memory Caddy On-Demand TLS `ask` check (restricted to `127.0.0.1`, `::1`, or `server.internalHosts` with no `X-Forwarded-For` header; never publicly routed): returns `200` (empty `text/plain`) when `domain` is an allowed public host or a verified gate custom domain, else `403` |
| GET | `/internal/allowed-hosts` | public (internal only) | | internal snapshot for `doorking-mcp` (restricted to loopback or `server.internalHosts` with no `X-Forwarded-For`): returns `200 { hosts: string[], gateDomains: [{ phone, domain, slug }] }` |
| GET | `/api/session` | public | `?gate=<slug>&domain=<host>` | `{ loggedIn: false, setup?, emailEnabled, sso, social, apps, branding }` (`setup`: no account exists yet; `sso`: visible login single sign-on providers `[{ id, name, googleClientId? }]`; `social`: enabled consumer social login providers `[{ id, kind, name, googleClientId? }]`, or `[]` when social login is disabled for the resolved gate; `apps`: `{ androidPlayUrl, androidDownloadUrl, windowsStoreUrl, windowsDownloadUrl }`; `branding`: `{ siteName, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, slug } \| null` resolved from the request `Host` when bound to a verified gate custom domain, internal `?domain=<host>`, `?gate=<slug>`, or single-gate auto-branding), or `{ loggedIn: true, user, email, pendingEmail, phone, dark, notifyAccess, notifyAlerts, alertPrefs, mustChangePassword, emailEnabled, sso, social, apps, branding: null, hubOrigin, verifiedGateCount, hasPassword, passwordAllowed, hasPasskey, stepUpMinutes, strongUntil, authClass, accountSecurityLocked, hasHiddenStaffGates, isResidentOnly, hasPortalUnit, transports?, mcpGrant?, gate, defaults, holidayList }` (`hubOrigin`: `https://<server.publicHost>` or `null`; `verifiedGateCount`: total verified managed gates on the server; `strongUntil`: until when this session's passkey/biometric/MFA-SSO confirmation covers the sensitive actions, ISO, or null; `authClass`: `"full" \| "social_resident"`; `accountSecurityLocked`: `true` when `authClass === "social_resident"`; `hasHiddenStaffGates`: `true` when a hybrid staff+resident user is signed in with `authClass === "social_resident"`; `hasPassword`: false for an account that signs in with single sign-on only; `passwordAllowed`: false when blocked by a per-gate SSO provider; `transports`: `{ networkEnabled: boolean, allowedPorts: number[], serialEnabled: boolean, bridgeEnabled: boolean, bridgeUrl: string \| null, radioUpdateEnabled: boolean }` returned for non-resident staff sessions so clients know which direct TCP, RS-232, and Serial Bridge transports are enabled (`bridgeUrl` is `wss://<PUBLIC_HOST>/api/bridge/v1` with no port when `bridgeEnabled` is true and `server.publicHost` is set, else `null`, `AC-13`); `gate`: `{ phoneNumber, siteName, addedAt, role, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, logoSlug, customDomain, connType, capabilities, systemFamily, boardInfo } \| null`, where `connType` is `"dks_cellular" \| "dks_data_ip" \| "dks_voip" \| "im_server_modem" \| "network_tcp" \| "rs232" \| "local_serial" \| "serial_bridge"`, `systemFamily` is `"series30" \| "series4e" \| "series1812"`, `boardInfo` is `{ boardId: 1971 \| 1974, fwRev, compatSuffix } \| null`, and `capabilities` (`GateCapabilities`) is `{ systemFamily, liveRelays, fullImageSync, incrementalTransactions, serverInitiated, maxRelays, builtInRelays, maxDirectorySlots, imageSizeBytes, writesEnabled, supportsTracker, supportsElevators, supportsApb, supportsAreaCodes, supportsDirDigits, supportsHiddenDirectory, supportsFlashCodes, supportsCallForward, supportsDnd, supportsBoardEmail, supportsDeviceTypes, supportsResidentTimeZones, entryCodeDigits, allowedConnTypes }`) |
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
| PUT | `/api/session/gate` | user | `{ phoneNumber }` | the gate the page shows (kept across reloads): `{ gate: { phoneNumber, siteName, addedAt, role, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, logoSlug, customDomain, connType, capabilities, systemFamily, boardInfo } }` |
| DELETE | `/api/session/gate` | user | | back to the gate list |
| GET | `/api/gates` | user | | `{ gates: [{ phoneNumber, siteName, addedAt, role, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, logoSlug, customDomain, connType, capabilities, systemFamily, boardInfo }] }`: the gates you have access to (`customDomain` is the gate's verified domain or `null`; `connType`: `"dks_cellular" \| "dks_data_ip" \| "dks_voip" \| "im_server_modem" \| "network_tcp" \| "rs232" \| "local_serial" \| "serial_bridge"`; `systemFamily`: `"series30" \| "series4e" \| "series1812"`; `boardInfo`: `{ boardId: 1971 \| 1974, fwRev, compatSuffix } \| null`; `capabilities`: `GateCapabilities` `{ systemFamily, liveRelays, fullImageSync, incrementalTransactions, serverInitiated, maxRelays, builtInRelays, maxDirectorySlots, imageSizeBytes, writesEnabled, supportsTracker, supportsElevators, supportsApb, supportsAreaCodes, supportsDirDigits, supportsHiddenDirectory, supportsFlashCodes, supportsCallForward, supportsDnd, supportsBoardEmail, supportsDeviceTypes, supportsResidentTimeZones, entryCodeDigits, allowedConnTypes }`; never master codes, DKS logins, or direct-link target fields `dksPhone`/`netHost`/`netPort`/`serialDevice`/`serialBaud`/`bridgeDevice`/`bridge`) |
| POST | `/api/gates` | user | `{ phoneNumber?, masterCode, connType?, dksUser?, dksPassword?, dksPhone?, netHost?, netPort?, serialDevice?, serialBaud?, bridgeDevice?, bridgeClaimCode?, bridgeName?, gateConfig }` | adds a server-initiated gate (`connType` defaults to `"dks_cellular"`; `connType: "local_serial"` is rejected with 400—use `POST /api/gates/local-serial`): for DKS Cloud types (`dks_cellular`, `dks_data_ip`, `dks_voip`, `im_server_modem`), verifies `dksUser`/`dksPassword` with DKS Cloud; for direct types (`network_tcp`, `rs232`, `serial_bridge`), validates the target against `config.transports` (requiring no DKS Cloud credentials; for `serial_bridge`, verifies `bridgeDevice` and `bridgeClaimCode`—plus optional `bridgeName`, defaulting to `"Serial Bridge"`—against the connected pending bridge, returning 409 if already registered/revoked or not ready/mismatched, or 429 on claim-code lockout). When `phoneNumber` is omitted on a direct or `serial_bridge` gate—or when adding a second panel in a dual-panel setup that shares an existing gate's DKS System Phone via `dksPhone`—the server allocates a synthetic 10-digit `900...` gate key (`phoneNumber`). Returns 409 when already managed here; else 202 `{ ok: true, phoneNumber }` and starts a verification residents pull (for `serial_bridge`, claiming the bridge to `gate_phone = phoneNumber`, linking `managed_gates.bridge_device`, and pushing `state: "assigned"` to the bridge; saved with you as admin only when the pull succeeds; `AC-11`) |
| POST | `/api/gates/local-serial` | user (web only) | `{ phoneNumber?, masterCode, serialBaud?, initialImageB64, gateConfig }` | adds a **Local RS-232 (Web Serial)** gate (`connType: "local_serial"`, requires step-up, JSON body limit `512 KB`, rate-limited to 5 per 15m): validates `masterCode`, `serialBaud` (`9600` or `19200`, default `19200`), and `initialImageB64` (strict base64 of the `131,072`-byte `FULLHTTP.BIN` pulled over Web Serial by the desktop browser), allocates a synthetic `900...` gate key when `phoneNumber` is omitted, runs round-trip/rebuild checks and working-copy decoding synchronously, and confirms the gate with you as admin: 201 `{ ok: true, phoneNumber, added: true }` |
| GET | `/api/gate-add` | user | | `{ job }`: the pull checking the gate you are adding (as `/job` below), or `{ job: null }` |
| GET | `/api/gates/{phone}` | gate | | one gate: `{ phoneNumber, siteName, addedAt, role, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, logoSlug, customDomain, connType, capabilities, systemFamily, boardInfo }` |
| DELETE | `/api/gates/{phone}` | gate (web only) | | leave the gate (remove your own access); 409 for its last admin |

### Connection types & capabilities matrix

| `connType` | Label | Transport | `liveRelays` | `fullImageSync` (`FULLHTTP.BIN`) | `incrementalTransactions` (`last_tx_marker`) | `serverInitiated` |
|---|---|---|---|---|---|---|
| `dks_cellular` | DKS Cellular | DKS Cloud SOAP (`/cellular`) | `true` | `false` (`names.bin`/`phone.bin`/`cards.bin` + `.map`) | `false` | `true` |
| `dks_data_ip` | DKS Data over IP | DKS Cloud SOAP (`/client`) | `true` | `true` (`131,072`-byte `FULLHTTP.BIN`) | `false` | `true` |
| `dks_voip` | DKS VoIP Voice + Data | DKS Cloud SOAP (`/client`) | `true` | `true` (`131,072`-byte `FULLHTTP.BIN`) | `false` | `true` |
| `im_server_modem` | IM Server Modem | DKS Cloud SOAP (`/modem`, 20s dial delay) | `false` | `false` | `true` (`ReceiveTransactionData` 12-byte cursor) | `true` |
| `network_tcp` | Network (TCP) | Direct Series-30 TCP stream (e.g. 1830-185, default port `1040`) | `true` | `true` (`131,072`-byte `FULLHTTP.BIN`) | `false` | `true` |
| `rs232` | RS-232 Direct | Direct Series-30 server serial port (`9600` or `19200` baud, 8N1 RTS/CTS) | `true` | `true` (`131,072`-byte `FULLHTTP.BIN`) | `false` | `true` |
| `serial_bridge` | Serial Bridge | Outbound ESP32-P4 WebSocket (`/api/bridge/v1`) + USB LoRa stick (fixed `19200` baud 8N1) | `true` | `true` (`131,072`-byte `FULLHTTP.BIN`) | `false` | `true` |
| `local_serial` | Local RS-232 (Web Serial) | Client-bridged Series-30 over desktop browser Web Serial API (`9600` or `19200` baud, 8N1 RTS/CTS) | `false` (on-site via `/local-sync/relay-event`) | `true` (`131,072`-byte `FULLHTTP.BIN`) | `false` | `false` |

> **Standalone + On-Site Fallback:** The `/api/gates/{phone}/local-sync/*` Web Serial bridge works both for standalone offline `local_serial` gates **and** as an on-site USB-to-RS-232 fallback on any existing `dks_*`, `im_server_modem`, `network_tcp`, `rs232`, or `serial_bridge` gate when the primary link or DKS Cloud is unavailable.

### Gate login, users and API keys (prefix `/api/gates/{phone}`; web only)

| Method | Path | Level | Body | Result |
|---|---|---|---|---|
| GET | `/login` | gate-admin | | `{ dksUser, dksPasswordSet, connType, capabilities, dksPhone?, netHost?, netPort?, serialDevice?, serialBaud?, bridge? }` (admin-only; passwords and master codes are never returned, and target fields `dksPhone`, `netHost`, `netPort`, `serialDevice`, `serialBaud`, `bridge` (`BridgeDeviceInfo`) are never returned outside `/login`, `/bridges`, and `/bridge`; `serialBaud` is returned for both `rs232` and `local_serial`) |
| PUT | `/login` | gate-admin | `{ dksUser?, dksPassword? (empty keeps), masterCode? (empty keeps), connType? ("dks_cellular" \| "dks_data_ip" \| "dks_voip" \| "im_server_modem" \| "network_tcp" \| "rs232" \| "local_serial" \| "serial_bridge"), dksPhone?, netHost?, netPort?, serialDevice?, serialBaud?, bridgeDevice? }` | a new DKS login (with unchanged `masterCode`, `connType`, and target fields) is checked with DKS Cloud, then saved: 200 `{ dksUser, dksPasswordSet: true, connType, capabilities, dksPhone?, netHost?, netPort?, serialDevice?, serialBaud?, bridge?, changed }`; for `connType === "local_serial"` with an unchanged `masterCode`, updates `serialBaud` or switches `connType` to `"local_serial"` synchronously (200, clearing any active `relay_timers` while keeping any bridges owned by the gate attached in `bridge_devices.gate_phone`; changing `masterCode` on `local_serial` returns 400 and requires `POST /login/local-serial`); for the 7 server-initiated types, changing `masterCode`, `connType`, or any connection target field (`dksPhone`, `netHost`, `netPort`, `serialDevice`, `serialBaud`, `bridgeDevice`) validates the target against `config.transports` (for `serial_bridge`, auto-selecting the gate's sole non-revoked bridge when `bridgeDevice` is omitted and `managed_gates.bridge_device` is `NULL`, returning 400/409 if the bridge is not owned by this gate or is running a stick update `SB-5`, or 503 `BRIDGE_OFFLINE` / `BRIDGE_NOT_READY` if offline or serial not ready) and starts an asynchronous verification residents pull: 202 `{ checking: true }`, saved only when the pull succeeds (`AC-12`, `SB-4`; progress via `/job`) |
| POST | `/login/local-serial` | gate-admin | `{ masterCode?, serialBaud?, verifiedImageB64? }` | switches a gate to `connType: "local_serial"` or updates its `masterCode` / `serialBaud` on `local_serial` (requires step-up, JSON body limit `512 KB`): changing `masterCode` requires `verifiedImageB64` (strict base64 of the `131,072`-byte `FULLHTTP.BIN` pulled via Web Serial with the new code; optional when only switching `connType` or `serialBaud`), applies the pull when provided, clears active `relay_timers`, and saves immediately: 200 `{ dksUser, dksPasswordSet, connType: "local_serial", capabilities, serialBaud, changed: true, checking: false }` |
| GET | `/bridges` | gate-admin | | lists all Serial Bridge devices owned by this gate (`bridge_devices.gate_phone = phone`, `AC-2`), ordered by registration time (`registered_at ASC`), with `active: true` on the gate's active `managed_gates.bridge_device`: `{ bridges: BridgeDeviceInfo[] }` |
| POST | `/bridges` | gate-admin | `{ deviceId, name, claimCode?, assign?: boolean }` | claims (registers) a connected pending ESP32-P4 Serial Bridge device to this gate (`AC-3`, `AC-39`, `SB-33`, requires step-up): normalizes the 16-hex `deviceId` and 8-character Crockford Base32 `claimCode` (`XXXX-XXXX`, required on ESP32-P4 unless an optional external `"boot_button"` press is active within 120 s), verifies `sha256("dks-claim-v1\n" + deviceId + "\n" + canonicalClaimCode)` against `conn.claimCodeHash` (`DC-27`) in constant time (enforcing a 5-failure per-`deviceId` brute-force lockout per 15 minutes that returns `429` and closes the pending WebSocket with `4004`), persists `board_variant`, `key_source`, and `gate_phone` (`DB-10`, `SB-34`), pushes `state: "assigned"` to the bridge, and when `assign === true` also switches the gate's `connType` to `"serial_bridge"` and active `bridgeDevice` to this bridge (409 if a gate connection is running): 201 `{ bridge: BridgeDeviceInfo }` |
| PUT | `/bridges/{id}` | gate-admin | `{ name }` | renames a Serial Bridge device owned by this gate (`AC-4`, records `Renamed bridge device to "<name>"` in gate History; 404 if not owned by this gate): `{ bridge: BridgeDeviceInfo }` |
| POST | `/bridges/{id}/identify` | gate-admin | `{ seconds? }` | sends `{"type":"identify","seconds":1..60}` (`DC-16`, default `10`) to an online Serial Bridge owned by this gate (`AC-6`, `AC-39`; 404 if not owned by this gate, 409 if offline): 202 `{ ok: true, ledSupported: boolean }` (`ledSupported` is `true` only when `features` includes `"identify_led"`) |
| POST | `/bridges/{id}/revoke` | gate-admin | `{ confirm: true }` | immediately revokes a Serial Bridge device owned by this gate (`AC-10`, requires step-up; 404 if not owned by this gate): sets `revoked_at` and `revoked_by` (`DB-3`, ownership stays with the gate), closes the live WebSocket with code `4003` (1-hour persistent reconnect hold across software restarts), ends any running job or admin call with `BRIDGE_REVOKED`, and logs `Revoked bridge device "<name>" (<displayId>)` to gate History: `{ bridge: BridgeDeviceInfo }` |
| DELETE | `/bridges/{id}` | gate-admin | | forgets (deletes) a Serial Bridge row owned by this gate (`AC-5`, requires step-up; 404 if not owned by this gate, 409 while it is the gate's active, non-revoked bridge), disconnects any live WebSocket (`1000`), and logs `Forgot bridge device "<name>" (<displayId>)` to gate History: `{ bridges: BridgeDeviceInfo[] }` |
| GET | `/bridges/{id}/status` | gate-admin | | live remote `status_get` (`AC-19`, `RC-6`, `RC-26`, `Cache-Control: no-store`; 404 if not owned by this gate, 409 `BRIDGE_REVOKED` if revoked, takes no lock): returns flat `BridgeAdminStatus` (`StatusGetResultSchema`, `200`, not wrapped in `{ status }`) containing `firmware`, `idf`, `boardVariant` (`"p4-eth" \| "p4-wifi6"`), `chipRev`, `keySource` (`"ecdsa_efuse" \| "nvs_sw"`), `features` (`string[]`), `flashEncryptionEnabled` (`boolean`), `nvsEncrypted` (`boolean`), `uptimeS`, `resetReason`, `crash` (`{ task, pc } \| null`), `heap` (`{ internalFree, internalMinFree, psramFree }`), `stacks` (`{ <task>: <bytes> }`), `network` (`{ link, ethLinkUp, ipv4Mode, ipv4, gateway, dns, wifiSsid?, wifiRssi? }` with `wifiSsid` and `wifiRssi` set to `null` or omitted when `!features.includes("wifi")`), `server` (`{ url, state }`), `serial` (`{ ready, baud, usbVid?, usbPid?, rxBytes, txBytes, dropped }`), `radio` (`{ state, profileVerified, lastResult: string \| null }`), `config` (`{ configured, linked, lastChange: "none" \| "committed" \| "reverted" }`), and `clock` (`{ floorSet, lastServerTimeAt: string \| number \| null }`) |
| GET | `/bridges/{id}/config` | gate-admin | | live remote `config_get` (`AC-20`, `RC-5`, `Cache-Control: no-store`; 404 if not owned by this gate, 409 `BRIDGE_REVOKED` if revoked, takes no lock): returns flat `BridgeConfig` (`200 { hostname, netMode: "dhcp" \| "static", ip, mask, gw, dns, serverUrl, configured, wifiSsid?, wifiPassSet? }`, not wrapped in `{ config }`; `wifiSsid` and `wifiPassSet` are included on `p4-wifi6` when `features.includes("wifi")` and omitted on `p4-eth`) |
| PUT | `/bridges/{id}/config` | gate-admin | `{ hostname?, netMode? ("dhcp" \| "static"), ip?, mask?, gw?, dns?, serverUrl? }` | live remote `config_set` (`AC-21`, `RC-5`, `RC-7`, **requires step-up**, `Cache-Control: no-store`; takes the gate/bridge lock; also accepts `RC-5` wire aliases `ethUseStatic`, `ethIp`, `ethNetmask`, `ethGateway`, `ethDns`; Wi-Fi credentials are never accepted over remote admin per `INV-24`): validates `hostname` (`PC-7`: 1–32 lowercase letters, digits, hyphens), IPv4 addresses, `ip` + `mask` when `netMode: "static"`, and `wss://` `serverUrl` (`UD-F5`, `UD-F12`). When any field changes, the bridge saves its previous network and `serverUrl` settings (`prev_net`), arms a **300 s auto-revert trial** (`trial=1`), and restarts via `dks_restart` (committing `lastChange: "committed"` only if it completes `welcome` within 300 s, or automatically restoring `prev_net` with `lastChange: "reverted"` and restarting; `SB-21`): returns flat `BridgeConfigSetResult` `200 { ok: true, trialId: string, trialSeconds: 300, restarting: true }` (or `200 { ok: true, trialId: null, trialSeconds: 0, restarting: false }` when nothing changed; logs `SB-22` to gate History) |
| GET | `/bridges/{id}/config/trial` | gate-admin | | polls the active or most recent 300 s `config_set` trial state for this bridge (`SB-21`, `RC-7`, `Cache-Control: no-store`; 404 if not owned by this gate, 409 `BRIDGE_REVOKED` if revoked): returns flat `BridgeConfigTrialStatus` `200 { status: "none" \| "pending" \| "committed" \| "reverted" \| "timed_out", trialId?, startedAt?, finishedAt?, error? }` (not wrapped in `{ trial }`) |
| GET | `/bridges/{id}/logs` | gate-admin | `?since=<uint32>&max=<1..100>` | live remote `logs_get` (`AC-29`, `RC-12`, `Cache-Control: no-store`; `since` byte sequence cursor since boot, default `0`; `max` `1..100`, default `50`; 404 if not owned by this gate, 409 `BRIDGE_REVOKED` if revoked, takes no lock; never contains secrets, private keys, Wi-Fi passwords, or `claimCode`): returns flat `BridgeLogsResult` `200 { lines: string[], next: number, lost: boolean }` |
| POST | `/bridges/{id}/restart` | gate-admin | `{ confirm?: true }` | live remote `restart` (`AC-28`, `RC-11`, **requires step-up**, `Cache-Control: no-store`; takes the gate/bridge lock): triggers a clean device restart after 500 ms through the `dks_restart` gate (`AD-38`, refused with 409 `BRIDGE_IN_USE` during a board session or 503 `BRIDGE_BUSY` during a radio command / pending restart) and logs `Restarted the bridge` to gate History: returns flat `BridgeRestartResult` `200 { ok: true, restarting: true }` |
| GET | `/bridges/{id}/radio` | gate-admin | | live radio query & cached `DB-4` radio settings (`AC-23`, `AC-24`, `TC-5`, `Cache-Control: no-store`; 404 if not owned by this gate, 409 `BRIDGE_REVOKED` if revoked): returns flat `BridgeRadioGetResponse` `200 { readSupported: boolean, radio: "ok" \| "busy" \| "unknown" \| "updating" \| "replug_needed" \| null, cached: RadioSettingsValues \| null, cachedAt: string \| null, cachedSource: "read" \| "set" \| null, live: RadioSettingsValues \| null }` (not wrapped in `{ radio }`; returns 409 `BRIDGE_RADIO_UNVERIFIED` when `features` lacks `"radio_at"`) |
| PUT | `/bridges/{id}/radio` | gate-admin | `{ farUnitAcknowledged: true, SF?, BW?, CR?, PWR?, NETID?, TXCH?, RXCH?, ADDR?, LBT?, KEY? }` | live `radio_at` set commands (`AC-25`, `RC-9`, **requires step-up**, `Cache-Control: no-store`; takes the gate/bridge lock): validates `RC-9` ranges (`SF: 7..12`, `BW: 0..2`, `CR: 1..4`, `PWR: 10..22`, `NETID: 0..65535`, `TXCH: 0..80`, `RXCH: 0..80`, `ADDR: 0..65535`, `LBT: 0..1`, `KEY: 0..65535`, also accepting lowercase keys `sf`, `bw`, `cr`, `pwr`, `netId`, `txCh`, `rxCh`, `addr`, `lbt`, `key`), requires `farUnitAcknowledged: true` (or `acknowledgeFarUnit: true`; 400 otherwise), sends only changed fields in fixed order (`SF`, `BW`, `CR`, `PWR`, `NETID`, `TXCH`, `RXCH`, `ADDR`, `LBT`, `KEY`, **max 8 commands**), saves `DB-4` (`cachedSource: "set"`) on full success, and logs `Changed the bridge radio's settings: …` to gate History: returns flat `BridgeRadioMutationResult` `200 { ok: true, radio: "ok" \| "unknown", exitConfirmed: boolean, results: RadioCommandResult[] }` |
| POST | `/bridges/{id}/radio/at` | gate-admin | `{ commands: string[] (1..8, <= 48 chars each), farUnitAcknowledged: true }` | live advanced `radio_at` (`AC-26`, `RC-9`, **requires step-up**, `Cache-Control: no-store`; takes the gate/bridge lock; `farUnitAcknowledged: true` is required when any command contains `=` / modifies radio parameters): validates every command against the strict `RC-9` allow-list before sending (uppercased `[A-Z0-9+=?",]`, no CR/LF; set forms `AT+<NAME>=<value>` for allowed `RC-9` names/values including `MODE=1`, `RSSI=0`, `COMM="8N1"`, query forms `AT+<NAME>?` including `AT+BAUD?`, and bare forms `AT+VER` / `AT+HELP` with at most six 2-second `VER`/`HELP` commands; refuses `EXIT`, `+++`, `ATE`, `ALLP`, `RESTORE`, `BAUD=`, and any unknown command with `422 BRIDGE_RADIO_REJECTED` and `{ index }`) and logs command names (never replies) to gate History (`SB-22`): returns flat `BridgeRadioMutationResult` `200 { ok: true, radio: "ok" \| "unknown", exitConfirmed: boolean, results: [{ command, reply, ok }] }` |
| POST | `/bridges/{id}/radio/recover` | gate-admin | `{}` | live `radio_recover` (`AC-27`, `RC-10`, **requires step-up**, `Cache-Control: no-store`; takes the gate/bridge lock): runs an empty radio command transaction (`+++\r\n` entry check followed by `AT+EXIT\r\n`) to exit AT command mode and return the USB LoRa stick to transparent stream mode, updates `radio` state (`SB-19`), and logs `Recovered the bridge's radio (<result>)` to gate History: returns flat `BridgeRadioMutationResult` `200 { ok: true, radio: BridgeRadioState, exitConfirmed: boolean, results: [] }` |
| POST | `/bridges/{id}/local-auth-grant` | gate-admin | `{ ttlS? (30..600, default 300) }` | generates a single-use SRP6a Protocomm Security 2 local sign-in grant (`AC-31`, `RC-22`, `SB-29`, **requires step-up**, `STEP_UP`, `Cache-Control: no-store`; takes the gate/bridge lock; 409 `BRIDGE_ADMIN_UNSUPPORTED` when `features` lacks `"local_auth"`), pushes the verifier to the online bridge via `local_auth_grant`, and records `local_auth_grant_issued` in bridge audit + gate History: returns `200 { grantId, username, password, ttlS, expiresAt }` |
| POST | `/bridges/{id}/local-user/reveal` | gate-admin | `{}` | reveals the bridge's AES-256-GCM encrypted offline break-glass Security 2 local user (`AC-32`, `DB-6`, `DB-7`, `SB-28`, **requires step-up**, `STEP_UP`, `Cache-Control: no-store`; refused with `409 bridge_online` while the bridge is connected so admins use a one-time grant instead) and logs the reveal to bridge audit + gate History: returns `200 { username, password, generation, revealedAt }` |
| GET | `/bridges/{id}/audit` | gate-admin | `?limit=<1..200>&before=<id>` | lists bridge security audit entries (`AC-38`, `DB-7`, `Cache-Control: no-store`, newest first, `limit` default `50`): returns `200 { entries: BridgeAuditEvent[], nextBefore: number \| null }` |
| POST | `/bridges/{id}/ota/start` | gate-admin | `{ releaseId }` | starts a firmware OTA update on the bridge (`AC-36`, `RC-24`, `RC-26`, `SB-31`, `SB-34`, **requires step-up**, `STEP_UP`; takes the gate/bridge lock; 404 when `releaseId` does not exist; 409 `bridge_ota_variant_mismatch` when the release's `boardVariant` does not match the bridge's `boardVariant`), issues a single-use `otaToken`, sends `ota_start` to the bridge, and records `ota_started` in bridge audit + gate History: returns `202 { releaseId, version, boardVariant, status: "starting" }` |
| GET | `/bridges/{id}/ota/status` | gate-admin | | returns the bridge's in-memory OTA progress snapshot (`AC-37`, `Cache-Control: no-store`): `200 { ota: { deviceId, state: "idle" \| "starting" \| "downloading" \| "verifying" \| "rebooting" \| "succeeded" \| "failed" \| "aborted", releaseId, version, boardVariant, bytes, total, percent, error, restarting, updatedAt } }` |
| POST | `/bridges/{id}/ota/abort` | gate-admin | `{}` | aborts an in-progress firmware OTA update on the bridge (`AC-37`, `RC-25`; takes the gate/bridge lock), revokes any active `otaToken` for the device, and records `ota_aborted` in bridge audit + gate History: returns `200 { aborted: true }` |
| GET | `/bridge` | gate-admin | | returns the gate's active Serial Bridge status (`AC-7`): `{ bridge: BridgeDeviceInfo \| null, serialBaudWarning?: string }` (`serialBaudWarning` is present when the bridge's reported `19200` baud speed is not in the gate's `capabilities.serialBauds`) |
| PUT | `/bridge` | gate-admin | `{ name }` | renames the gate's active Serial Bridge device (`AC-8`, records `Renamed bridge device to "<name>"` in gate History; 409 when the gate has no active bridge): `{ bridge: BridgeDeviceInfo }` |
| POST | `/bridge/identify` | gate-admin | `{ seconds? }` | sends `{"type":"identify","seconds":1..60}` (`DC-16`, default `10`) to the gate's active online Serial Bridge (`AC-9`, `AC-39`; 409 when the gate has no active bridge or the bridge is offline): 202 `{ ok: true, ledSupported: boolean }` (`ledSupported` is `true` only when `features` includes `"identify_led"`) |
| POST | `/bridge/revoke` | gate-admin | `{ confirm: true }` | immediately revokes the gate's active Serial Bridge device (`AC-10`, requires step-up; 409 when the gate has no active bridge): sets `revoked_at` and `revoked_by` (`DB-3`, ownership stays with the gate), closes the live WebSocket with code `4003` (1-hour persistent reconnect hold across software restarts), ends any running job or admin call with `BRIDGE_REVOKED`, and logs `Revoked bridge device "<name>" (<displayId>)` to gate History: `{ bridge: BridgeDeviceInfo }` |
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
| POST | `/pull` | gate | `{ what: "residents" \| "transactions" }` | 202, starts a server-initiated pull (409 on `local_serial` gates where `capabilities.serverInitiated === false`, when a connection or stick update is running, when a `serial_bridge` gate has no/revoked bridge, or `BRIDGE_PULL_UNSAFE` when `what === "residents"` on `serial_bridge` and the cached base image contains `+++\r\n`; 503 `BRIDGE_OFFLINE` / `BRIDGE_NOT_READY` / `BRIDGE_BUSY` when the bridge is offline, its USB serial adapter is not ready, or it is busy) |
| GET | `/job` | gate | | `{ state: idle\|running\|done\|failed, what, phoneNumber, user, startedAt, finishedAt, log, error?, localSync?, linkOffline? }`; a job for another gate (or the pull checking a gate someone is adding) shows as `{ state: "idle", busyElsewhere }`; `linkOffline: true` is included when `state === "idle"` and a `serial_bridge` gate's bridge is offline or not `serialReady` (`AC-14`) |
| GET | `/events` | gate | | `text/event-stream` Server-Sent Events stream emitting `job` (`{ job, status }`), `status` (`{ available, busyReason?, percent, phase? }`), `relay` (`{ reason }`), and `snapshot` (`{ run }`) events in real time with 25-second `: keepalive` comments |
| GET | `/send` | gate | | send preview: `{ changedBlocks: { "<file>.bin": [blocks] }, residentCounts, changes, bridgeUnsafeSection? }` (`bridgeUnsafeSection`: `"header" \| "names" \| "phone" \| "cards" \| null` on `serial_bridge` gates in stream trigger-guard mode when the packed board image contains `+++\r\n`, `AC-18`) |
| POST | `/send` | gate-admin | `{ confirm: true }` | 202, sends the working copy, then pulls residents to check the gate holds it (409 on `local_serial` gates where `capabilities.serverInitiated === false`, when duplicates/conflicts exist, when a `serial_bridge` gate has no/revoked bridge or a stick update running, or `BRIDGE_IMAGE_UNSAFE` when the packed board image contains `+++\r\n`; 503 `BRIDGE_OFFLINE` / `BRIDGE_NOT_READY` / `BRIDGE_BUSY` when the bridge is offline, its USB serial adapter is not ready, or it is busy) |
| POST | `/local-sync/begin` | gate-admin (web only) | `{ what: "residents" \| "transactions" \| "send" \| "relays" }` | acquires a per-gate `local-serial:<phone>` Web Serial lease in `jobs` (requires step-up and honors `requireStrongAdmin`; rate-limited to 20 per 15m for syncs and 60 per 15m for `relays`; `Cache-Control: no-store`; sliding heartbeat TTL up to a 15-minute hard deadline, or 60s / 5-minute deadline for `relays`; `relays` omits `masterCode`): 200 `{ leaseId, what, expiresAt, heartbeatMs, serialBaud, masterCode?, sendImageB64?, changedBlocks?, residentCounts? }` (`sendImageB64` is the pre-packed base64 `131,072`-byte `FULLHTTP.BIN` when `what === "send"`); 409 if the gate/account is busy |
| POST | `/local-sync/{leaseId}/heartbeat` | gate-admin (web only) | `{ phase?: "connecting" \| "reading" \| "writing" \| "verifying", logLine?: string, logLines?: string[] (max 50) }` | extends an active session-bound lease (`leaseAuth: true`), updates its `phase`, and appends sanitized progress lines to the job log and SSE stream: 200 `{ ok: true, expiresAt }` (404 if expired/unknown, 403 if owned by another session) |
| POST | `/local-sync/{leaseId}/complete` | gate-admin (web only) | `{ imageB64?, rcvOutB64?, sendOutcome?: "sent" \| "resumed", verifiedImageB64?, firmware?: within the family's firmware range (0x1f..0x32 Series 30, 0x15..0x1e Series 4E), log?: string[] }` | completes an active `residents`, `transactions`, or `send` lease (`leaseAuth: true`, JSON body limit `512 KB`): validates strict canonical base64 (`131,072`-byte `FULLHTTP.BIN` in `imageB64`/`verifiedImageB64` or `100,006`-byte `rcv_out.bin` with a valid `TMP.BIN` ring-buffer trailer in `rcvOutB64`), verifies `send` check-pulls via `series30VerifyIgnore(firmware)` (returning 409 `{ ok: false, error, differentBlocks }` on mismatch while rebasing the working copy), and commits to `gate-cache` / `tx-history` / pull archive / History / webhooks / SSE / FCM / alerts: 200 `{ ok: true, summary, log, stats }` |
| DELETE | `/local-sync/{leaseId}` | gate-admin (web only) | `{ error?: string, log?: string[] }` (or `?reason=` query for empty-body `pagehide` `keepalive` aborts) | aborts/cancels an active Web Serial lease (`leaseAuth: true`), recording `cancelled` (or `failed` with `send.failed` webhook/alert if aborted during `writing`/`verifying` or with an `error`): 200 `{ ok: true }` |
| POST | `/local-sync/relay-event` | gate-admin (web only) | `{ leaseId, relay: 0..18, on: boolean, command: "M" \| "P" \| "R" \| "T", codes: "^[01]{19}$" }` | completes an active `what: "relays"` lease (`leaseAuth: true`), recording the browser-executed Web Serial relay change in History, emitting `relay.changed` (`source: "local_serial"`), and broadcasting SSE/FCM updates: 200 `{ ok: true }` |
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
| DELETE | `/working-copy` | gate-editor | | Reset to gate: unsent changes and conflicts are dropped; the working copy becomes what the gate holds. 409 (nothing changed) while a send of this gate runs, from its claim until its job or Web Serial lease has ended |
| POST | `/working-copy/conflicts` | gate-editor | `{ kind, key, choice: "mine" \| "gate" }` | decides a conflict: keep the working copy's value, or take the gate's (saved like an edit, in History); returns the status; 404 for no such conflict |
| GET | `/files/{name}` | gate-admin | | download the working copy's `names.bin`, `phone.bin`, `cards.bin` or their `.map` (built from the database) |
| GET | `/prefs` | gate | | the gate's preferences (see below) |
| PUT | `/prefs` | gate-editor | any preference keys | saves; changing `gateConfig.areaCodes` converts the working copy (409 when it can't) |
| GET | `/history` | gate | | `{ events, users }` (`users`: `{ username, role, lastSignIn }`): up to 500 events, newest first, `{ id, time, user, action, what?, summary, result?, error?, details, revertible, revertedBy }` (`what`: on pulls and sends what was transferred; on a working-copy change, `reset` or `restore`) |
| POST | `/history/{id}/revert` | gate-editor | | undoes that change in the working copy (and prefs); 409 if already reverted or a later change touched the same data, and 409 (nothing changed) while a send of this gate runs, from its claim until its job or Web Serial lease has ended, when the revert replaces the working copy as a whole (of an Area codes or directory code digits change, a Reset to gate, a pull-archive restore, a revert of either at any depth, or an entry with whole-file patches) |
| GET | `/pull-archive` | gate | | lists point-in-time archived residents pulls: `{ pulls: [{ id, pulledAt, actor, hash, residentsCount, cardsCount }] }` |
| GET | `/pull-archive/{id}/diff` | gate | | compares archived pull `{id}` against the current working copy: `{ pull, changes }` |
| POST | `/pull-archive/{id}/restore` | gate-editor | `{}` | restores the working copy from archived pull `{id}` (recorded in History): `{ pull, status, changed, cache }`; 409 (nothing changed) while a send of this gate runs, from its claim until its job or Web Serial lease has ended |
| GET | `/relays` | gate | | live relay state (DKS `GetRelays`) and active auto-release timers: `{ checkedAt, relays, timers }`, all 19 relays; 409 for `im_server_modem` and `local_serial` gates (`capabilities.liveRelays === false`), or when a `serial_bridge` gate has no/revoked bridge (`BRIDGE_NONE`, `BRIDGE_REVOKED`) or a stick update / connection running (`BRIDGE_IN_USE`, `BRIDGE_RADIO_UPDATE_MODE`); 503 (`BRIDGE_OFFLINE`, `BRIDGE_NOT_READY`, `BRIDGE_BUSY`) when a `serial_bridge` is offline, its USB serial adapter is not ready, or it is busy |
| PUT | `/relays` | gate-admin | `{ "<relay>": true\|false, …, holdMinutes?: 1-1440, releaseAt?: ISO }` | **changes the gate now** (DKS `SetRelays`); `true` = Active (held open), optionally arming a timed hold-open auto-release (`holdMinutes` `1`–`1440` or `releaseAt` ISO timestamp; on `serial_bridge` gates, `relay_timers` auto-releases are never abandoned after a fixed retry limit—retrying every 30 s for the first 10 attempts and every 5 minutes thereafter while the gate uses `serial_bridge`, retrying immediately on bridge reconnect when `serialReady` is true, and alerting admins on the 3rd failure and at 24 hours; `SB-11`): `{ checkedAt, relays, changed, timers }`. Allowed: relays 0–2 except a Tracker command relay, plus 3–10 with Tracker 2 and 11–18 with Tracker 1 (400 otherwise; 409 for `im_server_modem` and `local_serial` gates or `BRIDGE_NONE` / `BRIDGE_REVOKED` / `BRIDGE_IN_USE` / `BRIDGE_RADIO_UPDATE_MODE`; 503 for `BRIDGE_OFFLINE` / `BRIDGE_NOT_READY` / `BRIDGE_BUSY`) |
| DELETE | `/relays/{relay}/timer` | gate-admin | | cancels an active hold-open auto-release timer on relay `0`–`18` without changing the physical relay state: `{ timers }` (404 when no timer is set) |
| POST | `/delete-data` | gate-admin (web only) | `{ confirm: true }` | **deletes everything stored about the gate**: its rows in every table keyed by phone (the gate itself with its DKS login, everyone's access to it, prefs, history, schedules, camera settings, snapshot log, notes, transaction history) and its `media/<phone>/` folder: `{ removed: { <table>: rows }, filesError? }`. Nothing on the gate changes. Runs after the gate's queued edits. 409 while a gate connection or relay call on its DKS login, a snapshot run, picture refresh or clean-up, or a scheduled transfer for the gate is running |

**Preferences** (`PUT /prefs`, any of these keys; they are kept in the local database, never sent to the gate):

| Key | Value |
|---|---|
| `gateConfig` | `{ siteName, memorySize, areaCodes, modelNumber, antiPassBack, interface1816 }`: the values DKS Cloud needs to connect; they must match the gate. `areaCodes` is `10 Area Codes` or `255 Area Codes` |
| `relayLabels` | `{ "<relay>": name, … }`, up to 24 characters each; only the relays given change (relays 3–18 are kept only when named) |
| `deviceAssociation` | up to 10 rows `[{ name, from, to }]`: name up to 12 characters, device codes 00001–65407, no overlapping ranges |
| `features` | `{ floors, elevators }`: which floor/elevator columns and pages the web page shows |
| `tracker` | `{ enabled, tracker1, tracker2 }`: Tracker expansion boxes. The server remembers the command relay's strike time and puts it back if it still reads 00; a time set meanwhile is kept. `prevTimeN` in a request is ignored. |
| `residentPortal` | `{ enabled, buzzEnabled, buzzRelays, pulseSeconds, maxRerollsPerDay, autoSendReroll, autoSendVisibility, showSnapshots, allowRequests, requirePasskeyForBuzz, allowSocialLogin }`: per-gate Resident Self-Service Portal settings (`allowSocialLogin` defaults to `true` and controls whether consumer social sign-in is permitted for residents of this gate) |
| `alerts` | `{ extraRecipients: [{ email, label?, categories: [category, ...] }], repeatedDenied: { enabled, threshold, windowMinutes } }`: up to 10 extra email recipients (each subscribed to one or more of `gateFailures`, `suspiciousReports`, `residentRequests`, `residentChanges`, `repeatedDenied`, `adminAudit`) and the repeated denied entry code alert rule (`threshold`: 2–20, default 3; `windowMinutes`: 1–120, default 10) |

**History actions:** `change` (working-copy or prefs change), `revert`, `note`, `pull`, `send`, `relay`, `camera`,
`access` (users created, shared, changed, removed or leaving), `login` (the gate's DKS login or master code changed),
`apikey` (API key created or revoked), `webhook`, `logo.upload`, `logo.settings`, `logo.delete`, `domain.set`,
`domain.verify`, `domain.delete`, `sso.create`, `sso.update`, `sso.delete`, `sso.test`, `sso.apply_all`,
`email.update`, `email.delete`, `bridge` (Serial Bridge rename, revocation, duplicate connection, radio mode fault, variant mismatch, or recovery).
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
| POST | `/schedules` | gate-admin | `{ days: [0-6, Sun = 0], time: "HH:MM", actions: ["send"\|"residents"\|"transactions"\|"snapshots"], enabled? }` | 201; you become its owner ("Saved by"); on `local_serial` gates (`capabilities.serverInitiated === false`), only `actions: ["snapshots"]` is allowed (400 otherwise) |
| PUT | `/schedules/{id}` | gate-admin | same as POST | replaces the entry; you become its owner ("Saved by"); on `local_serial` gates, only `actions: ["snapshots"]` is allowed (400 otherwise) |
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
| GET | `/me` | gate-resident | `?code=` | `{ gate, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, units, unit, portal, reroll }`: the resident's unit overview, gate branding and capabilities (`gate` includes `{ phoneNumber, siteName, adminPhone, grantAccessDigit, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, connType, capabilities }`), openable/visible `buzzRelayLabels` (`portal.buzzEnabled` is `false` when `capabilities.liveRelays === false`, such as `im_server_modem` or `local_serial`), and daily code-reroll quota |
| GET | `/status` | gate-resident | | `{ available, busyReason?, percent, phase?, cooldownSeconds, liveRelaysSupported }`: live gate availability, `%` job progress, per-user Buzz Me In cooldown, and whether the gate's connection type supports live relays (`busyReason` is `"offline"` with `available: false` when a `serial_bridge` gate's bridge is offline, not ready, missing, revoked, disabled, or updating its radio stick; `AC-14`, `SB-7`) |
| GET | `/events` | gate-resident | | `text/event-stream` Server-Sent Events stream emitting `status` (`{ available, busyReason?, percent, phase?, cooldownSeconds, liveRelaysSupported }`) on initial connect and whenever gate jobs or relays change, with 25-second `: keepalive` comments |
| POST | `/buzz` | gate-resident | `{ relay?, code? }` | fast non-blocking momentary pulse (~1.5–2.2s response; 409 for `im_server_modem` and `local_serial` gates where `capabilities.liveRelays === false` / `capabilities.serverInitiated === false`; 503 `BRIDGE_OFFLINE_RESIDENT` when a `serial_bridge` gate's bridge is offline, not ready, busy, missing, or revoked): checks `GetRelays` first (never touching an already-held relay), arms a `relay_timers` auto-release safety net, sends `SetRelays('1')` without waiting on a readback `GetRelays`, and immediately returns `{ ok: true, alreadyOpen, cooldownSeconds, event }` while a background task holds the DKS account slot, waits `pulseSeconds`, releases the relay, clears `relay_timers`, emits SSE updates, and sends a collapsed normal-priority silent FCM `gate_sync` push (`collapse_key: "gate-sync-<phone>"`) |
| POST | `/reroll-code` | gate-resident | `{ code? }` | generates a non-colliding 4-digit entry code (within daily cap `maxRerollsPerDay`; on `local_serial` gates where `capabilities.serverInitiated === false`, `autoSendReroll` stages the change cleanly with `syncedToGate: false` and alerts admins without firing a failing server-side send): `{ entryCode, syncedToGate, nextScheduledSend, remainingToday }` |
| POST | `/visibility` | gate-resident | `{ hidden: boolean, code? }` | toggles whether the resident's unit is hidden from the physical gate entry-panel directory (on `local_serial` gates, `autoSendVisibility` stages the change cleanly with `syncedToGate: false` and alerts admins): `{ ok: true, hidden, syncedToGate, nextScheduledSend }` |
| GET | `/activity` | gate-resident | `?code=` | `{ rows, showSnapshots }`: the resident's own unit transactions merged with `Portal Open` events and snapshot filenames |
| GET | `/snapshots/{minute}/{file}` | gate-resident | `?code=` | downloads a JPEG or `.mp4` belonging to the resident's own unit activity (403 otherwise) |
| POST | `/activity/report` | gate-resident | `{ txSource?, txKey, note?, code? }` | flags an unfamiliar transaction on the resident's unit and alerts gate admins: 201/200 `{ report, created }` |
| GET | `/requests` | gate-resident | | `{ requests }`: the resident's submitted self-service change requests |
| POST | `/requests` | gate-resident | `{ kind, payload?, note?, code? }` | submits a self-service change request (`phone`, `directory`, `remote`, `other`): 201 `{ request }` |
| POST | `/instructions.pdf` | gate-resident | `{ code? }` | downloads a pre-filled `ResidentInstructions.pdf` for the resident's unit |

## ESP32-P4 Serial Bridge (`AC-1`–`AC-10`, `AC-16`, `AC-17`, `AC-19`–`AC-30`, `AC-39`, `DC-1`–`DC-21`, `DC-27`, `RC-1`–`RC-14`, `RC-26`)

A Waveshare **ESP32-P4 Rev 3.x (`ESP32-P4NRW32X`)** Serial Bridge (`p4-eth` = `ESP32-P4-POE-ETH` wired-only; `p4-wifi6` = `ESP32-P4-NANO-WIFI6-DB` with onboard `ESP32-C5-MINI-1U` Wi-Fi 6 + BLE 5 over SDIO) hosts a Waveshare USB-TO-LoRa stick (`1A86:55D3`) on its USB 2.0 HS OTG port (`19200` 8N1) and dials out to this server over `wss://<PUBLIC_HOST>/api/bridge/v1` (port 443).

### Device contract (`DC-1`–`DC-21`, `DC-27`, server view)

| Item | Server behavior & wire contract |
|---|---|
| **`DC-1` Endpoint** | Serves HTTP/1.1 WebSocket upgrades at exactly `/api/bridge/v1` on the deployment's primary `server.publicHost` (`PUBLIC_HOST`), never redirecting (`3xx` is never returned). `GET /api/session` surfaces `transports.bridgeUrl = "wss://<PUBLIC_HOST>/api/bridge/v1"` (no port) when `transports.bridge.enabled` is `true` and `PUBLIC_HOST` is set (`AC-13`). A plain HTTP `GET /api/bridge/v1` without an upgrade returns `426` (`{"error":"This address accepts bridge devices over a WebSocket only."}`, `AC-1`). |
| **`DC-2`, `DC-3` Device key & ID** | Each bridge holds its own ECDSA P-256 identity key (`keySource: "ecdsa_efuse"` in hardware-sealed eFuse `BLOCK_KEY5` on locked production units, or `"nvs_sw"` in NVS on unlocked bench units) and exports a canonical 91-byte SPKI DER public key. `deviceId` is the first 8 bytes of `SHA-256(spkiDer)` as 16 lowercase hex characters (`displayId` `xxxx-xxxx-xxxx-xxxx`). The server stores only the public key. |
| **`DC-4` Upgrade headers & refusals** | Expects `Authorization: DKS-Bridge <deviceId>` and `User-Agent: dks-bridge/<version>` (logged at debug level only; `hello.firmware` is authoritative). Refusals use a compact plain-text `Connection: close` response (`<= 200` bytes body) before destroying the socket: `400` malformed header (device waits 5 min); `403` wrong `Host`, `PUBLIC_HOST` unset, or feature off on the host check (device waits 30 min); `404` other path (device waits 30 min); `3xx` redirect (device waits 30 min); `429` rate limit or `503` stopping / feature off (device waits 60 s). Waits of 30 minutes or longer persist across software restarts on the bridge. |
| **`DC-5`, `DC-20` Challenge & `auth`** | Keeps the `101 Switching Protocols` response free of extra headers so request + response fit the bridge's 1,024-byte buffer (`DC-20`), then sends `{"type":"challenge","v":1,"nonce":"<43 base64url>","serverTime":"<ISO 8601 UTC>"}` in a separate write. Within 10 s the bridge must answer `{"type":"auth","v":1,"deviceId","publicKey":"<base64 91-byte SPKI DER>","signature":"<base64 DER ECDSA-SHA256>"}`. The server verifies that `auth.deviceId` matches the header, the SPKI DER is canonical 91-byte P-256 whose `deviceIdOf` equals `deviceId` (and matches `bridge_devices.public_key_spki` when already registered), and `signature` verifies over `dks-bridge-auth-v1\n<host>\n<deviceId>\n<nonce>`, where `<host>` is `bridgeHostOf(Host)` (lowercase hostname with `:80`/`:443`/any `:port` and trailing dot stripped). |
| **`DC-6`, `DC-27` `welcome`, `hello` & `state`** | On valid `auth`, sends `{"type":"welcome","v":1,"state":"pending"\|"unassigned"\|"assigned","pingSec":30}`, and later pushes `{"type":"state","state":…}` whenever registration or gate assignment changes. Stores the device's `hello` payload (`protocol: 1`, `firmware`, `board`, `boardVariant`: `"p4-eth" \| "p4-wifi6"`, `chipRev`: `"<major>.<minor>"`, `keySource`: `"ecdsa_efuse" \| "nvs_sw"`, `link`: `"ethernet" \| "wifi"`, `serialReady`, `serialBaud: 19200`, `linked`, `localUserGen`, `features`: string[], and — only while `linked == 0` — 64-hex `claimCodeHash`) in the in-memory `BridgeLinks` registry and syncs `board_variant`, `key_source`, and `firmware` to `bridge_devices` (`DB-10`, `SB-34`). Invalid JSON or schema mismatches are ignored and logged once per connection without message content. |
| **`DC-7` Close codes** | `1000` normal (device waits 1 s); `1001`/`1012` server restart (`SB-16`, device waits 2–10 s); `1008` policy violation, `1009` frame `> 16 KiB`, `1013` pending capacity (device waits 60 s); `4001` authentication failure (device waits 5 min); `4002` replaced by newer connection (device waits 30 s); `4003` revoked (`AC-10`, device waits 1 h and persists the wait across software restarts); `4004` pending expired or 5-failure claim-code lockout (device waits 5 min); `4009` already connected (device waits 60 s). |
| **`DC-8`, `DC-9` Single connection & keepalive** | At most one active connection per `deviceId`. When a second connection authenticates for the same ID, the server pings the existing socket: if a pong arrives within 5 s, the new connection is closed with `4009`; otherwise the old connection is closed with `4002` and replaced. The server pings every 30 s and terminates the socket after 75 s with nothing received. |
| **`DC-10`–`DC-12` Frames, sessions & credits** | Binary frames carry raw Series-30 serial bytes (`<= 1,024` bytes per frame) inside an open session; binary frames outside a session are dropped and counted (`> 64 KiB/min` closes with `1008`). Text frames are UTF-8 JSON (`<= 4,096` bytes), rate-limited on the server to 10 messages/s (burst 20; the bridge paces outgoing text frames at 8/s, burst 16). Sessions use per-device integer IDs (`1..2,147,483,647`): `{"type":"session","state":"open"\|"closed","id":<int>}` answered by `{"type":"session_ack","id":<int>,"state":"open"\|"closed"\|"busy","reason"?:"radio_command"\|"radio_update_mode"\|"restarting"\|…}` after buffered serial bytes are flushed/discarded. The bridge reports cumulative bytes written via `{"type":"credit","id":<int>,"written":<int>}` so the server bounds in-flight unwritten bytes (`transports.bridge.creditWindowBytes`, default `2,048`). |
| **`DC-13`, `DC-14` Status & errors** | Stores `{"type":"status","serialReady","link","wifiRssi"?,"uptimeS","rxBytes","txBytes","dropped","serialBaud":19200,"radio":"ok"\|"busy"\|"unknown"\|"updating"\|"replug_needed","linked"?:<bool>,"localUserGen"?:<uint32>}` (`wifiRssi` is always omitted/`null` on `p4-eth`) and surfaces it in `BridgeDeviceInfo` (`AC-16`). Maps `{"type":"error","code":…}`: `overflow` and `serial_write_timeout` increment counters and fail an active session; `serial_unavailable` and `usb_disconnected` set `serialReady: false`; `radio_command_mode` (sent when `+++\r\n` was forwarded during a session) sets `radio: "unknown"`, ends an active session with `BRIDGE_FAULT`, and raises a rate-limited `gateFailures` alert. |
| **`DC-15`, `DC-27` Local Claim Code** | Because `GPIO35` (BOOT) is shared with Ethernet RMII `TXD1` on both Waveshare ESP32-P4 boards, primary registration uses a RAM-only 8-character Crockford Base32 `claimCode` (`XXXX-XXXX`, 40-bit CSPRNG, excluding `I`, `L`, `O`, `U`) generated while `linked == 0` and sent on the wire **only** as `hello.claimCodeHash = sha256("dks-claim-v1\n" + deviceId + "\n" + claimCode)`. `POST /api/gates/{phone}/bridges` and `POST /api/gates` (`AC-3`, `SB-33`) compare the hash with `crypto.timingSafeEqual` and enforce a 5-failure lockout per `deviceId` per 15 minutes (`429` + close `4004`). If an optional external button is wired (`features` includes `"boot_button"`), `{"type":"button","press":"short"}` also marks the bridge claimable for 120 s. |
| **`DC-16`–`DC-19`, `DC-21`, `SEC-6`, `SEC-10` Identify, serial, clock, admin & radio safety** | `{"type":"identify","seconds":1..60}` logs on USB-C UART0, sets `identifying: true` locally, and blinks an optional external LED when `"identify_led"` is in `features` (`AC-6`, `AC-9`, `AC-39`). The USB 2.0 HS OTG stick port runs at fixed `19200` 8N1 (`UD-F4`); the server never writes AT text in binary frames (`DC-17`). The bridge checks TLS certificate expiry against a monotonic clock floor updated from `challenge.serverTime` after `welcome` (`DC-19`). Remote administration uses `{"type":"admin","id":<int>,"op":…}` and `{"type":"admin_result","id":<int>,"ok":<bool>,…}` (`DC-21`). Radio configuration (`SEC-10`) accepts only bounded structured parameters (`address: 0..65535`, `channel: 0..83`, `airDataRate: 2400\|4800\|9600\|19200\|38400\|62500`, `txPowerDbm: 10\|13\|17\|22`, `netId: 0..255`, `cryptKeyHex: ^[0-9A-Fa-f]{4}$`) and never raw AT command strings; USB LoRa stick firmware updates (`SEC-6`) select only a firmware key from the server's bundled `STICK_FIRMWARES` map and never accept raw binary bytes or URLs in the request body. |

### `BridgeDeviceInfo` schema (`AC-16`, `AC-39`)

Returned by `GET /api/gates/{phone}/bridges`, `POST /api/gates/{phone}/bridges`, `PUT /api/gates/{phone}/bridges/{id}`, `POST /api/gates/{phone}/bridges/{id}/revoke`, `DELETE /api/gates/{phone}/bridges/{id}`, `GET /api/gates/{phone}/bridge`, `PUT /api/gates/{phone}/bridge`, and `POST /api/gates/{phone}/bridge/revoke` (never includes IP addresses, public keys, `claimCode`, or `claimCodeHash`):

```json
{
  "id": "0123456789abcdef",
  "displayId": "0123-4567-89ab-cdef",
  "name": "North Gate Bridge",
  "state": "assigned",
  "online": true,
  "serialReady": true,
  "boardVariant": "p4-eth",
  "chipRev": "3.1",
  "keySource": "ecdsa_efuse",
  "connectedSince": "2026-12-14T12:00:00.000Z",
  "lastSeenAt": "2026-12-14T12:05:00.000Z",
  "firmware": "1.7.0",
  "link": "ethernet",
  "wifiRssi": null,
  "uptimeS": 300,
  "serialBaud": 19200,
  "counters": { "rxBytes": 0, "txBytes": 0, "dropped": 0 },
  "registeredBy": "admin",
  "registeredAt": "2026-12-14T12:00:05.000Z",
  "gatePhone": "2145550100",
  "active": true,
  "revokedAt": null,
  "radio": "ok",
  "features": ["hw_ecdsa", "local_setup_page", "admin"],
  "adminInFlight": null,
  "stickUpdate": null
}
```

### Statuses and error messages for `AC-3`–`AC-10` (`AC-17`, `AC-39`)

Checked in order:

| Status | Error text | When |
|---|---|---|
| `403` | `Serial bridge gate connections are turned off on this server` | `transports.bridge.enabled` (`BRIDGE_ENABLED`) is `false` |
| `429` | `Too many bridge registrations. Try again in a few minutes.` | per-user `AC-3` registration rate limit (`SB-14`) |
| `400` | `Enter the 16-character bridge ID shown by the device (digits 0-9 and letters a-f).` | invalid `deviceId` |
| `400` | `Enter the 8-character claim code shown by the bridge (format XXXX-XXXX, Crockford Base32).` | missing or invalid `claimCode` when no optional `"boot_button"` press is active |
| `429` | `Too many incorrect claim codes for this bridge. Wait 15 minutes, then try again.` | 5 failed `claimCode` attempts for this `deviceId` within 15 minutes (`SB-33`; also closes the pending WebSocket with `4004`) |
| `409` | `This bridge was revoked. An admin of the gate that owns it can forget it; it can then be registered again.` | `AC-3` on a revoked row |
| `409` | `This bridge is already registered to a gate. An admin of that gate must forget it first.` | `AC-3` on a row already owned by a gate |
| `409` | `This bridge is not ready to be registered or the claim code does not match. Make sure it is connected to this server and enter the 8-character claim code shown on its USB-C console or local setup page.` | uniform response for unconnected `deviceId` or wrong `claimCode` (`SB-33`) |
| `409` | `This bridge was just registered by someone else.` | concurrent `AC-3` race |
| `404` | `Bridge not found` | `AC-4`–`AC-6` or `POST /bridges/{id}/revoke` for an ID this gate does not own |
| `409` | `This bridge is in use by the gate. Choose another connection for the gate first, or revoke the bridge.` | `AC-5` (`DELETE /api/gates/{phone}/bridges/{id}`) on the gate's active, non-revoked bridge |
| `409` | `The bridge is offline.` | `AC-6` or `AC-9` when the bridge is not online |
| `409` | `This gate has no bridge device.` | `AC-8`–`AC-10` (`/bridge*`) when `managed_gates.bridge_device` is `NULL` |
| `409` | `This gate has no bridge device configured. Choose one in System Settings -> Gate login.` | `BRIDGE_NONE` on a `serial_bridge` gate connection or relay call |
| `409` | `The gate's bridge device was revoked. Choose another bridge in System Settings -> Gate login.` | `BRIDGE_REVOKED` on a `serial_bridge` gate connection or relay call |
| `409` | `A gate connection or radio stick update is already running on this bridge.` | `BRIDGE_IN_USE` (`SB-5`) when assigning, pulling, sending, or toggling relays during an active stick update |
| `409` | `The USB LoRa stick is in firmware update mode. Finish or Retry the stick update in System Settings -> Gate login.` | `BRIDGE_RADIO_UPDATE_MODE` (`radio === "updating"`) |
| `409` | `One of the <section> values in the working copy contains the radio's command-mode sequence (+++). Edit it before sending over a Serial Bridge.` | `BRIDGE_IMAGE_UNSAFE` (`AC-18`, `TC-3`) on `POST /api/gates/{phone}/send` |
| `409` | `The gate's stored <section> data contains the radio's command-mode sequence (+++). Edit that section and send, or pull once over Local RS-232 (Web Serial).` | `BRIDGE_PULL_UNSAFE` (`AC-18`, `TC-3`) on `POST /api/gates/{phone}/pull` (`what: "residents"`) |
| `503` | `The gate's bridge device is not connected. Check that it has power and network.` | `BRIDGE_OFFLINE` on `POST /api/gates`, `PUT /login`, `POST /pull`, `POST /send`, `GET /relays`, or `PUT /relays` |
| `503` | `The bridge device's serial adapter is not ready. Check that the USB-to-RS-232 or LoRa adapter is plugged into the bridge.` | `BRIDGE_NOT_READY` (`serialReady === false` or `radio !== "ok"`) |
| `503` | `The bridge is busy with a radio command. Wait a moment and try again.` | `BRIDGE_BUSY` (`adminInFlight !== null` or `radio === "busy"`) |
| `503` | `The gate is offline right now. Try again later or use your entry code.` | `BRIDGE_OFFLINE_RESIDENT` on `POST /api/portal/gates/{phone}/buzz` |

### Remote administration schemas (`RC-5`–`RC-14`, `RC-26`, `DB-4`, `SB-18`–`SB-25`)

All remote bridge administration routes (`/api/gates/{phone}/bridges/{id}/status`, `/config`, `/config/trial`, `/logs`, `/restart`, `/radio`, `/radio/at`, `/radio/recover`) are **gate-owned** (`gate-admin` + `webOnly`, refusing API keys and MCP grants), send `Cache-Control: no-store`, allow at most **one request in flight per bridge** (`SB-18`, 30 s timeout, zero automatic retries per `INV-23`), and never log LAN addresses, Wi-Fi SSIDs, `serverUrl`, or radio command replies (`SB-24`).

- **`BridgeAdminStatus` (`GET /bridges/{id}/status`, `AC-19`, `RC-6`, `RC-26`):**
  Returned as a flat object matching `StatusGetResultSchema` (`api/src/bridge-protocol.ts`, not wrapped in `{ status }`):
  - **Hardware, firmware & security identity (`RC-6`, `RC-26`):** `firmware` (`string`), `idf` (`string`), `boardVariant` (`"p4-eth" \| "p4-wifi6"`), `chipRev` (`"<major>.<minor>"`), `keySource` (`"ecdsa_efuse" \| "nvs_sw"`), `features` (`string[]`), `flashEncryptionEnabled` (`boolean`), `nvsEncrypted` (`boolean`), `uptimeS` (`number`), `resetReason` (`string`).
  - **Runtime & memory diagnostics:** `crash` (`{ task: string, pc: string } \| null`), `heap` (`{ internalFree: number, internalMinFree: number, psramFree: number }`), `stacks` (`{ <task>: <high-water bytes> }`), `config` (`{ configured: boolean, linked: boolean, lastChange: "none" \| "committed" \| "reverted" }`), and `clock` (`{ floorSet: boolean, lastServerTimeAt: string \| number \| null }`).
  - **Network (`network`):** `{ link: "ethernet" \| "wifi", ethLinkUp: boolean, ipv4Mode: string, ipv4: string, gateway: string, dns: string, wifiSsid?: string \| null, wifiRssi?: number \| null }` — `wifiSsid` and `wifiRssi` are `null` or omitted when `!features.includes("wifi")` (`p4-eth`).
  - **Server link (`server`):** `{ url: string, state: string }`.
  - **USB OTG serial (`serial`):** `{ ready: boolean, baud: number, usbVid?: string \| number \| null, usbPid?: string \| number \| null, rxBytes: number, txBytes: number, dropped: number }`.
  - **LoRa stick radio (`radio`):** `{ state: "ok" \| "busy" \| "unknown" \| "updating" \| "replug_needed", profileVerified: boolean, lastResult: string \| null }`.

  ```json
  {
    "firmware": "1.7.0",
    "idf": "v6.1.1",
    "boardVariant": "p4-eth",
    "chipRev": "3.1",
    "keySource": "ecdsa_efuse",
    "features": ["hw_ecdsa", "local_setup_page", "admin", "radio_at"],
    "flashEncryptionEnabled": true,
    "nvsEncrypted": true,
    "uptimeS": 3600,
    "resetReason": "POWERON",
    "crash": null,
    "heap": { "internalFree": 245760, "internalMinFree": 212992, "psramFree": 31457280 },
    "stacks": { "main": 2048, "ws_client": 3072 },
    "network": {
      "link": "ethernet",
      "ethLinkUp": true,
      "ipv4Mode": "dhcp",
      "ipv4": "192.0.2.50",
      "gateway": "192.0.2.1",
      "dns": "192.0.2.1",
      "wifiSsid": null,
      "wifiRssi": null
    },
    "server": { "url": "wss://gate.example.com/api/bridge/v1", "state": "connected" },
    "serial": {
      "ready": true,
      "baud": 19200,
      "usbVid": "1a86",
      "usbPid": "55d3",
      "rxBytes": 131072,
      "txBytes": 4096,
      "dropped": 0
    },
    "radio": { "state": "ok", "profileVerified": true, "lastResult": "ok" },
    "config": { "configured": true, "linked": true, "lastChange": "none" },
    "clock": { "floorSet": true, "lastServerTimeAt": "2026-12-14T12:00:00.000Z" }
  }
  ```

- **`BridgeConfig`, `BridgeConfigSetResult` & `BridgeConfigTrialStatus` (`GET/PUT /bridges/{id}/config` & `GET /bridges/{id}/config/trial`, `AC-20`, `AC-21`, `RC-5`, `RC-7`, `SB-21`, `INV-24`):**
  - `GET /bridges/{id}/config` returns a flat `BridgeConfig` object (not wrapped in `{ config }`): `{ hostname, netMode: "dhcp" \| "static", ip, mask, gw, dns, serverUrl, configured }`, plus `wifiSsid` and `wifiPassSet` only on `p4-wifi6` (`features.includes("wifi")`); `wifiSsid` and `wifiPassSet` are omitted on `p4-eth`.
    ```json
    {
      "hostname": "dks-bridge-north",
      "netMode": "dhcp",
      "ip": "",
      "mask": "",
      "gw": "",
      "dns": "",
      "serverUrl": "wss://gate.example.com/api/bridge/v1",
      "configured": true
    }
    ```
  - `PUT /bridges/{id}/config` (**step-up**) accepts `{ hostname?, netMode? ("dhcp" \| "static"), ip?, mask?, gw?, dns?, serverUrl? }` (or `RC-5` wire aliases `ethUseStatic`, `ethIp`, `ethNetmask`, `ethGateway`, `ethDns`; at least one field; Wi-Fi fields are never accepted over remote admin, `INV-24`). When a change is applied, the bridge snapshots `prev_net`, sets `trial = 1`, and restarts for a **300 s auto-revert trial**, returning a flat `BridgeConfigSetResult`: `200 { ok: true, trialId: string, trialSeconds: 300, restarting: true }` (or `200 { ok: true, trialId: null, trialSeconds: 0, restarting: false }` when nothing changed).
  - `GET /bridges/{id}/config/trial` returns a flat `BridgeConfigTrialStatus` object (not wrapped in `{ trial }`): `{ status: "none" \| "pending" \| "committed" \| "reverted" \| "timed_out", trialId?, startedAt?, finishedAt?, error? }`. When the bridge reconnects and completes `welcome` within 300 s, `status_get` reports `config.lastChange === "committed"` (`Bridge network change kept` in History); if 300 s elapse without `welcome`, the bridge restores `prev_net` and restarts (`Bridge network change reverted after 300 s without reaching the server` in History + `gateFailures` alert; `timed_out` if it does not reconnect within 15 minutes, `SB-21`).
    ```json
    {
      "status": "committed",
      "trialId": "trial-0123456789abcdef-1797249600000",
      "startedAt": "2026-12-14T12:00:00.000Z",
      "finishedAt": "2026-12-14T12:00:12.000Z"
    }
    ```
- **`BridgeLogsResult` (`GET /bridges/{id}/logs`, `AC-29`, `RC-12`):**
  - Returns a flat `{ lines: string[], next: number, lost: boolean }` object (`since` `uint32` cursor, default `0`; `max` `1..100`, default `50`).
    ```json
    {
      "lines": ["I (1042) bridge: link up", "I (1280) bridge: welcome assigned"],
      "next": 68,
      "lost": false
    }
    ```
- **`BridgeRadioGetResponse`, `RadioSettingsValues`, `RadioCommandResult` & `BridgeRadioMutationResult` (`GET/PUT /bridges/{id}/radio`, `POST /bridges/{id}/radio/at`, `POST /bridges/{id}/radio/recover`, `AC-23`–`AC-27`, `RC-9`, `RC-10`, `DB-4`, `TC-5`):**
  - `GET /bridges/{id}/radio` returns a flat `BridgeRadioGetResponse` object (not wrapped in `{ radio }`): `{ readSupported: boolean, radio: "ok" \| "busy" \| "unknown" \| "updating" \| "replug_needed" \| null, cached: RadioSettingsValues \| null, cachedAt: string \| null, cachedSource: "read" \| "set" \| null, live: RadioSettingsValues \| null }`, where `RadioSettingsValues` holds `{ SF?: 7..12, BW?: 0..2, CR?: 1..4, PWR?: 10..22, NETID?: 0..65535, TXCH?: 0..80, RXCH?: 0..80, ADDR?: 0..65535, LBT?: 0..1, KEY?: 0..65535 }` (or lowercase `sf`, `bw`, `cr`, `pwr`, `netId`, `txCh`, `rxCh`, `addr`, `lbt`, `key`).
    ```json
    {
      "readSupported": false,
      "radio": "ok",
      "cached": { "sf": 7, "bw": 0, "cr": 1, "pwr": 22, "netId": 18, "txCh": 23, "rxCh": 23 },
      "cachedAt": "2026-12-14T12:00:00.000Z",
      "cachedSource": "set",
      "live": null
    }
    ```
  - `PUT /bridges/{id}/radio` (**step-up**) accepts `{ farUnitAcknowledged: true, SF?, BW?, CR?, PWR?, NETID?, TXCH?, RXCH?, ADDR?, LBT?, KEY? }` (also accepting lowercase keys and `acknowledgeFarUnit: true`), sends only changed fields (at most 8 `AT+<NAME>=<value>` commands in fixed order `SF`, `BW`, `CR`, `PWR`, `NETID`, `TXCH`, `RXCH`, `ADDR`, `LBT`, `KEY`), saves `DB-4` (`cachedSource: "set"`) on full success, and returns a flat `BridgeRadioMutationResult`: `{ ok: true, radio: "ok" \| "unknown", exitConfirmed: boolean, results: RadioCommandResult[] }`.
  - `POST /bridges/{id}/radio/at` (**step-up**) accepts `{ commands: string[] (1..8, <= 48 chars each), farUnitAcknowledged: true }` (`farUnitAcknowledged: true` is required when any command contains `=` / modifies radio parameters) matching the `RC-9` allow-list (`AT+<NAME>=<value>` for the table above plus `MODE=1`, `RSSI=0`, `COMM="8N1"`; `AT+<NAME>?` including `AT+BAUD?`; bare `AT+VER` and `AT+HELP`, max six 2-second `VER`/`HELP` commands; refuses `EXIT`, `+++`, `ATE`, `ALLP`, `RESTORE`, `BAUD=`, and unknown names with `422 BRIDGE_RADIO_REJECTED` and `{ index }`), returning a flat `BridgeRadioMutationResult`: `{ ok: true, radio: "ok" \| "unknown", exitConfirmed: boolean, results: RadioCommandResult[] }` (`RadioCommandResult`: `{ command: string, reply: string, ok: boolean }`).
  - `POST /bridges/{id}/radio/recover` (**step-up**) returns a flat `BridgeRadioMutationResult`: `{ ok: true, radio: BridgeRadioState, exitConfirmed: boolean, results: [] }`.
  - Failed radio operations (`ok: false` from `radio_at` or `radio_recover`) include `radio`, `exitConfirmed` (when `AT+EXIT` was attempted), and any partial `results` collected before the failure in the error response body (`RC-5`, `SB-19`).

### Statuses and error codes for remote bridge administration (`AC-30`, `SB-18`–`SB-25`)

Checked in order (server-side checks first, then mapped device `RC-13` error codes):

| Status | Code / constant | Error text | When |
|---|---|---|---|
| `403` | `BRIDGES_OFF` | `Serial bridge gate connections are turned off on this server` | `transports.bridge.enabled` (`BRIDGE_ENABLED`) is `false` |
| `404` | — | `Bridge not found` | `{id}` does not exist or is not owned by gate `{phone}` (`bridge_devices.gate_phone !== phone`) |
| `409` | `BRIDGE_NONE` | `This gate has no bridge device. A gate admin can choose one in System Settings → Gate login.` | gate has no bridge configured |
| `409` | `BRIDGE_REVOKED` | `This gate's bridge device was revoked. A gate admin can choose a replacement in System Settings → Gate login.` | bridge is revoked (`revoked_at !== null`) on any state-changing op (`PUT /config`, `POST /restart`, `PUT /radio`, `POST /radio/at`, `POST /radio/recover`) |
| `429` | `BRIDGE_ADMIN_RATE` | `Too many bridge requests. Try again in a minute.` | rate limit exceeded (`SB-23`: 10 changing ops/min per user and per bridge; 30 reads/min per user) |
| `400` | — | field validation message (below) | invalid request body or query parameter |
| `503` | `BRIDGE_OFFLINE` | `The gate's bridge device is offline. Check its power and network cable; the gate can be reached again as soon as the bridge reconnects.` | bridge is not connected (no startup grace on remote admin routes, `SB-17`) |
| `409` | `BRIDGE_ADMIN_UNSUPPORTED` | `This bridge's firmware does not support remote administration. Update the bridge's firmware.` | `features` does not include `"admin"` |
| `409` | `BRIDGE_RADIO_UNVERIFIED` | `AT control is disabled until the radio's replies are verified on the bench.` | radio AT / recover route called when `features` lacks `"radio_at"`, or device answered `radio_profile_unverified` |
| `409` | `BRIDGE_RADIO_QUERY_UNSUPPORTED` | `Reading the radio's settings is not available yet. The settings shown are the last ones this server set.` | live radio query requested when `readSupported` is `false` (`config.transports.bridge.radioQueries !== true` or `"radio_at"` absent, `TC-5`) |
| `409` | `BRIDGE_ADMIN_BUSY` / `BRIDGE_ADMIN_IN_FLIGHT` | `Another change to this bridge is in progress. Try again when it finishes.` | one-in-flight rule (`adminInFlight !== null`, `SB-18`) |
| `409` | `BRIDGE_IN_USE` | `The gate's bridge is in use by a pull, send, relay call or update. Try again when it ends.` | gate/bridge lock held (`withAccount` / `withBridgeLock`, `SB-20`) or device answered `session_open` |
| `409` | `BRIDGE_NOT_REGISTERED` | `The bridge has not yet learned that it is registered. Wait a moment and try again.` | device answered `not_registered` (`RC-2`) |
| `503` | `BRIDGE_BUSY` | `The bridge is busy with a radio command. Try again in a moment.` | device answered `busy` (including when a console radio command is running or a restart is pending, `RC-3`) |
| `422` | `BRIDGE_RADIO_REJECTED` | `Radio command <n> ("<command>") is not allowed: <reason>.` (with `index`) | server `RC-9` allow-list check or device answered `radio_command_rejected` |
| `502` | `BRIDGE_RADIO_NO_ENTRY` | `The radio did not confirm command mode, so nothing was sent. It may be in command mode now: use Recover radio.` | device answered `radio_no_entry_reply` |
| `502` | `BRIDGE_RADIO_NO_REPLY` | `The radio stopped answering during the commands. Nothing more was sent, and the radio may still be in command mode: use Recover radio.` | device answered `radio_no_reply` |
| `503` | `BRIDGE_RADIO_LINE_BUSY` | `The serial line to the gate is not quiet, or a board session was cut short less than a minute ago. Nothing was sent. Try again in a minute.` | device answered `radio_line_busy` (`DC-11` 60 s post-cut guard or quiet-line pre-check) |
| `409` | `BRIDGE_RADIO_UPDATE_MODE` | `The radio stick answered as if it were in firmware update mode. Nothing more was sent. Unplug the stick and plug it back in without pressing KEY.` | device answered `radio_update_mode` |
| `503` | `BRIDGE_NOT_READY` | `The gate's bridge device is online but its serial adapter is not ready. Check the radio stick on the bridge.` | device answered `serial_unavailable` |
| `503` | `BRIDGE_USB_UNPLUGGED` | `The radio stick was unplugged during the operation. Plug it back in and check the radio state.` | device answered `usb_disconnected` |
| `502` | `BRIDGE_SAVE_FAILED` | `The bridge could not save the setting.` | device answered `save_failed` |
| `502` | `BRIDGE_ADMIN_REFUSED` | `The bridge refused the request (<code>).` | device answered `invalid_request`, `invalid_field`, `unknown_op`, `internal_error`, or an unexpected code |
| `502` | `BRIDGE_ADMIN_LOST` | `The bridge disconnected before it answered. The change may or may not have been applied; read the bridge's status before trying again.` | WebSocket closed while `adminCall` was waiting for `admin_result` (never retried, `INV-23`) |
| `504` | `BRIDGE_ADMIN_TIMEOUT` | `The bridge did not answer in time. If you changed a setting, read the bridge's status before trying again.` | 30 s `adminCall` timeout elapsed (`RC-4`, `TC-5`) |

**Field validation messages (`400`):**
- `hostname`: `Use 1 to 32 characters: lowercase letters, digits and hyphens.` (`PC-7`)
- `netMode`: `Network mode must be 'dhcp' or 'static'.`
- IPv4 fields (`ip`/`ethIp`, `mask`/`ethNetmask`, `gw`/`ethGateway`, `dns`/`ethDns`): `Enter an IPv4 address such as 192.0.2.10.`
- `netMode: "static"` (`ethUseStatic: true`) without `ip`/`ethIp` and `mask`/`ethNetmask`: `A static address needs an IP address and a netmask.`
- Empty `PUT /config` or `PUT /radio`: `Change at least one setting.` (and `PUT /radio` with `> 8` changed fields: `Send 1 to 8 commands of at most 48 characters each.`)
- `serverUrl`: `Enter a valid wss:// server address.` (`UD-F5`, `UD-F12`)
- `PUT /radio` ranges (`RC-9`): `<Label> must be from <min> to <max>.`
- `PUT /radio` or `POST /radio/at` without `farUnitAcknowledged: true` (`acknowledgeFarUnit: true`): `Confirm that the radio at the gate will be changed to match; this bridge cannot change it.`
- `POST /radio/at` count/length: `Send 1 to 8 commands of at most 48 characters each.`
- `GET /logs` `since`: `since must be a non-negative 32-bit integer.`
- `GET /logs` `max`: `max must be from 1 to 100.`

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
