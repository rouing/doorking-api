# Install and set up

How to set up DoorKing Gate Manager on a new machine, move an existing install, keep it running, and update it.
For using the app once it runs, see [MANUAL.md](MANUAL.md).

`doorking-api` (this repository) is the headless Fastify REST API and DKS Cloud worker. In production it is paired with [`doorking-webui`](https://github.com/rouing/doorking-webui) (the static React 19 + Material 3 (`floor/material`) SPA and PWA) and optionally [`doorking-mcp`](https://github.com/rouing/doorking-mcp) (the Model Context Protocol server for AI assistants) behind a same-origin HTTPS reverse proxy.

> **Docker deployment:** Use [**`rouing/doorking-docker`**](https://github.com/rouing/doorking-docker) for prebuilt multi-arch GHCR images or [**`rouing/doorking-docker-dev`**](https://github.com/rouing/doorking-docker-dev) to build the stack from source with Git submodules. Set up GitHub Packages access below before building from source. The rest of this guide covers bare-metal / VM installation and `config.json`.

## 1. Requirements

| Need                                        | Details                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Node.js 26 or later**                     | from [nodejs.org](https://nodejs.org) (LTS). Node 26 runs the server's `.ts` files directly, so no compiler is needed. npm comes with it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **PostgreSQL 14 or later**                  | the database (on this machine or another). Ubuntu: `sudo apt install postgresql`; Windows: the installer from [postgresql.org](https://www.postgresql.org/download/). Set up a login and database for the app in section 2a.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Operating system**                        | Windows (x64 or ARM64) or Linux (x64 or arm64, a glibc distribution such as Debian or Ubuntu). Cameras need ffmpeg (a copy in `tools/bin/`, or the system's); everything else runs on any system with Node 26.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **ffmpeg** (cameras only)                   | not in the git repository (too large). Ubuntu/Debian: `sudo apt install ffmpeg`; Windows: a static build from [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) with `ffmpeg.exe` on the PATH or in `tools/bin/`. The app uses `tools/bin/ffmpeg.exe` / `tools/bin/ffmpeg-linux-<x64\|arm64>` when present, else `ffmpeg` on the PATH.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Internet access**                         | outgoing HTTPS (port 443) to `dksdb.dksoftware.com` (DKS Cloud), and for cameras to Dahua's P2P cloud. No incoming ports: the server listens on this machine only, unless you set up public access (section 6a).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **A DKS Cloud account or direct gate link** | for DKS Cloud gates (`dks_cellular`, `dks_data_ip`, `dks_voip`, `im_server_modem`), the DKS Cloud user and password that manage the gates plus each gate's **system phone number** and 4-digit **master code**; for direct server-to-controller connections (`network_tcp` over a 1830-185 TCP/IP adapter, `rs232` over a server-attached serial port, or `serial_bridge` over an outbound Waveshare ESP32-P4 Serial Bridge + USB-TO-LoRa stick at fixed `19200` 8N1), the gate's 4-digit **master code** and `transports` enabled in `config.json`; for browser-bridged **Local RS-232 (Web Serial)** (`local_serial`, or on-site USB-to-RS-232 fallback on any existing gate), a desktop Chromium browser (Chrome or Edge) over HTTPS or `localhost`, a USB-to-RS-232 adapter, and the gate's 4-digit **master code**. |
| **Disk space**                              | about 1 GB for the program and camera tools; camera videos need more (about 62 MB per 2-minute clip).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Check Node with `node --version` (it must print `v24` or later).

Before installing dependencies from source, add a GitHub personal access token (classic) with `read:packages` to `~/.npmrc` so npm can download `@rouing/doorking-protocol`:

```ini
//npm.pkg.github.com/:_authToken=<TOKEN>
```

Run `chmod 600 ~/.npmrc`. Each repo-local `.npmrc` already sets `@rouing:registry=https://npm.pkg.github.com` and contains no token.

Local Docker builds of `api` and `web-ui` require the same `~/.npmrc` as a BuildKit secret. Run this from the repository you want to build to keep credentials out of image layers:

```sh
DOCKER_BUILDKIT=1 docker build --secret id=npmrc,src="$HOME/.npmrc" .
```

To build the API with [its Compose file](../docker-compose.yml), run `NPMRC_FILE="$HOME/.npmrc" docker compose build` from the API checkout. Compose passes that file as the `npmrc` build secret.

## 2. Copy the files

Clone the repository (`git clone <repository URL> doorkings`) or copy the project folder to the machine. The
layout is:

```
<root>/            the app: package.json, web/, src/, docs/, tools/, …
  config.json      the server's settings, including the database password (section 2a; not in git)
  doorking.key     the encryption key (created on the first start; not in git)
  media/           camera pictures per gate (everything else is in the database)
  research/        reference material only (not needed to run the app)
```

When copying, leave out `node_modules/`, `logs/` and `media/` (they are created on the machine);
`research/` is optional and not in the git repository. Keep `tools/` (ffmpeg and its licenses) if you use
cameras. `.gitignore` keeps all of these, `config.json` and `doorking.key` out of git.

This guide runs every command from `<root>`.

**Moving an existing install** instead of starting fresh: also copy, with the old server stopped,

- the database: `pg_dump -Fc` on the old machine, `pg_restore` into the new database (sections 2a and 8), and
  `doorking.key` (**the key and the database belong together**): gate lists, master codes, history, schedules,
  notes, transaction history, camera settings, gate files;
- `config.json` (adjust it for the new machine);
- `media/`: camera pictures and videos.

Transfer these privately (not by e-mail or a shared drive): with the key they reveal master codes and passwords.
(Installs from before 2026-11-13 kept the login and key in a `DB/` folder: `DB/key` is `doorking.key`, and the
login in `DB/postgres.url` goes into `config.json`'s `database` section. The camera folder was `DOWNLOADED/`.)

## 2a. Set up the database

Copy `config.example.json` to `config.json`, put a long random password for the app's database login in
`database.password`, and make the file readable by the app's user only (the server refuses to start otherwise):

```
cp config.example.json config.json
chmod 600 config.json
```

The `database` section's other values are host `127.0.0.1`, port `5432`, database `doorking`, user `doorking` and,
for the tests, database `doorking_test`. These fields can also be overridden with discrete environment variables
(`PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`), which handle passwords containing special characters
without URL-encoding. Instead of the separate values, `database.url` (or `DATABASE_URL` for an external/managed
PostgreSQL instance) can hold a full `postgres://user:password@host:port/database` URL.

Then let the CLI create the login and databases (it needs `npm install` from section 3 first):

```
npm install
node cli.ts db-setup --test-db
```

It asks, without showing it, for a PostgreSQL admin connection URL: a superuser such as
`postgres://postgres:<admin password>@127.0.0.1:5432/postgres`, or any role with CREATEROLE and CREATEDB (on a
managed/cloud PostgreSQL, its admin user). It can also read it from `DATABASE_ADMIN_URL`. The admin login is used
only for this and isn't saved. The command:

1. creates the login role from `config.json` (user and password), unless it exists;
2. creates the `doorking` database (and `doorking_test` with `--test-db`; leave that out on a server that won't run
   the tests), owned by that login and closed to every other login (no `PUBLIC` access to the database or its
   `public` schema);
3. connects as the app's login, loads the schema from `sql/schema.sql`, and creates `doorking.key` when missing.

It's safe to run again: what exists is kept (an existing role keeps its password) and the output says what it did.
If the postgres superuser has no password (Linux peer login only), set one first with `sudo -u postgres psql` and
`\password postgres`, or do the same steps by hand:

```
CREATE ROLE doorking LOGIN PASSWORD '<password>';
CREATE DATABASE doorking OWNER doorking;
CREATE DATABASE doorking_test OWNER doorking;
REVOKE ALL ON DATABASE doorking, doorking_test FROM PUBLIC;
```

then in each of the two databases `REVOKE ALL ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO doorking;`.
The server loads `sql/schema.sql` itself on every start (or by hand:
`psql -h 127.0.0.1 -U doorking -d doorking -v ON_ERROR_STOP=1 -f sql/schema.sql`).

For `psql`, `pg_dump` and `pg_restore`, keep the same login in `~/.pgpass` (mode 0600):
`127.0.0.1:5432:doorking:doorking:<password>` (one line per database). Don't type the password on a command line.

## 3. Install dependencies (and build `web-ui` if self-hosting without Docker)

In the `api` folder:

```
npm install
```

`npm install` downloads the runtime dependencies (`fastify`, `pg`, `zod`, …) and test/typecheck tools into
`node_modules/`. Keep `node_modules/` (or run `npm install --omit=dev` on a machine that only runs the API server).

Because `doorking-api` is a headless API server, also build [`doorking-webui`](https://github.com/rouing/doorking-webui)
if you are serving the browser UI from the same host without Docker:

```
git clone https://github.com/rouing/doorking-webui.git
cd doorking-webui
npm ci && npm run build
```

Copy `doorking-webui/dist/` to `/var/www/doorking-web-ui` and serve it through Caddy or NGINX alongside `/api/*` (section 6a).

## 4. Start the server

```
node web/server.ts
```

(or `npm start`). It prints:

```
DoorKing REST API: http://localhost:8080  (config <root>/config.json, media in <root>/media)
```

On the first start it creates the tables and the encryption key `doorking.key`. Stop it with **Ctrl+C**. Without a
reachable database it prints "Database not available: …" and stops; a mistake in `config.json` prints
"Configuration error: …" with the setting's name. `node web/server.ts --check-config` prints the settings in effect
(passwords hidden) and exits.

### Settings (`config.json`)

Every setting is optional except the database password; `config.example.json` lists them all with their defaults.
Relative paths are relative to the folder `config.json` is in. Unknown names and wrong values stop the server.

| Setting                                                      | Default                                                             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `server.host`                                                | `"127.0.0.1"`                                                       | bind address (`127.0.0.1` for local reverse proxy; `0.0.0.0` inside a container; env override `HOST`, flag `--host`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `server.port`                                                | `8080`                                                              | HTTP port (env override `PORT`, flag `--port`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `server.publicHost`                                          | `""`                                                                | primary public hostname served by an HTTPS reverse proxy (section 6a, e.g. `gate.example.com`; env override `PUBLIC_HOST`, flag `--public-host`); used for outgoing email links and accepted for `Host`, `Origin`, WebAuthn RP ID, and OIDC callbacks                                                                                                                                                                                                                                                                                                                                                              |
| `server.internalHosts`                                       | `[]`                                                                | internal container/service hostnames (for example `["api:8080"]`; env override `INTERNAL_HOSTS=api:8080`) allowed to call internal endpoints (`GET /internal/caddy/ask`, `GET /internal/allowed-hosts`) when no `X-Forwarded-For` header is present                                                                                                                                                                                                                                                                                                                                                                |
| `server.customDomains.enabled`                               | `true` when `server.publicHost` is set, else `false`                | enable per-gate custom domain bindings (`gate_domains` table and **System Settings → Custom Domain**; env override `CUSTOM_DOMAINS_ENABLED=true\|false`)                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `server.customDomains.cnameTarget`                           | `server.publicHost`                                                 | expected CNAME target hostname for per-gate custom domain DNS verification (defaults to `PUBLIC_HOST`; optional env override `CUSTOM_DOMAIN_CNAME_TARGET=gate.example.com`)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `server.customDomains.aTargets`                              | `[]`                                                                | expected IPv4/IPv6 addresses for apex/A/AAAA custom domain DNS verification (populated automatically from `PUBLIC_IP=203.0.113.10` on single-host setups, or overridden via comma-separated `CUSTOM_DOMAIN_A_TARGETS=203.0.113.10,2001:db8::10` for multi-IP/load-balanced deployments)                                                                                                                                                                                                                                                                                                                            |
| `server.customDomains.requireTxt`                            | `true`                                                              | require `_doorking-verify.<domain>` TXT ownership verification (`doorking-verify=<token>`) before promoting a custom domain to `verified` (env override `CUSTOM_DOMAIN_REQUIRE_TXT=true\|false`)                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `server.trustProxy`                                          | `false`                                                             | trust `X-Forwarded-For` / `X-Forwarded-Proto` from a reverse proxy (env override `TRUST_PROXY=true`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `paths.media`                                                | `media`                                                             | camera pictures folder (one folder per gate; env override `MEDIA_DIR`, flag `--media`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `paths.logs`                                                 | `logs`                                                              | folder for the server log (`server.jsonl`; env override `LOGS_DIR`, flag `--logs`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `paths.keyFile`                                              | `doorking.key`                                                      | the encryption key (created when missing; must be chmod 600; env override `KEY_FILE`, flag `--key-file`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `database.url`                                               | `""`                                                                | a full `postgres://` URL instead of the separate values below (env override `DATABASE_URL` for external/managed PostgreSQL)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `database.host`, `.port`, `.name`, `.user`, `.password`      | `127.0.0.1`, `5432`, `doorking`, `doorking`, none                   | the PostgreSQL login (env overrides `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`; supports any special characters without URL-encoding)                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `database.poolSize`                                          | `20`                                                                | database connections                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `database.testName`                                          | `doorking_test`                                                     | database the tests use (same login)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `dks.url`                                                    | `https://dksdb.dksoftware.com/DkWebService.asmx`                    | DKS Cloud address (env override `DKS_URL`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `dks.enable1812Writes`                                       | `false`                                                             | operator kill switch for **sending changes** to DoorKing 1812 gates (`Send1812`, direct TCP/RS-232 sends, Web Serial `send`, and `send` schedules). While `false`, those sends return HTTP `409` and clients disable **Send**; pulls, live relays, and working-copy edits (which are only saved on the server and sent later) keep working. Env override `DKS_ENABLE_1812_WRITES=true\|false`. Left `false` by default because sending to 1812 boards has not yet been verified on physical hardware; turn it on only for boards you are prepared to test yourself. Series 30 and Series 4E gates are not affected |
| `dks.sendOldStamp`                                           | `true`                                                              | on DKS Cloud sends to Series 30 and Series 4E gates, write fresh download stamps so other DoorKing software can tell the board was changed. DKS Cellular and IM Server Modem sends also carry the last pull's stamps as `OldSendStamp`. Does not affect the direct-link or Web Serial stamp check (env override `DKS_SEND_OLD_STAMP=true\|false`)                                                                                                                                                                                                                                                                  |
| `security.sessionIdleMinutes`                                | `30`                                                                | browser session sign-out after this long without activity                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `security.sessionMaxHours`                                   | `168`                                                               | browser session sign-out this long after signing in, even when active (7 days)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `security.nativeSessionIdleDays`                             | `90`                                                                | native mobile/desktop bearer session idle timeout in days                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `security.nativeSessionMaxDays`                              | `365`                                                               | native mobile/desktop bearer session maximum lifetime in days                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `security.stepUpMinutes`                                     | `180`                                                               | how long a passkey or hardware biometric confirmation covers the sensitive changes (Send to gate, gate users, API keys, …); accounts without a passkey/biometric key or MFA-verified OIDC session can't make them                                                                                                                                                                                                                                                                                                                                                                                                  |
| `security.maxFailedSignIns`, `.signInWindowMinutes`          | `5`, `15`                                                           | after this many failed sign-ins within the window for a user name from one client address, it is refused there for the rest of it (an address is refused after 4 times as many, a user name from any address after 10 times). Behind Caddy on the same machine the client address comes from `X-Forwarded-For`                                                                                                                                                                                                                                                                                                     |
| `schedules.checkSeconds`                                     | `30`                                                                | how often scheduled transfers are checked                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `cameras.ffmpeg`                                             | `""`                                                                | the ffmpeg program: a path (relative to `config.json`'s folder, e.g. `tools/bin/ffmpeg-linux-x64`), or a name looked up on the PATH (`ffmpeg`); empty = the copy in `tools/bin` if there is one, else `ffmpeg` on the PATH (env override `FFMPEG_PATH`)                                                                                                                                                                                                                                                                                                                                                            |
| `cameras.tidyMinutes`                                        | `60`                                                                | how often old snapshots and leftover pieces are cleaned up                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `email.host`, `.port`, `.security`                           | `""`, `587`, `starttls`                                             | platform-wide SMTP server for account-level emails (email verification, self-service password reset, account security alerts) and the default sender for gate emails; empty host = platform email off (individual gates can still send gate-scoped emails when configured with **Custom SMTP** in **System Settings → Email & Gate Alerts**). `security`: `starttls` (port 587), `tls` (465) or `none`                                                                                                                                                                                                             |
| `email.user`, `.password`                                    | `""`                                                                | platform SMTP login                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `email.from`                                                 | `"DoorKing Gate Manager <gate@example.com>"`                        | platform sender, e.g. `DoorKing Gate Manager <gate@example.com>`; required when `email.host` is set                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `email.appUrl`                                               | `https://<server.publicHost>`                                       | the address links in emails open (invitations and welcome emails also include `/open-app` launcher links and `doorking://invite?server=...` / `doorking://signin?server=...` universal app links)                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `push.vapidPublicKey`, `.vapidPrivateKey`, `.subject`        | `""`, `""`, `""`                                                    | optional Web Push VAPID public/private keys and `mailto:` or `https://` subject for browser push notifications                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `push.fcmServiceAccountPath`                                 | `""`                                                                | optional path to a Firebase Service Account JSON file (must be chmod 600) for Android FCM HTTP v1 push notifications and silent `gate_sync` data pushes                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `android.packageName`, `.sha256CertFingerprints`, `.apkPath` | `""`, `[]`, `""`                                                    | optional Android Digital Asset Links (`GET /.well-known/assetlinks.json`), native WebAuthn `android:apk-key-hash:` origins, and self-hosted APK file path served at `/download`                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `apps.androidPlayUrl`                                        | `"https://play.google.com/store/apps/details?id=com.doorking.gate"` | Google Play URL surfaced on `GET /api/session` and in welcome emails (`https://` required when non-empty; env override `ANDROID_PLAY_URL`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `apps.windowsStoreUrl`                                       | `""`                                                                | optional Microsoft Store URL for the Windows desktop app (`https://` required when non-empty; env override `WINDOWS_STORE_URL`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `apps.windowsDownloadUrl`                                    | `"https://github.com/rouing/doorking-win/releases/latest"`          | Windows installer download URL surfaced on `GET /api/session` and in welcome emails (`https://` required when non-empty; env override `WINDOWS_DOWNLOAD_URL`)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `transports.network.enabled`                                 | `false`                                                             | allow direct TCP/IP connections (`conn_type = "network_tcp"`, e.g. Series-30 1830-185 on port `1040` or DoorKing 1812 on port `1500`); **disabled (`false`) by default**. A direct connection to a 1812 board pauses that board's own transaction emails while it is open (see below)                                                                                                                                                                                                                                                                                                                              |
| `transports.network.allowPrivateIps`                         | `false`                                                             | allow RFC 1918 / IPv6 Unique Local private LAN addresses (such as `192.168.1.50`) for `network_tcp` gates when not narrowed by `allowedCidrs` (loopback, link-local, and cloud metadata IPs remain hard-blocked)                                                                                                                                                                                                                                                                                                                                                                                                   |
| `transports.network.allowedCidrs`                            | `[]`                                                                | optional allowlist of CIDR subnets (e.g. `["192.168.1.0/24"]` or `["198.51.100.0/24"]`) that `network_tcp` gate hosts must resolve into; every resolved IP is vetted and DNS-pinned on connect to prevent SSRF and DNS rebinding                                                                                                                                                                                                                                                                                                                                                                                   |
| `transports.network.allowedPorts`                            | `[1040, 1500]`                                                      | allowed TCP destination ports for `network_tcp` gate connections (defaults to `[1040, 1500]`: Series-30 factory default `1040` and Series-1812 factory default `1500`; omitting the port uses the gate family's default port)                                                                                                                                                                                                                                                                                                                                                                                      |
| `transports.serial.enabled`                                  | `false`                                                             | allow direct RS-232 serial connections (`conn_type = "rs232"`, 8N1 at `9600` or `19200` baud; `rtscts: true` on Series-30, `rtscts: false` on DoorKing 1812) on a serial port attached to this server; **disabled (`false`) by default**                                                                                                                                                                                                                                                                                                                                                                           |
| `transports.serial.allowedDevices`                           | `[]`                                                                | optional allowlist of permitted serial device paths (e.g. `["/dev/ttyUSB0"]` on Linux or `["COM3"]` on Windows; symlinks are resolved via `realpath` before checking)                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `transports.bridge.enabled`                                  | `false`                                                             | allow inbound ESP32-P4 Serial Bridge WebSocket connections at `/api/bridge/v1` and `/api/gates/:phone/bridges*` management routes (env override `BRIDGE_ENABLED=true\|false`); **disabled (`false`) by default**                                                                                                                                                                                                                                                                                                                                                                                                   |
| `transports.bridge.timing`                                   | `{}`                                                                | optional operator overrides (`Partial<Series30Timing>`) merged on top of `SERIAL_BRIDGE_TIMING` (`TC-1`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `transports.bridge.creditWindowBytes`                        | `2048`                                                              | maximum unwritten serial bytes (`2048`–`16384`) the server keeps in flight to a bridge before waiting for a `credit` acknowledgement (`DC-12`, `TC-4`)                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `transports.bridge.radioQueries`                             | `false`                                                             | enable live AT query reads (`GET /api/gates/:phone/bridges/:id/radio`) once the USB LoRa stick's query replies are verified on the bench (`TC-5`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `gateDefaults.*`                                             | `GATE_DEFAULTS` in `src/gate-pull.ts`                               | gate-match defaults (`siteName`, `memorySize`, `areaCodes`, `antiPassBack`, `interface1816`, `dialDelay`) used when a gate's Gate configuration leaves a value empty; `modelNumber` applies to Series 30 only when no board model is set and is not a Gate configuration value                                                                                                                                                                                                                                                                                                                                     |

**Direct TCP, RS-232 & ESP32-P4 Serial Bridge transports (`transports` in `config.json`):**

- `transports.network.enabled`, `transports.serial.enabled`, and `transports.bridge.enabled` (`BRIDGE_ENABLED`) all default to **`false`**. When signed in as staff, `GET /api/session` surfaces `{ transports: { networkEnabled, allowedPorts, serialEnabled, bridgeEnabled, bridgeHost, radioUpdateEnabled } }` (`AC-13`) so clients only offer transports the server operator has enabled.
- **Direct Network TCP (`network_tcp`) SSRF hardening:** before opening a socket, the server checks that `netPort` (defaulting when omitted to the gate family's default port: `1040` for `series30` and `1500` for `series1812`) is in `transports.network.allowedPorts` (default `[1040, 1500]`; add any other port you use, and remove ports you don't), resolves `netHost` once, verifies every resolved IP against `allowedCidrs` and `allowPrivateIps` (permanently blocking loopback `127.0.0.0/8` / `::1`, link-local `169.254.0.0/16` / `fe80::/10`, and cloud metadata `fd00:ec2::254/128`), and pins the TCP connection to the vetted IP. On `series1812` gates, direct TCP live relays open a fresh socket per call and disconnect immediately on teardown so the panel resumes transaction email alerts.
- **Email pause on direct 1812 connections:** while a direct `network_tcp` connection to a DoorKing 1812 board is open, the board cannot send its own transaction emails. For that reason the server and every client never poll 1812 relay status in the background: relays are read only when someone opens the relay page or taps **Refresh**. Scheduled pulls (`residents`, `transactions`) are allowed because each one connects, transfers, and disconnects straight away.
- **DoorKing 1812 write switch (`dks.enable1812Writes`, env `DKS_ENABLE_1812_WRITES`):** defaults to **`false`** (fail-closed) because sending to 1812 boards has not yet been verified on physical hardware. While `false`, pulls, `dks_cellular` live relays, direct TCP live relays, and working-copy edits work normally, whereas `POST /send`, `POST /local-sync/begin { what: "send" }`, and creating/updating `send` schedules for 1812 gates return HTTP `409`; clients read `capabilities.writesEnabled` and disable **Send**. Existing `send` schedules skip cleanly without failing. Changing the value needs a restart; switching it back to `false` is the way to stop all 1812 sends at once.
- **Direct RS-232 (`rs232`) optional `serialport` addon:** `doorking-api` ships with **zero native addons by default**. Operators who want server-attached RS-232 connections install the optional `serialport` package in the `api/` directory:
  ```sh
  npm install serialport
  ```
  If `serialport` is not installed when an `rs232` gate connection is attempted, the server returns HTTP `503` (`"RS-232 serial support requires the optional 'serialport' package to be installed on the server."`). On Linux, grant the service user access to the serial device (e.g. `sudo usermod -aG dialout doorking`) or pass the device into Docker (`devices: ["/dev/ttyUSB0:/dev/ttyUSB0"]`) and list it in `transports.serial.allowedDevices`.
- **ESP32-P4 Serial Bridge (`BRIDGE_ENABLED` / `transports.bridge.enabled`):**
  - **Single-replica requirement (`INV-1`, `AD-9`):** live bridge WebSocket connections and pending claim-code state (`BridgeLinks`) live in memory inside the `api` process. Run **a single `api` replica** (`replicas: 1`) per deployment.
  - **`PUBLIC_HOST` requirement & no firmware host allow-list (`AD-12`, `UD-F12`):** `server.publicHost` (`PUBLIC_HOST`) **must** be set; when `PUBLIC_HOST` is empty, every `/api/bridge/v1` WebSocket upgrade is refused with `403`. The bridge firmware has no compiled-in host allow-list: any bridge configured with `wss://<PUBLIC_HOST>/api/bridge/v1` (with CA-bundle TLS verification) is accepted on that deployment's `PUBLIC_HOST`. Verified per-gate custom domains (`gate_domains`) are not used for bridge upgrades.
  - **`transports.bridgeHost` has no port (`DC-1`, `AC-13`):** `GET /api/session` returns `transports.bridgeHost` as `<PUBLIC_HOST>` with **no `:port`**. It is `null` when `BRIDGE_ENABLED` is `false` or `PUBLIC_HOST` is unset. The bridge signs `dks-bridge-auth-v1\n<host>\n<deviceId>\n<nonce>` over the bare lowercase hostname without a port (`DC-5`).
  - **Never redirect `/api/bridge/v1` (`DC-1`, `DC-4`, `SEC-1`):** neither the reverse proxy nor the API may answer `/api/bridge/v1` with any `3xx` redirect (no trailing-slash rule, no domain redirect, and no HTTP redirect on the internal upstream), because the bridge treats any `3xx` as a refusal and waits 30 minutes (persisted across software restarts). A plain HTTP `GET /api/bridge/v1` without a WebSocket upgrade answers `426`.
  - **Two-deployment rule (`DB-3`, `P4`):** each deployment has its own database and `PUBLIC_HOST`. A bridge connects to one deployment (`serverHost`) at a time; moving a bridge between two deployments (for example staging and production) requires changing `serverHost` to the target deployment's `transports.bridgeHost`, forgetting the bridge on the old deployment (`DELETE /api/gates/:phone/bridges/:id`), and claiming it on the new deployment.
  - **Board variants (`p4-eth`, `p4-wifi6`, `p4-nano`) & fixed `19200` 8N1 (`UD-F4`, `UD-F11`):** supports **`p4-eth`** (`ESP32-P4-POE-ETH`, wired Ethernet/PoE only, `wifiRssi: null`), **`p4-wifi6`** (`ESP32-P4-NANO-WIFI6-DB` with onboard `ESP32-C5-MINI-1U` Wi-Fi 6 + BLE 5 over SDIO), and **`p4-nano`** (`ESP32-P4-NANO` with onboard `ESP32-C6-MINI-1` Wi-Fi 6 + BLE 5 over SDIO). The bridge's USB 2.0 HS OTG port drives the Waveshare USB-TO-LoRa stick (`1A86:55D3`) at **fixed `19200` baud 8N1** (`serialBaudWarning` is surfaced on `GET /api/gates/:phone/bridges` when `19200` is not in the gate's `capabilities.serialBauds`).
  - **Local Claim Code, USB-C console & Local Setup Page (`DC-15`, `DC-27`, `SB-33`):** because `GPIO35` (BOOT) is shared with Ethernet RMII `TXD1` on both Waveshare ESP32-P4 boards, claiming a bridge requires no physical button press: read the 16-hex `deviceId` and RAM-only 8-character Crockford Base32 **Local Claim Code** (`XXXX-XXXX`) from the **USB-C console** (`115200` 8N1) or the bridge's **Local Setup Page** (`http://<bridge-ip>/`), and submit them to `POST /api/gates/:phone/bridges` (verified against `hello.claimCodeHash` with a 5-failure per-`deviceId` lockout per 15 minutes).
  - **Relay-timer never-abandon cadence (`SB-11`):** on `serial_bridge` gates, timed hold-open auto-releases in `relay_timers` are never deleted after a fixed retry limit; while the gate exists and `conn_type = 'serial_bridge'`, failed releases retry every **30 s** for the first 10 attempts and every **5 minutes** thereafter (plus an immediate retry on bridge reconnect when `serialReady` is true), alerting gate admins once on the **3rd failure** and once again after **24 hours** if still unreleased.
  - **Radio & stick firmware input bounds:** USB LoRa stick firmware updates accept only a hex firmware key from the server's bundled `STICK_FIRMWARES` map (never raw binary bytes or arbitrary URLs), and LoRa radio configuration accepts only bounded structured parameters (`address: 0..65535`, `channel: 0..83`, `airDataRate`, `txPowerDbm`, `netId: 0..255`, `cryptKeyHex: ^[0-9A-Fa-f]{4}$`) and never raw AT command strings.
  - **Known security limits (`SEC-6`, `SEC-10`):**
    - **Radio hop (`SEC-6`, accepted):** physical and RF security of the LoRa radio pair is left to the operator. Anyone with a matching LoRa module who obtains the 16-bit key can inject Series 30 relay commands (which do not require a master code), sniff the master code and board images, or put either radio module into AT mode.
    - **Certificate expiry clock-floor residual (`SEC-10`):** the bridge checks TLS certificate expiry against a monotonic clock floor synced from the server. Certificates that expired after the stored floor remain accepted until the floor catches up (~1 day on daily sign-ins, or advancing up to 7 days per sign-in after a long power-off). If a party can pose as the server, remote network/`serverHost` changes still auto-revert after 300 s unless `welcome` completes, radio changes leave the uplink intact, and Wi-Fi cannot be changed remotely.
    - **First-time Bluetooth setup is not encrypted:** on wireless boards, someone within radio range during setup could capture the Wi-Fi password you send. For a private setup, use the **USB-C console (UART0)** instead. After the bridge is linked, settings commands sent to it over Bluetooth or the local network, including Wi-Fi changes, require a signed-in, encrypted Protocomm Security 2 session. The USB-C console does not require sign-in, so keep physical access to the bridge restricted.
- **Browser-bridged Local RS-232 (`local_serial`, Web Serial):** requires **no** `transports.*` toggle in `config.json` and **no** server-side `serialport` addon. A gate admin plugs a USB-to-RS-232 adapter into their laptop at the gate and uses a desktop Chromium browser (Chrome or Edge) over HTTPS (or `http://localhost`) to pull residents (`131,072`-byte `FULLHTTP.BIN` on Series 30/4E, or `6,144`-byte `data1812.bin` on DoorKing 1812), pull transactions (`100,006`-byte `rcv_out.bin` on Series 30/4E, or `6,528`-byte `RCV_OUT.BIN` on 1812), send the working copy, or toggle live relays via short-lived server leases (`/api/gates/:phone/local-sync/*`). Works both for standalone `local_serial` gates and as an on-site fallback on any existing DKS Cloud or direct gate.

_(Note: OpenID Connect SSO providers are configured per gate in **System Settings → Single sign-on (SSO)**, section 6b.)_

**Overrides**, highest first: command-line flags (`--host`, `--port`, `--public-host`, `--media`, `--logs`, `--key-file`, `--site-name`,
`--memory`, `--area-codes`, `--model`, `--anti-passback`, `--interface-1816`), then environment variables (`HOST`, `PORT`,
`PUBLIC_HOST`, `PUBLIC_IP`, `INTERNAL_HOSTS`, `CUSTOM_DOMAINS_ENABLED`, `CUSTOM_DOMAIN_CNAME_TARGET`, `CUSTOM_DOMAIN_A_TARGETS`, `CUSTOM_DOMAIN_REQUIRE_TXT`, `TRUST_PROXY`, `BRIDGE_ENABLED`, `ANDROID_PLAY_URL`, `WINDOWS_STORE_URL`, `WINDOWS_DOWNLOAD_URL`, `MEDIA_DIR`, `LOGS_DIR`, `KEY_FILE`, `DATABASE_URL`, `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `DKS_URL`, `DKS_ENABLE_1812_WRITES`, `DKS_SEND_OLD_STAMP`, `FFMPEG_PATH`), then `config.json`, then the defaults. `--config <file>` (or
`DOORKING_CONFIG`) reads another config file.

The gate-match values sent to DKS Cloud come from, lowest first: `gateDefaults`, then the command-line flags,
then the gate's saved **System Settings → Gate configuration** (for `modelNumber`, this applies to Series 30 only when no board model is set; it is not a Gate configuration value). The `antiPassBack` default is `N`; set `Y` per
gate if the gate uses anti-pass back.

Other npm scripts in `api/`: `npm run typecheck`, `npm test`, `npm run gen:openapi`. (When developing `web-ui/` locally, `npm run dev` inside `web-ui/` starts the Vite dev server on `http://localhost:5173` and proxies `/api` to `http://127.0.0.1:8080`.)

## 5. First-time setup in the browser

1. Open **http://localhost:8080** on the same machine. Other computers can't reach it: the server listens on
   `127.0.0.1` only. For access from anywhere, set up section 6a and open `https://<public name>`.
2. **Create the first account.** While no account exists, the page asks for a **setup code**: the server prints it
   in its console when it starts (`journalctl -u doorking | grep "setup code"` with systemd). Pick a username and a
   password of at least 12 characters. Or, on the server: `node cli.ts create-admin <username>` (asks for the
   password). The first account becomes admin of every gate already on the server.
3. **Add a gate**: system phone number, master code, the gate's **DKS user and password**, and the gate
   configuration (Site name, System memory, Area codes, Model, Anti-passback, Interface 1816/1820) **matching the
   gate**. The app checks the DKS login, then pulls the residents; the gate is added (you as its admin) only when
   that works. A mismatch fails the pull with a message such as "Anti-Passback Mismatch". For a **DoorKing 1812**
   board, choose **System family: DoorKing 1812** first; the connection types and the gate configuration fields
   then follow the 1812 (it has no area codes or Tracker), and the family cannot be changed afterwards.
4. **Open** the gate and **Pull transactions** (sidebar, Gate connection).
5. Optional: relay names (Relays page), Device association and **Gate cameras** (System Settings), and
   **Scheduled Transfers**.
6. Create accounts for the other people under **System Settings → Gate users** (Admin or Read only), or share the
   gate with existing accounts. There is no sign-up page.

Repeat step 3 for each gate.

**Email** (optional, but needed for self-service password resets, confirming account email addresses, and account security alerts, as well as the default sender for gate invitations and alerts): fill in the
`email` section, restart, and check it with `node cli.ts test-email you@yourdomain.com` (it shows the SMTP error,
if any). Send from a domain you control and set up its SPF and DKIM records as your mail provider describes, or the
emails may land in spam. `node cli.ts emails` lists recent emails and their delivery status.

Each gate can also customize its own outbound gate emails under **System Settings → Email & Gate Alerts** (`gate_email_settings` table; requires passkey/biometric step-up):

- **Platform Default**: uses the server's `email` settings in `config.json` with an optional per-gate **From display name** and **Reply-To** address.
- **Custom SMTP (BYO SMTP)**: sends that gate's invitations, welcome messages, access notices, resident portal notifications, and gate alerts through the gate's own SMTP server on port `25`, `465`, `587`, or `2525` (`smtps`, `starttls`, or `auto`). The SMTP password is encrypted at rest with `doorking.key` (AES-256-GCM), outbound connections pin the DNS-resolved public unicast IP (blocking private/loopback/internal hosts and DNS rebinding), changing the SMTP host/port/security/username requires re-entering the password, and **Send Test Email** verifies delivery to the signed-in admin's verified account email. Account-wide platform emails (email confirmation, self-service password reset, and account security alerts) always use the global `email` configuration in `config.json`.

**Account commands** (for whoever runs the server; they use `config.json`'s database and ask for the password, so it
never appears on the command line):

| Command                                                       | Does                                                                                                                                                 |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node cli.ts create-admin <username> [--server-admin]`        | creates an account that becomes admin of every gate without an admin (the first user or `--server-admin` is granted server administrator privileges) |
| `node cli.ts set-server-admin <username> [--revoke]`          | grants or revokes server administrator privileges (`users.is_server_admin`) for an existing account                                                  |
| `node cli.ts list-server-admins`                              | lists all server administrator usernames                                                                                                             |
| `node cli.ts reset-password <username>`                       | sets a temporary password for someone who forgot theirs (they choose a new one at sign-in); ends their sessions                                      |
| `node cli.ts test-email <address>`                            | sends a test email with the `email` settings                                                                                                         |
| `node cli.ts emails`                                          | the last 20 emails: to, subject, sent / queued / failed, the error                                                                                   |
| `node cli.ts grant <username> <gate phone> <admin\|readonly>` | gives an account access to a gate, or changes its role (keeps at least one admin)                                                                    |

**Moving from an install with DKS sign-in** (before 2026-11-13): on the first start, each gate someone had
connected to becomes a managed gate with that person's master code and, if they had saved a schedule, their DKS
login. Gates without one show "No DKS login saved yet" under System Settings → Gate login. Then create the first
account (step 2): it becomes admin of those gates.

## 6. Keep it running

Scheduled transfers and automatic camera snapshots run only while the server runs. Sign-in sessions are stored in
PostgreSQL (`sessions` table), so they survive a server restart.

**Windows (Task Scheduler)**

1. Open **Task Scheduler** → **Create Task**.
2. General: a name such as _DoorKing Gate Manager_; **Run whether user is logged on or not**.
3. Triggers: **At startup**.
4. Actions: **Start a program**. Program: the full path of `node.exe` (for example
   `C:\Program Files\nodejs\node.exe`); arguments: `web\server.ts`; start in: the full path of `<root>`.
5. Settings: untick **Stop the task if it runs longer than**.
6. Run the task once, then open http://localhost:8080.

**Linux (systemd)**, as `/etc/systemd/system/doorking.service` (adjust the user and paths):

```
[Unit]
Description=DoorKing Gate Manager
After=network-online.target postgresql.service
Wants=network-online.target postgresql.service

[Service]
User=doorking
WorkingDirectory=/opt/doorking
ExecStart=/usr/bin/node web/server.ts
Restart=on-failure
TimeoutStopSec=330

[Install]
WantedBy=multi-user.target
```

Then `sudo systemctl daemon-reload && sudo systemctl enable --now doorking`. The service user must be able to
read `config.json` and `doorking.key`, and write `logs/` and `media/`. Use the full path of `node` (with nvm, `readlink -f $(which node)`;
update the service after a Node upgrade). Logs: `journalctl -u doorking`.
`systemctl stop` or `restart` waits up to 5 minutes for a running gate connection (pull or send, usually 1.5-2
minutes) to finish, so it isn't cut off halfway; requests meanwhile get "The server is restarting" (for in-flight browser Web Serial syncs, non-critical `connecting`/`reading`/`relays` leases are cancelled immediately while critical `writing`/`verifying`/`completing` leases get up to 60 seconds to finish `/local-sync/:leaseId/heartbeat`, `/complete`, `/relay-event`, or `DELETE /local-sync/:leaseId` before HTTP closes). Scheduled
transfers start nothing new; the rest of a running schedule is recorded as not run. `TimeoutStopSec=330` keeps
systemd from killing the server before that (its default is 90 s). Without a running connection it stops at once.

## 6a. Public access (HTTPS)

The app itself never listens on a public address. A reverse proxy serves HTTPS on the public address and passes
requests to `127.0.0.1:8080`; `server.publicHost` in `config.json` is set to the name. Anyone who reaches the page can
try to sign in; the local accounts (with the sign-in failure limit) protect it, and the first account needs the
setup code from the server's console, so create it before (or right after) making the site public.

**Passkeys** (sign-in with fingerprint, face or PIN) need this HTTPS name: they are tied to `server.publicHost`, and
also work at `http://localhost:<port>` on the server itself, but not at `http://127.0.0.1` or another name.

**Installing the page as an app** (Add to Home Screen / Install app) needs HTTPS too: browsers run its service
worker only on HTTPS or `localhost`. Nothing to set up; building `doorking-webui` makes the manifest, icons and worker.

**Local RS-232 (Web Serial)** also requires HTTPS (or `http://localhost`) in a desktop Chromium browser (Chrome or Edge). Neither Caddy nor NGINX blocks Web Serial by default, but if you add a custom `Permissions-Policy` header at your reverse proxy, include `serial=(self)` (for example `Permissions-Policy: serial=(self)`) so the browser does not disable `navigator.serial` (see [`docs/config/Caddyfile`](config/Caddyfile) and [`docs/config/nginx.conf`](config/nginx.conf)).

With **Caddy** (Ubuntu: `sudo apt install caddy`), which gets and renews Let's Encrypt certificates itself (see also [`docs/config/Caddyfile`](config/Caddyfile) and [`docs/config/nginx.conf`](config/nginx.conf)):

1. Create a DNS **A record** for the name pointing to the machine's public IP. Open ports **80 and 443** to the
   internet (cloud firewall / security group). Let's Encrypt checks the name over them.
2. `/etc/caddy/Caddyfile` (replace `gate.example.com`; `default_bind` = the address that owns the public IP, or leave it
   out to listen on every address):
   ```
   {
   	default_bind <public-interface IP>
   	cert_issuer acme
   	on_demand_tls {
   		ask http://127.0.0.1:8080/internal/caddy/ask
   	}
   }

   (doorking_app) {
   	header {
   		Strict-Transport-Security "max-age=31536000"
   		X-Content-Type-Options nosniff
   		X-Frame-Options DENY
   		Referrer-Policy same-origin
   		-Server
   	}

   	@api path /api /api/* /.well-known/assetlinks.json /download /help /privacy
   	handle @api {
   		reverse_proxy 127.0.0.1:8080 {
   			flush_interval -1
   			stream_close_delay 5m
   		}
   	}

   	# Optional: uncomment if running doorking-mcp on 127.0.0.1:8081
   	# @mcp_oauth path /.well-known/oauth-authorization-server /authorize /token /register /revoke /oauth/*
   	# handle @mcp_oauth {
   	# 	reverse_proxy 127.0.0.1:8080 {
   	# 		flush_interval -1
   	# 	}
   	# }
   	# @mcp path /mcp /mcp/* /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/*
   	# handle @mcp {
   	# 	reverse_proxy 127.0.0.1:8081 {
   	# 		flush_interval -1
   	# 	}
   	# }

   	handle {
   		root * /var/www/doorking-web-ui
   		try_files {path} /index.html
   		file_server
   	}
   }

   gate.example.com {
   	import doorking_app
   }

   https:// {
   	tls {
   		on_demand
   	}
   	import doorking_app
   }
   ```
   `flush_interval -1` passes SSE event streams and live camera streams through unbuffered, and `stream_close_delay 5m` keeps active ESP32-P4 Serial Bridge WebSocket streams (`/api/bridge/v1`) open for up to 5 minutes across Caddy configuration reloads. Ensure no `redir` or trailing-slash rewrite rule matches `/api/bridge/v1`, because the bridge refuses any `3xx` response and waits 30 minutes (`DC-1`, `DC-4`). `cert_issuer acme` uses Let's Encrypt only
   (Ubuntu's Caddy 2.6 can't register with its ZeroSSL fallback). The `on_demand_tls` + `https://` block lets Caddy provision and renew Let's Encrypt certificates automatically with zero restarts for any verified per-gate custom domain (`community.example.org`), gated by the internal `GET /internal/caddy/ask` endpoint (which only answers `200` for hostnames in `PUBLIC_HOST` or verified `gate_domains`, and is never publicly routed). If you also run `doorking-mcp`, uncomment both `@mcp_oauth` and `@mcp`: `doorking-api` (`127.0.0.1:8080`) serves the native OAuth 2.1 Authorization Server endpoints (`/.well-known/oauth-authorization-server`, `/authorize`, `/token`, `/register`, `/revoke`, and `/oauth/*`), while `doorking-mcp` (`127.0.0.1:8081`) serves `/mcp*` and `/.well-known/oauth-protected-resource*` and validates tokens via internal `POST /internal/mcp/verify-token` (never publicly routed).

**Kubernetes (`k8s/`):**

- Keep `doorking-api` at **`replicas: 1`** (`k8s/api.yaml`), because the in-memory `BridgeLinks` WebSocket registry and gate job locks are per-process (`INV-1`, `AD-9`).
- `k8s/ingress.yaml` (`ingress-nginx`) already sets `nginx.ingress.kubernetes.io/proxy-buffering: "off"` and `nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"`, which preserves long-lived `/api/bridge/v1` WebSocket connections (pinged every 20–30 s).
- If you deploy with Gateway API (`k8s/httproute.yaml`), whether `HTTPRoute` forwards WebSocket `Upgrade` requests on `/api/bridge/v1` and what stream idle timeout applies depends on the cluster's Gateway controller implementation and must be verified on the cluster before enabling `BRIDGE_ENABLED` (`R1-21`).

3. `sudo systemctl reload caddy`, then set `"publicHost": "gate.example.com"` and `"trustProxy": true` in `config.json`'s `server` section
   (plus `PUBLIC_IP` or `customDomains.aTargets` if gates will verify apex `A`/`AAAA` custom domains; `customDomains.cnameTarget` defaults to `publicHost`) and restart the server.
4. Open `https://gate.example.com`. Until DNS points to the machine, Caddy logs "could not get certificate" and
   retries by itself (`journalctl -u caddy`); HTTP already redirects to HTTPS. To bind a dedicated custom domain (such as `community.example.org`) to a specific gate, open **System Settings → Custom Domain** on that gate, create the displayed `CNAME` (or `A`/`AAAA`) and `_doorking-verify` `TXT` records at your DNS provider, and click **Verify DNS**: once verified, visiting `https://community.example.org` automatically acquires its TLS certificate and scopes sign-in branding, SSO, and emails to that gate.

## 6b. Single sign-on (Entra ID, Google Workspace, other OpenID Connect providers)

Optional: staff and admins of a gate can sign in with their work account ("Sign in with Microsoft", "Sign in with Google Workspace", Okta, or any OpenID Connect provider). The app still decides what each
account may do (`admin`, `editor`, or `readonly` per gate); the provider only proves who someone is. It needs the public HTTPS name
(section 6a): the provider sends the browser back to `https://<host>/api/sso/g-<8-hex>/callback`.

Configure providers per gate in the web UI, Android app, or Windows app under **System Settings → Single sign-on (SSO)** (stored in the `gate_sso_providers` table with AES-256-GCM encrypted `client_secret`):

- **Provider name & preset**: display label on the sign-in button (`name`), with one-click presets for Google Workspace, Microsoft Entra ID, Okta, or Custom OIDC.
- **Issuer URL (`issuer`)**: the provider's `https://` issuer, exactly as its discovery document gives it (`<issuer>/.well-known/openid-configuration`). Click **Test Discovery** (`POST /api/gates/:phone/sso/:id/test`) to verify the issuer and JWKS signing keys through the SSRF-hardened DNS-pinned fetcher.
- **Redirect URIs (`redirectUris`)**: the SSO dialog lists the callback URLs to register in your identity provider—covering your primary `PUBLIC_HOST` (`https://hub.example.com/api/sso/g-<8-hex>/callback`) and the gate's verified custom domain (`https://community.example.org/api/sso/g-<8-hex>/callback`) with one-tap copy buttons.
- **Allowed email domains (`allowedDomains`)**: email domains the provider vouches for. Only with these set can someone be matched to an account
  by email: an invitation waiting on their address is accepted, or the account with that confirmed email is linked.
  Without them, a provider account works only once linked (an invitation accepted with the provider, or **Link** in
  User Settings).
- **Auto-create staff accounts (`autoCreate`)**: `true` gives people from `allowedDomains` without an account a new staff account on **this gate only** (`readonly` by default, or mapped via `roleMap`). Off by default: then they must be invited.
- **Discovery & sign-in visibility (`showOnLogin`)**: `false` (default) keeps the provider hidden until email-first lookup (`POST /api/auth/lookup` or `POST /api/sso/discover`) matches the user's email or username. Setting `showOnLogin: true` shows the button immediately on this gate's branded `?gate=<slug>` URL. Bare hub sign-in (`/` without `?gate=` or a custom domain) is always email-first and never shows gate SSO buttons before lookup, while a gate's verified custom domain always shows that gate's enabled SSO providers directly.
- **Max auth age (`maxAgeHours`)**: refuses a sign-in when the person last authenticated at the provider longer ago than this
  (0 = no limit). The app asks the provider for `max_age` and checks the ID token's `auth_time` claim; linking from User Settings always requires a fresh sign-in.
- **Allow local passwords (`passwords`) & per-user SSO mode (`ssoMode`)**: `passwords: false` or per-user `ssoMode: "required"` (in **Gate Users** or via **Apply to all staff/admins**) requires staff on that gate to sign in through the provider. Lockout guards prevent disabling or deleting a provider when doing so would leave a linked user with zero sign-in methods.
  **Microsoft Entra ID** (Entra admin center → App registrations → New registration):

1. Name it (e.g. "Gate Manager"), **Accounts in this organizational directory only (single tenant)**, redirect URI type
   **Web**: paste the `redirectUris` shown on the provider card in **System Settings → Single sign-on (SSO)** (e.g. `https://hub.example.com/api/sso/g-a1b2c3d4/callback` and `https://community.example.org/api/sso/g-a1b2c3d4/callback`).
2. From **Overview** copy the **Application (client) ID** (`clientId`) and the **Directory (tenant) ID** into `issuer` (`https://login.microsoftonline.com/<tenant ID>/v2.0`).
   The app refuses the tenantless `common`, `organizations`, and `consumers` issuers, which would let any Microsoft account in.
3. **Certificates & secrets** → **New client secret**: copy its **Value** (`clientSecret`). Secrets expire (at most 2
   years): paste a new secret into the provider in **System Settings → Single sign-on (SSO)** before then.
4. **Token configuration** → **Add optional claim** → ID token → `auth_time` (needed for linking from User Settings
   and for `maxAgeHours`). Entra's handling of `max_age` isn't dependable, so the app asks Entra with `prompt=login`
   for fresh sign-ins only; to limit session age set a Conditional Access **sign-in frequency** on the app (Entra ID
   P1) no longer than `maxAgeHours`, otherwise people with an older Microsoft session are told to sign out of
   Microsoft and back in. Optional: also add `email`. Without it the sign-in name
   (`preferred_username`) is used as the address.

**Google Workspace** (Google Cloud console, in a project of your Workspace organization → Google Auth Platform):

1. **Audience**: user type **Internal** (only your Workspace's users).
2. **Clients** → **Create client** → **Web application**, authorized redirect URIs from the provider card in **System Settings → Single sign-on (SSO)**; copy the client ID and secret.
3. Use `"issuer": "https://accounts.google.com"` and your Workspace domain(s) in `allowedDomains`:
   then only Workspace accounts of those domains are matched (Google's `hd` claim), not personal Google accounts made
   with a work address.

**Other providers** (Okta, Auth0, Keycloak, Authentik, JumpCloud, …): register a web application with the redirect
URIs shown in **System Settings → Single sign-on (SSO)** (authorization code flow; the app uses PKCE and sends the secret in the request body,
`client_secret_post`), and use its issuer: for example `https://<org>.okta.com`, `https://<tenant>.auth0.com/` (with
the slash), `https://<host>/realms/<realm>` (Keycloak), `https://<host>/application/o/<slug>/` (Authentik). Multi-tenant isolation guarantees that a per-gate SSO provider only ever grants or restricts staff access on its own gate (and never applies to Resident Portal accounts).

## 7. Update

Before updating, back up the database (section 8) and keep that dump: it is the only way back to an older release.

1. `git pull` in `doorking-api` (or replace the program files, keeping `config.json`, `doorking.key`, `logs/` and `media/`).
2. `npm install` and restart the API server (`sudo systemctl restart doorking`).
3. If self-hosting `doorking-webui` without Docker, `git pull`, `npm ci && npm run build`, and copy `dist/` to `/var/www/doorking-web-ui` (an update to the static web UI alone doesn't require restarting the API server; open browser tabs detect the new service worker and prompt to reload). (With `doorking-docker`, simply run `docker compose pull && docker compose up -d`.)

The database updates its own tables on start (see [DB.md](DB.md)); there is no separate migration step.

**Docker (`DKS_SEND_OLD_STAMP`):** both Compose files pass `DKS_SEND_OLD_STAMP` to the `api` service. To turn download-stamp sending off, set `DKS_SEND_OLD_STAMP=false` in `.env` and run `docker compose up -d api`. An empty or absent value keeps the default (`true`).

**Upgrade rollout step (Series 30 gates):** after upgrading, pull residents once on every Series 30 gate—whatever its link—before changing its **Area codes** setting and before any edit or send. If the gate's setting says `10 Area Codes` while the board is still in 255 mode, set it back to `255 Area Codes` before that pull.

**Downgrade steps:** the database cannot be converted back in place. Releases up to `v1.0.30` do not work with a database that migrations `0001`–`0005` have updated.

1. If you have no dump from before the upgrade, or you need to keep a Series 4E gate, keep the new server. Older releases do not support Series 4E and could treat the board as Series 30.
2. Release any relay that is held open, and check it at the gate. The older server will not know about the hold.
3. Stop the new server and back up its database separately.
4. Restore the pre-upgrade dump into an empty database (section 8), then start the older server. **Everything saved since that dump is lost**, including edits, history and accounts.
5. Pull residents once on every gate before any edit or send. This matters most for gates set to `10 Area Codes`.

## 8. Back up

Back up the database (safe while the server runs), plus `doorking.key`, `config.json` and `media/`:

```
pg_dump -Fc -h 127.0.0.1 -U doorking -f doorking.dump doorking
```

(the password comes from `~/.pgpass`, section 2a). Keep the backup private: with the key it reveals master codes and
passwords. To restore into an empty database: `pg_restore -h 127.0.0.1 -U doorking -d doorking doorking.dump`, put
`doorking.key`, `config.json` and `media/` back, and start the server.

## 9. Check the install

```
npm run typecheck
npm test
```

Both should finish without errors. The tests don't contact DKS Cloud or the gate; they need the `doorking_test`
database (`database.testName`, section 2a), or `TEST_DATABASE_URL` set to another database the login may create
schemas in.

## 10. Troubleshooting

| Symptom                                                                                                                    | Cause and fix                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node` prints a syntax error for `.ts` files                                                                               | Node is older than 24. Install Node 24 or later.                                                                                                                                                  |
| "Configuration error: …" on start                                                                                          | `config.json` has a mistake: the message names the setting. "can be read by other users": run `chmod 600` on the file it names.                                                                   |
| "Database not available: …" on start                                                                                       | PostgreSQL isn't running, `config.json`'s `database` settings are missing or wrong, or the login is refused. Check with `psql -h 127.0.0.1 -U doorking doorking`.                                 |
| `EADDRINUSE` on start                                                                                                      | Port 8080 is in use (often a server already running). Stop the other one, or start with `--port 8081`.                                                                                            |
| `Forbidden host`                                                                                                           | Open the page as `http://localhost:<port>` or `http://127.0.0.1:<port>`, or by the `server.publicHost` name through the proxy, not by machine name or IP.                                         |
| `Forbidden origin` on sign-in through the public name                                                                      | `server.publicHost` isn't set to that name, or the page was opened over `http://` instead of `https://`.                                                                                          |
| Sign-in says "Login refused"                                                                                               | DKS Cloud rejected the user or password.                                                                                                                                                          |
| Sign-in says "Too many failed sign-ins"                                                                                    | 5 failed tries for that user from this address (or many from this address) within 15 minutes. Wait 15 minutes.                                                                                    |
| A pull fails with "… Mismatch"                                                                                             | Gate configuration doesn't match the gate (System Settings). Fix the named value.                                                                                                                 |
| **Send** is disabled, or sending returns `409` "Flash writes are disabled for Series 1812 gates…", on a DoorKing 1812 gate | `dks.enable1812Writes` (`DKS_ENABLE_1812_WRITES`) is `false`, its default. The working copy can still be edited and saved. Read the `dks.enable1812Writes` row in section 4 before turning it on. |
| Adding a 1812 gate fails with `400` for the connection type                                                                | 1812 boards accept `dks_cellular`, `im_server_modem`, `network_tcp`, `rs232`, and `local_serial`; `dks_data_ip`, `dks_voip`, and `serial_bridge` are refused.                                     |
| A direct TCP gate on port `1500` (1812) or `1040` (Series 30) is refused                                                   | `transports.network.enabled` is `false`, or the port is missing from `transports.network.allowedPorts` (default `[1040, 1500]`), or the host is outside `allowedCidrs` / needs `allowPrivateIps`. |
| Pulls fail with a network error                                                                                            | The machine can't reach `dksdb.dksoftware.com` on port 443 (firewall or proxy).                                                                                                                   |
| Cameras: "Could not reach the recorder after 3 tries"                                                                      | Check the recorder serial, user and password, and that it is online in DMSS/SmartPSS.                                                                                                             |
| Something else                                                                                                             | Repeat the action, then read the server log: `journalctl -u doorking` or `logs/server.jsonl`.                                                                                                     |
