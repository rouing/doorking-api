# Install and Set Up

Installation and deployment documentation lives on [Docs7](https://doorking-api.docs7.io) and in modular source pages under [`../docs7/install/`](../docs7/install/):

- Quick Start — [Docs7](https://doorking-api.docs7.io/quickstart) | [Source](../docs7/quickstart.mdx): first-time setup and adding your first gate
- Requirements — [Docs7](https://doorking-api.docs7.io/install/requirements) | [Source](../docs7/install/requirements.mdx): Node.js 26, PostgreSQL, OS, `ffmpeg`, and GitHub Packages access
- Database Setup — [Docs7](https://doorking-api.docs7.io/install/database-setup) | [Source](../docs7/install/database-setup.mdx): `config.json`, `cli.ts db-setup`, manual SQL, and `~/.pgpass`
- Bare-Metal & Service Setup — [Docs7](https://doorking-api.docs7.io/install/bare-metal) | [Source](../docs7/install/bare-metal.mdx): settings table, overrides, static `web-ui` build, systemd, and Windows Task Scheduler
- HTTPS & Reverse Proxy — [Docs7](https://doorking-api.docs7.io/install/https-and-proxy) | [Source](../docs7/install/https-and-proxy.mdx): Caddy On-Demand TLS, NGINX, MCP OAuth routing, Web Serial headers, and Kubernetes rules
- Single Sign-On (OIDC) — [Docs7](https://doorking-api.docs7.io/install/sso-oidc) | [Source](../docs7/install/sso-oidc.mdx): Microsoft Entra ID, Google Workspace, Okta, Auth0, Keycloak, and Authentik
- Operations, Backups & Updates — [Docs7](https://doorking-api.docs7.io/install/operations) | [Source](../docs7/install/operations.mdx): backups, upgrades, CLI account commands, tests, and troubleshooting

For Docker Compose deployment with prebuilt GHCR images, see [`rouing/doorking-docker`](https://github.com/rouing/doorking-docker) ([guide](https://doorking-docs.docs7.io/deploy/docker-compose-and-caddy)).
For using the app once running, see [`MANUAL.md`](MANUAL.md).
