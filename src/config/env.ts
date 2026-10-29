import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { DbConfig } from '../db/client.js';

const phoneList = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((p) => p.replace(/\D/g, ''))
      .filter(Boolean),
  );

const envSchema = z
  .object({
    PORT: z.coerce.number().int().positive().default(3000),
    ADMIN_USER: z.string().min(1),
    ADMIN_PASSWORD: z.string().min(8, 'ADMIN_PASSWORD debe tener al menos 8 caracteres'),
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
  })
  .superRefine((e, ctx) => {
    if (e.DATABASE_URL) {
      if (!/^mysql:\/\//.test(e.DATABASE_URL))
        ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: 'debe empezar por mysql://' });
      return;
    }
    for (const key of ['DB_USER', 'DB_PASSWORD', 'DB_NAME'] as const)
      if (!e[key]) ctx.addIssue({ code: 'custom', path: [key], message: 'obligatorio (o usa DATABASE_URL)' });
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
    if (existsSync('.env')) process.loadEnvFile('.env');
    cached = parseEnv(process.env);
  }
  return cached;
}
