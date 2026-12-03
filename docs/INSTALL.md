# Install and set up

How to set up DoorKing Gate Manager on a new machine, move an existing install, keep it running, and update it.
For using the app once it runs, see [MANUAL.md](MANUAL.md).

## 1. Requirements

| Need | Details |
|---|---|
| **Node.js 24 or later** | from [nodejs.org](https://nodejs.org) (LTS). Node 24 runs the server's `.ts` files directly, so no compiler is needed. npm comes with it. |
| **PostgreSQL 14 or later** | the database (on this machine or another). Ubuntu: `sudo apt install postgresql`; Windows: the installer from [postgresql.org](https://www.postgresql.org/download/). Set up a login and database for the app in section 2a. |
| **Operating system** | Windows (x64 or ARM64) or Linux (x64 or arm64, a glibc distribution such as Debian or Ubuntu). Cameras need ffmpeg (a copy in `tools/bin/`, or the system's); everything else runs on any system with Node 24. |
| **ffmpeg** (cameras only) | not in the git repository (too large). Ubuntu/Debian: `sudo apt install ffmpeg`; Windows: a static build from [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) with `ffmpeg.exe` on the PATH or in `tools/bin/`. The app uses `tools/bin/ffmpeg.exe` / `tools/bin/ffmpeg-linux-<x64\|arm64>` when present, else `ffmpeg` on the PATH. |
| **Internet access** | outgoing HTTPS (port 443) to `dksdb.dksoftware.com` (DKS Cloud), and for cameras to Dahua's P2P cloud. No incoming ports: the server listens on this machine only, unless you set up public access (section 6a). |
| **A DKS Cloud account** | the user and password that manage the gates, and for each gate its **system phone number** and 4-digit **master code**. |
| **Disk space** | about 1 GB for the program and camera tools; camera videos need more (about 62 MB per 2-minute clip). |

Check Node with `node --version` (it must print `v24` or later).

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
When copying, leave out `node_modules/`, `web/dist/`, `logs/` and `media/` (they are created on the machine);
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
for the tests, database `doorking_test`. Instead of the separate values, `database.url` can hold a full
`postgres://user:password@host:port/database` URL.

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

## 3. Build the web page

```
npm install
npm run build
```
`npm install` downloads the database driver (`pg`) and the build tools (React, Vite, TypeScript) into
`node_modules/`. `npm run build` writes the page to `web/dist/`. The server needs `pg` at runtime, so keep
`node_modules/` (or run `npm install --omit=dev` on a machine that only runs the server).

## 4. Start the server

```
node web/server.ts
```
(or `npm start`). It prints:
```
DoorKing web UI: http://localhost:8080  (config <root>\config.json, media in <root>\media)
```
On the first start it creates the tables and the encryption key `doorking.key`. Stop it with **Ctrl+C**. Without a
reachable database it prints "Database not available: …" and stops; a mistake in `config.json` prints
"Configuration error: …" with the setting's name. `node web/server.ts --check-config` prints the settings in effect
(passwords hidden) and exits.

### Settings (`config.json`)

Every setting is optional except the database password; `config.example.json` lists them all with their defaults.
Relative paths are relative to the folder `config.json` is in. Unknown names and wrong values stop the server.

| Setting | Default | Meaning |
|---|---|---|
| `server.port` | `8080` | HTTP port (the server listens on `127.0.0.1` only) |
| `server.publicHost` | `""` | primary public hostname served by an HTTPS reverse proxy (section 6a, e.g. `hub.example.com`); used for outgoing email links and accepted for `Host`, `Origin`, WebAuthn RP ID, and OIDC callbacks |
| `server.extraPublicHosts` | `[]` | additional public hostnames (for example `["old.example.com", "new.example.com"]` during zero-downtime domain migrations; env override `EXTRA_PUBLIC_HOSTS=old.example.com,new.example.com`). Accepted for `Host`/`Origin` validation, multi-RP/multi-origin WebAuthn passkeys, Android `/.well-known/assetlinks.json`, and host-aware OIDC SSO callback URLs |
| `server.internalHosts` | `[]` | internal container/service hostnames (for example `["api:8080"]`; env override `INTERNAL_HOSTS=api:8080`) allowed to call internal endpoints (`GET /internal/caddy/ask`, `GET /internal/allowed-hosts`) when no `X-Forwarded-For` header is present |
| `server.customDomains.enabled` | `true` when `server.publicHost` is set, else `false` | enable per-gate custom domain bindings (`gate_domains` table and **System Settings → Custom Domain**; env override `CUSTOM_DOMAINS_ENABLED=true\|false`) |
| `server.customDomains.cnameTarget` | `server.publicHost` | expected CNAME target hostname for per-gate custom domain DNS verification (env override `CUSTOM_DOMAIN_CNAME_TARGET=hub.example.com`) |
| `server.customDomains.aTargets` | `[]` | expected IPv4/IPv6 addresses for apex/A/AAAA custom domain DNS verification (env override `CUSTOM_DOMAIN_A_TARGETS=203.0.113.10,2001:db8::10`) |
| `server.customDomains.requireTxt` | `true` | require `_doorking-verify.<domain>` TXT ownership verification (`doorking-verify=<token>`) before promoting a custom domain to `verified` (env override `CUSTOM_DOMAIN_REQUIRE_TXT=true\|false`) |
| `server.trustProxy` | `false` | trust `X-Forwarded-For` / `X-Forwarded-Proto` from a reverse proxy (env override `TRUST_PROXY=true`) |
| `paths.media` | `media` | camera pictures folder (one folder per gate) |
| `paths.logs` | `logs` | folder for the server log (`server.jsonl`) |
| `paths.keyFile` | `doorking.key` | the encryption key (created when missing; must be chmod 600) |
| `database.host`, `.port`, `.name`, `.user`, `.password` | `127.0.0.1`, `5432`, `doorking`, `doorking`, none | the PostgreSQL login |
| `database.url` | `""` | a full `postgres://` URL instead of the values above |
| `database.poolSize` | `5` | database connections |
| `database.testName` | `doorking_test` | database the tests use (same login) |
| `dks.url` | `https://dksdb.dksoftware.com/DkWebService.asmx` | DKS Cloud address |
| `security.sessionIdleMinutes` | `30` | sign-out after this long without activity |
| `security.sessionMaxHours` | `168` | sign-out this long after signing in, even when active (7 days) |
| `security.stepUpMinutes` | `180` | how long a passkey confirmation covers the sensitive changes (Send to gate, gate users, API keys, …); accounts without a passkey can't make them |
| `security.maxFailedSignIns`, `.signInWindowMinutes` | `5`, `15` | after this many failed sign-ins within the window for a user name from one client address, it is refused there for the rest of it (an address is refused after 4 times as many, a user name from any address after 10 times). Behind Caddy on the same machine the client address comes from `X-Forwarded-For` |
| `schedules.checkSeconds` | `30` | how often scheduled transfers are checked |
| `cameras.ffmpeg` | `""` | the ffmpeg program: a path (relative to `config.json`'s folder, e.g. `tools/bin/ffmpeg-linux-x64`), or a name looked up on the PATH (`ffmpeg`); empty = the copy in `tools/bin` if there is one, else `ffmpeg` on the PATH |
| `cameras.tidyMinutes` | `60` | how often old snapshots and leftover pieces are cleaned up |
| `email.host`, `.port`, `.security` | `""`, `587`, `starttls` | platform-wide SMTP server for account-level emails (email verification, self-service password reset, account security alerts) and the default sender for gate emails; empty host = platform email off (individual gates can still send gate-scoped emails when configured with **Custom SMTP** in **System Settings → Email & Gate Alerts**). `security`: `starttls` (port 587), `tls` (465) or `none` |
| `email.user`, `.password` | `""` | platform SMTP login |
| `email.from` | | platform sender, e.g. `DoorKing Gate Manager <gate@yourdomain.com>`; required when `email.host` is set |
| `email.appUrl` | `https://<server.publicHost>` | the address links in emails open (invitations and welcome emails also include `/open-app` (`/go`) launcher links and `doorking://invite?server=...` / `doorking://signin?server=...` universal app links) |
| `android.packageName`, `.sha256CertFingerprints`, `.apkPath` | `""`, `[]`, `""` | optional Android Digital Asset Links (`GET /.well-known/assetlinks.json`), native WebAuthn `android:apk-key-hash:` origins, and self-hosted APK file path served at `/download` and `/api/download` |
| `apps.androidPlayUrl` | `"https://play.google.com/store/apps/details?id=com.doorking.gate"` | Google Play URL surfaced on `GET /api/session` and in welcome emails (`https://` required when non-empty; env override `ANDROID_PLAY_URL`) |
| `apps.windowsStoreUrl` | `""` | optional Microsoft Store URL for the Windows desktop app (`https://` required when non-empty; env override `WINDOWS_STORE_URL`) |
| `apps.windowsDownloadUrl` | `"https://github.com/rouing/doorking-win/releases/latest"` | Windows installer download URL surfaced on `GET /api/session` and in welcome emails (`https://` required when non-empty; env override `WINDOWS_DOWNLOAD_URL`) |
| `gateDefaults.*` | `GATE_DEFAULTS` in `src/gate-pull.ts` | gate-match defaults (`siteName`, `memorySize`, `areaCodes`, `modelNumber`, `antiPassBack`, `interface1816`, `dialDelay`), used when a gate's Gate configuration leaves a value empty |

*(Note: legacy global `sso` in `config.json` is retired and ignored with a startup warning; configure OpenID Connect SSO providers per gate in **System Settings → Single sign-on (SSO)**, section 6b.)*

**Overrides**, highest first: command-line flags (`--host`, `--port`, `--public-host`, `--media`, `--logs`, `--key-file`, `--site-name`,
`--memory`, `--area-codes`, `--model`, `--anti-passback`, `--interface-1816`), then environment variables (`HOST`, `PORT`,
`PUBLIC_HOST`, `EXTRA_PUBLIC_HOSTS`, `INTERNAL_HOSTS`, `CUSTOM_DOMAINS_ENABLED`, `CUSTOM_DOMAIN_CNAME_TARGET`, `CUSTOM_DOMAIN_A_TARGETS`, `CUSTOM_DOMAIN_REQUIRE_TXT`, `TRUST_PROXY`, `ANDROID_PLAY_URL`, `WINDOWS_STORE_URL`, `WINDOWS_DOWNLOAD_URL`, `MEDIA_DIR`, `LOGS_DIR`, `KEY_FILE`, `DATABASE_URL`, `DKS_URL`, `FFMPEG_PATH`), then `config.json`, then the defaults. `--config <file>` (or
`DOORKING_CONFIG`) reads another config file.

The gate-match values sent to DKS Cloud come from, lowest first: `gateDefaults`, then the command-line flags,
then the gate's saved **System Settings → Gate configuration**. The `antiPassBack` default is `N`; set `Y` per
gate if the gate uses anti-pass back.

Other npm scripts: `npm run dev` (Vite dev server for the page on `http://localhost:5173`, with `/api`
going to the server on port 8080), `npm run typecheck`, `npm test`.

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
   that works. A mismatch fails the pull with a message such as "Anti-Passback Mismatch".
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

| Command | Does |
|---|---|
| `node cli.ts create-admin <username>` | creates an account that becomes admin of every gate without an admin |
| `node cli.ts reset-password <username>` | sets a temporary password for someone who forgot theirs (they choose a new one at sign-in); ends their sessions |
| `node cli.ts test-email <address>` | sends a test email with the `email` settings |
| `node cli.ts emails` | the last 20 emails: to, subject, sent / queued / failed, the error |
| `node cli.ts grant <username> <gate phone> <admin\|readonly>` | gives an account access to a gate, or changes its role (keeps at least one admin) |

**Moving from an install with DKS sign-in** (before 2026-11-13): on the first start, each gate someone had
connected to becomes a managed gate with that person's master code and, if they had saved a schedule, their DKS
login. Gates without one show "No DKS login saved yet" under System Settings → Gate login. Then create the first
account (step 2): it becomes admin of those gates.

## 6. Keep it running

Scheduled transfers and automatic camera snapshots run only while the server runs. Sign-in sessions are kept in
memory, so a restart signs everyone out.

**Windows (Task Scheduler)**
1. Open **Task Scheduler** → **Create Task**.
2. General: a name such as *DoorKing Gate Manager*; **Run whether user is logged on or not**.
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
minutes) to finish, so it isn't cut off halfway; requests meanwhile get "The server is restarting". Scheduled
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
worker only on HTTPS or `localhost`. Nothing to set up; `npm run build` makes the manifest, icons and worker.

With **Caddy** (Ubuntu: `sudo apt install caddy`), which gets and renews Let's Encrypt certificates itself:
1. Create a DNS **A record** for the name pointing to the machine's public IP. Open ports **80 and 443** to the
   internet (cloud firewall / security group). Let's Encrypt checks the name over them.
2. `/etc/caddy/Caddyfile` (replace the name; `default_bind` = the address that owns the public IP, or leave it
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
   	reverse_proxy 127.0.0.1:8080 {
   		flush_interval -1
   	}
   }

   hub.example.com {
   	import doorking_app
   }

   https:// {
   	tls {
   		on_demand
   	}
   	import doorking_app
   }
   ```
   `flush_interval -1` passes SSE event streams and live camera streams through unbuffered. `cert_issuer acme` uses Let's Encrypt only
   (Ubuntu's Caddy 2.6 can't register with its ZeroSSL fallback). The `on_demand_tls` + `https://` block lets Caddy provision and renew Let's Encrypt certificates automatically with zero restarts for any verified per-gate custom domain (`community.example.org`), gated by the internal `GET /internal/caddy/ask` endpoint (which only answers `200` for hostnames in `PUBLIC_HOST`, `EXTRA_PUBLIC_HOSTS`, or verified `gate_domains`, and is never publicly routed). If you also run `doorking-mcp`, route `/mcp*`, `/.well-known/oauth-*`, `/authorize`, `/token`, `/register`, `/revoke`, and `/oauth/*` to `127.0.0.1:8081` inside `(doorking_app)` (`doorking-mcp` polls `GET /internal/allowed-hosts` and serves dynamic per-origin OAuth 2.1 metadata for every verified custom domain).
3. `sudo systemctl reload caddy`, then set `"publicHost": "hub.example.com"` in `config.json`'s `server` section
   (plus optional `customDomains.cnameTarget` / `customDomains.aTargets`) and restart the server. When migrating between two hub domains with zero downtime (for example `old.example.com` and `hub.example.com`), list both in your Caddy site block (`hub.example.com, old.example.com`) and set `"extraPublicHosts": ["old.example.com"]` (or `EXTRA_PUBLIC_HOSTS=old.example.com`): both hostnames will serve `/.well-known/assetlinks.json`, accept WebAuthn passkeys registered on their respective RP ID, and complete OIDC callbacks on the hostname where the user started sign-in (register both callback URLs in your OIDC provider).
4. Open `https://hub.example.com`. Until DNS points to the machine, Caddy logs "could not get certificate" and
   retries by itself (`journalctl -u caddy`); HTTP already redirects to HTTPS. To bind a dedicated custom domain (such as `community.example.org`) to a specific gate, open **System Settings → Custom Domain** on that gate, create the displayed `CNAME` (or `A`/`AAAA`) and `_doorking-verify` `TXT` records at your DNS provider, and click **Verify DNS**: once verified, visiting `https://community.example.org` automatically acquires its TLS certificate and scopes sign-in branding, SSO, and emails to that gate.

Sessions survive a server restart in PostgreSQL.

## 6b. Single sign-on (Entra ID, Google Workspace, other OpenID Connect providers)

Optional: staff and admins of a gate can sign in with their work account ("Sign in with Microsoft", "Sign in with Google Workspace", Okta, or any OpenID Connect provider). The app still decides what each
account may do (`admin`, `editor`, or `readonly` per gate); the provider only proves who someone is. It needs the public HTTPS name
(section 6a): the provider sends the browser back to `https://<host>/api/sso/g-<8-hex>/callback`.

Configure providers per gate in the web UI, Android app, or Windows app under **System Settings → Single sign-on (SSO)** (stored in the `gate_sso_providers` table with AES-256-GCM encrypted `client_secret`; legacy global `sso` in `config.json` is retired and ignored):
- **Provider name & preset**: display label on the sign-in button (`name`), with one-click presets for Google Workspace, Microsoft Entra ID, Okta, or Custom OIDC.
- **Issuer URL (`issuer`)**: the provider's `https://` issuer, exactly as its discovery document gives it (`<issuer>/.well-known/openid-configuration`). Click **Test Discovery** (`POST /api/gates/:phone/sso/:id/test`) to verify the issuer and JWKS signing keys through the SSRF-hardened DNS-pinned fetcher.
- **Redirect URIs (`redirectUris`)**: the SSO dialog lists the callback URLs to register in your identity provider—covering your primary `PUBLIC_HOST` (`https://hub.example.com/api/sso/g-<8-hex>/callback`), any `EXTRA_PUBLIC_HOSTS`, and the gate's verified custom domain (`https://community.example.org/api/sso/g-<8-hex>/callback`) with one-tap copy buttons.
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

1. `git pull` (or replace the program files, keeping `config.json`, `doorking.key`, `logs/` and `media/`).
2. `npm install` and `npm run build`.
3. Restart the server (a rebuild of the page alone doesn't need a restart; open pages show "A new version of
   this page is available" with **Reload** within a minute).

The database updates its own tables on start (see [DB.md](DB.md)); there is no separate migration step.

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

| Symptom | Cause and fix |
|---|---|
| `node` prints a syntax error for `.ts` files | Node is older than 24. Install Node 24 or later. |
| "Configuration error: …" on start | `config.json` has a mistake: the message names the setting. "can be read by other users": run `chmod 600` on the file it names. |
| "Database not available: …" on start | PostgreSQL isn't running, `config.json`'s `database` settings are missing or wrong, or the login is refused. Check with `psql -h 127.0.0.1 -U doorking doorking`. |
| The page says "The web page is not built yet" | Run `npm install` and `npm run build`, then reload. |
| `EADDRINUSE` on start | Port 8080 is in use (often a server already running). Stop the other one, or start with `--port 8081`. |
| `Forbidden host` | Open the page as `http://localhost:<port>` or `http://127.0.0.1:<port>`, or by the `server.publicHost` name through the proxy, not by machine name or IP. |
| `Forbidden origin` on sign-in through the public name | `server.publicHost` isn't set to that name, or the page was opened over `http://` instead of `https://`. |
| Sign-in says "Login refused" | DKS Cloud rejected the user or password. |
| Sign-in says "Too many failed sign-ins" | 5 failed tries for that user from this address (or many from this address) within 15 minutes. Wait 15 minutes. |
| A pull fails with "… Mismatch" | Gate configuration doesn't match the gate (System Settings). Fix the named value. |
| Pulls fail with a network error | The machine can't reach `dksdb.dksoftware.com` on port 443 (firewall or proxy). |
| Cameras: "Could not reach the recorder after 3 tries" | Check the recorder serial, user and password, and that it is online in DMSS/SmartPSS. |
| Something else | Repeat the action, then read the server log: `journalctl -u doorking` or `logs/server.jsonl`. |
