import { statfs } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { inArray, sql } from 'drizzle-orm';
import type { LLMProvider } from '../ai/llm.js';
import type { Db } from '../db/client.js';
import { syncJobs } from '../db/schema.js';
import type { Alerts } from './alerts.js';

export type BackupStatus = { ok: boolean; at: string; file?: string; error?: string | null };

export type HealthSnapshot = {
  status: 'ok' | 'degraded';
  checkedAt: string;
  mysql: { ok: boolean; ms: number | null; error?: string };
  ollama: { ok: boolean; message: string };
  whatsapp: { tenant: string; status: string }[];
  sync: { pendientes: number; fallidos: number } | null;
  disk: { freePercent: number } | null;
  backup: (BackupStatus & { stale: boolean }) | null;
};

export type HealthDeps = {
  db: Db;
  llm: LLMProvider;
  alerts: Alerts;
  // Active businesses and the state of their WhatsApp connection.
  whatsapp: () => Promise<{ tenant: string; status: string }[]>;
  diskPath: string;
  minFreeDiskPercent: number;
  backupStatusFile: string;
  backupMaxAgeHours: number;
  now?: () => Date;
};

const timeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`sin respuesta en ${ms} ms`)), ms)),
  ]);

// Periodic checks behind /health, /health/detalle and the alerts for Ollama, MySQL, disk and backups.
export class HealthMonitor {
  last: HealthSnapshot | null = null;
  private timer?: NodeJS.Timeout;

  constructor(private d: HealthDeps) {}

  start(intervalMs = 60_000) {
    const run = () => this.check().catch(() => undefined);
    void run();
    this.timer = setInterval(run, intervalMs);
  }

  stop() {
    clearInterval(this.timer);
  }

  async check(): Promise<HealthSnapshot> {
    const now = (this.d.now ?? (() => new Date()))();
    const t0 = performance.now();
    const mysql = await timeout(this.d.db.execute(sql`select 1`), 5000).then(
      () => ({ ok: true, ms: Math.round(performance.now() - t0) }),
      (e: Error) => ({ ok: false, ms: null, error: e.message }),
    );
    const ollama = await timeout(this.d.llm.check(), 5000).catch((e: Error) => ({
      ok: false,
      message: e.message,
    }));
    const whatsapp = await this.d.whatsapp().catch(() => []);
    const sync = mysql.ok ? await this.syncTotals().catch(() => null) : null;
    const disk = await statfs(this.d.diskPath)
      .then((s) => ({ freePercent: Math.round((s.bavail / s.blocks) * 1000) / 10 }))
      .catch(() => null);
    const backup = await readFile(this.d.backupStatusFile, 'utf8')
      .then((t) => {
        // PowerShell 5 writes UTF-8 with a BOM; trim() drops it.
        const b = JSON.parse(t.trim()) as BackupStatus;
        return { ...b, stale: now.getTime() - Date.parse(b.at) > this.d.backupMaxAgeHours * 3_600_000 };
      })
      .catch(() => null);

    const lowDisk = !!disk && disk.freePercent < this.d.minFreeDiskPercent;
    const badBackup = !!backup && (!backup.ok || backup.stale);
    const degraded =
      !mysql.ok ||
      !ollama.ok ||
      whatsapp.some((w) => w.status !== 'conectado') ||
      (sync?.fallidos ?? 0) > 0 ||
      lowDisk ||
      badBackup;
    const snap: HealthSnapshot = {
      status: degraded ? 'degraded' : 'ok',
      checkedAt: now.toISOString(),
      mysql,
      ollama: { ok: ollama.ok, message: ollama.message },
      whatsapp,
      sync,
      disk,
      backup,
    };
    await this.alertOn(snap, lowDisk, badBackup);
    this.last = snap;
    return snap;
  }

  private async alertOn(s: HealthSnapshot, lowDisk: boolean, badBackup: boolean) {
    const a = this.d.alerts;
    const toggle = (key: string, bad: boolean, title: string, problem: string, fixed: string) =>
      bad ? a.alert(key, title, problem) : a.resolved(key, title, fixed);
    await toggle(
      'mysql',
      !s.mysql.ok,
      'MySQL caído',
      `No se puede consultar MySQL: ${s.mysql.error}`,
      'MySQL vuelve a responder.',
    );
    await toggle('ollama', !s.ollama.ok, 'Ollama caído', s.ollama.message, 'Ollama vuelve a responder.');
    await toggle(
      'disco',
      lowDisk,
      'Disco casi lleno',
      `Queda un ${s.disk?.freePercent}% libre en el disco del bot.`,
      'Vuelve a haber espacio en disco.',
    );
    await toggle(
      'backup',
      badBackup,
      'Copia de seguridad',
      s.backup?.ok
        ? `La última copia correcta es del ${s.backup.at}: hace demasiado.`
        : `La última copia falló: ${s.backup?.error ?? 'error desconocido'}`,
      'Las copias de seguridad vuelven a estar al día.',
    );
  }

  private async syncTotals() {
    const rows = await this.d.db
      .select({ status: syncJobs.status, n: sql<number>`count(*)` })
      .from(syncJobs)
      .where(inArray(syncJobs.status, ['pending', 'running', 'failed']))
      .groupBy(syncJobs.status);
    const n = (st: string) => Number(rows.find((r) => r.status === st)?.n ?? 0);
    return { pendientes: n('pending') + n('running'), fallidos: n('failed') };
  }
}
