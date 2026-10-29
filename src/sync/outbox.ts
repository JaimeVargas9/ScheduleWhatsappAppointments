import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Executor } from '../db/client.js';
import type { Affected } from '../db/repos.js';
import { syncJobs, type Appointment, type SyncJob } from '../db/schema.js';
import type { TenantConfig } from '../tenants/schema.js';
import { calendarFor } from './project.js';

export type SyncOp = SyncJob['op'];
export type SyncTarget = SyncJob['target'];

export function targetsFor(tenant: TenantConfig, cita: Appointment): SyncTarget[] {
  const out: SyncTarget[] = [];
  if (calendarFor(tenant, cita)) out.push('calendar');
  if (tenant.google.spreadsheet_id) out.push('sheets');
  return out;
}

// Called inside the same transaction that changes the appointment, so a change can never be
// committed without the work that will reflect it in Google. One pending job per target is
// enough: the worker always pushes the current state.
export async function enqueueSync(
  tx: Executor,
  tenant: TenantConfig,
  cita: Appointment,
  op: SyncOp,
  targets: SyncTarget[] = targetsFor(tenant, cita),
): Promise<void> {
  for (const target of targets) {
    const [pending] = await tx
      .select({ id: syncJobs.id })
      .from(syncJobs)
      .where(
        and(eq(syncJobs.appointmentId, cita.id), eq(syncJobs.target, target), eq(syncJobs.status, 'pending')),
      )
      .limit(1);
    if (pending) continue;
    await tx.insert(syncJobs).values({
      tenantId: tenant.id,
      appointmentId: cita.id,
      target,
      op,
      payload: {
        calendarId: calendarFor(tenant, cita) || null,
        calendarEventId: cita.calendarEventId,
        code: cita.code,
      },
    });
  }
}

export type SyncState = 'sincronizada' | 'pendiente' | 'error';

export async function syncStates(db: Executor, appointmentIds: string[]): Promise<Map<string, SyncState>> {
  const out = new Map<string, SyncState>();
  if (!appointmentIds.length) return out;
  const rows = await db
    .select({ id: syncJobs.appointmentId, status: syncJobs.status })
    .from(syncJobs)
    .where(
      and(
        inArray(syncJobs.appointmentId, appointmentIds),
        inArray(syncJobs.status, ['pending', 'running', 'failed']),
      ),
    );
  for (const r of rows) {
    if (r.status === 'failed') out.set(r.id, 'error');
    else if (out.get(r.id) !== 'error') out.set(r.id, 'pendiente');
  }
  return out;
}

export async function syncCounts(db: Executor, tenantId: string) {
  const rows = await db
    .select({ status: syncJobs.status, n: sql<number>`count(*)` })
    .from(syncJobs)
    .where(and(eq(syncJobs.tenantId, tenantId), inArray(syncJobs.status, ['pending', 'running', 'failed'])))
    .groupBy(syncJobs.status);
  const n = (s: string) => Number(rows.find((r) => r.status === s)?.n ?? 0);
  return { pendientes: n('pending') + n('running'), fallidos: n('failed') };
}

// "Resincronizar": failed jobs get a fresh set of attempts.
export async function retryFailed(db: Executor, tenantId: string): Promise<number> {
  const res = (await db
    .update(syncJobs)
    .set({ status: 'pending', attempts: 0, nextAttemptAt: new Date().toISOString(), lastError: null })
    .where(and(eq(syncJobs.tenantId, tenantId), eq(syncJobs.status, 'failed')))) as Affected;
  return res[0].affectedRows;
}
