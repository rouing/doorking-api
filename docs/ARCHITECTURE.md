# Architecture

How DoorKing Gate Manager works inside: the multi-repository suite, sign-in and gate access, per-gate multi-tenancy, the
pages and Resident Portal, where data is kept, scheduled transfers, cameras, the server log, how gate data flows,
real-time events and integrations, the command-line tool, tests, security and the project layout. For installing see
[INSTALL.md](INSTALL.md); for using the app, [MANUAL.md](MANUAL.md); for scripts and REST endpoints, [API.md](API.md);
for the PostgreSQL schema, [DB.md](DB.md).

## Contents

1. [Multi-repository suite](#multi-repository-suite)
2. [Signing in and gate access](#signing-in-and-gate-access)
3. [Per-gate multi-tenancy, portal & real-time events](#per-gate-multi-tenancy-portal--real-time-events)
4. [Features](#features)
5. [How settings are stored](#how-settings-are-stored)
6. [Scheduled transfers](#scheduled-transfers)
7. [Cameras](#cameras)
8. [Server log](#server-log)
9. [How data flows](#how-data-flows)
10. [Command-line tool](#command-line-tool)
11. [Tests](#tests)
12. [Security](#security)
13. [Project layout](#project-layout)

## Multi-repository suite

DoorKing Gate Manager spans 8 public repositories (plus the optional `doorking-alexa` Lambda skill) sharing a single-origin REST API contract (`docs/openapi.json`):

| Repository                            | Stack                                                                       | Role                                                                                                                                                                                                                                                                               |
| ------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`doorking-api`** (`api/`)           | Fastify 5 + Node.js 26 (native TypeScript) + PostgreSQL 18                  | Headless REST API, DKS Cloud SOAP client, direct transports, Dahua/Amcrest P2P camera `ffmpeg` runner, OAuth 2.1 Authorization Server, and background workers. Also serves `/help`, `/privacy`, `/download`, `/api/docs`, `/api/openapi.json`, and `/.well-known/assetlinks.json`. |
| **`doorking-webui`** (`web-ui/`)      | React 19 + Material 3 (`floor/material`) + Vite 8 PWA                       | Standalone browser and installable Progressive Web App served as static assets (via a `caddy:2-alpine` container or Caddy static root), talking to `doorking-api` over `/api/*`, with Web Serial (`local_serial`) and live bridge provisioning.                                    |
| **`doorking-mcp`** (`mcp/`)           | `@rouing/doorking-mcp` (Node.js 26 + `@modelcontextprotocol/server`)        | REST-backed MCP server supporting local `stdio` and remote Streamable HTTP (`/mcp`), delegating OAuth 2.1 + PKCE, dynamic client registration (`oauth_clients`), and token verification (`POST /internal/mcp/verify-token`) to `doorking-api`.                                     |
| **`doorking-protocol`** (`protocol/`) | `@rouing/doorking-protocol` (browser-safe TypeScript ESM)                   | Shared Series 30/4E & 1812 byte streams, bridge-host helpers, and API contracts consumed by the TypeScript repositories.                                                                                                                                                           |
| **`doorking-android`** (`android/`)   | Kotlin + Jetpack Compose Material 3 (`:app`, `:core-network`, `:wear`)      | Native Android phone/tablet client (`com.doorking.gate`) and Wear OS companion (`com.doorking.gate.wear`) with Glance widgets, Wear OS Remote Compose widgets, Quick Settings tiles, Android Auto (`androidx.car.app.category.IOT`), and Android 16+ AppFunctions.                 |
| **`doorking-win`** (`doorking-win/`)  | Windows 11 WinUI 3 + Windows App SDK + .NET 10 (`Doorking.Core`, `WinUI`)   | Native Windows desktop client (x64 & ARM64) with Windows DPAPI (`CurrentUser`) encrypted session storage, native Windows WebAuthn (`webauthn.dll`) passkey sign-in and step-up, Windows Hello app unlock, and a System Tray quick-buzz menu.                                       |
| **`doorking-lora-bridge`**            | ESP32-P4 Rev 3.x firmware (ESP-IDF v6.1.1; `p4-eth`, `p4-wifi6`, `p4-nano`) | RS-232/LoRa USB-to-WSS bridge firmware dialing out to `/api/bridge/v1` for remote Series 30 gate links.                                                                                                                                                                            |
| **`doorking-docker`** (`docker/`)     | Docker Compose + Caddy 2.10+ + PostgreSQL 18                                | Public production Compose stack consuming multi-arch GHCR images on a single HTTPS origin with post-quantum TLS (`X25519MLKEM768`) and On-Demand TLS (`/internal/caddy/ask`).                                                                                                      |
| **`doorking-alexa`** _(optional)_     | Node.js 26 ARM64 AWS Lambda (SAM / ASK)                                     | Optional Amazon Alexa Smart Home v3 adapter talking to `/api/oauth/alexa/*` and `/api/alexa/*`.                                                                                                                                                                                    |

## Signing in and gate access

```
Sign in (email-first lookup -> password, passkey, or per-gate OIDC SSO)
   ──> Your gates (admin / editor / readonly / resident)
   ──> Open a gate ──> every DKS call uses the gate's encrypted DKS login
```

1. **Accounts & email-first lookup** (`src/users.ts`, `web/routes/auth.ts`). Users sign in with a local username or
   confirmed email address; usernames and emails are case-insensitive and unique. An optional phone number (E.164,
   not verified) is shown to admins of the user's gates. Passwords are scrypt hashes (minimum 12 characters). There is
   no open sign-up page: gate admins create staff accounts (with a temporary password the user must replace on first
   sign-in, or an email invitation) or enable Resident Portal access on a directory entry. Nobody can read or set
   another user's password from the web; whoever runs the server can (`node cli.ts reset-password`).
   - **Email-first sign-in discovery** (`POST /api/auth/lookup`, `POST /api/sso/discover`): entering an email or
     username on the sign-in screen checks whether the user has required or optional per-gate OIDC Single Sign-On and
     surfaces only the matching identity provider or password/passkey prompt without leaking account existence across
     tenants.
   - Failed sign-ins within 15 minutes are limited per username and client address (5), per address (20), and per
     username from any address (50); the client address comes from Caddy's `X-Forwarded-For` (`clientIp` when
     `server.trustProxy` is enabled). Password reset requests, passkey sign-in starts, and single sign-on starts are
     limited per address (30), resets also per account (3).
   - Every sign-in attempt (password, passkey, OIDC SSO, Google ID token, or invitation acceptance) is recorded in
     `login_audit` (`src/portal.ts`) with timestamp, username/identifier, role, method, outcome, IP, and user-agent
     (never passwords or secret tokens), viewable by gate admins and automatically pruned after 180 days.
2. **Passkeys & hardware biometric keys** (`src/passkeys.ts`, table `passkeys`, `@simplewebauthn/server`;
   `src/biometric-keys.ts`, table `biometric_keys`):
   - **WebAuthn passkeys** can be registered under User Settings after re-authentication; they are discoverable
     (no username required at sign-in) with user verification required. Each passkey is bound to the Relying Party ID
     it was created on (`server.publicHost`, a verified per-gate custom domain, or `localhost`; Android native callers
     are verified against `config.android.sha256CertFingerprints` and Windows 11 native callers via `webauthn.dll`).
     Challenges live in memory for 5 minutes and are single-use; the signature counter must rise. Only public keys are
     stored.
   - **Browser passkey features** (`web-ui/`): conditional autofill (`autocomplete="username webauthn"`), automatic
     passkey creation after a fresh password sign-in on supported browsers (`conditionalCreate` within 2 minutes of
     sign-in), cross-device QR / one-time code approval (`src/passkey-approvals.ts`, 10-minute TTL, 5 tries max), and
     WebAuthn Signal API synchronization (`signalAllAcceptedCredentials`, `signalUnknownCredential`).
   - **Push passkey approval (2-digit number matching):** a user signing in or confirming step-up can send a push
     approval prompt (`POST /api/me/passkeys/approval/push`) to their already-authenticated Android or Web Push
     devices, displaying a 2-digit challenge number that must be matched on the approving device.
   - **Android hardware biometric keys (`biometric_keys`):** when signed in on Android with `BIOMETRIC_STRONG`
     enrolled, the app registers a hardware-backed Android Keystore ECDSA P-256 public key (`POST /api/me/biometric-keys`,
     linked to `sessions.token_hash`). The private key never leaves device hardware and is used to sign cryptographic
     step-up challenges (`POST /api/me/biometric-keys/challenge` → `/verify`) and push approvals.
3. **Per-gate OIDC Single Sign-On & native Google Sign-In** (`src/sso.ts`, `src/gate-sso.ts`, tables
   `gate_sso_providers` and `user_identities`, `openid-client`):
   - Gate administrators configure per-gate OpenID Connect providers (`gate_sso_providers`, IDs `g-<8-hex>`, callback
     `/api/sso/<id>/callback`) for staff roles (`admin`, `editor`, `readonly`). Resident accounts cannot use staff SSO
     (enforced by a PostgreSQL `CHECK` constraint on `gate_access`).
   - All OIDC discovery and token/JWKS fetches validate HTTPS URLs and pin resolved public unicast DNS IPs to block
     SSRF and DNS rebinding; multi-tenant Entra issuers (`/common`, `/organizations`, `/consumers`) are rejected.
     Client secrets are encrypted at rest with `doorking.key` (`AES-256-GCM`).
   - Per-provider settings include `allowed_domains` (Google also requires the Workspace `hd` claim), `auto_create`
     (auto-provisioning onto that gate only), `role_map` (`{ claim, map }` mapping group claims to `admin` / `editor` /
     `readonly` strictly on that gate), `strong_acrs` (ID token `acr` values accepted as MFA for `sessions.strong_at`),
     `max_age_hours`, `passwords` (allow or disable password sign-in), `default_for_new`, `show_on_login`, and
     `native_google`.
   - Per-user `gate_access.sso_mode` (`off`, `optional`, or `required`) controls whether a staff member on a gate may
     or must sign in via that gate's assigned SSO provider.
   - **Native Google Sign-In** (`POST /api/sso/google-nonce`, `POST /api/sso/google-id-token`): Android Credential
     Manager can sign in directly with a nonce-bound Google ID token when `native_google` is enabled on the provider.
4. **Email & per-gate BYO SMTP** (`src/email.ts`, `src/gate-email.ts`, tables `emails`, `email_tokens`,
   `gate_email_settings`, `nodemailer`):
   - Outbox table `emails` (bodies encrypted with `doorking.key`, cleared once sent; retries at 1/5/15/60/240 min)
     polled every 30 s.
   - **Per-gate outbound email (`gate_email_settings`):** each gate can send gate-scoped emails (`emails.gate_phone`
     set: invitations, welcome emails, access changes, admin password resets, portal requests, and gate alerts) using
     either the platform SMTP server (`mode = 'default'`, with custom `from_name` and `reply_to`) or its own
     Bring-Your-Own SMTP server (`mode = 'smtp'`, with DNS-pinned SSRF-safe transport and AES-256-GCM encrypted
     `smtp_password`). Account-wide security and self-service emails (`gate_phone IS NULL`) always use the platform
     mailer in `config.json`.
   - Outgoing HTML emails embed the gate's custom PNG/JPEG logo inline (`cid:gate-logo`) and include universal
     `/open-app` (`/go`) and `doorking://` deep links (`doorking://invite`, `doorking://signin`) plus store links when
     configured.
   - One-use token links (`email_tokens`, stored as SHA-256 hashes only, passed in the URL fragment `#verify=` /
     `#reset=` / `#invite=` so tokens never appear in HTTP access logs): confirm email (24 h), reset password (1 h),
     or accept an invitation (72 h).
5. **Web cookie sessions & native bearer sessions** (`src/users.ts`, `web/auth.ts`, table `sessions`):
   - Only the SHA-256 hash (`token_hash`) of a session token is stored in PostgreSQL, so sessions survive restarts and
     database backups cannot be replayed.
   - **Browser sessions (`client = 'web'`):** carried in the `sid` cookie (`HttpOnly`, `SameSite=Strict`, `Secure` over
     HTTPS). Expire after **30 minutes idle** (`security.sessionIdleMinutes`, default 30) or **7 days maximum age**
     (`security.sessionMaxHours`, default 168).
   - **Native app bearer sessions (`client = 'native'`):** requested at sign-in with header `X-Client-Auth: bearer`,
     returning a `dks_<64-hex>` token sent as `Authorization: Bearer dks_<64-hex>`. Native sessions expire after **90 days
     idle** (`security.nativeSessionIdleDays`, default 90) or **365 days maximum age** (`security.nativeSessionMaxDays`,
     default 365). `dks_` tokens are strictly for native app sessions and Alexa Smart Home OAuth access tokens. The legacy
     `POST /api/session/mint-bearer` endpoint is retired (`404`).
   - **Delegated MCP OAuth 2.1 sessions (`src/oauth-mcp.ts`, `web/routes/oauth-mcp.ts`):** `doorking-api` is the
     PostgreSQL-backed OAuth 2.1 Authorization Server for MCP clients (`oauth_clients`, `oauth_consents`,
     `oauth_auth_codes`, `oauth_grants`). Access tokens use the `dkm_<64-hex>` wire prefix (1-hour `sessions` rows linked
     via `oauth_grant_id` to `oauth_grants.grant_data`, storing SHA-256 of the raw 64-hex value in `sessions.token_hash`).
     Refresh tokens use HMAC-authenticated rotating `dkr_<grantId>_<secret>_<mac>` values with replay detection.
6. **Step-up verification** (`STEP_UP` in `web/requests.ts`, `sessions.strong_at`). Sensitive administrative actions
   require strong verification within `security.stepUpMinutes` (default 180 minutes / 3 hours): sending working-copy
   changes to the gate, starting a browser Web Serial sync lease (`POST /api/gates/:phone/local-sync/begin`), adding or
   switching a gate to Local RS-232 (`POST /api/gates/local-serial`, `POST /api/gates/:phone/login/local-serial`),
   managing schedules, changing the gate's DKS login/master code, managing gate users/roles/MFA, creating/revoking API
   keys, deleting stored gate data, changing gate branding/custom domain/BYO email/SSO/webhooks, and linking/unlinking
   SSO or approving another device.
   - `sessions.strong_at` is satisfied by any of four methods:
     1. **WebAuthn passkey** sign-in or step-up confirmation (`POST /api/me/step-up/options` → `POST /api/me/step-up`),
     2. **Hardware biometric key** challenge-response (`POST /api/me/biometric-keys/challenge` →
        `POST /api/me/biometric-keys/verify`, Android Keystore ECDSA P-256),
     3. **Push passkey approval** with 2-digit number matching (`POST /api/me/passkeys/approval/push`), or
     4. **OIDC SSO with strong MFA claims** (when the ID token has a recent `auth_time` and matches the provider's
        configured `strong_acrs` or standard `amr`/`acr` MFA indicators).
7. **First start.** While no account exists, the sign-in screen offers to create the initial administrator account
   using the one-time **setup code** printed to the server console (`journalctl -u doorking`), or via
   `node cli.ts create-admin <username>`.
8. **Gates** (`src/gate-list.ts`, table `managed_gates`). A gate is added once with its 4-digit master code, connection
   type (`dks_cellular`, `dks_data_ip`, `dks_voip`, `im_server_modem`, `network_tcp`, `rs232`, or `local_serial`),
   connection credentials or target, and gate configuration. For server-initiated gates (`POST /api/gates`), the server
   stages the row (`verified = false`), checks the login/target, and pulls residents; only when that pull succeeds is
   `verified` flipped to `true` and the caller granted `admin` access. For browser-bridged Local RS-232 gates
   (`POST /api/gates/local-serial`), the desktop browser pulls the initial `131,072`-byte `FULLHTTP.BIN` on Series 30/4E
   (or `6,144`-byte `data1812.bin` on Series 1812) over Web Serial first and submits it (`initialImageB64`, 512 KB body
   limit) so the server validates, decodes, and confirms the gate synchronously. The DKS login and master code are
   encrypted with AES-256-GCM.
9. **Roles** (table `gate_access`). Every user on a gate holds one of **4 roles**:
   - **`admin`**: full control over residents, vendors, board settings, live relays, Send to gate, schedules, cameras,
     gate users, API keys, custom domain, branding, BYO email, per-gate SSO, webhooks, and Resident Portal management.
   - **`editor`**: can edit the working copy (residents, vendors, notes, board settings), pull from the gate, control
     live relays, and review resident requests, but cannot Send to gate or change system/security settings (`gate-write`
     routes).
   - **`readonly`**: can view residents, vendors, board settings, activity, insights, history, and cameras, and trigger
     pulls (`gate` routes), with all editing controls disabled.
   - **`resident`**: scoped strictly to the **Resident Self-Service Portal** (`/api/portal/gates/:phone/*`) for their
     linked unit (`resident_portal`): Buzz Me In, unit activity feed, suspicious-event reporting, entry-code rerolling,
     and directory change requests.
10. **API keys** (`src/api-keys.ts`, table `api_keys`). Gate admins create per-gate keys (`dkg_<id>_<secret>`, stored
    as SHA-256 hashes) with a role (`admin`, `editor`, or `readonly`), optional fine-grained `scopes`
    (`residents:read`, `residents:write`, `settings:read`, `settings:write`, `transactions:read`, `relays:read`,
    `relays:write`, `pull`, `send`, `schedules:write`, `cameras:read`), and optional expiry. Sent as
    `Authorization: Bearer dkg_...`. Documented in [API.md](API.md) and [`docs/openapi.json`](openapi.json), with
    Swagger UI at `/api/docs`.

## Per-gate multi-tenancy, portal & real-time events

- **Custom domains & Caddy On-Demand TLS (`src/domains.ts`, table `gate_domains`):** A gate admin can bind a custom
  domain (e.g. `community.example.org`) via `PUT /api/gates/:phone/domain`. Verification
  (`POST /api/gates/:phone/domain/verify`) checks DNS CNAME/A/AAAA routing and `_doorking-verify.<domain>` TXT
  ownership (`doorking-verify=<token>`). Once verified, Caddy validates certificate issuance via the internal endpoint
  `GET /internal/caddy/ask?domain=<host>`, `doorking-mcp` syncs allowed hosts via `GET /internal/allowed-hosts`, and
  requests arriving on that hostname are automatically tenant-scoped to that gate. Pending unverified claims expire
  after 7 days.
- **Custom branding (`src/branding.ts`, table `gate_logos`):** Each gate can upload a custom raster logo (`PNG`,
  `JPEG`, or `WebP`, normalized to `<= 256x256` PNG via `ffmpeg`, served at `GET /api/branding/:token`), choose
  `logoMode` (`with_name` or `replace_name`), and set a URL slug (`?gate=<slug>`) so sign-in pages and outbound HTML
  emails (`cid:gate-logo`) display the community's branding.
- **Resident Self-Service Portal (`src/portal.ts`, `web/routes/portal.ts`):**
  - Gate admins enable portal access per directory code (`resident_portal`) and invite the resident by email. When a
    unit changes hands or portal access is turned off, `syncResidentPortal` performs a zero-residue turnover wipe of
    the previous resident's unit linkage (and cleans up sessions, passkeys, push tokens, and credentials if the
    account has no other gate access).
  - **Buzz Me In (`POST /api/portal/gates/:phone/buzz`):** triggers a fast momentary relay open (returning in ~1.5–2.2s
    with `cooldownSeconds` while background release is guarded by `relay_timers`), records a synthetic `Portal Open`
    event in `portal_events` (merged on read into Activity without altering hardware `tx_history`), and supports
    per-user `hiddenRelays` and admin all-relay access.
  - **Self-service tools:** daily-capped keypad entry-code rerolling (`resident_code_rerolls`), unit activity feed with
    camera thumbnails and suspicious-activity reporting (`suspicious_reports`), directory change requests
    (`resident_requests` with admin approve/reject workflow), and downloadable resident instruction PDFs
    (`src/resident-pdf.ts`, `pdf-lib`).
- **Recorded Relay Holds & Timed Hold-Open (`src/relay-timers.ts`, table `relay_timers`):** Every relay hold is
  recorded in `relay_timers`. A timed hold sets `release_at` (up to 24 hours) so a background worker releases the relay
  automatically; an untimed hold stores `release_at = NULL`. Releasing the relay clears the row, and admins can drop a
  stale record without contacting the gate via `DELETE /api/gates/:phone/relays/:relay/hold-record`.
- **Activity Insights (`src/tx-audit.ts`):** `GET /api/gates/:phone/audit` analyzes transaction history to surface
  repeated denied entry attempts, anomalous hours, high-frequency codes/cards, and security summaries.
- **Pull Archive (`src/pull-archive.ts`, table `gate_pull_archive`):** Every residents pull saves a point-in-time
  encrypted snapshot of `names.bin`, `phone.bin`, and `cards.bin` (retaining up to 20 snapshots per gate) that admins
  can inspect or restore into the working copy (`POST /api/gates/:phone/pull-archive/:id/restore`).
- **Outbound Webhooks (`src/webhooks.ts`, tables `webhooks`, `webhook_deliveries`):** Gate admins configure HTTPS
  webhooks with HMAC-SHA256 signing secrets (`X-Doorking-Signature`) for gate events (`pull`, `send`, `relay`, `buzz`,
  `alert`, `request`), delivered asynchronously with retries and SSRF-safe DNS validation.
- **Real-time SSE & Push notifications (`src/push.ts`, `src/fcm.ts`, `web/push.ts`):**
  - **Foreground Server-Sent Events:** `GET /api/gates/:phone/events` and `GET /api/portal/gates/:phone/events` stream
    live job progress (`%`), relay changes, and data updates with 25-second keepalives.
  - **Web Push (VAPID) & Firebase Cloud Messaging (FCM HTTP v1):** delivers gate alerts (`alert_prefs` per category:
    `gateFailures`, `suspiciousReports`, `residentRequests`, `residentChanges`, `repeatedDenied`, `adminAudit`),
    2-digit push passkey approval prompts, and coalesced silent background `gate_sync` data pushes (`collapse_key:
gate-sync-<phone>`) that keep Android Glance widgets, Quick Settings tiles, Wear OS, and Android Auto in sync.

## Features

Every staff page works on the open gate. Edits to gate data go to the **working copy** first and reach the physical
gate only with **Send to gate**. Anything that changes the gate hardware asks for confirmation first.

**Navigation (`web-ui/`).** On desktop and tablet widths, a persistent navigation sidebar displays the gate switcher
(with custom gate logo when configured), primary pages (**Residents**, **Vendors**, **Activity**, **Insights**,
**Relays**, **Board Settings** sub-pages), and bottom-pinned **History**, **Scheduled Transfers**, **System Settings**,
**Gate connection**, and **User Settings**. On phones, a bottom navigation bar provides quick access to **Residents**,
**Vendors**, **Activity**, **Gate** (connection sheet with Pull residents, Pull transactions, Send/Reset working copy,
and Live relays), and **More** (navigation drawer with **Insights**, **Board Settings**, **History**, **Scheduled
Transfers**, and **System Settings**). Users with the `resident` role open directly into the **Resident Portal** view.

**Install as an app (PWA) & native clients.**

- **Web UI / PWA (`web-ui/`):** Built with React 19, Material 3 (`floor/material`), and `vite-plugin-pwa` (Workbox).
  Caches only static application shell assets (`index.html`, JS, CSS, icons); `/api/*`, `/help`, `/privacy`, and
  camera media always go to the server.
- **Android & Wear OS (`android/`):** Native Jetpack Compose Material 3 app with dynamic color, biometric app lock,
  Glance home-screen widgets, Quick Settings tiles, Android Auto IoT screen, Android 16+ AppFunctions, and a Wear OS
  companion app (`:wear`) synced via the Wearable Data Layer.
- **Windows 11 (`doorking-win/`):** Native WinUI 3 desktop app with Mica backdrop, DPAPI session encryption, native
  `webauthn.dll` passkey support, Windows Hello unlock, and System Tray quick-buzz menu.

| Page                                 | Features                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Residents / Vendors**              | Table of the working copy: directory code, name, hidden, phone, entry code, security level, floor, elevator, cards, Resident Portal status, and notes (vendors: name, entry code, security level, cards, notes). Filter, sort by any column, bulk actions, and **Export CSV** in DoorKing's 62-column cloud format (`ResidentsExport.csv`). **Duplicates** (directory code, entry code, or card number shared by multiple entries, `findDuplicates` in `src/residents-edit.ts`) are flagged in red and block **Send to gate** until resolved. Clicking a row shows its recent transactions (with camera snapshots/clips), field-level audit history (`GET /api/gates/:phone/residents/:code/history`), Resident Portal invite/toggle controls, printable Resident Instructions PDF (`GET /api/gates/:phone/residents/:code/instructions.pdf`), and **Edit**. Every add, edit, delete, or code removal keeps the memory layout tidy (`tidyBoard`: directory sorted by name, empty slots first and vendors last; cards sorted by card number with no gaps; unused area codes dropped). |
| **Activity** (formerly Transactions) | The gate's transaction history merged with `portal_events`, newest first, loaded 2,000 at a time (`GET /api/gates/:phone/data?before=`): filter by time range or text, sort, **Download CSV**, and inspect or fetch Dahua/Amcrest camera snapshots and 2-minute video clips.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Insights**                         | Security and usage analytics (`GET /api/gates/:phone/audit`, `src/tx-audit.ts`): repeated denied keypad attempts, after-hours entries, busiest entrances, and resident suspicious-activity reports (`suspicious_reports`) and directory change requests (`resident_requests`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Relays**                           | **Live relay control** (momentary buzz, continuous hold/release, or timed hold-open via `relay_timers` for relays 0–2 and Tracker expansion relays 3–18) plus board relay configuration (names, strike time, open tones, entry-code range, postal switch, rotary dial 9, and Tracker 1/2 settings).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Board Settings**                   | **Display** (Single Line and 8 Line LCD messages), **Hold Open** (7 schedules + Holiday row), **Holidays** (32 dates + Holidays for Security Levels), **Security Levels** (levels 02–30, 4 time zones each), **Facility Codes** (enable flag + up to 10 codes), **Elevator Reference** (`ER1`–`ER8`), **Relay / Elevator**, and **Anti-Pass Back**. Each page supports **Save to working copy**, **Discard unsaved**, and **Clear**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **History**                          | Per-gate audit log (`history`), point-in-time **Pull Archive** snapshots (`gate_pull_archive`) with one-click restore, and admin **Login Audit** (`login_audit`). Working-copy changes show a before/after field diff with **Revert**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Scheduled Transfers**              | Recurring per-gate jobs running on selected days and times: **Send working copy to gate**, **Pull residents**, **Pull transactions**, and **Get camera snapshots**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **System Settings**                  | (admins) **Gate login** (DKS credentials & master code), **Gate users** (accounts, roles, invitations, per-user SSO mode, MFA reset), **Single Sign-On** (`gate_sso_providers`), **Custom domain** (`gate_domains`), **Branding & logo** (`gate_logos`), **Outbound email** (`gate_email_settings` & delivery log), **Alert rules** (`prefs.alerts`), **API keys** (`api_keys`), **Webhooks** (`webhooks`), **Gate configuration & settings**, **Working copy files** (`.bin` downloads), **Device association**, **Gate cameras** (including per-channel relay mapping), and **Delete stored gate data**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Resident Portal**                  | (`resident` role and staff preview) **Buzz Me In** entrance buttons (with cooldown progress and customizable hidden relays), unit **Activity** feed (with camera snapshots and **Report suspicious activity**), **Entry code reroll** (daily limit), **Request directory change**, and **Resident Instructions PDF**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## How settings are stored

Settings live in one of five places, depending on what they belong to:

| Where                                                                                                                                                                       | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Shared by                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| **The gate** (and its base/working copy in PostgreSQL: `gate_files`, `gate_residents`, `gate_cards`, `gate_settings`, `gate_working`, `gate_working_secrets`, `gate_state`) | Residents, vendors, cards, and every hardware board setting: Display, relay settings, Hold Open, Holidays, Security Levels, Facility Codes, Elevator, Anti-Pass Back, master code, talk time, outside line digit, directory code digits, area codes, and read-only board stamps. Read by pulls, edited in the working copy, written by **Send to gate**.                                                                                                                                                                                                                                                                                                                                                                                         | Everyone who manages the gate                |
| **Database, per gate** (PostgreSQL, keyed by phone number)                                                                                                                  | Gate configuration, Floors/Elevators switches, relay names, Device Association, alert rules (`prefs`); custom branding (`gate_logos`); custom domain (`gate_domains`); outbound email (`gate_email_settings`); per-gate OIDC SSO (`gate_sso_providers`); resident/vendor notes (`notes`); transaction history (`tx_history`, `tx_pulls`); pull archive (`gate_pull_archive`); recorded relay holds (`relay_timers`); camera settings (`cameras`, password encrypted) and snapshot log (`snapshots`); scheduled transfers (`schedules`); webhooks (`webhooks`, `webhook_deliveries`); Resident Portal tables (`resident_portal`, `resident_requests`, `portal_events`, `resident_code_rerolls`, `suspicious_reports`); audit history (`history`). | Authorized users of that gate                |
| **Database, per account**                                                                                                                                                   | Account (`users`: scrypt password hash, confirmed/pending email, phone, dark mode, `alert_prefs`, `hidden_relays`), linked SSO identities (`user_identities`), sessions (`sessions`, token hashes and optional `oauth_grant_id`), OAuth clients and grants (`oauth_clients`, `oauth_consents`, `oauth_auth_codes`, `oauth_grants` with `grant_data` for MCP permissions), passkeys (`passkeys`), Android hardware biometric keys (`biometric_keys`), push registrations (`push_subscriptions`, `fcm_tokens`), gate access (`gate_access`: role and `sso_mode` per gate), and login audit (`login_audit`).                                                                                                                                        | That user (and gate admins for access/audit) |
| **Database, per gate (system)**                                                                                                                                             | The gate's master code and DKS login (`managed_gates`, encrypted with AES-256-GCM).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | The gate's operations                        |
| **Client local storage**                                                                                                                                                    | Browser `localStorage` (remembered username, theme mode, display layout, opt-out web diagnostics toggle); Android `EncryptedSessionStore` + `BiometricKeyManager` (Android Keystore); Windows 11 DPAPI `CurrentUser` session store. Never a DKS password or gate master code.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | That device                                  |

**Encryption.** On first start the server creates `doorking.key` next to `config.json` (`paths.keyFile`): 32 random
bytes as 64 hex digits, mode `0600`. Master codes, gates' DKS passwords, camera recorder passwords, per-gate OIDC SSO
`client_secret` values, per-gate BYO SMTP passwords, outbound webhook secrets, Web Push VAPID private keys in `meta`,
queued email bodies, and stored `.bin` gate files (`gate_files` and `gate_pull_archive`) are encrypted with
**AES-256-GCM** using that key. Keep the database and `doorking.key` together: without the key the encrypted values
cannot be read, and anyone with both can decrypt them. All **60 tables** (58 application tables plus `meta` and `schema_migrations`) and
**68 foreign keys** are defined in `sql/schema.sql` and documented in [DB.md](DB.md).

## Scheduled transfers

Each gate has its own list of scheduled jobs (`src/schedules.ts`, table `schedules`):

- An entry has days of the week (`0`–`6`), a 24-hour time (server local time), and any combination of: **Send working
  copy to gate**, **Pull residents**, **Pull transactions**, and **Get camera snapshots**, executed in that order.
  Send is skipped when the working copy has no unsent changes. On `local_serial` gates (`capabilities.serverInitiated === false`),
  schedules can only include `snapshots` because gate transfers require a connected desktop browser.
- On DoorKing 1812 gates while `dks.enable1812Writes` is `false`, creating or updating a schedule with `send` returns HTTP `409`, and `runScheduledAction` skips any pre-existing `send` action cleanly (`{ note: 'Send skipped: 1812 writes are disabled' }`).
- The server checks every 30 seconds (`schedules.checkSeconds`). A time missed while the server was stopped runs once
  on startup. **Run now** queues an entry immediately.
- Due entries queue per DKS login and run one at a time on that login; gates with different DKS logins run in parallel.
  Each transfer runs with the gate's stored DKS login (`managed_gates`) and records its outcome in History.

## Cameras

A gate can have a **Dahua or Amcrest recorder** (NVR/DVR) watching it (`src/cameras.ts`, `src/camera-runner.ts`,
`src/camera-settings.ts`, `src/camera-log.ts`). The server pairs gate transactions with recorder footage over
Dahua's P2P cloud by serial number—requiring no port forwarding or VPN at the gate.

### How it connects

```
server (dahua-p2p tunnel, in process) ──Dahua P2P cloud──> recorder
   │      127.0.0.1:<port>                (by serial)
   └──spawns──> ffmpeg ──rtsp://127.0.0.1:<port>──> tunnel
                 /cam/playback  (recorded footage, for pictures and videos)
                 /cam/realmonitor (live picture, for Test and the live view)
```

- **The bridge** uses the in-process `dahua-p2p` tunnel bound to a free port on `127.0.0.1` only.
- **ffmpeg** reads RTSP streams from the local tunnel port to capture JPEG keyframes (`ch<N>-<SS>.jpg`), 2-minute
  H.265/H.264 MP4 clips (`ch<N>.mp4` tagged `hvc1` + thumbnail `ch<N>.jpg`), or live MJPEG streams.
- **Per-channel relay mapping (`channels[].relays`):** Each configured camera channel (`1`–`64`) can optionally list
  which gate relays (`0`–`18`) it covers so transactions on a specific entrance only fetch footage from matching
  channels.
- **Clean-up (`tidySnapshots`):** Runs at startup, hourly, and before snapshot runs to remove partial temporary files
  and prune minute folders older than the configured retention (`keepDays`: 15, 30, 60, 90, or forever).

## Server log

Written through [LogTape](https://logtape.org) (`src/logging.ts`) to the console (`journalctl -u doorking`, info and
above) and `logs/server.jsonl` (rotated at 5 MB across `.1`–`.5`, debug and above, structured JSON Lines with
`requestId`, `user`, `gate`, and `job` context). Sensitive fields (passwords, master codes, tokens, secrets, API keys,
and email addresses) are automatically masked before writing.

## How data flows

```
gate ──pull──> gate_files 'base' (what the gate holds) ──decode──> working copy as values: gate_residents, gate_cards,
                   │      unsent changes put back on top ─┘          gate_settings, gate_working (edited by every page)
                   └──round-trip and rebuild checks──> gate_state (+ gate_pull_archive)
base + values ──build──> files ──send──> gate ──verify pull──> base := what was sent when they match
```

- The latest residents pull is kept encrypted in `gate_files` (`copy = 'base'`), archived in `gate_pull_archive`, and
  decoded into relational working-copy tables (`gate_residents`, `gate_cards`, `gate_settings`, `gate_working`).
- Every pull runs a **round-trip check** and a **rebuild check** (`gate_state`, see [DB.md](DB.md)). A gate whose base
  copy fails the round-trip check is locked against editing so corrupted buffers can never be uploaded.
- Edits modify only the working copy; `writeCacheFiles` verifies that rebuilding the `.bin` buffers from the decoded
  values reproduces the exact bytes before committing.
- **Send to gate** uploads only modified 128-byte blocks (`.map` change maps) or the full `131,072`-byte `FULLHTTP.BIN` image on Series 30/4E (on DoorKing 1812: `6,144`-byte `data1812.bin`, refused with HTTP `409` while the operator switch `dks.enable1812Writes` (env `DKS_ENABLE_1812_WRITES`) is `false`, its default until sends are verified on physical 1812 hardware; the working copy stays editable), then immediately re-pulls the gate's
  residents to verify that the controller memory matches what was sent.
- **Hardware families & capability dispatch (`src/families/`):** each gate has an immutable `systemFamily` (`series30`, `series4e`, or `series1812`, stored in `managed_gates.system_family`). A `GateFamilyAdapter` bundles that family's settings codec, directory/working-copy codec, transaction codec, relay codec, firmware range, and transport factory, so the cache, pull archive, `tx_history`, and routes dispatch through it instead of branching on the family. `capabilitiesFor({ connType, systemFamily, boardModel, boardRevision, memPlus }, { enable1812Writes })` (`src/gate-pull.ts`) is the single server-side capability authority; clients read the returned capabilities object and maintain no per-family fallback tables. A DoorKing 1812 gate stores a single `data1812.bin` image (`6,144` bytes), with pending encrypted password edits kept in `gate_working_secrets` (replacing legacy `secrets1812.json`), masked on `GET /settings` and never returned by `GET /files/:name`.
- **Board profiles (`src/board-profiles.ts`):** optional `board_model`, `board_revision`, and `mem_plus` columns on `managed_gates` narrow the family's base capabilities (rules can only remove capabilities; Not set or Unknown removes nothing). `profileCheck` compares the configured Series 30 model or Series 4E MemPLUS setting against the last pull's `Memory chips` byte as advisory feedback only, and `profileBlockers` blocks sends when unsent edits depend on a capability the active profile removes.
- **`names.bin` wire converters:** stored Series 30/4E images take shape **S1** (`64,000` B, dir `0xF80`, 255 AC), **S2** (`64,000` B, dir `0xF80`, 10 AC), or **S3** (`63,104` B, dir `0xC00`, 10 AC). Direct-link and `FULLHTTP.BIN` wire transfers always carry `64,000` bytes (S1 or S2); S3 converts to/from S2 by inserting or stripping the `0x380` bytes of `0xFF` padding at `[0xC00, 0xF80)`.
- **Recorded `area_code_mode`:** `gate_files` and `gate_pull_archive` hold `10`, `255`, or `NULL` (not recorded, or `series1812`), rather than deriving `gate_working`'s mode from file bytes. `gate_working` always holds a value (`NOT NULL`), which on `series1812` is an unused `255` placeholder. A base stored before the column existed has `NULL` until the gate's next pull or send, which records the gate's area-code setting when neither the pulled image nor the stored base states a mode.
- Direct **DoorKing 1812** links use the shared browser-safe protocol package `@rouing/doorking-protocol` (re-exported by `src/transports/index.ts` for board handshake, master-code authentication, data/transaction transfers, and clock sync; `rtscts: false` on RS-232) and `src/transports/series1812-relays.ts` (TCP-only live relays on default port `1500` pinned via `validateNetworkTarget`, opening a fresh socket per call and disconnecting immediately on teardown, because the board pauses its own transaction emails while a direct network connection is open; for the same reason no server job or client polls 1812 relay status in the background, so relay reads happen only on demand and the Hold/Release actions use the `relay_timers` safety net).
- Transactions (`rcv_out.bin` / `RCV_OUT.BIN`, 10-byte Series-30 or 13-byte 1812 records) are merged incrementally into `tx_history` under a per-gate transaction advisory lock
  (`pg_advisory_xact_lock`) so history persists indefinitely after the hardware's ring buffer wraps.
- **Web Serial local-sync bridge & lease-backed jobs (`web/routes/local-sync.ts`, `web/jobs.ts`):** For offline
  `local_serial` gates—and as an on-site USB-to-RS-232 fallback on any existing gate—a gate admin's desktop Chromium
  browser drives the Series-30 RS-232 serial wire directly while the server remains the single source of truth for
  binary packing/unpacking, round-trip verification, working-copy rebasing, audit history, SSE, webhooks, and alerts:
  - `POST /api/gates/:phone/local-sync/begin` (`gate-admin`, `webOnly`, `STEP_UP`, `requireStrongAdmin`, rate-limited,
    `Cache-Control: no-store`) claims a per-gate `local-serial:<phone>` job with a session-bound lease (`leaseId`,
    sliding heartbeat TTL up to a 15-minute hard deadline, or 60s / 5-minute deadline for `what: 'relays'`), returning
    `serialBaud`, `masterCode` (omitted for `relays`), and for `send` the pre-packed base64 `131,072`-byte
    `sendImageB64` plus `changedBlocks` and `residentCounts`.
  - `POST /api/gates/:phone/local-sync/:leaseId/heartbeat` (`leaseAuth: true`) extends the lease TTL, updates the phase
    (`connecting` | `reading` | `writing` | `verifying`), and streams sanitized log lines to foreground SSE subscribers.
  - `POST /api/gates/:phone/local-sync/:leaseId/complete` (`leaseAuth: true`, 512 KB body limit) validates strict
    canonical base64 (`131,072`-byte `FULLHTTP.BIN` or `100,006`-byte `rcv_out.bin` with a valid `TMP.BIN` ring-buffer
    trailer), runs `verifySend` with `series30VerifyIgnore(firmware)` on `send`, and commits through the standard
    `applyResidentsPull`, `handleTransactionsPulled`, or `handleSendVerified` pipelines.
  - `POST /api/gates/:phone/local-sync/relay-event` (`leaseAuth: true`) records browser-executed live relay commands
    (`M`/`P`/`R`/`T` and 19-char `0`/`1` `codes`) to History, webhooks, SSE, and FCM.
  - `DELETE /api/gates/:phone/local-sync/:leaseId` (`leaseAuth: true`) aborts a lease cleanly (including `pagehide`
    `keepalive` requests). During graceful shutdown (`Application.stop()` in `web/app.ts`), non-critical leases
    (`connecting`, `reading`, `relays`) are cancelled immediately while critical leases (`writing`, `verifying`, or
    `completing`) get a bounded ≤ 60-second drain window with continuation routes kept open in `web/requests.ts`.

## Command-line tool

`node cli.ts` (`api/cli.ts`) provides local binary file parsers (`transactions`, `board`, `phones`, `cards`,
`directory`, `rcvout`), direct DKS Cloud diagnostic commands (`cloud-login`, `cloud-status`, `cloud-download`,
`cloud-pull`), and server administration commands:

- `node cli.ts db-setup [--test-db]` — creates the PostgreSQL role and database(s), loads `sql/schema.sql`, and
  generates `doorking.key`
- `node cli.ts create-admin <username>` — creates an admin account and grants admin on any unowned gates
- `node cli.ts reset-password <username>` — resets a local account's password
- `node cli.ts grant <username> <phone> [admin|editor|readonly|resident]` — grants gate access
- `node cli.ts test-email <address>` — sends a test email and prints SMTP delivery status
- `node cli.ts sso-check [provider-id]` — verifies OIDC discovery and JWKS endpoints
- `node cli.ts emails` — lists recent rows from the `emails` outbox

## Tests

```sh
npm test   # runs node --test across test/*.test.ts
```

Suites in `api/test/` include: `biometric-keys`, `board-files`, `branding-wave2`, `dual-host-wave1`, `fcm`, `features`,
`gate-cache`, `gate-domains`, `gate-email`, `gate-sso-wave3`, `local-sync`, `relay-control`, `residents-edit`,
`series1812-relays`, `series1812-soap`, `series1812-stream`, and `sso-native`.
Binary board encodings are verified byte-for-byte against hardware captures, and database tests run in isolated
per-test PostgreSQL schemas (`t_<random>`) inside `doorking_test` (see [DB.md](DB.md)).

## Security

- **Host, Origin & proxy hardening:** `doorking-api` binds to `127.0.0.1:8080` and validates `Host` (never
  `X-Forwarded-Host`) and `Origin` against `server.publicHost` (e.g. `gate.example.com`) and verified per-gate custom
  domains (`community.example.org`). Caddy 2.10+ terminates HTTPS with post-quantum `X25519MLKEM768` key exchange and
  validates On-Demand TLS domains via `GET /internal/caddy/ask` (restricted to loopback/internal networks with no
  forwarded headers).
- **Content Security Policy & headers:** `doorking-api` applies `@fastify/helmet` (`default-src 'self'; style-src
'self' 'unsafe-inline'; img-src 'self' data:`, `frameguard: deny`, `referrer-policy: same-origin`) for API and
  built-in documentation pages (`/help`, `/privacy`, `/api/docs`), while `doorking-webui` serves the React 19 +
  Material 3 (`floor/material`) SPA with strict CSP and security headers from Caddy. Public routes without gate data are
  `/api/health`, `/api/version`, `/help`, `/privacy`, `/download`, `/api/openapi.json`, `/api/docs`,
  and `/.well-known/assetlinks.json`.
- **Authentication & rate limiting:** Passwords use `scrypt` (`N=32768, r=8, p=1`, 64-byte derived key); failed
  sign-ins are rate-limited per user+IP, per IP, and per user before checking the hash, with constant-time dummy
  verification for unknown usernames.
- **Sessions & tokens:** Web cookies (`sid`, 30m idle / 7d max), native bearer tokens (`dks_<64-hex>`, 90d idle /
  365d max), email tokens, and API keys (`dkg_<id>_<secret>`) store only SHA-256 hashes in PostgreSQL. Native FCM
  tokens and hardware biometric keys link to `sessions(token_hash) ON DELETE CASCADE` so sign-out, expiry, or app
  uninstallation (`UNREGISTERED`) cleans up credentials automatically.
- **Step-up protection:** Every route in `STEP_UP` (`web/requests.ts`) requires a fresh passkey, Android hardware
  biometric key signature, 2-digit push passkey approval, or MFA-verified SSO assertion within
  `security.stepUpMinutes` (180 minutes).
- **SSRF & tenant isolation:** Per-gate OIDC SSO discovery/token calls, per-gate BYO SMTP connections, and outbound
  webhooks resolve and pin public unicast DNS records to block private-network SSRF and DNS rebinding. Custom domains,
  per-gate SSO (`role_map`, `auto_create`), and Resident Portal sessions are strictly isolated to their owning gate.

## Project layout

### Workspace repositories

```
doorkings/
  api/                   doorking-api: Fastify 5 + Node.js 26 + PostgreSQL 18 headless REST API (detailed below)
  web-ui/                doorking-webui: React 19 + Material 3 (floor/material) + Vite 8 PWA
  mcp/                   doorking-mcp: @rouing/doorking-mcp (stdio + Streamable HTTP + OAuth 2.1 + PKCE)
  protocol/              doorking-protocol: @rouing/doorking-protocol (browser-safe streams & contracts)
  android/               doorking-android: Kotlin + Jetpack Compose M3 (:app, :core-network, :wear)
  doorking-win/          doorking-win: Windows 11 WinUI 3 + Windows App SDK + .NET 10
  DKS-RS232-USB-BRIDGE/  doorking-lora-bridge: ESP32-P4 Rev 3.x firmware (p4-eth, p4-wifi6, p4-nano)
  docker/                doorking-docker: production Docker Compose stack (Caddy + web-ui + api + mcp + postgres)
```

### `api/` (`doorking-api`) layout

```
api/
  README.md              overview, features, quickstart, CLI and documentation links
  LICENSE                MIT license
  Dockerfile             production Node.js 26 container image
  docker-compose.yml     standalone API + PostgreSQL compose file
  config.example.json    committed configuration template (copy to config.json, mode 0600)
  package.json           Node.js 26 server dependencies and scripts (no frontend/UI packages)
  tsconfig.json          TypeScript typecheck configuration (tsc --noEmit)
  index.ts               re-exports every module in src/
  cli.ts                 command-line tool (parsers, DKS Cloud tools, db-setup, account & SSO commands)
  sql/
    schema.sql           idempotent PostgreSQL 18 schema (60 tables, 77 indexes, and 68 foreign keys)
  docs/
    ARCHITECTURE.md      technical overview (this file)
    INSTALL.md           installation, config.json, systemd/Docker/Caddy, SSO, and operations guide
    MANUAL.md            user and administrator guide (rendered live at GET /help)
    PRIVACY.md           privacy policy across Android, Wear OS, Windows, Web UI, and MCP (GET /privacy)
    API.md               REST API guide and curl examples
    DB.md                PostgreSQL 18 schema, encryption boundaries, and table reference
    BITMAP.md            Series-30 controller binary memory map (names.bin, phone.bin, cards.bin, rcv_out.bin)
    BITMAP-1812.md       DoorKing 1812 binary memory map (data1812.BIN, RCV_OUT.BIN)
    openapi.json         OpenAPI 3.1 specification (served at GET /api/openapi.json and /api/docs)
    ResidentInstructions.pdf  template/sample resident instructions PDF
    screenshots/         sample-data screenshots used in README.md
  src/
    config.ts            server settings (config.json + env vars + CLI flags, validated with Zod)
    types.ts             shared TypeScript interfaces and API payload types
    shared.ts            validation limits and shared constants (password length, note length, cards per entry)
    errors.ts            httpError helper carrying HTTP status codes
    logging.ts           LogTape structured logger (console + rotating logs/server.jsonl with redaction)
    db.ts                PostgreSQL pool (pg), schema loader, query helpers, AES-256-GCM encryption, setupDatabase
    board-files.ts       binary parsers and builders for names.bin, phone.bin, cards.bin, and rcv_out.bin
    board-1812.ts        binary primitives and layouts for DoorKing 1812 data1812.bin and RCV_OUT.BIN
    gate-settings.ts     Series-30 board settings field table (byte offsets, encodings, limits in names.bin)
    settings-1812.ts     DoorKing 1812 settings codec across 12 groups (with firmware gates & secret masking)
    families/            hardware family adapters (series30, series4e, series1812)
    transports/          direct TCP/RS-232/bridge/SOAP transports (incl. series1812-relays.ts)
    residents-edit.ts    pure functions for editing residents/vendors/cards and duplicate detection
    entry-codes.ts       entry-code generation and collision checks
    holidays.ts          built-in fixed-date holiday helpers
    phone.ts             phone number normalization and E.164 formatting helpers
    gate-state.ts        relational working-copy decoder/builder, round-trip check, and rebuild check
    gate-cache.ts        encrypted gate_files storage, change maps (.map), send preparation and verification
    dks-cloud.ts         DKS Cloud SOAP over HTTPS client
    gate-pull.ts         DKS Cloud pull/send session runner and live relay read/control
    pull-archive.ts      point-in-time pull archive snapshots (gate_pull_archive) and working-copy restore
    relay-timers.ts      timed relay hold-open auto-release (relay_timers)
    users.ts             local accounts (scrypt), web cookie sessions, native bearer sessions, MCP grants
    gate-list.ts         managed_gates (encrypted DKS login & master code), 4-role gate_access, deleteGateData
    api-keys.ts          per-gate hashed API keys (dkg_...) with role, scopes, and expiry
    passkeys.ts          WebAuthn passkey registration, sign-in, and step-up verification
    passkey-approvals.ts cross-device passkey approval codes and 2-digit push approval challenges
    biometric-keys.ts    Android Keystore ECDSA P-256 hardware biometric keys (biometric_keys)
    sso.ts               OpenID Connect flows, DNS-pinned discovery, account linking, and native Google ID tokens
    gate-sso.ts          per-gate OIDC provider CRUD, encryption, role_map, and tenant isolation (gate_sso_providers)
    domains.ts           per-gate custom domains, DNS CNAME/A/TXT verification, and expiry sweep (gate_domains)
    branding.ts          per-gate custom logos, ffmpeg PNG normalization, and branding slugs (gate_logos)
    email.ts             encrypted SMTP outbox, one-use token links (email_tokens), HTML templates, inline CID logos
    gate-email.ts        per-gate BYO SMTP settings, DNS-pinned transport, and test delivery (gate_email_settings)
    push.ts              Web Push (VAPID) subscription management and encrypted payload delivery
    fcm.ts               Firebase Cloud Messaging HTTP v1 client (alerts, push approvals, silent gate_sync)
    portal.ts            Resident Self-Service Portal, buzz, rerolls, requests, suspicious reports, login_audit
    resident-pdf.ts      per-resident printable instructions PDF generator (pdf-lib)
    prefs.ts             per-gate preferences, Device Association, and alert rules
    notes.ts             per-gate local resident/vendor unit notes
    tx-history.ts        incremental transaction history merger (tx_history, tx_pulls)
    tx-audit.ts          transaction security & activity insights analyzer
    audit.ts             audit history log (history), field-level diffs, and working-copy reverts
    schedules.ts         per-gate scheduled transfers
    cameras.ts           Dahua/Amcrest snapshot and 2-minute video clip runner
    camera-settings.ts   camera configuration validation and encrypted recorder password storage
    camera-log.ts        snapshot minute status tracking and retention clean-up (tidySnapshots)
    camera-runner.ts     in-process dahua-p2p RTSP tunnel and ffmpeg process runner
    snapshot-files.ts    snapshot/video filename helpers and no-footage transaction filters
    webhooks.ts          outbound HMAC-SHA256 signed webhooks and delivery retry queue
    transactions.ts      legacy DoorKing32 TRANSnnn.TRA parser
    carchive.ts          MFC CArchive binary reader (used by transactions.ts)
    markdown.ts          renders docs/MANUAL.md and docs/PRIVACY.md into HTML for /help and /privacy
  web/
    server.ts            process entry point: loads config, initializes services, starts Application
    app.ts               Application lifecycle: start() (DB, migrations, Fastify, background timers) and stop()
    migrations.ts        idempotent startup data migrations
    context.ts           shared runtime state, database store, SSE event hub, and per-gate serial queues
    modules.ts           wires server modules ({ context, auth, mail, editing, snapshots, jobs, webhooks })
    requests.ts          Fastify server setup, security headers, host/origin/auth/role/scope/step-up enforcement
    routing.ts           typed route builder (route())
    auth.ts              rate limiters, cookie & bearer sessions, step-up, allowed hosts, custom domain routing, SSE
    mail.ts              high-level account, portal, and gate alert email dispatchers
    push.ts              unified Web Push + FCM alert and silent gate_sync dispatcher
    editing.ts           working-copy data/settings/edits, History reverts, and preferences
    jobs.ts              wires job modules and background runners
    jobs/                GateLockManager (web/jobs/lock-manager.ts) unifying jobs, relay calls, Web Serial leases,
                         snapshot refreshes, schedules, and deleting guards; pulls, sends, and scheduled transfer runner
    snapshots.ts         camera snapshot/video orchestration and media file responses
    webhooks.ts          webhook event dispatch and background delivery worker
    routes/              REST API route modules (plus bridges/ sub-routes):
      account.ts         /api/me/* (profile, password, email, passkeys, biometric keys, SSO links, push, AI clients)
      auth.ts            /api/session, /api/auth/lookup, /api/sso/*, password reset, invite acceptance
      oauth-mcp.ts       /.well-known/oauth-authorization-server, /register, /authorize, /oauth/consent/:id,
                         /oauth/approve, /token, /revoke (plus /oauth/* aliases), /internal/mcp/verify-token
      oauth-mcp-html.ts  HTML consent page rendering for MCP OAuth 2.1 authorization
      cameras.ts         /api/gates/:phone/cameras/* and /snapshots/* (settings, live test/stream, media files)
      connections.ts     /api/gates/:phone/pull, /send, /job, /events (SSE), and /pull-archive/*
      docs.ts            /internal/caddy/ask, /internal/allowed-hosts, /api/health, /api/version, /api/key-info,
                         /.well-known/assetlinks.json, /download, /help, /privacy, /api/openapi.json, /api/docs
      gates.ts           /api/gates/* (CRUD, local-serial add/login switch, users, roles, SSO, custom domain,
                         logo/branding, BYO email, API keys, login audit, resident requests, delete-data) and
                         /api/branding/:token, /open-app (/go)
      local-sync.ts      /api/gates/:phone/local-sync/* (browser Web Serial lease begin, heartbeat, complete, abort,
                         and relay-event bridge)
      portal.ts          /api/portal/gates/:phone/* (Resident Self-Service Portal: me, status, buzz, activity,
                         events SSE, reroll-code, requests, suspicious-reports, instructions.pdf)
      relays.ts          /api/gates/:phone/relays/* (live relay state, momentary/hold control, timed hold-open)
      residents.ts       /api/gates/:phone/residents/*, /directory-codes/*, and /data (residents, notes, portal,
                         instructions PDF, transactions)
      schedules.ts       /api/gates/:phone/schedules/* (CRUD and Run now)
      webhooks.ts        /api/gates/:phone/webhooks/* (CRUD, test ping, delivery log)
      working-copy.ts    /api/gates/:phone/settings, /prefs, /working-copy/*, /history, /audit, /revert
  test/                  62 node --test suites
  tools/                 optional local ffmpeg binary and license texts (not in git)
  media/<phone>/         per-gate camera snapshots and video clips (snapshots/)
  logs/                  rotating server.jsonl structured log files
```
