<div align="center">
  <img src="docs/icon.png" alt="DoorKing Gate Manager" width="96" />
  <h1>DoorKing Gate Manager — API</h1>
  <p><em>Headless Fastify REST API, DKS Cloud sync engine, and PostgreSQL 18 backend for DoorKing telephone-entry gates.</em></p>
  <p>
    <a href="https://github.com/rouing/doorking-api/actions/workflows/docker.yml"><img src="https://img.shields.io/github/actions/workflow/status/rouing/doorking-api/docker.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=GHCR%20build" alt="GHCR Build" /></a>
    <a href="https://github.com/rouing/doorking-api/tags"><img src="https://img.shields.io/github/v/tag/rouing/doorking-api?style=flat-square&label=version&color=0078D4" alt="Version" /></a>
    <a href="https://github.com/rouing/doorking-api"><img src="https://img.shields.io/github/languages/top/rouing/doorking-api?style=flat-square&logo=typescript&logoColor=white&color=3178C6" alt="Top Language" /></a>
    <a href="https://github.com/rouing/doorking-api/commits/main"><img src="https://img.shields.io/github/last-commit/rouing/doorking-api?style=flat-square&color=2EA44F" alt="Last Commit" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/rouing/doorking-api?style=flat-square&color=blue" alt="License: MIT" /></a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D26-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 26" />
    <img src="https://img.shields.io/badge/PostgreSQL-18-4169E1?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL 18" />
    <img src="https://img.shields.io/badge/Fastify-5-000000?style=flat-square&logo=fastify&logoColor=white" alt="Fastify 5" />
    <img src="https://img.shields.io/badge/OpenAPI-3.1-6BA539?style=flat-square&logo=openapiinitiative&logoColor=white" alt="OpenAPI 3.1" />
    <img src="https://img.shields.io/badge/Arch-ARM64%20%C2%B7%20x64-0078D4?style=flat-square" alt="Arch ARM64 · x64" />
  </p>
</div>

---

## About

`doorking-api` is the headless backend for **DoorKing Gate Manager**, a self-hosted replacement for the discontinued DoorKing32 desktop software. It runs TypeScript directly on Node.js 24 with Fastify 5 and PostgreSQL 18, communicating with physical DoorKing telephone-entry controllers (**Series 30**, **Series 4E**, and **DoorKing 1812 Access Plus**) over DKS Cloud (**DKS Cellular**, **DKS Data over IP**, **DKS VoIP Voice + Data**, and **IM Server Modem**), optional server-initiated direct links (**Network (TCP)** and **RS-232 Direct**), and browser-bridged **Local RS-232 (Web Serial)** (`local_serial`—both for standalone offline gates and as an on-site USB-to-RS-232 fallback on any existing gate).

It pulls residents and transactions from the gate, maintains a local working copy for editing residents, vendors, and board settings, and uploads only changed memory blocks back to the controller. It also drives live relay actions, captures Dahua/Amcrest P2P camera clips for gate events, and serves the REST API consumed by the [Web UI](https://github.com/rouing/doorking-webui), [MCP server](https://github.com/rouing/doorking-mcp), [Android app](https://github.com/rouing/doorking-android), and [Windows desktop client](https://github.com/rouing/doorking-win).

> **Safety warning:** Sending working-copy changes and controlling relays affect the physical gate hardware. Setting a relay to **Active** holds the gate open until it is set back to **Inactive**.

## Screenshots

The screenshots below show the companion Web UI running against sample data (a fictional "Maple Court HOA" gate with `555-01xx` numbers).

| Residents                                         | Transactions                                            |
| ------------------------------------------------- | ------------------------------------------------------- |
| ![Residents page](docs/screenshots/residents.png) | ![Transactions page](docs/screenshots/transactions.png) |

![Sign-in page](docs/screenshots/login.png)

## Features

### Gate Synchronization & Hardware Control

- **Eight connection types, on-site Web Serial fallback & dual-panel support:** Supports DKS Cloud SOAP (**DKS Cellular** `dks_cellular`, **DKS Data over IP** `dks_data_ip`, **DKS VoIP Voice + Data** `dks_voip`, and **IM Server Modem** `im_server_modem` with incremental `last_tx_marker` transaction pulls), opt-in server-side direct streams (**Network (TCP)** `network_tcp` for 1830-185 TCP/IP adapters on Series 30 or direct TCP on 1812, **RS-232 Direct** `rs232` for server-attached serial ports across Series 30, Series 4E, and 1812, and **Serial Bridge** `serial_bridge` on Series 30 only), client-bridged **Local RS-232 (Web Serial)** (`local_serial`, syncing `131,072`-byte `FULLHTTP.BIN` board images, `100,006`-byte `rcv_out.bin` transaction buffers, and live relay commands from a desktop Chromium browser with a USB-to-RS-232 adapter—both for offline `local_serial` gates and as an on-site fallback on any existing gate), and dual-panel sites sharing one DKS System Phone (`dksPhone` with synthetic `900...` gate keys).
- **Series 4E & per-gate board profiles:** Supports **Series 4E** controllers (`1803PC`, `1815`, `1817`, `1818`) over `im_server_modem`, `rs232`, and `local_serial` with server-published capabilities. Each gate can store an optional board profile (`boardModel`, `boardRevision`, and `memPlus` on Series 4E) used to determine available features, relay availability, baud rates, and send-time `sendBlockers`.
- **DoorKing 1812 Access Plus support:** The handshake accepts any 4-digit system ID (`1000`–`9999`; `1971` on known boards, logging a warning for others), and requires compatibility code `AA`. The standalone 1812 Plus and keypad-only 1812 Classic cannot be programmed from a computer and are not supported. Supports `series1812` gates over **DKS Cellular**, **IM Server Modem**, direct **Network (TCP)** (default port `1500`), **RS-232 Direct** (flow control off by default), and browser **Web Serial** (`local_serial`)—with 100 slots (50 directory + 50 device-only, auto-allocated on import when omitted), server-suggested 5-digit entry codes, 8 relays (`0`–`7`, board-derived relay names, Hold/Release live relays over `dks_cellular` and `network_tcp` including `'Unknown'` communication-error state), and 12 firmware-gated settings groups. Relays are tap-to-act with a manual refresh and are never polled in the background, because a direct `network_tcp` connection pauses the board's own transaction emails while it is open. Sending changes to a 1812 board is off by default (`dks.enable1812Writes: false`, env `DKS_ENABLE_1812_WRITES`): `POST /send` and `send` schedules return `409` and clients disable **Send**, while pulls, live relays, and working-copy edits keep working. The switch stays off by default until sends have been verified on physical 1812 hardware.
- **Residents & vendors:** Manage directory codes, names, phone numbers, entry codes, card numbers (`00000`–`65405`, zero-padded to 5 digits), security levels, elevator floors, and local notes. Duplicate codes or numbers are flagged immediately, and sends are blocked until duplicates are resolved. Supports DoorKing Cloud CSV export.
- **Board settings:** Configure display messages, relay behavior, hold-open schedules, holidays, security levels, facility codes, elevators, and anti-passback rules.
- **Safe working copy & out-of-band protection:** Edits remain staged in PostgreSQL until **Send to gate**. Sending uploads only modified memory blocks, then re-pulls the gate's residents to verify the board state and surface any concurrent on-device conflicts. On direct links and Web Serial, download-stamp checks detect boards modified elsewhere and fail sends with `BOARD_CHANGED_OUT_OF_BAND`. Pull residents first; a signed-in gate admin can instead send `forceOverwrite: true` after re-checking (no effect on DKS Cloud sends). DKS Cloud stamp sending is controlled by `dks.sendOldStamp` / `DKS_SEND_OLD_STAMP`, defaulting to `true`.
- **Opt-in DK Cloud sends (prepared, live sends refused):** Series 30 gates on the four SOAP connection types can opt into sending edits through the optional `doorking-cloud` Playwright sidecar using the gate's existing DKS login; pulls and live relays remain on SOAP. Real cloud sends are currently refused (`CLOUD_APB_LABELS_UNVERIFIED`) until portal labels are verified against a live portal.
- **Persistent transactions:** Retains full transaction history long after events roll out of the gate controller's internal buffer, complete with resident matching, filtering, and CSV export.
- **Live relays & real-time events:** Read relay state and trigger momentary (`POST /api/gates/:phone/relays/:relay/pulse`, pre-arming `relay_timers` auto-release) or hold-open relay actions (including Tracker expansion relays). Recorded relay holds can be cleared without contacting the gate via `DELETE /api/gates/:phone/relays/:relay/hold-record`. Streams foreground Server-Sent Events (`GET /api/gates/:phone/events` and `GET /api/portal/gates/:phone/events` with 25s keepalives) for live `%` job progress and relay state changes, and dispatches coalesced normal-priority silent FCM `gate_sync` data pushes (`collapse_key: gate-sync-<phone>`) on job completion, relay changes, and buzz completion.
- **Scheduled jobs:** Automate sends, resident pulls, transaction pulls, and camera clip downloads on recurring schedules.

### Cameras & Media

- **Dahua / Amcrest P2P integration:** Reaches recorders by serial number over Dahua's P2P cloud without port forwarding.
- **Event snapshots & clips:** Automatically grabs still images or 2-minute video clips for gate transactions, with optional per-channel relay mapping (`channels[].relays`) so each event only records cameras covering the triggered entrance, plus on-demand live snapshots.

### Multi-Tenant Domains, Identity & Branding

- **Authentication & step-up security:** Local scrypt accounts, WebAuthn passkeys, push-notification passkey approval with 2-digit number matching, and Android Keystore ECDSA P-256 hardware biometric verification (`biometric_keys`).
- **Per-gate custom domains (`gate_domains`):** Bind custom hostnames (`GET/PUT/DELETE /api/gates/:phone/domain` and `POST /api/gates/:phone/domain/verify`) with CNAME/A/AAAA and `_doorking-verify` TXT ownership checks, zero-restart Caddy On-Demand TLS validation (`GET /internal/caddy/ask`), and dynamic MCP host allowlisting (`GET /internal/allowed-hosts`).
- **Per-gate OIDC Single Sign-On (`gate_sso_providers`):** Email-first discovery (`POST /api/auth/lookup` and `POST /api/sso/discover`), SSRF-hardened DNS-pinned OIDC discovery, multi-domain `redirectUris`, per-user `sso_mode` (`off` / `optional` / `required`), and strict per-gate tenant isolation.
- **Resident Social Login (`user_social_identities`):** Server-wide consumer OAuth/OIDC sign-in for Resident Portal accounts across Google (plus native Android Google Credential Manager ID-token verification), Microsoft personal/MSA (`consumers` / `common`), Sign in with Apple (`form_post`), Facebook, and LinkedIn. Enforces canonical hub callbacks (`/api/social/:id/callback`), per-gate `residentPortal.allowSocialLogin` opt-in, and strict session auth-class isolation (`sessions.auth_class = 'social_resident'`, blocking staff/admin routes and account security mutations on hybrid accounts).
- **Custom branding & deep links:** Per-gate custom logos and slugs (`PUT /api/gates/:phone/logo`, `GET /api/branding/:token`), inline CID logos in outbound emails, and `doorking://` universal app links (`doorking://invite?server=...`, `doorking://signin?server=...`) with `/open-app` launcher redirects.
- **Role-based access:** Per-gate `admin`, `editor`, `read-only`, and `resident` roles, email invitations, password resets, and full audit history with field-level before/after diffs and one-click revert.

### Outbound Email & Notifications

- **Per-gate outbound email (`gate_email_settings`):** Each gate can send mail through the shared platform SMTP server or its own Bring-Your-Own (BYO) SMTP server (`GET/PUT/DELETE /api/gates/:phone/email`). Per-gate SMTP credentials are encrypted at rest with AES-256-GCM, sent over a DNS-pinned SSRF-safe transport, support custom `fromName` and `replyTo` headers, and include a live verification endpoint (`POST /api/gates/:phone/email/test`) and delivery log (`GET /api/gates/:phone/emails`).
- **Push & email alerts:** Web Push and FCM notifications, per-user Email & Push `alertPrefs`, and per-gate `alerts` rules (extra recipients, repeated denied entry code thresholds, admin audit alerts, and `POST /api/gates/:phone/alerts/test`).

### Resident Portal, MCP & REST API

- **Resident Self-Service Portal:** Fast non-blocking "Buzz Me In" momentary relay pulse (`POST /api/portal/gates/:phone/buzz`, returning in ~1.5–2.2s with `cooldownSeconds` while background release is guarded by `relay_timers`; supports admin all-relay access and per-user `hiddenRelays`), daily-capped entry code rerolling, unit activity feed with suspicious-event reporting, self-service directory change requests, and `residentSelfService` auto-send routing (sending self-service code reroll and directory visibility auto-sends to `residentChanges` alerts rather than `adminAudit`).
- **Delegated AI / MCP access:** Native PostgreSQL-backed OAuth 2.1 Authorization Server for MCP clients (`dkm_<64-hex>` 1-hour access tokens backed by `oauth_grants.grant_data`, HMAC-authenticated rotating `dkr_` refresh tokens with replay detection, per-gate and per-relay permissions, and `social_resident` sessions restricted strictly to `doorking:portal`), manageable under **Connected AI & Voice Clients**. The legacy `POST /api/session/mint-bearer` endpoint is retired (`404`).
- **Optional Amazon Alexa Smart Home v3 integration:** Disabled by default (all `/api/oauth/alexa/*` and `/api/alexa/*` routes return `404 ALEXA_DISABLED` until configured). Supports OAuth 2.0 + mandatory PKCE `S256` account linking, per-relay user consent, voice-PIN-gated unlocking, and optional Event Gateway updates. See [`rouing/doorking-alexa`](https://github.com/rouing/doorking-alexa) for the AWS Lambda skill and setup runbook, and [docs/PRIVACY.md](docs/PRIVACY.md) for data-sharing and retention disclosures.
- **OpenAPI 3.1 & Swagger UI:** Per-gate API keys, interactive Swagger UI at `/api/docs`, and machine-readable specification at `/api/openapi.json`.

## Requirements

- **Node.js** `>= 26` (executes TypeScript natively; no build step required)
- **PostgreSQL** `18` (14+ supported)
- **DKS Cloud account or direct gate link:** DKS Cloud credentials with each gate's 10-digit system phone number and 4-digit master code, a server-side direct TCP (`network_tcp`) / RS-232 (`rs232`, via optional `npm install serialport`) connection enabled under `transports` in `config.json`, or a browser-bridged **Local RS-232 (Web Serial)** connection (`local_serial`, from desktop Chrome/Edge over HTTPS with a USB-to-RS-232 adapter and zero server native addons)
- **ffmpeg** (optional; required only for Dahua/Amcrest camera snapshots and video clips)

Both Linux and Windows are supported. For a turnkey production deployment combining the API, Web UI, MCP server, PostgreSQL 18, and Caddy reverse proxy, use **[`rouing/doorking-docker`](https://github.com/rouing/doorking-docker)**.

## Installation & Quick Start

### Option A: Turnkey Docker Stack (Recommended)

See **[`rouing/doorking-docker`](https://github.com/rouing/doorking-docker)** to launch the complete stack (`api` + `web-ui` + `mcp` + `db` + `proxy`) with Docker Compose.

### Option B: Standalone Headless API Server

Before running `npm install`, configure GitHub Packages with a personal access token (`read:packages` scope) in `~/.npmrc` so npm can download `@rouing/doorking-protocol`:

```ini
@rouing:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=<GITHUB_TOKEN_WITH_READ_PACKAGES>
```

Run `chmod 600 ~/.npmrc`. The repo-local `.npmrc` also sets `@rouing:registry=https://npm.pkg.github.com` and contains no token.

```sh
git clone https://github.com/rouing/doorking-api.git
cd doorking-api
cp config.example.json config.json   # set database.password to a strong random secret
chmod 600 config.json
npm install
node cli.ts db-setup                 # prompts for a PostgreSQL admin URL; creates role, DB, and schema
npm start                            # starts Fastify on 127.0.0.1:8080 (node web/server.ts)
```

On first startup with no users, the server prints a one-time **setup code** to the console. Use that setup code (or run `node cli.ts create-admin`) to create your initial administrator account, then add a gate with its system phone number, master code, and DKS Cloud credentials.

Local Docker builds of the API require the same `~/.npmrc` as a BuildKit secret. Run this from the API checkout to keep credentials out of image layers:

```sh
DOCKER_BUILDKIT=1 docker build --secret id=npmrc,src="$HOME/.npmrc" .
```

For a Compose build, [docker-compose.yml](docker-compose.yml) supplies the `npmrc` secret. Run `NPMRC_FILE="$HOME/.npmrc" docker compose build` from the API checkout, or set `NPMRC_FILE` to another npm config file.

### Configuration & Environment Variables

Settings live in `config.json` (see [docs7/install/bare-metal.mdx](docs7/install/bare-metal.mdx) for the complete configuration reference). For container and service deployments, database and network settings can also be supplied via environment variables:

| Variable                                                        | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                  | Full PostgreSQL connection string (overrides `database.*` in `config.json`)                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`        | Discrete PostgreSQL connection parameters                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PUBLIC_HOST`                                                   | Canonical public hostname (e.g., `gate.example.com`) for WebAuthn, OIDC, and links                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PUBLIC_IP`                                                     | Public IPv4/IPv6 address (e.g., `203.0.113.10`) verified by Caddy On-Demand TLS when matching custom domains                                                                                                                                                                                                                                                                                                                                                                                 |
| `DKS_SEND_OLD_STAMP`                                            | `true` or `false` (default `true`; overrides `dks.sendOldStamp`). On DKS Cloud sends to Series 30 and Series 4E gates, writes fresh download stamps so other DoorKing software can tell the board was changed; DKS Cellular and IM Server Modem sends also carry the last pull's stamps as `OldSendStamp`. Does not affect direct-link or Web Serial stamp checks. Set `false` to skip sending stamps                                                                                        |
| `DKS_ENABLE_1812_WRITES`                                        | `true` or `false` (default `false`; overrides `dks.enable1812Writes`). Operator kill switch for sending changes to DoorKing 1812 boards: while `false`, `POST /send` and `send` schedules on 1812 gates return `409` and clients disable **Send**; the working copy can still be edited and saved                                                                                                                                                                                            |
| `ALEXA_CLIENT_ID`, `ALEXA_CLIENT_SECRET`, `ALEXA_REDIRECT_URIS` | Optional. Enable the Alexa Smart Home v3 OAuth 2.0 (`/api/oauth/alexa/*`) and resource (`/api/alexa/*`) routes. The integration stays disabled (`404 ALEXA_DISABLED`) unless configured here or in `config.json` (an empty environment variable does not override `config.json`). Amazon Alexa Account Linking requires a publicly trusted, **non-Let's-Encrypt** TLS certificate on the OAuth endpoint; see [`rouing/doorking-alexa`](https://github.com/rouing/doorking-alexa) for details |
| `ALEXA_LWA_CLIENT_ID`, `ALEXA_LWA_CLIENT_SECRET`                | Optional Login with Amazon (LWA) credentials enabling Alexa Event Gateway deferred replies and proactive `ChangeReport` updates (tokens are encrypted at rest with AES-256-GCM; see [docs/PRIVACY.md](docs/PRIVACY.md))                                                                                                                                                                                                                                                                      |

## Usage

### REST API

Create a per-gate API key under **System Settings → API Keys** (or mint a session bearer token) and pass it in the `Authorization` header:

```sh
curl -H "Authorization: Bearer $KEY" http://localhost:8080/api/gates/5550100/residents
```

- **Interactive docs:** `http://localhost:8080/api/docs`
- **OpenAPI 3.1 JSON:** `http://localhost:8080/api/openapi.json`
- **API fundamentals:** [docs7/api-reference/introduction.mdx](docs7/api-reference/introduction.mdx)

### Command-Line Interface (`cli.ts`)

Run `node cli.ts --help` to inspect administrative and diagnostic commands:

```sh
node cli.ts create-admin     # create an administrator account (--server-admin grants server admin)
node cli.ts set-server-admin # grant or revoke server admin privileges (--revoke)
node cli.ts list-server-admins # list all server administrator accounts
node cli.ts reset-password   # reset a user's password
node cli.ts grant            # grant gate access roles to a user
node cli.ts test-email       # send a test email using current SMTP settings
node cli.ts sso-check        # validate a gate's OIDC provider configuration
node cli.ts emails           # inspect outbound email delivery history
```

## Documentation

| Document                                                                                 | Audience                 | Contents                                                                                                              |
| ---------------------------------------------------------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| [docs7/install/bare-metal.mdx](docs7/install/bare-metal.mdx)                             | Administrators           | Complete `config.json` and environment variable reference, optional static Web UI build, and systemd/Windows services |
| [docs/MANUAL.md](docs/MANUAL.md)                                                         | Operators & Residents    | Plain-language user guide (also served in-app under **Help**)                                                         |
| [docs7/api-reference/introduction.mdx](docs7/api-reference/introduction.mdx)             | Developers & Integrators | Authentication scopes, error conventions, working-copy lifecycle, and curl examples                                   |
| [docs7/architecture/overview.mdx](docs7/architecture/overview.mdx)                       | Contributors             | Request lifecycle, DKS Cloud sync protocol, camera pipeline, security model, and directory structure                  |
| [docs7/database/overview-and-encryption.mdx](docs7/database/overview-and-encryption.mdx) | Contributors             | PostgreSQL schema, AES-256-GCM encryption boundaries, and table reference                                             |
| [docs/BITMAP.md](docs/BITMAP.md)                                                         | Hardware Developers      | Byte-level layout of Series-30 controller memory blocks                                                               |
| [docs/BITMAP-1812.md](docs/BITMAP-1812.md)                                               | Hardware Developers      | Byte-level layout of DoorKing 1812 `data1812.BIN` images                                                              |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)                                           | Hardware Developers      | Control-board, firmware, desktop-software, transport, and bitmap compatibility matrix                                 |
| [docs/PRIVACY.md](docs/PRIVACY.md)                                                       | Users & Administrators   | Privacy policy, telemetry opt-in details, and data retention                                                          |
| [docs7/openapi.json](docs7/openapi.json)                                                 | Tooling & Codegen        | Complete OpenAPI 3.1 specification                                                                                    |

## Security

- **Local-only listener:** Fastify binds to `127.0.0.1` by default; public traffic terminates at an HTTPS reverse proxy such as Caddy.
- **Encryption at rest:** DKS Cloud credentials, gate master codes, camera passwords, per-gate SMTP passwords, and raw board snapshots are encrypted in PostgreSQL with AES-256-GCM using `doorking.key`. Keep `doorking.key` and `config.json` mode `0600` and backed up separately from database dumps.
- **Hashed credentials:** User passwords use `scrypt`; session tokens and API keys are stored strictly as SHA-256 digests. Authentication endpoints enforce per-IP and per-account rate limits.
- **Step-up verification & server-admin separation:** Sensitive gate actions (sending changes, managing users or API keys, and editing DKS credentials) require a fresh WebAuthn passkey assertion, hardware biometric signature (`biometric_keys`), or MFA-verified OIDC session (and gates can opt into `requireStrongAdmin` to require strong sign-in for every admin action). Global operations such as `GET /api/admin/login-audit` and global bridge OTA uploads/deletes require `users.is_server_admin`, granted via `node cli.ts create-admin --server-admin` or `node cli.ts set-server-admin`.
- **SSRF & direct-transport protection:** Outbound OIDC discovery, per-gate SMTP, and direct `network_tcp` gate connections resolve and pin DNS records while blocking loopback, link-local, and cloud metadata IP ranges. Direct TCP (`transports.network`, `allowedPorts` default `[1040, 1500]`) and RS-232 (`transports.serial`) links default to disabled (`false`), enforce CIDR/port/device allowlists, and keep direct-link target fields (`dksPhone`, `netHost`, `netPort`, `serialDevice`, `serialBaud`) restricted to `GET/PUT /api/gates/:phone/login`. Sending changes to DoorKing 1812 boards is an operator kill switch that defaults to off (`dks.enable1812Writes: false`, env `DKS_ENABLE_1812_WRITES`) until it has been verified on physical 1812 hardware.

See [docs7/architecture/auth-and-isolation.mdx](docs7/architecture/auth-and-isolation.mdx) for full details.

## Development & Tests

The API server runs TypeScript directly on Node.js 24 without a compilation step:

```sh
node cli.ts db-setup --test-db   # create the doorking_test database once
npm run format:check             # verify Prettier formatting (run npm run format to fix)
npm run lint                     # run eslint . --max-warnings=0
npm run typecheck                # run tsc -p tsconfig.json && tsc -p tsconfig.test.json
npm test                         # run the node --test suite against doorking_test
npm start                        # start the API server on http://127.0.0.1:8080
```

CI (`.github/workflows/ci.yml`) also validates OpenAPI and structural rules:

```sh
npx --yes @quobix/vacuum@0.43.0 lint -r .vacuum-ruleset.yaml --fail-severity error -d docs7/openapi.json
npx --yes --package=@ast-grep/cli@0.51.3 -- ast-grep test --skip-snapshot-tests
npx --yes --package=@ast-grep/cli@0.51.3 -- ast-grep scan
```

To skip the initial formatting commit in `git blame`:

```sh
git config blame.ignoreRevsFile .git-blame-ignore-revs
```

## Contributing

Contributions, bug reports, and pull requests are welcome. Before opening a pull request:

1. Run `npm run format:check`, `npm run lint`, `npm run typecheck`, and `npm test` and confirm all pass.
2. Update `docs7/openapi.json` and matching `docs7/` guides if you add or modify any `/api/*` route, parameter, or response schema.
3. Keep synthetic data only (never commit private hostnames, real phone numbers, IPs, or secrets).

## Related Repositories

| Repository                                                                      | Description                                                                                                                                       |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **[`rouing/doorking-api`](https://github.com/rouing/doorking-api)**             | Headless Fastify REST API, PostgreSQL 18 store, DKS Cloud SOAP & direct transports, Series 30 / 4E / 1812 binary codecs, and OpenAPI docs         |
| [`rouing/doorking-webui`](https://github.com/rouing/doorking-webui)             | React 19 + Material 3 (`floor/material`) + Vite 8 PWA with Web Serial (`local_serial`) and live bridge provisioning                               |
| [`rouing/doorking-mcp`](https://github.com/rouing/doorking-mcp)                 | REST-backed MCP server (`@rouing/doorking-mcp`) with stdio & Streamable HTTP, OAuth 2.1, and per-relay scopes                                     |
| [`rouing/doorking-protocol`](https://github.com/rouing/doorking-protocol)       | Shared browser-safe TypeScript package (`@rouing/doorking-protocol`) for Series 30/4E & 1812 byte streams, bridge-host helpers, and API contracts |
| [`rouing/doorking-android`](https://github.com/rouing/doorking-android)         | Native Kotlin + Jetpack Compose Material 3 app for Android, Wear OS widgets, Android Auto, and AppFunctions                                       |
| [`rouing/doorking-win`](https://github.com/rouing/doorking-win)                 | Native Windows 11 WinUI 3 + Windows App SDK + .NET 10 desktop client (ARM64 & x64)                                                                |
| [`rouing/doorking-lora-bridge`](https://github.com/rouing/doorking-lora-bridge) | ESP32-P4 Rev 3.x RS-232/LoRa USB-to-WSS bridge firmware (ESP-IDF v6.1.1; `p4-eth`, `p4-wifi6`, `p4-nano`)                                         |
| [`rouing/doorking-docker`](https://github.com/rouing/doorking-docker)           | Public Docker Compose + Caddy On-Demand TLS deployment consuming multi-arch GHCR images                                                           |

The optional Amazon Alexa Smart Home v3 integration lives in [`rouing/doorking-alexa`](https://github.com/rouing/doorking-alexa).

## Disclaimer

This is an independent open-source project and is not affiliated with, endorsed by, or supported by DoorKing, Inc. "DoorKing", "DKS", and "DoorKing32" are trademarks of DoorKing, Inc., referenced solely to describe hardware compatibility. This repository contains no proprietary DoorKing software or documentation.

## License

Licensed under the [MIT License](LICENSE).

_Last reviewed: 2026-12-29_
