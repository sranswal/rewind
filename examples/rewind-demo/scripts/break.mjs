import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appPath = path.resolve(__dirname, '../src/app.mjs');
const dbPath = path.resolve(__dirname, '../data/inventory.db');

const db = new DatabaseSync(dbPath);
try {
  db.exec(`
    DELETE FROM items WHERE sku = 'SKU-002';
    ALTER TABLE items DROP COLUMN unit_price_cents;
  `);
} finally {
  db.close();
}

fs.writeFileSync(
  appPath,
  `import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = path.resolve(__dirname, '../data/inventory.db');
const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db.prepare('SELECT sku, name, quantity, broken_price FROM items').all();
console.log(rows);
db.close();
`,
  'utf8',
);

console.log('Applied breaking source + SQLite schema change.');
