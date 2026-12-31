# Architecture

Technical architecture documentation lives on [Docs7](https://doorking-api.docs7.io) and in modular source pages under [`../docs7/architecture/`](../docs7/architecture/):

- Architecture Overview — [Docs7](https://doorking-api.docs7.io/architecture/overview) | [Source](../docs7/architecture/overview.mdx): system diagram, 10-repository suite, internal layering, and logging
- Auth & Isolation — [Docs7](https://doorking-api.docs7.io/architecture/auth-and-isolation) | [Source](../docs7/architecture/auth-and-isolation.mdx): sessions, passkeys, biometric keys, step-up, MCP OAuth 2.1, Alexa, and SSRF protection
- Multi-Tenancy — [Docs7](https://doorking-api.docs7.io/architecture/multi-tenancy) | [Source](../docs7/architecture/multi-tenancy.mdx): custom domains (`gate_domains`), branding (`gate_logos`), scoped SSO/SMTP, and turnover wipes
- Transports & Serial Bridge — [Docs7](https://doorking-api.docs7.io/architecture/transports) | [Source](../docs7/architecture/transports.mdx): connection matrix, `DC-1`–`DC-27` bridge contract, and remote admin schemas
- CLI & Testing — [Docs7](https://doorking-api.docs7.io/architecture/cli-and-testing) | [Source](../docs7/architecture/cli-and-testing.mdx): `cli.ts` commands, test isolation, OpenAPI linting, and Docs7 validation

Related repository documentation:

- [`MANUAL.md`](MANUAL.md) — operator guide (served live at `GET /help`)
- [`PRIVACY.md`](PRIVACY.md) — privacy policy (served live at `GET /privacy`)
- OpenAPI 3.1 REST specification — [API Reference](https://doorking-api.docs7.io/api-reference/introduction) | [`../docs7/openapi.json`](../docs7/openapi.json)
- [`DB.md`](DB.md) — pointer to PostgreSQL 18 schema documentation
