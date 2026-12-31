# Database

PostgreSQL 18 database documentation lives on [Docs7](https://doorking-api.docs7.io) and in modular source pages under [`../docs7/database/`](../docs7/database/):

- Database Overview & Encryption — [Docs7](https://doorking-api.docs7.io/database/overview-and-encryption) | [Source](../docs7/database/overview-and-encryption.mdx): storage split, `config.json` / `doorking.key`, AES-256-GCM columns, and hashed credentials
- Schema Tables — [Docs7](https://doorking-api.docs7.io/database/schema-tables) | [Source](../docs7/database/schema-tables.mdx): domain grouping of all tables declared in [`../sql/schema.sql`](../sql/schema.sql)
- Migrations & Ops — [Docs7](https://doorking-api.docs7.io/database/migrations-and-ops) | [Source](../docs7/database/migrations-and-ops.mdx): advisory-locked `schema_migrations`, numbered migration history, cascading gate deletion, and `psql` inspection

The canonical declarative DDL remains [`../sql/schema.sql`](../sql/schema.sql).
For installation and backup procedures, see [`INSTALL.md`](INSTALL.md).
