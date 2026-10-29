import {
  drizzle,
  type MySql2Database,
  type MySql2PreparedQueryHKT,
  type MySql2QueryResultHKT,
} from 'drizzle-orm/mysql2';
import { migrate } from 'drizzle-orm/mysql2/migrator';
import type { MySqlDatabase } from 'drizzle-orm/mysql-core';
import mysql from 'mysql2/promise';
import { fromRoot } from '../util/paths.js';
import * as schema from './schema.js';

export type Db = MySql2Database<typeof schema> & { $client: mysql.Pool };
// Either the database or an open transaction: repository functions accept both.
export type Executor = MySqlDatabase<MySql2QueryResultHKT, MySql2PreparedQueryHKT, typeof schema>;

export type DbConfig = {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  connectionLimit?: number;
};

export function createPool(cfg: DbConfig): mysql.Pool {
  const pool = mysql.createPool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    charset: 'utf8mb4',
    timezone: 'Z',
    dateStrings: true,
    connectionLimit: cfg.connectionLimit ?? 10,
    maxIdle: 2,
    idleTimeout: 60_000,
    queueLimit: 100,
    connectTimeout: 10_000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 30_000,
  });
  // CURRENT_TIMESTAMP defaults and NOW() must be UTC, like every date the app writes.
  pool.on('connection', (conn) => {
    conn.query("SET time_zone = '+00:00'");
  });
  return pool;
}

const MIGRATION_LOCK = 'agendo_migrations';

// GET_LOCK names are global to the MySQL server: scope them to this database.
export const lockName = (name: string) => `CONCAT(${mysqlString(name)}, ':', DATABASE())`;
const mysqlString = (s: string) => `'${s.replace(/[^a-z_]/g, '')}'`;

// Several processes may start at once (service + a CLI script): GET_LOCK serialises the migrations.
export async function migrateWithLock(db: Db): Promise<void> {
  const conn = await db.$client.getConnection();
  try {
    const [rows] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT GET_LOCK(${lockName(MIGRATION_LOCK)}, 60) AS ok`,
    );
    if (rows[0]?.ok !== 1) throw new Error('No se pudo obtener el bloqueo de migraciones en 60 s.');
    try {
      await migrate(db, { migrationsFolder: fromRoot('drizzle') });
    } finally {
      await conn.query(`SELECT RELEASE_LOCK(${lockName(MIGRATION_LOCK)})`);
    }
  } finally {
    conn.release();
  }
}

export async function openDb(cfg: DbConfig, opts: { migrate?: boolean } = {}): Promise<Db> {
  const db = drizzle(createPool(cfg), { schema, mode: 'default' });
  if (opts.migrate ?? true) await migrateWithLock(db);
  return db;
}

export const closeDb = (db: Db) => db.$client.end();
