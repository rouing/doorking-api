# Architecture

Technical architecture documentation has moved to modular Docs7 pages under [`../docs7/architecture/`](../docs7/architecture/):

- [Architecture Overview](../docs7/architecture/overview.mdx) — system diagram, 10-repository suite, internal layering, and logging
- [Auth & Isolation](../docs7/architecture/auth-and-isolation.mdx) — sessions, passkeys, biometric keys, step-up, MCP OAuth 2.1, Alexa, and SSRF protection
- [Multi-Tenancy](../docs7/architecture/multi-tenancy.mdx) — custom domains (`gate_domains`), branding (`gate_logos`), scoped SSO/SMTP, and turnover wipes
- [Transports & Serial Bridge](../docs7/architecture/transports.mdx) — connection matrix, `DC-1`–`DC-27` bridge contract, and remote admin schemas
- [CLI & Testing](../docs7/architecture/cli-and-testing.mdx) — `cli.ts` commands, test isolation, OpenAPI linting, and Docs7 validation

Related repository documentation:

- [`MANUAL.md`](MANUAL.md) — operator guide (served live at `GET /help`)
- [`PRIVACY.md`](PRIVACY.md) — privacy policy (served live at `GET /privacy`)
- [`../docs7/openapi.json`](../docs7/openapi.json) — authoritative OpenAPI 3.1 REST specification
- [`DB.md`](DB.md) — pointer to PostgreSQL 18 schema documentation
