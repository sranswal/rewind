# Rewind - Multi-Resource Architecture & SQLite Recovery

## Light vs. Deep Checkpoints

```mermaid
flowchart LR
    Cp["Create Checkpoint"] --> Cov{"Coverage"}
    Cov -->|Light| FS["FilesystemAdapter<br/>(Excludes registered DBs &amp; sidecars)"]
    Cov -->|Deep| FS2["FilesystemAdapter"]
    Cov -->|Deep| DB["SqliteAdapter<br/>(node:sqlite online backup + integrity_check)"]
    FS --> Result["Checkpoint (complete / partial)"]
    FS2 --> Result
    DB --> Result
```

- **Light Checkpoints** (`coverage: 'light'`): Capture eligible workspace files and configuration. Automatic minor checkpoints, Git milestones, and Light manual/agent checkpoints use Light coverage.
- **Deep Checkpoints** (`coverage: 'deep'`): Capture eligible workspace files **plus** explicitly registered resources (such as SQLite databases), producing per-resource capture timestamps, status, and a `DeepCheckpointReport`.
- **Partial Checkpoints**: If any eligible file or registered resource fails to capture, the checkpoint is marked `status: 'partial'` rather than `complete`.
- **Consistency Limitation**: Filesystem and database captures are coordinated within a single checkpoint, **not** globally atomic across OS filesystem and database engines.

## SQLite Resource Adapter (`@rewind/adapters`)

- **Implementation**: Uses Node.js's built-in `node:sqlite` (`DatabaseSync` + `backup()`), avoiding native C++ addon ABI mismatches across Windows, host Node 24, and GraftCode's embedded Node 22.18 runtime.
- **Registration & Validation**: Users explicitly register `.db`, `.sqlite`, or `.sqlite3` files inside the authorized workspace via **Rewind: Register SQLite Database**. Rewind verifies the 16-byte `SQLite format 3\0` header and `PRAGMA quick_check`, and rejects path traversal, symlinks, or junctions escaping the workspace.
- **Consistent Capture & WAL Handling**: Uses SQLite's online `backup()` API so committed WAL-mode data is included cleanly without copying raw `-wal` / `-shm` files. Captures schema (`sqlite_master` + `PRAGMA table_info`), `PRAGMA journal_mode`, `PRAGMA integrity_check`, and stores the backup in SHA-256 content-addressed storage.
- **Filesystem Exclusion**: Registered SQLite databases and their `-wal`, `-shm`, `-journal` sidecars are automatically excluded from generic filesystem capture and restoration. Unregistered `.db`/`.sqlite` files are treated as ordinary workspace files (not transactionally backed up).

## Database Restoration Preconditions

Before restoring a SQLite database, Rewind:
1. Validates resource registration, workspace authorization, and snapshot SHA-256 integrity.
2. Stages the snapshot in temporary storage and runs `PRAGMA integrity_check` before touching the live database.
3. Checks for active writers (`BEGIN IMMEDIATE; ROLLBACK;` with short timeout) and aborts if locked, instructing the user to stop the writing application.
4. Creates a **Deep pre-restore safety checkpoint** (aborting if safety capture fails).
5. Cleans stale `-wal`/`-shm`/`-journal` sidecars, restores via `backup()`, and verifies `PRAGMA integrity_check === 'ok'` on disk.
