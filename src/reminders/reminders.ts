import { and, asc, eq, gt, inArray, lte, ne } from 'drizzle-orm';
import { DateTime } from 'luxon';
import type mysql from 'mysql2/promise';
import { lockName, type Db, type Executor } from '../db/client.js';
import { getAppointment, nowIso } from '../db/repos.js';
import { appointments, reminders, type Appointment } from '../db/schema.js';
import type { TenantConfig } from '../tenants/schema.js';
import { log } from '../util/log.js';
import type { NotifyResult } from '../whatsapp/inbound.js';

// Appointment reminders by WhatsApp. One row per appointment and send time: created with the
// appointment, cancelled when it is cancelled or moved (a moved one gets a new row).

export async function cancelReminders(tx: Executor, appointmentId: string): Promise<void> {
  await tx
    .update(reminders)
    .set({ status: 'cancelado', updatedAt: nowIso() })
    .where(and(eq(reminders.appointmentId, appointmentId), eq(reminders.status, 'pendiente')));
}

export async function scheduleReminder(tx: Executor, tenant: TenantConfig, cita: Appointment, now: Date) {
  await cancelReminders(tx, cita.id);
  const cfg = tenant.recordatorios;
  if (!cfg.activo || cita.status === 'cancelada' || cita.status === 'completada' || cita.status === 'ausente')
    return;
  const sendAt = DateTime.fromISO(cita.start).minus({ hours: cfg.horas_antes });
  if (sendAt.toMillis() <= now.getTime()) return; // booked too close to the appointment
  await tx
    .insert(reminders)
    .values({ tenantId: tenant.id, appointmentId: cita.id, sendAt: sendAt.toUTC().toISO()! });
}

// After the business changes its reminder settings, future appointments follow the new ones.
export async function rescheduleTenantReminders(db: Db, tenant: TenantConfig, now = new Date()) {
  const future = await db
    .select()
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenant.id),
        gt(appointments.start, now.toISOString()),
        ne(appointments.status, 'cancelada'),
      ),
    );
  await db.transaction(async (tx) => {
    for (const cita of future) await scheduleReminder(tx, tenant, cita, now);
  });
}

export function reminderText(tenant: TenantConfig, cita: Appointment): string {
  const start = DateTime.fromISO(cita.start).setZone(tenant.zona_horaria).setLocale('es');
  const vars: Record<string, string> = {
    nombre: cita.clientName.trim().split(/\s+/)[0] ?? '',
    negocio: tenant.nombre,
    servicio: cita.serviceName,
    fecha: start.toFormat('cccc dd/MM/yyyy'),
    hora: start.toFormat('HH:mm'),
    modalidad: cita.locationName,
    direccion: cita.address,
    codigo: cita.code,
  };
  return tenant.recordatorios.plantilla.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m);
}

export type ReminderWorkerOptions = { now?: () => Date; pollMs?: number; maxAttempts?: number };

const LOCK = 'agendo_reminders';

export class ReminderWorker {
  private timer?: NodeJS.Timeout;
  private running?: Promise<unknown>;
  private o: Required<ReminderWorkerOptions>;

  constructor(
    private db: Db,
    private getTenant: (id: string) => Promise<TenantConfig | undefined>,
    // Goes through the proactive send queue (rate limit + jitter).
    private send: (tenant: TenantConfig, phone: string, text: string) => Promise<NotifyResult>,
    opts: ReminderWorkerOptions = {},
  ) {
    this.o = { now: () => new Date(), pollMs: 60_000, maxAttempts: 3, ...opts };
  }

  start() {
    this.timer = setInterval(() => {
      this.running ??= this.runOnce()
        .catch((e) => log.error({ err: (e as Error).message }, 'Error enviando recordatorios'))
        .finally(() => (this.running = undefined));
    }, this.o.pollMs);
  }

  async stop() {
    clearInterval(this.timer);
    await this.running;
  }

  async runOnce(): Promise<number> {
    const conn = await this.db.$client.getConnection();
    try {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(`SELECT GET_LOCK(${lockName(LOCK)}, 0) AS ok`);
      if (rows[0]?.ok !== 1) return 0;
      try {
        return await this.sendDue();
      } finally {
        await conn.query(`SELECT RELEASE_LOCK(${lockName(LOCK)})`);
      }
    } finally {
      conn.release();
    }
  }

  private async sendDue(): Promise<number> {
    const now = this.o.now();
    const due = await this.db
      .select()
      .from(reminders)
      .where(and(eq(reminders.status, 'pendiente'), lte(reminders.sendAt, now.toISOString())))
      .orderBy(asc(reminders.sendAt))
      .limit(50);
    let sent = 0;
    for (const r of due) {
      const tenant = await this.getTenant(r.tenantId);
      const cita = await getAppointment(this.db, r.tenantId, r.appointmentId);
      const set = (patch: Partial<typeof reminders.$inferInsert>) =>
        this.db
          .update(reminders)
          .set({ ...patch, updatedAt: nowIso() })
          .where(eq(reminders.id, r.id));
      if (
        !tenant ||
        !cita ||
        !['confirmada', 'reprogramada'].includes(cita.status) ||
        Date.parse(cita.start) <= now.getTime()
      ) {
        await set({ status: 'cancelado' });
        continue;
      }
      let error: string;
      try {
        const result = await this.send(tenant, cita.phone, reminderText(tenant, cita));
        if (result.sent) {
          await set({
            status: 'enviado',
            sentAt: now.toISOString(),
            attempts: r.attempts + 1,
            lastError: null,
          });
          sent++;
          continue;
        }
        error = result.reason;
      } catch (e) {
        error = (e as Error).message;
      }
      const attempts = r.attempts + 1;
      await set({
        attempts,
        lastError: error.slice(0, 500),
        status: attempts >= this.o.maxAttempts ? 'fallido' : 'pendiente',
      });
      log.warn({ tenant: r.tenantId, reminder: r.id, attempts, err: error }, 'Recordatorio no enviado');
    }
    return sent;
  }
}

export async function pendingRemindersFor(db: Executor, appointmentIds: string[]) {
  if (!appointmentIds.length) return [];
  return db
    .select()
    .from(reminders)
    .where(and(inArray(reminders.appointmentId, appointmentIds), eq(reminders.status, 'pendiente')));
}
