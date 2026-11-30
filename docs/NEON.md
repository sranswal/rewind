# Rewind - Neon Serverless Postgres Integration

## Recovery Strategy

Rewind integrates with **Neon API v2** (`https://console.neon.tech/api/v2`) using **Point-in-Time Recovery (PITR) references** paired with **isolated recovery branch creation**:

1. **Registration**: Authenticate with a Neon API key (stored in **VS Code SecretStorage**), discover projects/branches/databases via Neon API v2, and confirm the target is a development database.
2. **Deep Checkpoint**: Validates the Neon project & branch and records a PITR timestamp (`neonRecoveryTimestamp`) along with the project's `history_retention_seconds` (`retentionExpiresAt`). No extra Neon branches are consumed during checkpoint creation.
3. **Isolated Recovery**: When restoring, Rewind calls `POST /projects/{project_id}/branches` with `{ branch: { name, parent_id, parent_timestamp }, endpoints: [{ type: 'read_write' }] }` to create a brand-new isolated recovery branch, leaving the original source branch **untouched**.
4. **Connection Switching**: Application `.env` files are **not** modified automatically. After recovery, update your local connection string to point to the new isolated branch.

## Retention & Billing Considerations

- Neon Free plans retain WAL history for up to **6 hours** (Paid plans: 7–30 days). Expired references are detected automatically and marked unrecoverable.
- Creating an isolated recovery branch provisions a `read_write` compute endpoint, which counts toward your Neon project's branch and compute limits.

## Current Verification Status

- **Implemented & Unit-Tested**: Neon API v2 client, SecretStorage integration, PITR reference capture, retention expiration detection, isolated branch creation, and error redaction (tested against mocked Neon API v2 responses in `packages/adapters/tests/cloudAdapters.test.ts`).
- **Live Cloud Verification**: Pending developer-supplied `NEON_API_KEY` and disposable Neon project/branch.
