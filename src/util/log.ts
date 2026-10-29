import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pino, { type TransportTargetOptions } from 'pino';
import { fromRoot } from './paths.js';

// The logger is built on import, before src/config/env.ts runs, so it reads .env itself.
if (!process.env.VITEST && existsSync(fromRoot('.env'))) process.loadEnvFile(fromRoot('.env'));

const level = process.env.LOG_LEVEL ?? 'info';
const production = process.env.NODE_ENV === 'production';

function transport(): { targets: TransportTargetOptions[] } {
  const dir = resolve(fromRoot(), process.env.LOG_DIR ?? 'logs');
  return {
    targets: [
      {
        // Daily files (or every 20 MB), the last LOG_RETENTION_FILES are kept.
        target: 'pino-roll',
        level,
        options: {
          file: join(dir, 'agendo'),
          frequency: 'daily',
          size: '20m',
          dateFormat: 'yyyy-MM-dd',
          mkdir: true,
          limit: { count: Number(process.env.LOG_RETENTION_FILES ?? 14) },
        },
      },
      production
        ? { target: 'pino/file', level, options: { destination: 1 } }
        : {
            target: 'pino-pretty',
            level,
            options: { translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' },
          },
    ],
  };
}

export const log = pino({
  level: process.env.VITEST ? 'silent' : level,
  // Safety net: client messages and full phone numbers never reach the log files.
  redact: {
    paths: [
      'phone',
      'telefono',
      'text',
      'content',
      'msg.text',
      '*.phone',
      '*.telefono',
      '*.text',
      '*.content',
    ],
    censor: '[oculto]',
  },
  transport: process.env.VITEST ? undefined : transport(),
});

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 5) return '***';
  return `${digits.slice(0, 5)}***${digits.slice(-3)}`;
}
