# Rewind - Generic PostgreSQL & Supabase Compatibility

## Prerequisites

The generic PostgreSQL adapter (`PostgresAdapter`) uses official PostgreSQL client utilities:
- `pg_dump`
- `pg_restore`
- `psql`

On Windows, Rewind searches `PATH` and `C:\Program Files\PostgreSQL\<version>\bin\`. If not installed, install PostgreSQL client tools from [postgresql.org/download/windows](https://www.postgresql.org/download/windows/).

## Security & Credential Management

- Connection strings are stored exclusively in **VS Code SecretStorage** (`vscode.ExtensionContext.secrets`) under an opaque `credentialRef` (`rewind.cred.<workspaceId>.<resourceId>`).
- Passwords are passed to PostgreSQL utilities via process `PGPASSWORD` environment variables (`--no-password` on CLI) and scrubbed from all error messages and logs.
- `resources.json`, checkpoint manifests, and GraftCode MCP responses never contain passwords or connection URIs.

## Capture & Isolated Restoration

- **Capture**: Runs `pg_dump --format=custom --no-owner --no-acl` using a **direct** (non-pooled) connection and stores the dump in Rewind's SHA-256 content-addressed store.
- **Restoration**: Restores **only** into an explicitly provided isolated target development database (`options.targetDatabaseUrl`) and refuses to overwrite the original source database.

## Supabase Compatibility & Limitations

Supabase PostgreSQL databases can be registered using `PostgresAdapter` (selecting `Supabase (PostgreSQL)`), subject to the following verified limitations:
- Use a **direct** database connection rather than PgBouncer/transaction poolers for `pg_dump`.
- Logical `pg_dump` does **not** back up Supabase Auth configuration, Storage buckets/objects, Edge Functions, Realtime configuration, or cluster-wide roles.
- Provider-managed schemas (`auth`, `storage`, `realtime`) may require schema-scoped selection (e.g. `public`) depending on role permissions.

## Current Verification Status

- **Implemented & Unit-Tested**: `PostgresAdapter`, `SecretStorage` credential storage, `PGPASSWORD` environment isolation, secret scrubbing, and isolated-target-only restoration checks.
- **Live Cloud / CLI Verification**: Pending live `pg_dump` / `pg_restore` verification against a live PostgreSQL or Supabase instance.
