import { and, asc, eq, lte } from 'drizzle-orm';
import type mysql from 'mysql2/promise';
import { lockName, type Db } from '../db/client.js';
import { addLog, getAppointment, getTenantAny } from '../db/repos.js';
import { syncJobs, type SyncJob } from '../db/schema.js';
import type { Google } from '../google/index.js';
import { log } from '../util/log.js';
import { projectToCalendar, projectToSheets } from './project.js';

export type SyncWorkerOptions = {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  pollMs?: number;
  batchSize?: number;
  now?: () => Date;
  random?: () => number;
  onFailed?: (job: SyncJob, error: string) => void;
};

const LOCK = 'agendo_sync_worker';
const QUOTA_DELAY_MS = 60_000;

const httpStatus = (e: unknown) =>
  Number((e as { status?: number }).status ?? (e as { code?: number }).code ?? 0) || null;

export const isQuotaError = (e: unknown) =>
  httpStatus(e) === 429 || /quota|rate limit/i.test((e as Error)?.message ?? '');

// Delay before attempt n+1: exponential with full jitter, never below the quota cool-down after a 429.
export function backoffMs(
  attempts: number,
  e: unknown,
  o: Required<Pick<SyncWorkerOptions, 'baseDelayMs' | 'maxDelayMs' | 'random'>>,
) {
  const exp = Math.min(o.maxDelayMs, o.baseDelayMs * 2 ** (attempts - 1));
  const delay = exp / 2 + o.random() * (exp / 2);
  return isQuotaError(e) ? Math.max(delay, QUOTA_DELAY_MS) : delay;
}

// Drains sync_jobs into Google. GET_LOCK makes sure only one worker runs at a time, even with
// several processes; jobs are processed in order, so a create always runs before its updates.
export class SyncWorker {
  private o: Required<Omit<SyncWorkerOptions, 'onFailed'>> & Pick<SyncWorkerOptions, 'onFailed'>;
  private timer?: NodeJS.Timeout;
  private running?: Promise<number>;
  private again = false;

  constructor(
    private db: Db,
    private google: Google,
    opts: SyncWorkerOptions = {},
  ) {
    this.o = {
      maxAttempts: 12,
      baseDelayMs: 5_000,
      maxDelayMs: 3_600_000,
      pollMs: 15_000,
      batchSize: 25,
      now: () => new Date(),
      random: Math.random,
      ...opts,
    };
  }

  start(): void {
    this.timer = setInterval(() => this.kick(), this.o.pollMs);
    this.kick();
  }

  // Non-blocking: asks for a run now (or right after the current one).
  kick(): void {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.runOnce()
      .catch((e) => {
        log.error({ err: (e as Error).message }, 'Error en el worker de sincronización');
        return 0;
      })
      .finally(() => {
        this.running = undefined;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.again = false;
    await this.running;
  }

  // Processes every due job once. Returns how many were attempted (0 if another worker holds the lock).
  async runOnce(): Promise<number> {
    const conn = await this.db.$client.getConnection();
    try {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(`SELECT GET_LOCK(${lockName(LOCK)}, 0) AS ok`);
      if (rows[0]?.ok !== 1) return 0;
      try {
        // Holding the lock means no job can really be running: those are leftovers of a crash.
        await this.db.update(syncJobs).set({ status: 'pending' }).where(eq(syncJobs.status, 'running'));
        return await this.drain();
      } finally {
        await conn.query(`SELECT RELEASE_LOCK(${lockName(LOCK)})`);
      }
    } finally {
      conn.release();
    }
  }

  private async drain(): Promise<number> {
    let attempted = 0;
    for (;;) {
      const jobs = await this.db
        .select()
        .from(syncJobs)
        .where(and(eq(syncJobs.status, 'pending'), lte(syncJobs.nextAttemptAt, this.o.now().toISOString())))
        .orderBy(asc(syncJobs.id))
        .limit(this.o.batchSize);
      if (!jobs.length) return attempted;
      for (const job of jobs) {
        attempted++;
        const quota = await this.process(job);
        if (quota) return attempted; // Google asked us to slow down: leave the rest for later.
      }
    }
  }

  private async process(job: SyncJob): Promise<boolean> {
    const attempts = job.attempts + 1;
    await this.db
      .update(syncJobs)
      .set({ status: 'running', attempts, updatedAt: this.o.now().toISOString() })
      .where(eq(syncJobs.id, job.id));
    try {
      await this.apply(job);
      await this.db
        .update(syncJobs)
        .set({ status: 'done', lastError: null, updatedAt: this.o.now().toISOString() })
        .where(eq(syncJobs.id, job.id));
      return false;
    } catch (e) {
      const error = (e as Error).message.slice(0, 1000);
      const failed = attempts >= this.o.maxAttempts;
      const next = new Date(this.o.now().getTime() + backoffMs(attempts, e, this.o)).toISOString();
      await this.db
        .update(syncJobs)
        .set({
          status: failed ? 'failed' : 'pending',
          nextAttemptAt: next,
          lastError: error,
          updatedAt: this.o.now().toISOString(),
        })
        .where(eq(syncJobs.id, job.id));
      log.warn(
        { job: job.id, target: job.target, attempts, failed, err: error },
        'Sincronización con Google fallida',
      );
      if (failed) {
        await addLog(this.db, 'error', 'sync_fallido', job.tenantId, {
          cita: job.payload.code,
          destino: job.target,
          error,
        });
        this.o.onFailed?.({ ...job, attempts, lastError: error }, error);
      }
      return isQuotaError(e);
    }
  }

  private async apply(job: SyncJob): Promise<void> {
    const tenant = await getTenantAny(this.db, job.tenantId);
    if (!tenant) throw new Error(`El negocio ${job.tenantId} ya no existe`);
    const cita = await getAppointment(this.db, job.tenantId, job.appointmentId);
    if (!cita) throw new Error(`La cita ${job.payload.code} ya no existe en MySQL`);
    if (job.target === 'calendar') await projectToCalendar(this.db, this.google, tenant, cita);
    else await projectToSheets(this.db, this.google, tenant, cita);
  }
}
