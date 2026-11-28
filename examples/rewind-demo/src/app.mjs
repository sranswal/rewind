import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = path.resolve(__dirname, '../data/inventory.db');
const verifyMode = process.argv.includes('--verify');

const db = new DatabaseSync(dbPath, { readOnly: true });
try {
  const rows = db
    .prepare('SELECT sku, name, quantity, unit_price_cents FROM items ORDER BY sku')
    .all();

  let totalCents = 0;
  for (const row of rows) {
    totalCents += Number(row.quantity) * Number(row.unit_price_cents);
  }

  console.log('Inventory items:', rows.length);
  for (const row of rows) {
    console.log(` - ${row.sku}: ${row.name} (qty=${row.quantity}, price=${row.unit_price_cents}c)`);
  }
  console.log(`Total inventory value: $${(totalCents / 100).toFixed(2)}`);

  if (verifyMode) {
    if (rows.length !== 3 || totalCents !== 24500) {
      console.error(
        `VERIFICATION FAILED: expected 3 items totaling $245.00, got ${rows.length} items totaling $${(totalCents / 100).toFixed(2)}`,
      );
      process.exit(1);
    }
    console.log('VERIFICATION PASSED');
  }
} finally {
  db.close();
}
