/**
 * Singleton Postgres pool for server-side use. Connection string from DATABASE_URL.
 * Cached on globalThis so hot-reload in dev doesn't leak connections.
 */

import "server-only";
import { Pool } from "pg";

const globalForPg = globalThis as unknown as { _pgPool?: Pool };

export function getPool(): Pool {
  if (!globalForPg._pgPool) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    globalForPg._pgPool = new Pool({ connectionString: url, max: 10 });
  }
  return globalForPg._pgPool;
}

export async function query<T = unknown>(text: string, params: unknown[] = []): Promise<T[]> {
  const result = await getPool().query(text, params);
  return result.rows as T[];
}

export async function queryOne<T = unknown>(text: string, params: unknown[] = []): Promise<T | null> {
  const rows = await query<T>(text, params);
  return rows[0] ?? null;
}
