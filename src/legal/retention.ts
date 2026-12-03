import { and, eq, gt, inArray, lt, ne, notInArray } from 'drizzle-orm';
import { DateTime } from 'luxon';
import type { Db } from '../db/client.js';
import { addLog, nowIso, type Affected } from '../db/repos.js';
import {
  appointments,
  conversations,
  loginAttempts,
  logs,
  processedMessages,
  reminders,
  sentMessages,
  syncJobs,
} from '../db/schema.js';
import { enqueueSync } from '../sync/outbox.js';
import { ANONYMOUS } from '../sync/project.js';
import type { TenantConfig } from '../tenants/schema.js';

// LEG-02 / REN-03: daily purge. Per business, conversations go N months after the client's last
// activity (message or appointment) and old appointments are anonymised (also in Google, through the
// outbox). Technical data (message ids, logs, login attempts, finished sync jobs) goes after `techDays`.

export type RetentionReport = {
  negocios: Record<string, { conversaciones: number; citas: number }>;
  tecnico: Record<string, number>;
};

const affected = (r: unknown) => (r as Affected)[0].affectedRows;

export async function runRetention(
  db: Db,
  tenants: TenantConfig[],
  opts: { now?: Date; techDays?: number } = {},
): Promise<RetentionReport> {
  const now = DateTime.fromJSDate(opts.now ?? new Date()).toUTC();
  const report: RetentionReport = { negocios: {}, tecnico: {} };

  for (const t of tenants) {
    const convLimit = now.minus({ months: t.conservacion.conversaciones_meses }).toISO()!;
    const citaLimit = now.minus({ months: t.conservacion.citas_meses }).toISO()!;

    // Clients with an appointment inside the window keep their conversation.
    const recent = await db
      .selectDistinct({ phone: appointments.phone })
      .from(appointments)
      .where(and(eq(appointments.tenantId, t.id), gt(appointments.end, convLimit)));
    const keep = recent.map((r) => r.phone);
    const conversacionesBorradas = affected(
      await db
        .delete(conversations)
        .where(
          and(
            eq(conversations.tenantId, t.id),
            lt(conversations.updatedAt, convLimit),
            keep.length ? notInArray(conversations.phone, keep) : undefined,
          ),
        ),
    );

    const old = await db
      .select()
      .from(appointments)
      .where(
        and(
          eq(appointments.tenantId, t.id),
          lt(appointments.end, citaLimit),
          ne(appointments.phone, ANONYMOUS),
        ),
      );
    await db.transaction(async (tx) => {
      for (const cita of old) {
        const anon = { clientName: ANONYMOUS, phone: ANONYMOUS, notes: '' };
        await tx
          .update(appointments)
          .set({ ...anon, version: cita.version + 1, updatedAt: nowIso() })
          .where(eq(appointments.id, cita.id));
        await enqueueSync(tx, t, { ...cita, ...anon }, 'anonymize');
      }
    });
    report.negocios[t.id] = { conversaciones: conversacionesBorradas, citas: old.length };
  }

  const tech = now.minus({ days: opts.techDays ?? 30 }).toISO()!;
  report.tecnico = {
    processed_messages: affected(
      await db.delete(processedMessages).where(lt(processedMessages.createdAt, tech)),
    ),
    sent_messages: affected(await db.delete(sentMessages).where(lt(sentMessages.createdAt, tech))),
    logs: affected(await db.delete(logs).where(lt(logs.createdAt, tech))),
    login_attempts: affected(await db.delete(loginAttempts).where(lt(loginAttempts.updatedAt, tech))),
    sync_jobs: affected(
      await db.delete(syncJobs).where(and(eq(syncJobs.status, 'done'), lt(syncJobs.updatedAt, tech))),
    ),
    reminders: affected(
      await db
        .delete(reminders)
        .where(
          and(inArray(reminders.status, ['enviado', 'cancelado', 'fallido']), lt(reminders.updatedAt, tech)),
        ),
    ),
  };
  await addLog(db, 'info', 'purga_conservacion', null, report as unknown as Record<string, unknown>);
  return report;
}
