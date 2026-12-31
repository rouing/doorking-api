<div align="center">
  <img src="docs/icon.png" alt="DoorKing Gate Manager" width="96" />
  <h1>DoorKing Gate Manager — API</h1>
  <p><em>Headless Fastify REST API, DKS Cloud sync engine, and PostgreSQL 18 backend for DoorKing telephone-entry gates.</em></p>
  <p>
    <a href="https://github.com/rouing/doorking-api/actions/workflows/docker.yml"><img src="https://img.shields.io/github/actions/workflow/status/rouing/doorking-api/docker.yml?branch=main&amp;style=flat-square&amp;logo=githubactions&amp;logoColor=white&amp;label=CI" alt="CI status" /></a>
    <a href="https://github.com/rouing/doorking-api/tags"><img src="https://img.shields.io/github/v/tag/rouing/doorking-api?style=flat-square&amp;label=version&amp;color=0078D4" alt="Version" /></a>
    <img src="https://img.shields.io/badge/TypeScript-7.0-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white" alt="TypeScript 7" />
    <a href="https://doorking-api.docs7.io"><img src="https://img.shields.io/badge/docs-Docs7-00639b?style=flat-square" alt="Documentation" /></a>
    <img src="https://img.shields.io/github/last-commit/rouing/doorking-api?style=flat-square&amp;color=2EA44F" alt="Last commit" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" /></a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D26-339933?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js >= 26" />
    <img src="https://img.shields.io/badge/Fastify-5-000000?style=flat-square&amp;logo=fastify&amp;logoColor=white" alt="Fastify 5" />
    <img src="https://img.shields.io/badge/PostgreSQL-18-4169E1?style=flat-square&amp;logo=postgresql&amp;logoColor=white" alt="PostgreSQL 18" />
    <img src="https://img.shields.io/badge/OpenAPI-3.1-6BA539?style=flat-square&amp;logo=openapiinitiative&amp;logoColor=white" alt="OpenAPI 3.1" />
  </p>
</div>

---

## Overview

`doorking-api` is the headless backend for **DoorKing Gate Manager**, a self-hosted replacement for the discontinued DoorKing32 desktop software. It runs TypeScript directly on Node.js 26 with Fastify 5 and PostgreSQL 18, speaking binary protocols to **Series 30**, **Series 4E**, and **DoorKing 1812** telephone-entry controllers over DKS Cloud SOAP, direct TCP, RS-232 serial, or the ESP32-P4 Serial Bridge.

Web, Android, Wear OS, Windows, MCP, and Alexa clients all consume the same REST API and server-published `GateCapabilities` profiles.

> **Safety warning:** Only three actions modify a physical gate controller immediately: **Send to gate**, live relay controls, and resident self-service opens (or auto-synced actions). Every other edit stays staged in PostgreSQL until an authorized operator sends it.

## Documentation

Full guides, deployment recipes, database schema notes, and the interactive OpenAPI 3.1 reference live on Docs7:

- **Hosted docs:** [doorking-api.docs7.io](https://doorking-api.docs7.io) ([AI index: `llms.txt`](https://doorking-api.docs7.io/llms.txt))
- **Ecosystem portal:** [doorking-docs.docs7.io](https://doorking-docs.docs7.io)
- **API Reference:** [OpenAPI 3.1](https://doorking-api.docs7.io/api-reference/introduction) (`docs7/openapi.json`)
- **In-repo operator & legal docs:** [`docs/MANUAL.md`](docs/MANUAL.md) (served at `GET /help`), [`docs/PRIVACY.md`](docs/PRIVACY.md) (served at `GET /privacy`), [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md), [`docs/BITMAP.md`](docs/BITMAP.md), and [`docs/BITMAP-1812.md`](docs/BITMAP-1812.md)
- **Moved index stubs:** [`docs/INSTALL.md`](docs/INSTALL.md), [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/DB.md`](docs/DB.md)

## Features

- **Board profiles:** Server-side `GateFamilyAdapter` and `GateCapabilities` for Series 30, Series 4E, and DoorKing 1812.
- **Working copy & conflicts:** Edits stage in PostgreSQL; **Send to gate** uploads changed blocks and re-pulls to verify.
- **Transports:** DKS Cloud SOAP, direct TCP, RS-232, Web Serial (`local_serial`), and ESP32-P4 WSS bridges (`serverHost`).
- **History & insights:** Persistent transactions with resident matching, filtering, dormant checks, and CSV export.
- **Auth & OAuth 2.1:** Passwords, WebAuthn passkeys, OIDC SSO, API keys (`dkg_...`), and MCP OAuth 2.1.
- **Multi-tenancy:** Per-gate domains, branding, scoped SMTP/SSO, and a deny-by-default resident portal.
- **Encrypted secrets:** AES-256-GCM `gate_working_secrets.ciphertext` and advisory-locked `schema_migrations`.
- **Relays & cameras:** Live relay controls, scheduled transfers, email alerts, and optional `ffmpeg` snapshots.

## Requirements

- **Node.js:** `>= 26` (native TypeScript type stripping)
- **PostgreSQL:** `18`
- **GitHub Packages token:** PAT with `read:packages` scope to install `@rouing/doorking-protocol`
- **Optional:** `ffmpeg` for camera snapshot capture

## Quick Start

Configure GitHub Packages in `~/.npmrc`:

```ini
@rouing:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=<GITHUB_TOKEN_WITH_READ_PACKAGES>
```

Clone, configure, initialize PostgreSQL, and start the server:

```sh
git clone https://github.com/rouing/doorking-api.git
cd doorking-api
cp config.example.json config.json   # set database.password to a strong secret
chmod 600 config.json
npm install
node cli.ts db-setup                 # creates role, database, and schema
npm start                            # listens on http://127.0.0.1:8080
```

On first boot with no users, the server prints a one-time setup code (or run `node cli.ts create-admin`). Run `node cli.ts --help` for account, grant, SMTP, and OIDC diagnostic commands.

For container deployments with Caddy On-Demand TLS and prebuilt multi-arch GHCR images, use [`rouing/doorking-docker`](https://github.com/rouing/doorking-docker).

## Development & Tests

```sh
node cli.ts db-setup --test-db   # create the doorking_test database once
npm run format:check             # Prettier check (npm run format to write)
npm run lint                     # eslint . --max-warnings=0
npm run typecheck                # tsc -p tsconfig.json && tsc -p tsconfig.test.json
npm test                         # node --test against doorking_test
```

Docs and static rule checks:

```sh
node scripts/validate-docs7.mjs
npx --yes @quobix/vacuum@0.43.0 lint -r .vacuum-ruleset.yaml --fail-severity error -d docs7/openapi.json
npx --yes --package=@ast-grep/cli@0.51.3 -- ast-grep scan
```

## Contributing

Open a pull request with tests covering your change. Keep formatting, lint, typecheck, and `npm test` green, update `docs7/openapi.json` and matching `docs7/` pages for any `/api/*` change, and never commit secrets or real site details (use `example.com`, `555` phone numbers, and RFC 5737 IPs).

## Related Repositories

| Repository                                                                      | Docs                                                                   | Description                                          |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------- |
| **[`rouing/doorking-api`](https://github.com/rouing/doorking-api)**             | [Docs](https://doorking-api.docs7.io)                                  | Fastify REST API, PostgreSQL 18, codecs, OpenAPI 3.1 |
| [`rouing/doorking-webui`](https://github.com/rouing/doorking-webui)             | [Docs](https://doorking-docs.docs7.io/web-ui/overview)                 | React 19 + Material 3 PWA with Web Serial            |
| [`rouing/doorking-mcp`](https://github.com/rouing/doorking-mcp)                 | [Docs](https://doorking-mcp.docs7.io)                                  | MCP server (stdio & Streamable HTTP, OAuth 2.1)      |
| [`rouing/doorking-protocol`](https://github.com/rouing/doorking-protocol)       | [Docs](https://doorking-protocol.docs7.io)                             | Browser-safe Series 30/4E & 1812 streams & types     |
| [`rouing/doorking-android`](https://github.com/rouing/doorking-android)         | [Docs](https://doorking-docs.docs7.io/android/overview)                | Kotlin + Compose app (Android, Wear OS, Auto)        |
| [`rouing/doorking-win`](https://github.com/rouing/doorking-win)                 | [Docs](https://doorking-docs.docs7.io/windows/overview)                | Windows 11 WinUI 3 + .NET 10 client                  |
| [`rouing/doorking-lora-bridge`](https://github.com/rouing/doorking-lora-bridge) | [Docs](https://doorking-docs.docs7.io/bridge/overview-and-variants)    | ESP32-P4 RS-232/LoRa USB-to-WSS firmware             |
| [`rouing/doorking-docker`](https://github.com/rouing/doorking-docker)           | [Docs](https://doorking-docs.docs7.io/deploy/docker-compose-and-caddy) | Docker Compose + Caddy GHCR deployment               |
| [`rouing/doorking-alexa`](https://github.com/rouing/doorking-alexa)             | [Docs](https://doorking-docs.docs7.io/alexa/overview)                  | AWS Lambda Alexa Smart Home v3 adapter               |
| [`rouing/doorking-docs`](https://github.com/rouing/doorking-docs)               | [Docs](https://doorking-docs.docs7.io)                                 | Unified Docs7 documentation portal                   |

## Disclaimer

This is an independent open-source project and is not affiliated with, endorsed by, or sponsored by DoorKing, Inc. (DKS).

## License

Licensed under the [MIT License](LICENSE).

_Last reviewed: 2026-12-31_
