# Install and Set Up

Installation and deployment documentation has moved to modular Docs7 pages under [`../docs7/install/`](../docs7/install/):

- [Quick Start](../docs7/quickstart.mdx) — first-time setup and adding your first gate
- [Requirements](../docs7/install/requirements.mdx) — Node.js 26, PostgreSQL, OS, `ffmpeg`, and GitHub Packages access
- [Database Setup](../docs7/install/database-setup.mdx) — `config.json`, `cli.ts db-setup`, manual SQL, and `~/.pgpass`
- [Bare-Metal & Service Setup](../docs7/install/bare-metal.mdx) — settings table, overrides, static `web-ui` build, systemd, and Windows Task Scheduler
- [HTTPS & Reverse Proxy](../docs7/install/https-and-proxy.mdx) — Caddy On-Demand TLS, NGINX, MCP OAuth routing, Web Serial headers, and Kubernetes rules
- [Single Sign-On (OIDC)](../docs7/install/sso-oidc.mdx) — Microsoft Entra ID, Google Workspace, Okta, Auth0, Keycloak, and Authentik
- [Operations, Backups & Updates](../docs7/install/operations.mdx) — backups, upgrades, CLI account commands, tests, and troubleshooting

For Docker Compose deployment with prebuilt GHCR images, see [`rouing/doorking-docker`](https://github.com/rouing/doorking-docker).
For using the app once running, see [`MANUAL.md`](MANUAL.md).
