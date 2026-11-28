import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '../data');
const dbPath = path.join(dataDir, 'inventory.db');

fs.mkdirSync(dataDir, { recursive: true });
for (const suffix of ['', '-wal', '-shm', '-journal']) {
  fs.rmSync(`${dbPath}${suffix}`, { force: true });
}

const db = new DatabaseSync(dbPath);
try {
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE items (
      sku TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price_cents INTEGER NOT NULL
    );
    INSERT INTO items (sku, name, quantity, unit_price_cents) VALUES
      ('SKU-001', 'Mechanical Keyboard', 2, 7500),
      ('SKU-002', 'USB-C Dock', 1, 6500),
      ('SKU-003', 'Laptop Stand', 1, 3000);
  `);
  console.log('Seeded synthetic inventory database at', dbPath);
} finally {
  db.close();
}
