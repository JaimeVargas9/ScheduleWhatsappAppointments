import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { DbConfig } from '../db/client.js';
import { fromRoot } from '../util/paths.js';

const phoneList = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((p) => p.replace(/\D/g, ''))
      .filter(Boolean),
  );

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const envSchema = z
  .object({
    PORT: z.coerce.number().int().positive().default(3000),
    // Only used to create the first administrator when the users table is empty.
    ADMIN_USER: z.string().min(1).optional(),
    ADMIN_PASSWORD: z.string().min(8, 'ADMIN_PASSWORD debe tener al menos 8 caracteres').optional(),
    SESSION_ABSOLUTE_HOURS: z.coerce.number().positive().max(720).default(168),
    SESSION_IDLE_MINUTES: z.coerce.number().positive().max(43_200).default(480),
    COOKIE_SECURE: z.enum(['auto', 'always', 'never']).default('auto'),
    TRUST_PROXY: bool.default(false),
    MAX_INBOUND_CHARS: z.coerce.number().int().min(100).max(10_000).default(1000),
    RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(8),
    RATE_LIMIT_PER_HOUR: z.coerce.number().int().min(1).default(60),
    OLLAMA_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
    MESSAGE_DEADLINE_SECONDS: z.coerce.number().int().min(10).max(900).default(120),
    AGENT_MAX_STEPS: z.coerce.number().int().min(2).max(12).default(5),
    OLLAMA_URL: z.url().default('http://localhost:11434'),
    OLLAMA_MODEL: z.string().min(1).default('qwen3:8b'),
    GOOGLE_SERVICE_ACCOUNT_KEY_FILE: z.string().default('./credentials/google-key.json'),
    ALLOWED_TEST_NUMBERS: phoneList,
    DATABASE_URL: z.string().optional(),
    DB_HOST: z.string().default('127.0.0.1'),
    DB_PORT: z.coerce.number().int().positive().default(3306),
    DB_USER: z.string().optional(),
    DB_PASSWORD: z.string().optional(),
    DB_NAME: z.string().optional(),
    DB_POOL_SIZE: z.coerce.number().int().min(2).max(100).default(10),
    SESSIONS_DIR: z.string().default('./sessions'),
    HISTORY_MESSAGES: z.coerce.number().int().min(4).max(100).default(20),
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
    LOG_DIR: z.string().default('./logs'),
    LOG_RETENTION_FILES: z.coerce.number().int().min(1).default(14),
    OLLAMA_NUM_CTX: z.coerce.number().int().min(2048).max(131_072).default(8192),
    OLLAMA_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(900).default(180),
    SYNC_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(12),
    SHUTDOWN_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(300).default(20),
    ALERT_TELEGRAM_BOT_TOKEN: z.string().optional(),
    ALERT_TELEGRAM_CHAT_ID: z.string().optional(),
    ALERT_NTFY_URL: z.url().optional(),
    ALERT_NTFY_TOKEN: z.string().optional(),
    ALERT_DEDUP_MINUTES: z.coerce.number().int().min(1).default(30),
    ALERT_WHATSAPP_RETRIES: z.coerce.number().int().min(1).default(5),
    DISK_MIN_FREE_PERCENT: z.coerce.number().min(1).max(90).default(10),
    BACKUP_STATUS_FILE: z.string().default('./logs/backup-status.json'),
    RETENTION_TECH_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    BACKUP_MAX_AGE_HOURS: z.coerce.number().int().min(1).default(36),
  })
  .superRefine((e, ctx) => {
    if (e.DATABASE_URL) {
      if (!/^mysql:\/\//.test(e.DATABASE_URL))
        ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: 'debe empezar por mysql://' });
      return;
    }
    for (const key of ['DB_USER', 'DB_PASSWORD', 'DB_NAME'] as const)
      if (e[key] === undefined || (key !== 'DB_PASSWORD' && !e[key]))
        ctx.addIssue({ code: 'custom', path: [key], message: 'obligatorio (o usa DATABASE_URL)' });
  });

export type Env = z.infer<typeof envSchema>;

export function dbConfig(e: Env): DbConfig {
  if (e.DATABASE_URL) {
    const u = new URL(e.DATABASE_URL);
    return {
      host: u.hostname,
      port: Number(u.port || 3306),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: u.pathname.slice(1),
      connectionLimit: e.DB_POOL_SIZE,
    };
  }
  return {
    host: e.DB_HOST,
    port: e.DB_PORT,
    user: e.DB_USER!,
    password: e.DB_PASSWORD!,
    database: e.DB_NAME!,
    connectionLimit: e.DB_POOL_SIZE,
  };
}

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(
      `Configuración .env inválida:\n${lines.join('\n')}\nRevisa .env (plantilla en .env.example).`,
    );
  }
  return result.data;
}

let cached: Env | undefined;

export function env(): Env {
  if (!cached) {
    if (existsSync(fromRoot('.env'))) process.loadEnvFile(fromRoot('.env'));
    cached = parseEnv(process.env);
  }
  return cached;
}
