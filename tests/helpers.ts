import { readFileSync } from 'node:fs';
import { afterAll, inject } from 'vitest';
import mysql from 'mysql2/promise';
import { closeDb, openDb, type Db } from '../src/db/client.js';
import { saveTenant } from '../src/db/repos.js';
import { parseTenantConfig, type TenantConfig } from '../src/tenants/schema.js';

export function exampleTenant(overrides: Partial<TenantConfig> = {}): TenantConfig {
  const raw = JSON.parse(readFileSync('examples/negocio.ejemplo.json', 'utf8'));
  // Live businesses must have a privacy policy URL (LEG-01).
  const url = overrides.modo === 'live' ? { politica_privacidad_url: 'https://ejemplo.es/privacidad' } : {};
  return parseTenantConfig({ ...raw, ...url, ...overrides });
}

// Each Vitest worker owns one database; every testDb() call empties it, so tests stay isolated.
const database = `test_${process.env.VITEST_POOL_ID ?? '1'}`;
let shared: Promise<Db> | undefined;

export function testDbConfig(name = database) {
  return { ...inject('mysql'), database: name, connectionLimit: 20 };
}

export async function createTestDatabase(name: string) {
  const server = inject('mysql');
  const conn = await mysql.createConnection(server);
  await conn.query(`DROP DATABASE IF EXISTS \`${name}\``);
  await conn.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await conn.end();
}

async function open(): Promise<Db> {
  await createTestDatabase(database);
  return openDb(testDbConfig());
}

export async function emptyDb(db: Db) {
  const conn = await db.$client.getConnection();
  try {
    const [tables] = await conn.query<mysql.RowDataPacket[]>(
      "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name <> '__drizzle_migrations'",
    );
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const { t } of tables) await conn.query(`DELETE FROM \`${t}\``);
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
  } finally {
    conn.release();
  }
}

export async function testDb(tenant: TenantConfig | null = exampleTenant()): Promise<Db> {
  shared ??= open();
  const db = await shared;
  await emptyDb(db);
  if (tenant) await saveTenant(db, tenant);
  return db;
}

afterAll(async () => {
  if (shared) await closeDb(await shared);
  shared = undefined;
});
