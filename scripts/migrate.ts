/**
 * Apply every SQL file under migrations/ in lexical order, idempotently.
 * Each migration is run inside a transaction. The migrations table tracks
 * which files have already been applied so re-runs are safe.
 *
 * Usage:  npm run migrate
 */

import "dotenv/config";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";

const ROOT = resolve(__dirname, "..");
const MIGRATIONS_DIR = resolve(ROOT, "migrations");

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Copy .env.example to .env and try again.");
    process.exit(1);
  }
  const pool = new Pool({ connectionString: url });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id   TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const files = (await readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const { rows } = await pool.query("SELECT id FROM schema_migrations WHERE id = $1", [file]);
    if (rows.length > 0) {
      console.log(`  · ${file} (already applied)`);
      continue;
    }
    const sql = await readFile(resolve(MIGRATIONS_DIR, file), "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [file]);
      await client.query("COMMIT");
      console.log(`  ✓ ${file}`);
    } catch (e) {
      await client.query("ROLLBACK");
      console.error(`  ✗ ${file}: ${(e as Error).message}`);
      process.exit(1);
    } finally {
      client.release();
    }
  }

  await pool.end();
  console.log("Migrations complete.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
