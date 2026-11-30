# Rewind Demo Application (`rewind-demo`)

An isolated Node.js + SQLite (WAL mode) inventory application demonstrating coordinated source-code and database recovery with **Rewind**.

## Scripts

- `node scripts/seed.mjs` - Initialize `data/inventory.db` with 3 synthetic inventory items in WAL mode.
- `node src/app.mjs` - Display current inventory state.
- `node src/app.mjs --verify` - Verify expected schema and records (`VERIFICATION PASSED`).
- `node scripts/break.mjs` - Simulate a breaking schema migration and source-code change.

## Reproducible Multi-Resource Recovery Sequence

1. Seed the database and verify the healthy state:
   ```powershell
   node scripts/seed.mjs
   node src/app.mjs --verify
   ```
   Expected output ends with `VERIFICATION PASSED`.
2. Open `examples/rewind-demo` in VS Code (trusted workspace) and run **Rewind: Initialize Workspace**.
3. Run **Rewind: Register SQLite Database** and select `data/inventory.db`.
4. Run **Rewind: Create Deep Checkpoint** (e.g. `"Healthy inventory v1"`).
5. Apply the breaking change and confirm verification fails:
   ```powershell
   node scripts/break.mjs
   node src/app.mjs --verify
   ```
   Expected output: `node src/app.mjs --verify` exits non-zero due to the breaking schema/code change.
6. In **Workspace Timeline**, right-click `"Healthy inventory v1"` → **Restore Checkpoint** → **Filesystem and Databases** → confirm.
7. Re-run verification:
   ```powershell
   node src/app.mjs --verify
   ```
   Expected output ends with `VERIFICATION PASSED`.
8. Optionally restore the **Pre-restore safety checkpoint (Deep)** to undo the restoration.
