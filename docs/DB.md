# Database

The app keeps everything that is not on the gate in a **PostgreSQL** database, through the `pg` driver. The code is in
`src/db.ts` (connection, encryption, query helpers), the schema in **`sql/schema.sql`**, and the module named for each table below. (Until
2026-11-12 it was a SQLite file, `DB/data.db`; its data was copied over and checked row by row, then the SQLite
code and file were removed.)

## Files

| File                | Contents                                                                                                                                      | Back up                    | Share     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | --------- |
| `config.json`       | the server's settings; `database` holds the login (host, port, name, user, password, or a full `url`). `DATABASE_URL` overrides it. Mode 0600 | yes                        | **never** |
| `doorking.key`      | the encryption key (`paths.keyFile`, by default next to `config.json`): 32 random bytes as 64 hex digits, created on first start, mode 0600   | yes, **with** the database | **never** |
| `~/.pgpass`         | the same login for `psql`, `pg_dump`, `pg_restore` (not used by the app)                                                                      | no                         | **never** |
| `media/<phone>/`    | not the database: camera pictures and videos (`snapshots/`)                                                                                   | yes                        | no        |
| `logs/server.jsonl` | not the database: the server log (JSON Lines)                                                                                                 | no                         | no        |

- The server creates the key and the tables on first start. It doesn't start (exit 1) when `config.json` is wrong
  ("Configuration error"), when it or the key can be read by other users, or when the database can't be reached
  ("Database not available"). Settings are read by `loadConfig` in `src/config.ts` (see INSTALL.md §4).
- **Keep the database and the key together.** Without the key the encrypted values (master codes, passwords, gate
  files) can't be read; with both, anyone can read them. `config.json` and `doorking.key` are in `.gitignore`.
- Until 2026-11-13 the login and key were in a `DB/` folder (`DB/postgres.url`, `DB/pgpass`, `DB/key`); the key was
  moved to `doorking.key` unchanged and the login into `config.json`.
- Backups: `pg_dump` of the database plus a copy of the key (not set up yet).

### The PostgreSQL server (set up 2026-11-12)

The machine's own PostgreSQL 18 cluster (`/var/lib/postgresql/18/main`, listening on `127.0.0.1`/`::1` port 5432
only, SCRAM passwords) has:

- role **`doorking`** (login; not superuser, can't create databases or roles) owning database **`doorking`** (the
  app's) and **`doorking_test`** (for `npm test`). `PUBLIC` has no access to either database or its `public` schema.
- To open a shell: `psql -h 127.0.0.1 -U doorking doorking` (password from `~/.pgpass`). Administration:
  `sudo -u postgres psql`.
- A new install creates the role and database the same way (see [INSTALL.md](INSTALL.md)).

The Docker container `local-build-postgres-1` on the same machine belongs to another project and is unrelated.

### Tests

`npm test` uses `TEST_DATABASE_URL`, else `config.json`'s login with database `database.testName`
(`doorking_test`). Each test creates its own schema (`t_<random>`) and drops it afterwards, so tests never touch the
app's data and can run while the server runs.

## Encryption

Master codes, gates' DKS passwords, camera recorder passwords, per-gate OIDC SSO `client_secret` values (`gate_sso_providers.client_secret`), per-gate BYO SMTP passwords (`gate_email_settings.smtp_password`), outbound webhook secrets, queued email bodies (`emails.body` and `emails.body_html`), pending Series-1812 working-copy secrets (`gate_working_secrets.ciphertext`), Alexa Event Gateway LWA tokens (`alexa_event_grants.lwa_access_token_enc` and `alexa_event_grants.lwa_refresh_token_enc`), and the gate files are encrypted with **AES-256-GCM** using the key.
An encrypted value is stored as text: `v1:<iv>:<tag>:<ciphertext>` (base64 parts, a new random 12-byte IV each
time). Everything else in the database is plain text.

## Tables

Phone numbers are stored as digits only. Usernames and emails are stored lower case (they compare
case-insensitively). Times are `TIMESTAMPTZ`; the app reads and writes them as ISO 8601 text (UTC). JSON columns are
`JSONB` and hold the object described. The user column is called `username` (`user` is reserved in PostgreSQL).

### `meta`: server-wide values

| Column  | Type              | Meaning |
| ------- | ----------------- | ------- |
| `key`   | TEXT, primary key | name    |
| `value` | TEXT              | value   |

Stores active server-wide application metadata: `vapidPublicKey` (base64url P-256 public key) and `vapidPrivateKey` (`doorking.key`-encrypted P-256 private key) for the auto-generated Web Push VAPID key pair (`ensureVapidKeys` in `src/push.ts`, used when `push.vapidPublicKey` / `push.vapidPrivateKey` are not set in `config.json`).

### `users`: local accounts (`src/users.ts`)

| Column                           | Type                      | Meaning                                                                                                                                                                                                                                                      |
| -------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `username`                       | TEXT, primary key         | 3-32 letters, digits, `.`, `_`, `-`; lower case                                                                                                                                                                                                              |
| `password_hash`                  | TEXT                      | `scrypt$N$r$p$<salt>$<hash>` (base64); never the password                                                                                                                                                                                                    |
| `email`                          | TEXT, unique, null        | lower case; optional; case-insensitive unique index on `LOWER(email)` (`WHERE email IS NOT NULL`)                                                                                                                                                            |
| `dark`                           | BOOLEAN                   | dark mode                                                                                                                                                                                                                                                    |
| `must_change`                    | BOOLEAN                   | the password was set by someone else (a gate admin or the CLI): the user must choose their own                                                                                                                                                               |
| `created_at`, `created_by`       | TIMESTAMPTZ, TEXT         | when and by whom (`setup`, `cli`, a username, or `sso:<provider id>` for an account single sign-on created)                                                                                                                                                  |
| `last_sign_in`, `sign_ins`       | TIMESTAMPTZ null, INTEGER | last sign-in (password, passkey or single sign-on) and the count                                                                                                                                                                                             |
| `webauthn_id`                    | TEXT, unique, null        | random WebAuthn user handle (base64url) given to passkeys, so they don't hold the username (`WHERE webauthn_id IS NOT NULL`)                                                                                                                                 |
| `phone`                          | TEXT, null                | the user's phone number in E.164 (`+12145550100`); optional, not unique, not verified; shown to admins of their gates                                                                                                                                        |
| `pending_email`                  | TEXT, null                | an address waiting for its confirmation link (not unique; `email` holds only confirmed addresses since 2026-11-13)                                                                                                                                           |
| `notify_access`, `notify_alerts` | BOOLEAN                   | the user's email notifications: gate access changes; gate alerts as an admin                                                                                                                                                                                 |
| `alert_prefs`                    | JSONB, null               | per-category `{ email, push }` toggles for `gateFailures`, `suspiciousReports`, `residentRequests`, `residentChanges`, `repeatedDenied`, and `adminAudit` (`adminAudit` defaults to `{ email: false, push: false }`; the other 5 default to `notify_alerts`) |
| `reset_at`                       | TIMESTAMPTZ               | the last password reset by email link (a sign-in after it may change passkeys for `security.stepUpMinutes`)                                                                                                                                                  |
| `hidden_relays`                  | JSONB                     | per-gate array of relay numbers (`0`–`18`) the user has hidden from their Resident Portal / Buzz Me In buttons (`{ "<phone>": [1, 2] }`, default `{}`)                                                                                                       |
| `is_server_admin`                | BOOLEAN, default `false`  | grants server-wide administrator privileges (`GET /api/admin/login-audit`, global bridge OTA uploads/deletes, and `create-admin --server-admin` / `set-server-admin`)                                                                                        |

`password_hash` is `!` for an invited account that hasn't accepted its invitation, and `!sso` for an account created or
accepted through single sign-on that has no password (it can set one with a reset link, if allowed). Nothing matches
either.

### `user_identities`: single sign-on accounts linked to users (`src/sso.ts`, `src/gate-sso.ts`)

| Column                      | Type               | Meaning                                                                                 |
| --------------------------- | ------------------ | --------------------------------------------------------------------------------------- |
| `provider`                  | TEXT               | the per-gate provider's `id` (`gate_sso_providers.id`, `g-<8-hex>`)                     |
| `subject`                   | TEXT               | the provider's permanent ID for the person (the ID token's `sub`)                       |
| `username`                  | TEXT               | the account (deleted with it)                                                           |
| `email`                     | TEXT               | the address the provider gave at the last sign-in (for display; matching uses the link) |
| `linked_at`, `last_used_at` | TIMESTAMPTZ (null) | when it was linked and last signed in                                                   |
| `last_claims`               | JSONB, null        | claims from the last ID token (for `roleMap` evaluation)                                |

Primary key (`provider`, `subject`): an identity belongs to one account; an account may have several.

### `user_social_identities` (`social_identities`): consumer social login accounts linked to resident users (`src/social.ts`)

| Column                      | Type               | Meaning                                                                                                                                  |
| --------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`                  | TEXT               | the configured social provider's `id` (`config.socialLogin.providers[].id`, e.g. `google`, `microsoft`, `apple`, `facebook`, `linkedin`) |
| `subject`                   | TEXT               | the provider's permanent subject identifier (`sub` or Graph user `id`)                                                                   |
| `username`                  | TEXT               | references `users(username)` (`ON DELETE CASCADE`); indexed by `user_social_identities_username_idx`                                     |
| `email`                     | TEXT, default `''` | the email address asserted by the provider at link or last sign-in (for display; authentication matches on `(provider, subject)`)        |
| `linked_at`, `last_used_at` | TIMESTAMPTZ (null) | when the social identity was linked and last used to sign in                                                                             |

Primary key (`provider`, `subject`). Every sign-in through `user_social_identities` creates a session with `sessions.auth_class = 'social_resident'` (`strong_at = NULL`).

### `gate_sso_providers`: per-gate OAuth / OIDC SSO providers for staff & admins (`src/gate-sso.ts`)

| Column                     | Type                          | Meaning                                                                                                                                                                                                                                                                                         |
| -------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                       | TEXT, primary key             | opaque provider ID (`g-<8-hex>`, e.g. `g-a1b2c3d4`) used in `/api/sso/<id>/callback`                                                                                                                                                                                                            |
| `phone`                    | TEXT                          | references `managed_gates(phone)` (`ON DELETE CASCADE`); indexed by `gate_sso_providers_phone_idx`                                                                                                                                                                                              |
| `name`                     | TEXT                          | display label shown on the sign-in button                                                                                                                                                                                                                                                       |
| `issuer`                   | TEXT                          | `https://` OIDC issuer URL (validated via `validateOidcIssuerUrl`; tenantless Entra `/common`, `/organizations`, and `/consumers` are rejected)                                                                                                                                                 |
| `client_id`                | TEXT                          | OIDC relying-party `client_id`                                                                                                                                                                                                                                                                  |
| `client_secret`            | TEXT                          | OIDC `client_secret`, **encrypted** with `doorking.key` (never returned in API responses)                                                                                                                                                                                                       |
| `allowed_domains`          | JSONB                         | array of lower-case email domains (`["example.com"]`, default `[]`)                                                                                                                                                                                                                             |
| `auto_create`              | BOOLEAN, default `false`      | auto-provision a staff account on this gate when a user from `allowed_domains` signs in                                                                                                                                                                                                         |
| `role_map`                 | JSONB, default `{}`           | `{ claim?: string, map: { "<group>": "admin"\|"editor"\|"readonly" } }` scoped strictly to `phone` (wildcard `"*"` forbidden)                                                                                                                                                                   |
| `strong_acrs`              | JSONB, default `[]`           | ID token `acr` values treated as strong MFA for `sessions.strong_at` step-up                                                                                                                                                                                                                    |
| `max_age_hours`            | DOUBLE PRECISION, default `0` | maximum authentication age in hours (`0` = no limit)                                                                                                                                                                                                                                            |
| `passwords`                | BOOLEAN, default `true`       | `false` disables local password sign-in for staff linked to this provider on this gate                                                                                                                                                                                                          |
| `default_for_new`          | BOOLEAN, default `false`      | when `true`, new staff accounts created on `phone` automatically receive `sso_mode = 'optional'` with this provider (at most one per gate)                                                                                                                                                      |
| `show_on_login`            | BOOLEAN, default `false`      | `true` shows the provider button immediately on this gate's branded `?gate=<slug>` URL (`false` keeps it hidden until email-first lookup). Bare hub sign-in is always email-first (never exposes gate SSO before lookup); verified custom domains always show this gate's enabled SSO providers |
| `native_google`            | BOOLEAN, default `false`      | whether native Android Google Credential Manager ID-token sign-in is enabled for this provider                                                                                                                                                                                                  |
| `enabled`                  | BOOLEAN, default `true`       | whether the provider is active in the runtime SSO registry                                                                                                                                                                                                                                      |
| `tested_at`                | TIMESTAMPTZ, null             | when `POST /api/gates/:phone/sso/:id/test` last verified OIDC discovery and JWKS keys; cleared if `issuer` or `client_id` changes                                                                                                                                                               |
| `created_at`, `updated_at` | TIMESTAMPTZ                   | creation and last-update timestamps                                                                                                                                                                                                                                                             |

### `gate_logos`: per-gate custom branding & logos (`src/branding.ts`)

| Column              | Type                        | Meaning                                                                                                                                                         |
| ------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phone`             | TEXT, primary key           | references `managed_gates(phone)` (`ON DELETE CASCADE`)                                                                                                         |
| `token`             | TEXT, unique, null          | opaque 32-hex cache-busting token for the light-mode **Icon** slot (`icon`, rotated on upload; served at `GET /api/branding/:token`)                            |
| `slug`              | TEXT, unique, null          | optional public branding URL slug (`[a-z0-9][a-z0-9-]{0,63}`, partial index `gate_logos_slug_idx` `WHERE slug IS NOT NULL`) for `?gate=<slug>` sign-in branding |
| `mime`              | TEXT, null                  | validated light-mode **Icon** MIME type (`image/png`, `image/jpeg`, or `image/webp`; SVG rejected; normalized to `<= 256x256` PNG via `ffmpeg` when available)  |
| `bytes`             | BYTEA, null                 | validated light-mode **Icon** binary (`<= 512 KB` input cap, `<= 256x256` normalized output)                                                                    |
| `dark_token`        | TEXT, unique, null          | opaque 32-hex cache-busting token for the optional dark-mode **Icon** slot (`icon_dark`)                                                                        |
| `dark_mime`         | TEXT, null                  | validated dark-mode **Icon** MIME type (`<= 256x256` normalized PNG output)                                                                                     |
| `dark_bytes`        | BYTEA, null                 | validated dark-mode **Icon** binary (`<= 512 KB` input cap, `<= 256x256` normalized output)                                                                     |
| `banner_token`      | TEXT, unique, null          | opaque 32-hex cache-busting token for the light-mode **Banner** slot (`banner`)                                                                                 |
| `banner_mime`       | TEXT, null                  | validated light-mode **Banner** MIME type (`<= 1024x256` normalized PNG output)                                                                                 |
| `banner_bytes`      | BYTEA, null                 | validated light-mode **Banner** binary (`<= 1 MB` input cap, `<= 1024x256` normalized output)                                                                   |
| `banner_dark_token` | TEXT, unique, null          | opaque 32-hex cache-busting token for the optional dark-mode **Banner** slot (`banner_dark`)                                                                    |
| `banner_dark_mime`  | TEXT, null                  | validated dark-mode **Banner** MIME type (`<= 1024x256` normalized PNG output)                                                                                  |
| `banner_dark_bytes` | BYTEA, null                 | validated dark-mode **Banner** binary (`<= 1 MB` input cap, `<= 1024x256` normalized output)                                                                    |
| `logo_mode`         | TEXT, default `'with_name'` | `'with_name'` (logo beside `siteName`) or `'replace_name'` (logo replaces header text); `CHECK (logo_mode IN ('with_name', 'replace_name'))`                    |
| `updated_at`        | TIMESTAMPTZ                 | when any branding slot or setting was last updated                                                                                                              |

`GET /api/gates` and `GET /api/gates/:phone` join `gate_logos`, `gate_domains` (`status = 'verified'`), and `prefs.gateConfig.siteName` to return `{ phoneNumber, siteName, addedAt, role, logoUrl, logoDarkUrl, bannerUrl, bannerDarkUrl, logoMode, logoSlug, customDomain, connType, capabilities, systemFamily, boardInfo }` (`systemFamily` and `boardInfo` come from `managed_gates.system_family` / `board_info`; `capabilities` is derived from the family, `conn_type`, and the server's `dks.enable1812Writes`, never stored; each image URL is `/api/branding/<token>` or `null`). Outgoing gate-scoped HTML emails embed the gate's light-mode banner (`banner_bytes`) or icon (`bytes`) inline (`cid:gate-logo`).

### `gate_domains`: per-gate custom domain bindings (`src/domains.ts`)

| Column                     | Type                      | Meaning                                                                                                                                                                                                                                                                     |
| -------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phone`                    | TEXT, primary key         | references `managed_gates(phone)` (`ON DELETE CASCADE`)                                                                                                                                                                                                                     |
| `domain`                   | TEXT                      | normalized lower-case ASCII FQDN (e.g. `community.example.org`); partial unique index `gate_domains_verified_domain_uniq` on `LOWER(domain)` `WHERE status = 'verified'` ensures at most one gate holds a verified domain while allowing pending claims before verification |
| `verify_token`             | TEXT                      | random 32-hex token used for `_doorking-verify.<domain>` DNS TXT ownership verification (`doorking-verify=<verify_token>`)                                                                                                                                                  |
| `record_type`              | TEXT, null                | `'cname'` or `'a'` once verified (`NULL` while `pending`)                                                                                                                                                                                                                   |
| `status`                   | TEXT, default `'pending'` | `'pending'` or `'verified'`                                                                                                                                                                                                                                                 |
| `verified_at`              | TIMESTAMPTZ, null         | when DNS routing and TXT ownership checks succeeded and promoted the domain to `verified`                                                                                                                                                                                   |
| `last_checked_at`          | TIMESTAMPTZ, null         | when `POST /api/gates/:phone/domain/verify` last checked DNS                                                                                                                                                                                                                |
| `last_error`               | TEXT, null                | latest DNS verification failure message (`NULL` when verified)                                                                                                                                                                                                              |
| `created_at`, `updated_at` | TIMESTAMPTZ               | when the domain claim was created and last updated (`sweepExpiredPendingDomains` prunes `pending` claims older than 7 days)                                                                                                                                                 |

### `gate_email_settings`: per-gate outbound email settings (`src/gate-email.ts`)

| Column          | Type                         | Meaning                                                                                                                                                                                                                                                 |
| --------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phone`         | TEXT, primary key            | references `managed_gates(phone)` (`ON DELETE CASCADE`)                                                                                                                                                                                                 |
| `mode`          | TEXT, default `'default'`    | `'default'` (uses the server's platform mailer from `config.json` with optional per-gate `from_name` and `reply_to`) or `'smtp'` (uses this gate's own BYO SMTP server); `CHECK (mode IN ('default', 'smtp'))`                                          |
| `from_name`     | TEXT, default `''`           | optional sender display name (up to 100 characters; falls back to the gate's `siteName` when blank)                                                                                                                                                     |
| `reply_to`      | TEXT, default `''`           | optional `Reply-To` email address included on outgoing gate-scoped emails                                                                                                                                                                               |
| `smtp_host`     | TEXT, default `''`           | validated FQDN or public unicast IP for `mode = 'smtp'` (validated and DNS-resolved with IPv4-preferred IP pinning via `resolveSafeSmtpHost` to block SSRF, single-label internal hosts, and DNS rebinding)                                             |
| `smtp_port`     | INTEGER, default `587`       | allowed outbound SMTP port (`25`, `465`, `587`, or `2525`)                                                                                                                                                                                              |
| `smtp_security` | TEXT, default `'starttls'`   | `'smtps'` (implicit TLS, port 465), `'starttls'` (require STARTTLS, port 587/2525), or `'auto'` (opportunistic TLS); `CHECK (smtp_security IN ('smtps', 'starttls', 'auto'))`                                                                           |
| `smtp_user`     | TEXT, default `''`           | optional SMTP authentication username (up to 254 characters)                                                                                                                                                                                            |
| `smtp_password` | TEXT, default `''`           | SMTP authentication password, **encrypted** with `doorking.key` (AES-256-GCM; never returned in API responses, only `hasPassword: boolean`; preserved on update only when `smtp_host`, `smtp_port`, `smtp_security`, and `smtp_user` are all unchanged) |
| `from_address`  | TEXT, default `''`           | bare sender email address required when `mode = 'smtp'`                                                                                                                                                                                                 |
| `tested_at`     | TIMESTAMPTZ, null            | when `POST /api/gates/:phone/email/test` last delivered a test email; cleared if any SMTP transport or `from_address` setting changes                                                                                                                   |
| `updated_by`    | TEXT, default `''`           | username of the gate admin who last saved the settings                                                                                                                                                                                                  |
| `updated_at`    | TIMESTAMPTZ, default `now()` | when the row was last updated                                                                                                                                                                                                                           |

Outgoing gate-scoped emails (`emails.gate_phone = phone`: invitations, post-signup welcome emails, gate access notifications, admin-initiated password resets, resident portal notifications, and gate alerts) use the gate's `gate_email_settings` row when present—allowing a gate with `mode = 'smtp'` to send email even when platform email in `config.json` is disabled. Account-wide platform emails (`gate_phone IS NULL`: self-service password reset, email address verification, and account security alerts) always use the server's platform mailer in `config.json`.

### `sessions`: sign-in sessions (`src/users.ts`)

| Column                    | Type                   | Meaning                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token_hash`              | TEXT, primary key      | SHA-256 of the `sid` cookie or `dks_<hex>` bearer value (the raw value is not stored)                                                                                                                                                                                                                                                                                   |
| `username`                | TEXT                   | references `users` (`ON DELETE CASCADE`); indexed                                                                                                                                                                                                                                                                                                                       |
| `created_at`, `last_seen` | TIMESTAMPTZ            | `last_seen` is written at most once a minute; idle sessions are deleted                                                                                                                                                                                                                                                                                                 |
| `gate`                    | TEXT, null             | the gate the page has open; references `managed_gates(phone)` (`ON DELETE SET NULL`), partial index on `gate` (`WHERE gate IS NOT NULL`)                                                                                                                                                                                                                                |
| `strong_at`               | TIMESTAMPTZ, null      | the last passkey, hardware biometric, or MFA SSO confirmation (sign-in or step-up); the sensitive actions need one within `security.stepUpMinutes`                                                                                                                                                                                                                      |
| `password_step_up_until`  | TIMESTAMPTZ, null      | expiry of a password-only step-up confirmation when the account has no passkeys (added in migration `0004_step_up_and_console_auth`)                                                                                                                                                                                                                                    |
| `client`                  | TEXT                   | `'web'` (default, uses `security.sessionIdleMinutes` / `sessionMaxHours`), `'native'` (for `X-Client-Auth: bearer` and delegated MCP sessions, uses `security.nativeSessionIdleDays` / `nativeSessionMaxDays`), or `'wear'` (device-scoped Wear OS session minted by `POST /api/session/watch-token`, sharing the native lifetime policy)                               |
| `mcp_grant`               | JSONB, null            | legacy column retained for schema compatibility; non-OAuth rows were purged by migration `0010_purge_legacy_mcp_sessions`. Active delegated MCP grants live in `oauth_grants.grant_data` (linked via `oauth_grant_id`)                                                                                                                                                  |
| `auth_class`              | TEXT, default `'full'` | `'full'` (password, passkey, or staff OIDC SSO session) or `'social_resident'` (consumer social sign-in session restricted to Resident Portal routes on gates where the user has role `'resident'` and `residentPortal.allowSocialLogin !== false`, with `strong_at = NULL` and account security mutations locked); `CHECK (auth_class IN ('full', 'social_resident'))` |
| `signed_in_at`            | TIMESTAMPTZ, null      | original sign-in timestamp (backfilled from `created_at` in migration `0009_audit_hardening_foundational`)                                                                                                                                                                                                                                                              |
| `oauth_grant_id`          | TEXT, null             | references `oauth_grants(id)` (`ON DELETE CASCADE`); partial index on `oauth_grant_id` (`WHERE oauth_grant_id IS NOT NULL`) for delegated Alexa and MCP OAuth access-token sessions (`client_type IN ('alexa', 'mcp')`)                                                                                                                                                 |
| `expires_at`              | TIMESTAMPTZ, null      | absolute expiry timestamp for short-lived delegated sessions such as Alexa OAuth access tokens (`null` for regular web/native/wear sessions)                                                                                                                                                                                                                            |

### `email_tokens`: one-use links in emails (`src/email.ts`)

| Column                     | Type              | Meaning                                                                          |
| -------------------------- | ----------------- | -------------------------------------------------------------------------------- |
| `token_hash`               | TEXT, primary key | SHA-256 of the token in the link (the token itself is not stored)                |
| `kind`                     | TEXT              | `verify` (24 h), `reset` (1 h) or `invite` (72 h)                                |
| `username`                 | TEXT              | references `users` (deleted with it)                                             |
| `data`                     | TEXT              | for `verify`/`invite`: the address being confirmed                               |
| `created_at`, `expires_at` | TIMESTAMPTZ       | a new token of the same kind replaces the user's older one; using one deletes it |

### `emails`: the outbox (`src/email.ts`)

| Column                          | Type                       | Meaning                                                                                                                                                                              |
| ------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                            | BIGINT, identity           |                                                                                                                                                                                      |
| `to_addr`, `subject`, `kind`    | TEXT                       | `kind`: `security`, `access`, `alert`, `invite`, `welcome`, `verify`, `reset`, or `share_invite` (`emails_kind_check`)                                                               |
| `gate_phone`                    | TEXT, null                 | references `managed_gates(phone)` (`ON DELETE SET NULL`); partial index `emails_gate_phone_id_idx` on `(gate_phone, id DESC)` (`WHERE gate_phone IS NOT NULL`)                       |
| `category`                      | TEXT, null                 | alert category when `kind = 'alert'` (`gateFailures`, `suspiciousReports`, `residentRequests`, `residentChanges`, `repeatedDenied`, or `adminAudit`)                                 |
| `body`                          | TEXT, null                 | the plain-text body, **encrypted**; set to null once sent or given up                                                                                                                |
| `body_html`                     | TEXT, null                 | the HTML body, **encrypted** and stored separately from `body` (split from legacy `{__dk_mime:1}` envelopes by migration `0002_emails_body_html`); set to null once sent or given up |
| `status`                        | TEXT                       | `queued`, `sent` or `failed` (after 6 tries: waits of 1, 5, 15, 60 and 240 minutes)                                                                                                  |
| `attempts`, `next_try`, `error` | INTEGER, TIMESTAMPTZ, TEXT | delivery tries, when the next one is due, the last SMTP error                                                                                                                        |
| `locked_until`, `locked_by`     | TIMESTAMPTZ, TEXT (null)   | PostgreSQL worker lease and fencing owner (`emails_queued_lease_idx`)                                                                                                                |
| `created_at`, `sent_at`         | TIMESTAMPTZ                |                                                                                                                                                                                      |

### `passkeys`: passkeys (WebAuthn) for signing in (`src/passkeys.ts`)

| Column                       | Type              | Meaning                                                                            |
| ---------------------------- | ----------------- | ---------------------------------------------------------------------------------- |
| `id`                         | TEXT, primary key | credential id (base64url)                                                          |
| `username`                   | TEXT              | references `users` (deleted with it)                                               |
| `rp_id`                      | TEXT              | the site name it works on (the public name, or `localhost`)                        |
| `public_key`                 | BYTEA             | COSE public key (not secret)                                                       |
| `counter`                    | BIGINT            | signature counter; a sign-in must raise it (0 for authenticators that don't count) |
| `transports`                 | JSONB             | how the browser reaches it (`internal`, `usb`, `hybrid`, …)                        |
| `name`                       | TEXT              | the user's label                                                                   |
| `device_type`, `backed_up`   | TEXT, BOOLEAN     | `singleDevice`/`multiDevice`, and whether a provider syncs it                      |
| `created_at`, `last_used_at` | TIMESTAMPTZ       | added, last sign-in                                                                |

### `biometric_keys`: hardware-backed biometric public keys (`src/biometric-keys.ts`)

| Column                       | Type               | Meaning                                                                                                                                     |
| ---------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                         | TEXT, primary key  | client-supplied or UUID key identifier                                                                                                      |
| `username`                   | TEXT               | references `users` (`ON DELETE CASCADE`)                                                                                                    |
| `public_key_spki`            | TEXT, unique       | base64-encoded SPKI DER ECDSA P-256 (`prime256v1`) public key generated inside Android Keystore / StrongBox                                 |
| `label`                      | TEXT               | device label (default `'Android'`)                                                                                                          |
| `created_at`, `last_used_at` | TIMESTAMPTZ (null) | when registered and last used to sign a step-up or push passkey approval challenge                                                          |
| `session_hash`               | TEXT, null         | references `sessions(token_hash)` (`ON DELETE CASCADE`); partial index `biometric_keys_session_hash_idx` (`WHERE session_hash IS NOT NULL`) |

### `bridge_devices`: registered ESP32-P4 Serial Bridge hardware devices (`src/bridge-devices.ts`, `DB-1`–`DB-4`, `DB-10`)

Declared in `sql/schema.sql` after `users` and before `managed_gates` because `managed_gates.bridge_device` references `bridge_devices(id)`:

| Column                           | Type                     | Meaning                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                             | TEXT, primary key        | 16-character lowercase hex device ID (`CHECK (id ~ '^[0-9a-f]{16}$')`), derived from the first 8 bytes of `SHA-256` over the device's 91-byte P-256 SPKI DER public key (`DC-3`)                                                                                                                                                                                                                 |
| `public_key_spki`                | TEXT, NOT NULL           | base64-encoded canonical 91-byte SPKI DER ECDSA P-256 public key presented during `auth` (`DC-5`; not marked `UNIQUE` because `id` is deterministically derived from this key)                                                                                                                                                                                                                   |
| `name`                           | TEXT, NOT NULL           | human-readable bridge label chosen at registration (`POST /api/gates/{phone}/bridges` or `POST /api/gates` with `bridgeName`) or updated via `PUT /api/gates/{phone}/bridges/{id}` (`AC-4`)                                                                                                                                                                                                      |
| `owner`                          | TEXT, null               | references `users(username)` (`ON DELETE SET NULL`), partial index `bridge_devices_owner_idx` (`WHERE owner IS NOT NULL`); records the staff user who registered the bridge                                                                                                                                                                                                                      |
| `gate_phone`                     | TEXT, NOT NULL           | references `managed_gates(phone)` (`ON DELETE CASCADE ON UPDATE CASCADE`), index `bridge_devices_gate_phone_idx` on `(gate_phone)`. Bridges are owned by a gate (managed by any admin of that gate) and stay attached to that gate even when switching the gate's active `conn_type` away from `serial_bridge`                                                                                   |
| `registered_by`, `registered_at` | TEXT, TIMESTAMPTZ        | the staff username that claimed the bridge and when it was registered                                                                                                                                                                                                                                                                                                                            |
| `revoked_at`, `revoked_by`       | TIMESTAMPTZ, TEXT (null) | set when a gate admin revokes the device (`POST /api/gates/{phone}/bridges/{id}/revoke`, `AC-10`)                                                                                                                                                                                                                                                                                                |
| `firmware`                       | TEXT, null               | latest firmware version string (`<= 64` printable ASCII characters) reported in `hello.firmware` (`DC-6`)                                                                                                                                                                                                                                                                                        |
| `last_seen_at`                   | TIMESTAMPTZ, null        | when the device was last seen online (`touchBridgeSeen`, written at most once per minute, `DB-3`)                                                                                                                                                                                                                                                                                                |
| `board_variant`                  | TEXT, null               | ESP32-P4 hardware variant (`CHECK (board_variant IN ('p4-eth', 'p4-wifi6'))`, `DB-10`, `DC-27`): `'p4-eth'` (`ESP32-P4-POE-ETH` wired-only) or `'p4-wifi6'` (`ESP32-P4-NANO-WIFI6-DB` with onboard `ESP32-C5-MINI-1U` Wi-Fi 6 + BLE 5). Populated on registration and synced on `hello` when `NULL`; a later mismatch against a non-null stored variant is logged and blocked from OTA (`SB-34`) |
| `key_source`                     | TEXT, null               | device P-256 identity key storage (`CHECK (key_source IN ('ecdsa_efuse', 'nvs_sw'))`, `DB-10`, `DC-27`): `'ecdsa_efuse'` (hardware-sealed ECDSA peripheral eFuse key in `BLOCK_KEY5` on locked production units) or `'nvs_sw'` (software PSA Crypto key in NVS on unlocked bench units)                                                                                                          |
| `radio_settings`                 | JSONB, null              | last known LoRa stick parameters (`{ sf?, bw?, cr?, pwr?, netId?, txCh?, rxCh?, addr?, lbt?, key? }`, numeric fields only, never raw AT replies; `DB-4`), cleared to `NULL` whenever the radio state becomes `'unknown'` or after a stick firmware update                                                                                                                                        |
| `radio_settings_at`              | TIMESTAMPTZ, null        | when `radio_settings` was last recorded (`DB-4`)                                                                                                                                                                                                                                                                                                                                                 |
| `radio_settings_source`          | TEXT, null               | `'read'` (from an explicit radio query) or `'set'` (from a confirmed radio configuration write); `CHECK (radio_settings_source IN ('read', 'set'))` (`DB-4`)                                                                                                                                                                                                                                     |

**Derived state (`DB-3`) & privacy invariants:**

- `revoked` when `revoked_at IS NOT NULL` (takes precedence); `assigned` when `gate_phone IS NOT NULL` and `revoked_at IS NULL`; `unassigned` otherwise (`active` on `BridgeDeviceInfo` is `true` when `managed_gates.bridge_device = id`).
- Unknown/unclaimed bridges that connect to `/api/bridge/v1` are held in memory only for up to 10 minutes (`AD-7`); nothing is written to `bridge_devices` until a gate admin completes claim-code registration (`POST /api/gates/{phone}/bridges` or `POST /api/gates`, `AC-3`, `SB-33`).
- `claimCode` and `claimCodeHash` (`DC-15`, `DC-27`) are **never** stored in PostgreSQL or written to logs.
- A row with `gate_phone IS NULL` and `revoked_at IS NULL` can be registered again (`AC-3`); a revoked row or an inactive bridge owned by a gate can be forgotten by any admin of that gate (`DELETE /api/gates/{phone}/bridges/{id}`, `AC-5`). Each deployment has its own database.

### `bridge_console_auth`: USB-C console sign-in challenges (`src/bridge-console-auth.ts`)

| Column                     | Type                      | Meaning                                                                                                      |
| -------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `code`                     | TEXT, primary key         | 8-character Crockford Base32 challenge code (`XXXX-XXXX`)                                                    |
| `device_id`                | TEXT, NOT NULL            | bridge device ID requesting console sign-in                                                                  |
| `status`                   | TEXT, default `'pending'` | `'pending'`, `'approved'`, `'denied'`, or `'expired'`                                                        |
| `approved_by`              | TEXT, null                | staff username who approved or denied the challenge                                                          |
| `request_id`               | INTEGER, null             | numeric request ID correlated with the bridge challenge (added in migration `0004_step_up_and_console_auth`) |
| `created_at`, `expires_at` | TIMESTAMPTZ               | challenge creation and expiration timestamps                                                                 |

Indexes: `bridge_console_auth_device_status_idx` on `(device_id, status)`, and partial unique index `bridge_console_auth_pending_device_uniq` on `(device_id) WHERE status = 'pending'` (at most one active pending challenge per device).

### `schema_migrations`: applied schema migrations (`src/migrations.ts`)

| Column       | Type                         | Meaning                                                                                            |
| ------------ | ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `version`    | INTEGER, primary key         | monotonically increasing migration number                                                          |
| `name`       | TEXT, NOT NULL               | migration identifier (`0001_backfill_pull_archive_files` through `0010_purge_legacy_mcp_sessions`) |
| `applied_at` | TIMESTAMPTZ, default `now()` | when the migration was applied                                                                     |

### `fcm_tokens` and `push_subscriptions`: push notification registrations (`src/push.ts`, `src/fcm.ts`)

| Table                | Columns                                                                                                                                                                                                                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `push_subscriptions` | `id` (primary key), `username` (references `users` `ON DELETE CASCADE`), `endpoint` (unique), `p256dh`, `auth`, `label`, `created_at`, `last_used_at`                                                                                                                                                                                          |
| `fcm_tokens`         | `id` (primary key), `username` (references `users` `ON DELETE CASCADE`), `token` (unique Firebase Cloud Messaging registration token), `label`, `created_at`, `last_used_at`, `session_hash` (nullable `TEXT REFERENCES sessions(token_hash) ON DELETE CASCADE`, partial index `fcm_tokens_session_hash_idx` `WHERE session_hash IS NOT NULL`) |

**Automatic native uninstall and expiry cleanup:**

- Linking `fcm_tokens.session_hash` and `biometric_keys.session_hash` to `sessions(token_hash) ON DELETE CASCADE` ties each Android device's push registration and hardware biometric key to its native session.
- When FCM delivery reports `UNREGISTERED` (app uninstalled or data cleared), `sendFcmToUsers` deletes the linked `client = 'native'` row from `sessions`, which cascades to both `fcm_tokens` and `biometric_keys`.
- Native session expiry or explicit sign-out (`DELETE FROM sessions`) likewise cascades and removes the device's `fcm_tokens` and `biometric_keys` rows.
- `sweepStaleBiometricKeys` prunes legacy unlinked keys (`session_hash IS NULL`) whose `COALESCE(last_used_at, created_at)` is older than `security.nativeSessionIdleDays`.
- `push_subscriptions` (Web Push) is intentionally **not** linked to 12-hour web session deletion so desktop and installed PWA Web Push notifications persist across web idle timeouts and are pruned when the push service returns HTTP `404` or `410`.

### `managed_gates`: the gates this server manages (`src/gate-list.ts`)

| Column                 | Type                                     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phone`                | TEXT, primary key                        | gate system phone number (or a synthetic 10-digit `900...` key allocated by `allocateSyntheticGateKey` for direct TCP / RS-232 / Local RS-232 Web Serial gates without a system phone, or for the second panel in a dual-panel installation sharing one `dks_phone` System ID)                                                                                                                                                                                                                                   |
| `master_code`          | TEXT                                     | 4-digit master code, **encrypted**                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `dks_user`             | TEXT                                     | the gate's DKS Cloud user (`''` = not set yet, or unused for `network_tcp`, `rs232`, and `local_serial` connections)                                                                                                                                                                                                                                                                                                                                                                                             |
| `dks_password`         | TEXT                                     | its password, **encrypted** (`''` = not set yet, or unused for `network_tcp`, `rs232`, and `local_serial` connections)                                                                                                                                                                                                                                                                                                                                                                                           |
| `added_by`, `added_at` | TEXT, TIMESTAMPTZ                        | who added it, when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `verified`             | BOOLEAN, default `true`                  | `false` while an initial `POST /api/gates` pull is staged; flipped to `true` (with `admin` `gate_access` granted) once the pull succeeds                                                                                                                                                                                                                                                                                                                                                                         |
| `conn_type`            | TEXT, NOT NULL, default `'dks_cellular'` | connection type (`CONSTRAINT managed_gates_conn_type_check CHECK (conn_type IN (...))`): DKS Cloud SOAP (`'dks_cellular'`, `'dks_data_ip'`, `'dks_voip'`, `'im_server_modem'`), server-initiated direct stream (`'network_tcp'`, `'rs232'`, `'serial_bridge'`), or client-bridged browser Web Serial (`'local_serial'`), reusing `serial_baud` for both `rs232` and `local_serial`                                                                                                                               |
| `system_family`        | TEXT, NOT NULL                           | DoorKing hardware family, no default (`CHECK (system_family IN ('series30', 'series4e', 'series1812'))`): `'series30'` (1833/1834/1835/1837/1838), `'series4e'` (1803PC/1815/1817/1818) or `'series1812'` (1812 Access Plus)                                                                                                                                                                                                                                                                                     |
| `board_model`          | TEXT, null                               | optional board model (`1833`/`1834`/`1835`/`1837`/`1838` on `series30`; `1803PC`/`1815`/`1817`/`1818` on `series4e`; `NULL` = Not set)                                                                                                                                                                                                                                                                                                                                                                           |
| `board_revision`       | TEXT, null                               | optional board revision letter (`NULL` = Unknown)                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `mem_plus`             | TEXT, null                               | optional Series 4E MemPLUS flag (`'Y'`, `'N'`, or `NULL` = Not set)                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `board_info`           | JSONB, null                              | hardware metadata reported by the board during handshake (e.g. `{ boardId: 1971, fwRev, compatSuffix }`, where `boardId` is the system ID reported in the handshake)                                                                                                                                                                                                                                                                                                                                             |
| `dks_phone`            | TEXT, null                               | optional 10-digit System Phone sent to DKS Cloud when two panels share one System ID (`phone` holds the gate's synthetic `900...` key; admin-only in `GET /api/gates/:phone/login`)                                                                                                                                                                                                                                                                                                                              |
| `net_host`             | TEXT, null                               | direct TCP gate host or IP literal when `conn_type = 'network_tcp'` (admin-only in `GET /api/gates/:phone/login`)                                                                                                                                                                                                                                                                                                                                                                                                |
| `net_port`             | INTEGER, null                            | direct TCP port when `conn_type = 'network_tcp'` (default `1040` for `series30`, `1500` for `series1812`; admin-only in `GET /api/gates/:phone/login`)                                                                                                                                                                                                                                                                                                                                                           |
| `serial_device`        | TEXT, null                               | server-attached serial port path (`/dev/ttyUSB0`, `/dev/ttyACM0`, `/dev/ttyS0`, or `COM3`) when `conn_type = 'rs232'` (admin-only in `GET /api/gates/:phone/login`)                                                                                                                                                                                                                                                                                                                                              |
| `serial_baud`          | INTEGER, null                            | serial baud rate (`9600` or `19200`, default `19200`) reused by both server-attached `conn_type = 'rs232'` and browser-bridged `conn_type = 'local_serial'` (admin-only in `GET /api/gates/:phone/login`)                                                                                                                                                                                                                                                                                                        |
| `bridge_device`        | TEXT, null                               | active Serial Bridge device ID (`DB-2`: `CONSTRAINT managed_gates_bridge_device_fkey REFERENCES bridge_devices(id) ON DELETE SET NULL`, with partial unique index `managed_gates_bridge_device_uniq` on `(bridge_device) WHERE bridge_device IS NOT NULL`). Points to the gate's currently active bridge when `conn_type = 'serial_bridge'`; bridges owned by the gate (`bridge_devices.gate_phone = managed_gates.phone`) stay attached to the gate even when switching `conn_type` away from `'serial_bridge'` |

`POST /api/gates` stages the row with `verified = false` before starting the initial residents pull so gate-scoped foreign keys are satisfied during the pull. When the pull succeeds, the server flips `verified = true` and grants `admin` `gate_access` to the adding user; if the pull fails or is interrupted (including across server restarts, cleaned up on startup by `cleanupPendingGates` in `src/gate-list.ts`), the staged row is deleted and `ON DELETE CASCADE` removes any partial gate rows. (`POST /api/gates/local-serial` performs the same staging, round-trip check, working-copy decode, and confirmation synchronously in a single request using the `131,072`-byte `FULLHTTP.BIN` already pulled over Web Serial by the browser.)

### `gate_access`: who may use each gate (`src/gate-list.ts`, `src/gate-sso.ts`)

| Column                     | Type                  | Meaning                                                                                                                              |
| -------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `phone`                    | TEXT                  | references `managed_gates(phone)` (`ON DELETE CASCADE`)                                                                              |
| `username`                 | TEXT                  | references `users` (`ON DELETE CASCADE`)                                                                                             |
| `role`                     | TEXT                  | `admin`, `editor`, `readonly`, or `resident` (`CHECK (role IN ('admin', 'editor', 'readonly', 'resident'))`)                         |
| `granted_by`, `granted_at` | TEXT, TIMESTAMPTZ     | who gave access, when                                                                                                                |
| `sso_provider_id`          | TEXT, null            | references `gate_sso_providers(id)` (`ON DELETE SET NULL`); assigned per-gate OIDC provider for this staff user                      |
| `sso_mode`                 | TEXT, default `'off'` | `'off'`, `'optional'`, or `'required'` (`CONSTRAINT gate_access_sso_mode_check CHECK (sso_mode IN ('off', 'optional', 'required'))`) |

Primary key (`phone`, `username`); index on `username`. Enforces `CONSTRAINT gate_access_staff_sso_check CHECK ((sso_mode = 'off' AND sso_provider_id IS NULL) OR role <> 'resident')` so Resident Portal accounts can never be assigned SSO at the database layer. Changes that would leave a gate without an admin are
refused (the gate's row is locked while admins are counted).

### `api_keys`: API keys, one gate each (`src/api-keys.ts`)

| Column                     | Type              | Meaning                                                                        |
| -------------------------- | ----------------- | ------------------------------------------------------------------------------ |
| `id`                       | TEXT, primary key | 12 hex digits, also part of the key (`dkg_<id>_<secret>`)                      |
| `phone`                    | TEXT              | references `managed_gates(phone)` (`ON DELETE CASCADE`)                        |
| `name`                     | TEXT              | label, e.g. "Home Assistant"                                                   |
| `role`                     | TEXT              | `admin`, `editor`, or `readonly`                                               |
| `secret_hash`              | TEXT, unique      | SHA-256 of the whole key (hex); the key itself is never stored                 |
| `created_by`, `created_at` | TEXT, TIMESTAMPTZ | the admin who created it (recorded only; the key doesn't depend on them), when |
| `expires_at`               | TIMESTAMPTZ, null | null = never                                                                   |
| `last_used_at`             | TIMESTAMPTZ, null | written at most once a minute                                                  |
| `scopes`                   | JSONB, null       | optional array of fine-grained permission scopes restricting the key           |

Revoking deletes the row.

### `prefs`: per-gate preferences (`src/prefs.ts`)

| Column  | Type              | Meaning                                                                                                                  |
| ------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `phone` | TEXT, primary key | references `managed_gates(phone)` (`ON DELETE CASCADE`)                                                                  |
| `data`  | JSONB             | `{ gateConfig?, relayLabels?, deviceAssociation?, features?, tracker?, alerts? }` (see `PUT /prefs` in [API.md](API.md)) |

### `history`: what happened on each gate (`src/audit.ts`)

| Column  | Type                          | Meaning                                                 |
| ------- | ----------------------------- | ------------------------------------------------------- |
| `seq`   | BIGINT, primary key, identity | order                                                   |
| `id`    | TEXT, unique                  | random 16-hex-digit id                                  |
| `phone` | TEXT                          | references `managed_gates(phone)` (`ON DELETE CASCADE`) |
| `data`  | JSONB                         | the event (below)                                       |

Index `history_phone_idx` on (`phone`, `seq`). Rows are only added, never changed or deleted.
The event JSON: `{ id, time, user, action, summary, result?, error?, what?, scheduled?, details?, values?, files?, prefs?,
revertOf? }`.

- `action`: `change`, `revert`, `note`, `pull`, `send`, `relay`, `camera`, `access` (gate users), `login` (gate login),
  `apikey` (API key created or revoked), `webhook`, `logo.upload`, `logo.settings`, `logo.delete`, `domain.set`,
  `domain.verify`, `domain.delete`, `sso.create`, `sso.update`, `sso.delete`, `sso.test`, `sso.apply_all`,
  `email.update`, `email.delete`, or `bridge`.
- `user`: the local username, or `api:<key name>` for API key requests (DKS user names on events before 2026-11-13).
- `details`: `[{ key, label, change: added|removed|changed|sent, fields: [{ field, from, to }] }]` for the History page.
- `values`: the working-copy change that Revert undoes, as values (`diffStates` in `src/gate-state.ts`): `{ residents?:
{ <directory code>: [before, after] }, cards?: { <slot>: [before, after] }, settings?: { <key>: [before, after] },
layout?: { dirDigits | areaCodeMode | areaCodes | middlePointer: [before, after] } }`; null = absent (added or
  removed). Only what changed is listed. Revert refuses when a listed value no longer holds its "after" value.
- `files` (events before 2026-11-12): per working-copy file, a byte patch: `{ runs: [[offset, beforeHex, afterHex], …] }`,
  or `{ whole: true, before, after }` (both whole files, raw-deflated and base64) when the file size changed. These
  can still be reverted.
- `prefs`: `{ before, after }`, the preference keys the change touched.
- `revertOf`: the id of the event a revert undid.

### `schedules`: scheduled transfers (`src/schedules.ts`)

| Column        | Type              | Meaning                                                                                                         |
| ------------- | ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `id`          | TEXT, primary key | random 16-hex-digit id                                                                                          |
| `phone`       | TEXT              | references `managed_gates(phone)` (`ON DELETE CASCADE`); indexed by `schedules_phone_idx`                       |
| `username`    | TEXT              | who last saved it ("Saved by"); entries run with the gate's DKS login                                           |
| `data`        | JSONB             | `{ days: [0-6, Sun = 0], time: "HH:MM", actions: ["send"\|"residents"\|"transactions"\|"snapshots"], enabled }` |
| `created_at`  | TIMESTAMPTZ       | when it was created                                                                                             |
| `last_due`    | TIMESTAMPTZ, null | the last scheduled time it was queued for (also set on save, so a new entry waits for its next time)            |
| `last_run`    | TIMESTAMPTZ, null | when it last finished                                                                                           |
| `last_result` | TEXT, null        | `done` or `failed`                                                                                              |
| `last_error`  | TEXT, null        | errors and notes of the last run, `; `-separated                                                                |

### `cameras`: camera recorder settings per gate (`src/camera-settings.ts`)

| Column     | Type              | Meaning                                                                                                                                                                                                                                                                                                       |
| ---------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phone`    | TEXT, primary key | references `managed_gates(phone)` (`ON DELETE CASCADE`)                                                                                                                                                                                                                                                       |
| `data`     | JSONB             | `{ enabled, serial, username, channels: [{ channel, name, relays? }], clockOffset, mode, frames, framesAfter, clipTries, events, backfillHours, keepDays }` (`keepDays`: 15, 30, 60, 90; 0 or missing = forever; `relays`: optional array of gate relay numbers `0`–`18` associated with that camera channel) |
| `password` | TEXT              | recorder password, **encrypted**                                                                                                                                                                                                                                                                              |
| `saved_by` | TEXT              | user who saved them                                                                                                                                                                                                                                                                                           |
| `saved_at` | TIMESTAMPTZ       | when                                                                                                                                                                                                                                                                                                          |

### `snapshots`: camera picture log per transaction minute (`src/camera-log.ts`)

| Column           | Type               | Meaning                                                                                                                                       |
| ---------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `phone`          | TEXT               | references `managed_gates(phone)` (`ON DELETE CASCADE`)                                                                                       |
| `minute`         | TEXT               | transaction minute, `YYYYMMDD-HHMM` (local time; the folder name under `snapshots/`)                                                          |
| `status`         | TEXT               | `done`, `partial`, `failed`, or `removed` (files deleted by `tidySnapshots`: older than `keepDays`, or no longer on disk; `error` says which) |
| `files`          | JSONB              | saved file names, e.g. `["ch1-00.jpg", "ch1-20.jpg"]` or `["ch1.mp4"]`                                                                        |
| `error`          | TEXT, null         | errors of the last try, `; `-separated                                                                                                        |
| `attempts`       | INTEGER            | runs that tried this minute                                                                                                                   |
| `at`             | TIMESTAMPTZ        | time of the last try                                                                                                                          |
| `shifts`         | JSONB, null        | `{ file: seconds }` for pictures taken that many seconds from the planned time                                                                |
| `video_attempts` | INTEGER, default 0 | runs made in video mode                                                                                                                       |
| `short`          | JSONB, null        | `{ file: seconds }` for partial videos (kept, fetched again later)                                                                            |

Primary key (`phone`, `minute`); partial index on `phone` (`WHERE status <> 'removed'`).

### `notes`: local resident/vendor notes (`src/notes.ts`)

| Column     | Type        | Meaning                                                                           |
| ---------- | ----------- | --------------------------------------------------------------------------------- |
| `phone`    | TEXT        | references `managed_gates(phone)` (`ON DELETE CASCADE`)                           |
| `code`     | TEXT        | directory code without leading zeros (so a note survives a change of digit count) |
| `note`     | TEXT        | up to 500 characters                                                              |
| `saved_by` | TEXT        | user who saved it                                                                 |
| `saved_at` | TIMESTAMPTZ | when                                                                              |

Primary key (`phone`, `code`). Never sent to the gate. Clearing a note deletes its row.

### `tx_history`: every transaction pulled from each gate (`src/tx-history.ts`)

| Column     | Type        | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `phone`    | TEXT        | references `managed_gates(phone)` (`ON DELETE CASCADE`)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `seq`      | INTEGER     | order within the gate, oldest first                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `raw`      | TEXT        | the 10-byte (`series30`, 20 hex characters) or 13-byte (`series1812`, 26 hex characters) `rcv_out.bin` record as hex (the 10-byte layout is in [BITMAP.md](BITMAP.md); the 13-byte `series1812` layout is in [BITMAP-1812.md](BITMAP-1812.md)); on `series1812` the two padding bytes are stored as `0000` and an overlap pull is matched on the first 11 bytes, so padding noise never makes duplicate rows, and the board's `Email Sent` flag stays in the record (returned as `emailSent` by `GET /data`) |
| `year`     | INTEGER     | year worked out when the record was first saved (neither `series30` nor `series1812` stores a year on the board)                                                                                                                                                                                                                                                                                                                                                                                             |
| `added_at` | TIMESTAMPTZ | when the pull that added it ran                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Primary key (`phone`, `seq`); index `tx_history_phone_year_idx` on (`phone`, `year`, `raw text_pattern_ops`). Each transactions pull adds only the records after the part already saved, in one
transaction that holds a per-gate lock (`pg_advisory_xact_lock`), so two merges for a gate can't interleave. The
pulled `rcv_out.bin` itself isn't kept.

### `tx_pulls`: when each gate's transactions were last pulled (`src/tx-history.ts`)

| Column           | Type              | Meaning                                                                                                                                                                                                                                      |
| ---------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phone`          | TEXT, primary key | references `managed_gates(phone)` (`ON DELETE CASCADE`)                                                                                                                                                                                      |
| `pulled_at`      | TIMESTAMPTZ       | the last transactions pull, also when it added nothing (an older time never replaces a newer one); the Transactions page's "downloaded" time                                                                                                 |
| `last_tx_marker` | TEXT, null        | 12-byte `TransactionBytes` cursor (`tx_marker`, 24 hex digits: 2-byte little-endian ring index + 10-byte newest record) from the last transactions pull, sent to `ReceiveTransactionData` on `im_server_modem` incremental transaction pulls |

### `gate_files`: the gate's board files (`src/gate-cache.ts`)

| Column           | Type          | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phone`          | TEXT          | references `managed_gates(phone)` (`ON DELETE CASCADE`)                                                                                                                                                                                                                                                                                                                                                                                                       |
| `copy`           | TEXT          | `'pulled'`, `'base'`, or `'working'` (`CHECK (copy IN ('pulled', 'base', 'working'))`; `'base'` is the latest residents pull, i.e. what the gate holds)                                                                                                                                                                                                                                                                                                       |
| `name`           | TEXT          | `names.bin`, `phone.bin`, `cards.bin` (`series30` / `series4e`), or `data1812.bin` (`series1812`); `rcv_out.bin` isn't kept (see `tx_history`). Pending Series-1812 password edits moved out of `gate_files` (`secrets1812.json`) into `gate_working_secrets` in migration `0003_history_prefs_board_model_and_secrets`                                                                                                                                       |
| `data`           | BYTEA         | the file, **encrypted** (12-byte IV, 16-byte tag, ciphertext)                                                                                                                                                                                                                                                                                                                                                                                                 |
| `saved_at`       | TIMESTAMPTZ   | when it was pulled                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `area_code_mode` | INTEGER, null | `10`, `255`, or `NULL` (`CHECK (area_code_mode IS NULL OR area_code_mode IN (10, 255))`). Holds the area-code mode recorded with the stored copy; `NULL` means not recorded (read by detection), or not applicable on `series1812`. A base stored before this column existed has no recorded mode until the gate's next pull or send, which records one (using the gate's area-code setting where neither the pulled image nor the stored base states a mode) |

Primary key (`phone`, `copy`, `name`). Change maps (`.map`) are not stored: they're worked out from `base` and the
built working copy. Download stamps are not stored separately; expected stamps are read from the base `names.bin`. A DoorKing 1812 image (`data1812.bin`) contains the board's master code and passwords, so it is encrypted like every other board file. The layouts of the Series 30/4E files are in [BITMAP.md](BITMAP.md), and the `series1812` `data1812.bin` layout is in [BITMAP-1812.md](BITMAP-1812.md).

### `gate_working_secrets`: pending encrypted working-copy secrets (`src/gate-cache.ts`)

| Column       | Type                         | Meaning                                                                        |
| ------------ | ---------------------------- | ------------------------------------------------------------------------------ |
| `phone`      | TEXT                         | references `managed_gates(phone)` (`ON DELETE CASCADE`)                        |
| `key`        | TEXT                         | secret setting key (for example Series-1812 board `password` or `dslPassword`) |
| `ciphertext` | TEXT, NOT NULL               | AES-256-GCM encrypted secret value (`v1:<iv>:<tag>:<ciphertext>`)              |
| `saved_at`   | TIMESTAMPTZ, default `now()` | when the pending secret edit was saved                                         |

Primary key (`phone`, `key`). Replaces the legacy `secrets1812.json` blob in `gate_files` (migrated by `0003_history_prefs_board_model_and_secrets`). Pending edits are never written to `gate_settings`, masked in History, dropped when the working copy is reset, and cleared once a send is verified. A pull keeps still-pending secrets (unless the pull replaces the working copy as a whole) and reports one the gate changed meanwhile as not kept.

### `gate_residents`, `gate_cards`, `gate_settings`, `gate_working`: the working copy as values (`src/gate-state.ts`)

The working copy is these rows. **Reset to gate** fills them from the base; every edit replaces them. The values are
the text the app shows, so with no unsent edits they show what the gate holds. The board files to show, compare or
send are built from them (below).

**A residents pull** (`applyPull`) becomes the base at once: with no unsent changes the rows are the pull's values;
otherwise the unsent changes (old base to working copy, compared per resident by directory code, card by card number and
editable setting by key) are put back on top of the pull's values (`rebasePlan`). An item changed differently at the
gate and here is a conflict, listed in `gate_working.conflicts` (`[{ kind, key, label }]`) and kept as the working
copy has it until it's decided (`resolveConflict`: mine, or the gate's value); sends are refused meanwhile. Changes the
files can't take (for example an entry code the gate now gives to someone else) are left out, one by one, and named
in the job log. When the directory code digits or area-code mode changed on either side, or the pull fails its
round-trip check, the pull's values are taken and the unsent changes dropped.

| Table            | Columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gate_residents` | `phone` (references `managed_gates(phone)` `ON DELETE CASCADE`), `seq` (order), `directory_code`, `type` (`Resident`/`Vendor`/`Device`), `name`, `hidden`, `area_code`, `phone_number` (`555-0142`), `entry_code`, `security_level`, `floor`, `elevator_ref`, `entry_offset` / `record_offset` (where the entry is in `names.bin` / `phone.bin`), `slot_meta` (nullable `JSONB`: 1812 per-slot metadata such as `slotIndex`, `dirCodeByte`, `deviceOnly`, `devType`, `deviceNumber`, `timeZones`, `relayMode`). Primary key (`phone`, `seq`); index `gate_residents_phone_code_idx` on (`phone`, `directory_code`)                                                                                                                                                                                                                                                                              |
| `gate_cards`     | `phone` (references `managed_gates(phone)` `ON DELETE CASCADE`), `slot` (record number in `cards.bin`), `card_number` (5 digits), `directory_code` (`''` = not assigned, null = not a directory code), `raw_code` (bytes 2-3 as hex when not a directory code, e.g. a mass-enabled `AB` record). Primary key (`phone`, `slot`); index on (`phone`, `directory_code`, `slot`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `gate_settings`  | `phone` (references `managed_gates(phone)` `ON DELETE CASCADE`), `key` (as in `src/gate-settings.ts` for `series30` / `series4e` or `src/settings-1812.ts` for `series1812`), `grp` (page), `name`, `value` (e.g. `1:00`, `Off`, `0000001` = days Sun…Sat, `''` = not set). Read-only settings (dial type, multiple systems, system memory, memory chips, download stamps, and 1812 troubleshooting/configuration bytes) are stored and written back too; users can't change them. Secret fields are left out: master code (in `managed_gates`), plus 1812 `password` and `dslPassword` (pending edits stored encrypted in `gate_working_secrets`). Primary key (`phone`, `key`)                                                                                                                                                                                                                |
| `gate_working`   | `phone` (primary key, references `managed_gates(phone)` `ON DELETE CASCADE`), `dir_digits` (1-4), `area_code_mode` (`NOT NULL`; `255` or `10`: recorded mode of the working copy; writers set it and no reader derives it from the bytes; `series1812` stores `255` as an unused placeholder), `area_codes` (JSONB: the area-code table, one entry per slot, null = free), `middle_pointer` (`names.bin` `0xF8`-`0xFA` as hex), `base_ok` (the base passed the round-trip check; false locks editing), `saved_at` (last edit), `conflicts` (JSONB, the conflicts to decide, above), `extra` (JSONB: the `names.bin` bytes before the directory that nothing decodes and that aren't blank, i.e. not `FF` or, at `100`-`113`, `144`, `179`-`18C`, a space; as `{ "037": "01" }`, hex offset to hex bytes), `sizes` (JSONB: `{ names, phone, cards }` or `{ "data1812.bin": 6144 }` file lengths) |
| `gate_state`     | the checks of the latest pull: `phone` (primary key, references `managed_gates(phone)` `ON DELETE CASCADE`), `pulled_at`, `checked_at`, `round_trip_ok`, `problems` (JSONB: `[{ file, bytes, offsets, settings?, error? }]`), `rebuild_ok`, `rebuild_problems` (the rebuild check, same shape; null for pulls checked before 2026-11-13)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

**Building the files** (`buildFiles`): from the base copy, in this order: the directory code digits (if changed);
the area-code table (if the layout is unchanged); codes removed, resident values that differ written, codes added;
the area-code layout and its table (if changed); settings that differ (read-only ones from their stored values);
the `extra` bytes; the directory order (by `entry_offset`) and the middle pointer; the phone records' positions (by
`record_offset`); `cards.bin` from its slots. A code with a blank name is added as the gate's empty slot (blank name,
flag `00`, blank phone record), as deleting leaves it. The master code is written from `managed_gates` (one digit per
byte, `0` = `00`), so what is shown, compared and sent carries the gate login's saved code. The steps use the
same functions as the edit pages.

**Saving an edit** (`writeCacheFiles`): the page's edit runs on the built files as before; the result is decoded into
values, which are saved only if building from them gives the same files byte for byte. Otherwise the edit is refused
(409, nothing saved). Edits are refused while `base_ok` is false.

**Round-trip check.** The decoded values are written back, with the app's own encoders, over a copy of the pull
whose decoded bytes were overwritten first (settings, names and flag bits, phone record bytes 2-9; `cards.bin` is
built from its slots). The copy must come out byte for byte the same as the pull, which shows the files can be built
from values like these. The directory's middle-entry pointer (`0xF8`) is kept from the pull when the directory
rebuilt exactly, as edits do.

**Rebuild check** (`checkRebuild`, `buildFromValues`). The files are built with no stored file at all: blank files
of the recorded sizes (`FF`, spaces where DoorKing32 writes them, the directory code digits), then the values, every
setting, and the master code from `managed_gates`. The result must equal the pull byte
for byte, so nothing is known only from a stored file. Run on every pull with the round-trip check; a difference is
recorded (`rebuild_problems`) and logged but doesn't lock editing. What can't pass it: bytes after the directory or
in unused phone records that aren't `FF`, a directory code digit count outside 1-4, and a gate whose `names.bin`
length isn't 64000/63104 with an empty directory (the layout is told from the length then).

### `relay_timers`: timed hold-open auto-release (`src/relay-timers.ts`)

| Column                      | Type                     | Meaning                                                                             |
| --------------------------- | ------------------------ | ----------------------------------------------------------------------------------- |
| `phone`                     | TEXT                     | references `managed_gates(phone)` (`ON DELETE CASCADE`)                             |
| `relay`                     | INTEGER                  | relay number (`0`–`18`)                                                             |
| `release_at`                | TIMESTAMPTZ, null        | when the timer should release the relay; `NULL` for a hold recorded without a timer |
| `set_by`, `created_at`      | TEXT, TIMESTAMPTZ        | user who started the timer, when                                                    |
| `attempts`, `last_error`    | INTEGER, TEXT null       | release attempts and the latest error                                               |
| `locked_until`, `locked_by` | TIMESTAMPTZ, TEXT (null) | PostgreSQL worker lease and fencing owner (`relay_timers_due_lease_idx`)            |

Primary key (`phone`, `relay`); index `relay_timers_due_idx` on `release_at`. Every recorded relay hold has a row here: non-null `release_at` means a timed auto-release is scheduled, while `NULL` means the relay is recorded as held open with no timer (cleared by releasing the relay or by `DELETE /api/gates/{phone}/relays/{relay}/hold-record`).

### `gate_pull_archive` and `gate_pull_archive_files`: point-in-time pull snapshots (`src/pull-archive.ts`)

| Column                           | Type                          | Meaning                                                                                                                                                                                                                                          |
| -------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                             | BIGINT, primary key, identity | archive entry id                                                                                                                                                                                                                                 |
| `phone`                          | TEXT                          | references `managed_gates(phone)` (`ON DELETE CASCADE`); indexed by `gate_pull_archive_phone_idx` on `(phone, id DESC)`                                                                                                                          |
| `pulled_at`, `actor`, `hash`     | TIMESTAMPTZ, TEXT, TEXT       | pull timestamp, user/schedule actor, content hash                                                                                                                                                                                                |
| `residents_count`, `cards_count` | INTEGER                       | summary counts at pull time                                                                                                                                                                                                                      |
| `system_family`                  | TEXT, NOT NULL                | hardware family at pull time (`CHECK (system_family IN ('series30', 'series4e', 'series1812'))`)                                                                                                                                                 |
| `area_code_mode`                 | INTEGER, null                 | `10`, `255`, or `NULL` (`gate_pull_archive_area_code_mode_check`: `NULL` on `series1812`, `10` or `255` on `series30`/`series4e`). An archived pull is skipped only when the gate's newest row has the same `hash` and the same `area_code_mode` |

Inline binary columns (`names_bin`, `phone_bin`, `cards_bin`) were backfilled into `gate_pull_archive_files` and dropped by migration `0001_backfill_pull_archive_files`.

#### `gate_pull_archive_files`

| Column    | Type   | Meaning                                                                        |
| --------- | ------ | ------------------------------------------------------------------------------ |
| `pull_id` | BIGINT | references `gate_pull_archive(id)` (`ON DELETE CASCADE`)                       |
| `name`    | TEXT   | board filename (e.g. `names.bin`, `phone.bin`, `cards.bin`, or `data1812.bin`) |
| `data`    | BYTEA  | **encrypted** board file bytes                                                 |

Primary key (`pull_id`, `name`). Stores all archived board files exclusively for every family.

### `webhooks` and `webhook_deliveries`: outbound signed webhooks (`src/webhooks.ts`)

| Table                | Columns                                                                                                                                                                                                                                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webhooks`           | `id` (primary key), `phone` (references `managed_gates(phone)` `ON DELETE CASCADE`), `name`, `url`, `secret` (**encrypted**), `events` (JSONB), `enabled`, `created_by`, `created_at`                                                                                                                                 |
| `webhook_deliveries` | `id` (primary key, identity), `webhook_id` (references `webhooks` `ON DELETE CASCADE`), `phone`, `event`, `payload`, `status` (`queued`\|`sent`\|`failed`), `attempts`, `next_try`, `last_status`, `last_error`, `created_at`, `sent_at`. Indexes on (`status`, `next_try`), (`webhook_id`), and (`phone`, `id DESC`) |

### `resident_portal`, `resident_requests`, `portal_events`, `resident_code_rerolls`, `suspicious_reports`, `login_audit`: Resident Self-Service Portal (`src/portal.ts`)

| Table                   | Columns                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resident_portal`       | `phone` (references `managed_gates(phone)` `ON DELETE CASCADE`), `code` (directory code without leading zeros), `email`, `enabled`, `username` (references `users` `ON DELETE SET NULL`, indexed), `updated_by`, `updated_at`. Primary key (`phone`, `code`)                                                                                                               |
| `resident_requests`     | `id` (primary key), `phone` (references `managed_gates(phone)` `ON DELETE CASCADE`), `directory_code`, `username` (references `users` `ON DELETE CASCADE`), `kind`, `payload` (JSONB), `note`, `status` (`pending`\|`approved`\|`rejected`), `created_at`, `reviewed_by`, `reviewed_at`, `review_note`. Indexes on (`phone`, `status`, `created_at DESC`) and (`username`) |
| `portal_events`         | `id` (primary key), `phone` (references `managed_gates(phone)` `ON DELETE CASCADE`), `directory_code`, `username`, `relay`, `event_type`, `access`, `ts`, `result`, `error` (merged on read into transactions without modifying `tx_history`)                                                                                                                              |
| `resident_code_rerolls` | `id` (primary key), `phone` (references `managed_gates(phone)` `ON DELETE CASCADE`), `directory_code`, `username`, `old_code`, `new_code`, `synced_at`, `created_at`                                                                                                                                                                                                       |
| `suspicious_reports`    | `id` (primary key), `phone` (references `managed_gates(phone)` `ON DELETE CASCADE`), `directory_code`, `username`, `tx_source`, `tx_key`, `tx_ts`, `tx_summary`, `note`, `status`, `created_at`, `reviewed_by`, `reviewed_at`, `review_note`. Unique (`phone`, `directory_code`, `tx_source`, `tx_key`)                                                                    |
| `login_audit`           | `id` (primary key), `username`, `identifier`, `role`, `method`, `outcome` (`login_audit_outcome_check`: `'success'\|'failed'\|'rate_limited'`), `reason`, `ip`, `user_agent`, `gate_phone` (nullable FK to `managed_gates(phone)` `ON DELETE SET NULL ON UPDATE CASCADE`, `login_audit_gate_created_idx`), `created_at`                                                    |

## Deleting a gate's data

**System Settings → Delete stored gate data** (`POST /api/gates/{phone}/delete-data`) runs `deleteGateData` in
`src/gate-list.ts`: in one transaction it deletes any `user_identities` linked to the gate's `gate_sso_providers`, then deletes the gate's rows from `gate_access`, `gate_sso_providers`, `api_keys`, `prefs`, `history`,
`schedules`, `cameras`, `snapshots`, `notes`, `tx_history`, `tx_pulls`, `gate_files`, `gate_residents`, `gate_cards`,
`gate_settings`, `gate_state`, `gate_working`, `relay_timers`, `gate_pull_archive`, `webhook_deliveries`, `webhooks`,
`resident_portal`, `portal_events`, `resident_code_rerolls`, `resident_requests`, `suspicious_reports`, `gate_logos`, `gate_domains`, `gate_email_settings`, and `managed_gates`
(deleting child tables before `managed_gates` so each table reports its deleted row count), and sets `sessions.gate` to
`NULL` for any open sessions on that gate. Because 100% of gate-owned tables carry `REFERENCES managed_gates(phone) ON DELETE CASCADE`
(and `webhook_deliveries` cascades from `webhooks`, while `gate_pull_archive_files` cascades from `gate_pull_archive`), deleting the `managed_gates` row alone also cascades across every
gate-scoped table (`gate_access`, `gate_sso_providers`, `api_keys`, `prefs`, `history`, `schedules`, `cameras`, `snapshots`, `notes`, `tx_history`,
`tx_pulls`, `gate_files`, `gate_residents`, `gate_cards`, `gate_settings`, `gate_state`, `gate_working`, `relay_timers`,
`gate_pull_archive`, `gate_pull_archive_files`, `webhooks`, `webhook_deliveries`, `resident_portal`, `portal_events`, `resident_code_rerolls`,
`resident_requests`, `suspicious_reports`, `gate_logos`, `gate_domains`, and `gate_email_settings`) and clears `sessions.gate` and `emails.gate_phone` (`ON DELETE SET NULL`). The server then deletes
`media/<phone>/` (camera pictures). Accounts and `meta` are not about one gate and are kept.

## Schema changes & migrations (updated 2026-12-29)

`sql/schema.sql` is the canonical declarative schema (**60 tables**—58 application tables plus `meta` and `schema_migrations`—indexes, and **68 enforced foreign-key constraints**; no rows). `openStore` delegates to `runMigrations` in `src/migrations.ts`, which serializes execution per PostgreSQL schema under `pg_advisory_xact_lock(hashtext('doorking_migrations:' || current_schema()))`:

- **Greenfield databases** apply `sql/schema.sql` once and seed baseline versions `1`–`10` in `schema_migrations`.
- **Existing databases** run each pending numbered migration in its own advisory-locked transaction (re-checking `schema_migrations` after acquiring the lock), then apply idempotent `sql/schema.sql` DDL (`IF NOT EXISTS`):
  - `0001_backfill_pull_archive_files` (`sql/migrations/0001_backfill_pull_archive_files.sql`): backfills inline `gate_pull_archive` `names_bin`/`phone_bin`/`cards_bin` columns into `gate_pull_archive_files`, verifies row parity, and drops the inline columns.
  - `0002_emails_body_html` (`src/migrations.ts`): adds `emails.body_html` and splits queued legacy encrypted `{__dk_mime:1}` JSON envelopes into separate encrypted `body` and `body_html` columns.
  - `0003_history_prefs_board_model_and_secrets` (`src/migrations.ts`): runs legacy DDL catch-up, creates `gate_working_secrets`, backfills `history.what`, normalizes `prefs.gateConfig.antiPassBack`, backfills `managed_gates.board_model` and `gate_pull_archive.area_code_mode`, and migrates `secrets1812.json` out of `gate_files` into `gate_working_secrets`.
  - `0004_step_up_and_console_auth` (`sql/migrations/0004_step_up_and_console_auth.sql`): adds `sessions.password_step_up_until`, `bridge_console_auth.request_id`, `bridge_console_auth_device_status_idx`, expires duplicate pending console challenges per device, and creates `bridge_console_auth_pending_device_idx`.
  - `0005_backfill_history_field_keys` (`src/migrations.ts`): backfills explicit `fieldKey` and `secret` metadata onto pre-Wave-2 `history.data->'details'` rows so clients never rely on English display labels to mask PII.
  - `0006_normalize_sql_naming_and_identity` (`src/migrations.ts`): idempotently converts the 6 legacy `BIGSERIAL` PKs (`bridge_audit_log`, `portal_events`, `resident_code_rerolls`, `resident_requests`, `suspicious_reports`, `login_audit`) to `BIGINT GENERATED ALWAYS AS IDENTITY` preserving exact sequence `(last_value, is_called)` state, and normalizes all 38 legacy index names to end in `_idx` (non-unique) or `_uniq` (unique, including `bridge_console_auth_pending_device_uniq`). If an older build runs against a migrated DB, its `schema.sql` recreates the 38 old index names, and rolling forward skips `0006` unless you stop the server and run `DELETE FROM schema_migrations WHERE version = 6;` before starting the newer build again.
  - `0007_managed_gates_conn_type_check` (`src/migrations.ts`): idempotently adds `managed_gates_conn_type_check` restricting `managed_gates.conn_type` to the 8 canonical `CONN_TYPES` values (`dks_cellular`, `dks_data_ip`, `dks_voip`, `im_server_modem`, `network_tcp`, `rs232`, `serial_bridge`, `local_serial`), matching `managed_gates_system_family_check`.
  - `0008_oauth_alexa` (`src/migrations.ts`): adds the four Alexa Smart Home OAuth tables (`oauth_grants`, `oauth_consents`, `oauth_auth_codes`, `alexa_event_grants`), adds `sessions.oauth_grant_id` and `sessions.expires_at`, and creates their uniqueness and lookup indexes.
  - `0009_audit_hardening_foundational` (`src/migrations.ts`): multi-tenant isolation, PostgreSQL coordination/leases/rate-limits, Wave 3 OAuth 2.1 preparation, and closed-enum `CHECK` constraints:
    - **New tables (6):**
      - `gate_share_invites`: recipient-accepted gate-share and Resident Portal invitations (`id`, `phone`, `target_username`, `role`, `portal_code`, `invited_by_kind` `'user'\|'api_key'`, `invited_by_user`, `invited_by_api_key_id`, `invited_by_label`, `status` `'pending'\|'accepted'\|'declined'\|'revoked'\|'expired'`, `created_at`, `expires_at`, `responded_at`), with `gate_share_invites_inviter_check` and partial unique index `gate_share_invites_pending_uniq`.
      - `rate_limit_buckets`: PostgreSQL-backed rate limiter store (`key`, `points`, `expire`, partial index `rate_limit_buckets_expire_idx`).
      - `gate_jobs`: durable cross-process job lock and log table (`id`, `phone`, `lock_key`, `kind`, `state` `'running'\|'leased'\|'done'\|'failed'\|'cancelled'`, `log`, `locked_until`, `locked_by`, `created_at`, `updated_at`), with `gate_jobs_active_lock_key_uniq`.
      - `schedule_runs`: durable queued schedule execution rows (`id`, `schedule_id`, `phone`, `due_at`, `status` `'queued'\|'running'\|'done'\|'failed'`, `locked_until`, `locked_by`, `created_at`, `finished_at`, unique `(schedule_id, due_at)`).
      - `alexa_event_outbox`: durable Alexa Event Gateway delivery outbox (`id`, `grant_id`, `phone`, `relay`, `payload`, `status` `'queued'\|'sent'\|'failed'`, `attempts`, `next_try`, `locked_until`, `locked_by`, `last_error`, `created_at`, `sent_at`).
      - `oauth_clients`: dynamic OAuth 2.1 client registry provisioned for Wave 3 native MCP OAuth (`client_id`, `client_name`, `redirect_uris`, `token_endpoint_auth_method = 'none'`, `grant_types`, `response_types`, `scope`, `registered_origin`, `created_at`, `last_used_at`). No separate `mcp_oauth_*` tables exist; Wave 3 reuses `oauth_clients` and extends `oauth_grants`, `oauth_consents`, and `oauth_auth_codes` with `client_type` (`'alexa'\|'mcp'`), `resource`, `origin`, and `strong_at` (on `oauth_grants` and `oauth_auth_codes`).
    - **New columns on existing tables:** `users.is_server_admin` (fail-closed single-founder promotion when exactly one `created_by = 'setup'` user exists and no `'setup'` username exists); `sessions.signed_in_at` (backfilled from `created_at`); `bridge_ota_releases.gate_phone`, `source` (`'github'\|'custom'`), and `quarantined_at` (pre-0009 releases are quarantined once so legacy custom uploads are never silently global-trusted); `login_audit.gate_phone`; and worker lease/fencing columns (`locked_until`, `locked_by`) on `relay_timers`, `snapshots`, `emails`, and `webhook_deliveries` (as well as the new `gate_jobs`, `schedule_runs`, and `alexa_event_outbox` tables).
    - **Closed-enum `CHECK` constraints:** `bridge_console_auth_status_check`, `bridge_ota_releases_source_check`, `gate_jobs_state_check`, `schedule_runs_status_check`, `snapshots_status_check`, `oauth_clients_auth_method_check`, `oauth_grants_client_type_check`, `oauth_consents_client_type_check`, `oauth_auth_codes_client_type_check`, `alexa_event_outbox_status_check`, `gate_share_invites_*_check`, `resident_requests_status_check`, `suspicious_reports_status_check`, `login_audit_outcome_check` (migrating legacy `'ok'` rows to `'success'`), `emails_kind_check` (adding `'welcome'` and `'share_invite'`), and `gate_domains_status_check`.
    - **Encrypted secrets:** `webhooks.secret` continues to be stored AES-256-GCM encrypted with `doorking.key` (`src/webhooks.ts`).
  - `0010_purge_legacy_mcp_sessions` (`src/migrations.ts`): runs `DELETE FROM sessions WHERE mcp_grant IS NOT NULL AND oauth_grant_id IS NULL` to purge legacy non-OAuth `sessions.mcp_grant` rows minted before the native OAuth 2.1 Authorization Server replaced `POST /api/session/mint-bearer`.

All 68 foreign keys declared in `sql/schema.sql`:

- **30 gate-scoped `ON DELETE CASCADE` foreign keys** referencing `managed_gates(phone)`: `bridge_devices` (also `ON UPDATE CASCADE`), `prefs`, `history`, `schedules`,
  `cameras`, `snapshots`, `notes`, `tx_history`, `tx_pulls`, `gate_files`, `gate_residents`, `gate_cards`, `gate_settings`,
  `gate_state`, `gate_working`, `gate_working_secrets`, `gate_sso_providers`, `gate_access`, `api_keys`, `relay_timers`, `gate_pull_archive`, `webhooks`,
  `resident_portal`, `portal_events`, `resident_code_rerolls`, `resident_requests`, `suspicious_reports`, `gate_logos`, `gate_domains`, and `gate_email_settings`.
- **1 pull-archive `ON DELETE CASCADE` foreign key**: `gate_pull_archive_files(pull_id)` referencing `gate_pull_archive(id)`.
- **1 bridge-device `ON DELETE CASCADE` foreign key**: `bridge_local_users(device_id)` referencing `bridge_devices(id)`.
- **1 bridge-device `ON DELETE SET NULL` foreign key**: `managed_gates(bridge_device)` referencing `bridge_devices(id)`.
- **2 gate-scoped `ON DELETE SET NULL` foreign keys** referencing `managed_gates(phone)`: `sessions(gate)` and `emails(gate_phone)`.
- **1 gate-SSO `ON DELETE SET NULL` foreign key** referencing `gate_sso_providers(id)`: `gate_access(sso_provider_id)`.
- **1 webhook-scoped `ON DELETE CASCADE` foreign key**: `webhook_deliveries(webhook_id)` referencing `webhooks(id)`.
- **13 user-scoped `ON DELETE CASCADE` foreign keys** referencing `users(username)`: `sessions`, `gate_access`, `passkeys`,
  `user_identities`, `user_social_identities`, `push_subscriptions`, `resident_requests`, `email_tokens`, `fcm_tokens`, `biometric_keys`,
  `oauth_grants`, `oauth_consents`, and `oauth_auth_codes`.
- **2 user-scoped `ON DELETE SET NULL` foreign keys** referencing `users(username)`: `bridge_devices(owner)` and `resident_portal(username)`.
- **2 session-scoped `ON DELETE CASCADE` foreign keys** referencing `sessions(token_hash)`: `fcm_tokens(session_hash)` and
  `biometric_keys(session_hash)`.
- **2 grant-scoped `ON DELETE CASCADE` foreign keys** referencing `oauth_grants(id)`: `sessions(oauth_grant_id)` and `alexa_event_grants(grant_id)`.
- **1 grant-scoped `ON DELETE SET NULL` foreign key** referencing `oauth_grants(id)`: `oauth_auth_codes(grant_id)`.

Key uniqueness and query indexes declared in `sql/schema.sql` include `users(LOWER(email))` and `users(webauthn_id)`
(partial unique indexes where non-null), `api_keys(secret_hash)`, `biometric_keys(public_key_spki)`, `bridge_console_auth_device_status_idx` and partial unique `bridge_console_auth_pending_device_uniq` (`WHERE status = 'pending'`), `gate_logos(token, dark_token, banner_token, banner_dark_token)` and `gate_logos_slug_idx` on `gate_logos(slug)` (`WHERE slug IS NOT NULL`), `gate_domains_verified_domain_uniq` on `gate_domains(LOWER(domain))` (`WHERE status = 'verified'`), `gate_sso_providers_phone_idx` on `gate_sso_providers(phone)`, `user_social_identities_username_idx` on `user_social_identities(username)`, `sessions(gate)`, `sessions_oauth_grant_id_idx` on `sessions(oauth_grant_id)` (`WHERE oauth_grant_id IS NOT NULL`),
`oauth_grants_refresh_token_hash_uniq` on `oauth_grants(refresh_token_hash)`, `oauth_grants_username_idx` on `oauth_grants(username)`, `oauth_grants_expires_idx` on `oauth_grants(expires_at)`,
`oauth_consents_expires_idx` on `oauth_consents(expires_at)`, `oauth_consents_username_idx` on `oauth_consents(username)` (`WHERE username IS NOT NULL`),
`oauth_auth_codes_expires_idx` on `oauth_auth_codes(expires_at)`, `oauth_auth_codes_username_idx` on `oauth_auth_codes(username)`,
`emails_gate_phone_id_idx` on `emails(gate_phone, id DESC)`, `fcm_tokens_session_hash_idx` on `fcm_tokens(session_hash)`, and `biometric_keys_session_hash_idx` on `biometric_keys(session_hash)`
(partial indexes where non-null), `tx_history_phone_year_idx` on `tx_history(phone, year, raw text_pattern_ops)`, `webhook_deliveries(webhook_id)` and `(phone, id DESC)`, `resident_requests(username)`,
`snapshots(phone)` (`WHERE status <> 'removed'`), `gate_residents_phone_code_idx` on `gate_residents(phone, directory_code)`, and `gate_cards_phone_code_idx` on `gate_cards(phone, directory_code, slot)`.
A test checks that the tables and 68 foreign keys made match `sql/schema.sql`.

## Looking inside

With `psql` (safe while the server runs), from the project root:

```
psql -h 127.0.0.1 -U doorking doorking -c "SELECT phone, COUNT(*) FROM tx_history GROUP BY phone"
```

Encrypted columns can only be read with the key (`decrypt` in `src/db.ts`); don't print them.
