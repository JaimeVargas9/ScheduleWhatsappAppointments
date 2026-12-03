import { eq } from 'drizzle-orm';
import { DateTime } from 'luxon';
import type { Executor } from '../db/client.js';
import { nowIso } from '../db/repos.js';
import { appointments, type Appointment } from '../db/schema.js';
import type { EventInput } from '../google/calendar.js';
import type { Google } from '../google/index.js';
import type { TenantConfig } from '../tenants/schema.js';

// Calendar and Sheets are projections of MySQL: these functions make Google show the
// appointment exactly as it is stored, so running them twice is harmless.

const ESTADO_HOJA: Record<Appointment['status'], string> = {
  confirmada: 'Confirmada',
  reprogramada: 'Reprogramada',
  cancelada: 'Cancelada',
  completada: 'Completada',
  ausente: 'No se presentó',
};

export const ANONYMOUS = '[borrado]';

// Google accepts client-chosen event ids made of base32hex characters; a UUID without dashes is one.
// Deriving it from the appointment makes a retried "create" find the event instead of duplicating it.
export const eventIdFor = (appointmentId: string) => appointmentId.replace(/-/g, '');

export function calendarFor(tenant: TenantConfig, cita: Appointment): string {
  if (cita.calendarId) return cita.calendarId;
  const pro = tenant.profesionales.find((p) => p.id === cita.professionalId);
  return pro?.calendar_id || tenant.google.calendar_id;
}

export function eventFor(tenant: TenantConfig, cita: Appointment): EventInput & { cancelled: boolean } {
  const zone = tenant.zona_horaria;
  const cancelled = cita.status === 'cancelada';
  const pending = cita.pendingConfirmation ? ' (pendiente de confirmar)' : '';
  const phone = cita.phone === ANONYMOUS ? ANONYMOUS : `+${cita.phone}`;
  return {
    summary: `${cancelled ? '[CANCELADA] ' : ''}${cita.serviceName} — ${cita.clientName}${pending}`,
    location: cita.address || cita.locationName,
    description: [`Teléfono: ${phone}`, cita.notes && `Notas: ${cita.notes}`, `ID cita: ${cita.code}`]
      .filter(Boolean)
      .join('\n'),
    start: DateTime.fromISO(cita.start).setZone(zone).toISO()!,
    end: DateTime.fromISO(cita.end).setZone(zone).toISO()!,
    timeZone: zone,
    cancelled,
  };
}

export function sheetRow(tenant: TenantConfig, cita: Appointment): string[] {
  const local = (iso: string) =>
    DateTime.fromISO(iso).setZone(tenant.zona_horaria).toFormat('dd/MM/yyyy HH:mm');
  return [
    cita.code,
    local(cita.createdAt),
    cita.clientName,
    cita.phone === ANONYMOUS ? cita.phone : `+${cita.phone}`,
    cita.serviceName,
    cita.professionalName ?? '',
    cita.locationName,
    cita.address,
    local(cita.start),
    local(cita.end),
    cita.pendingConfirmation ? 'Pendiente de confirmar' : ESTADO_HOJA[cita.status],
    cita.notes,
  ];
}

// Writes only the projection columns: never bumps the version, so it cannot clash with panel edits.
async function markProjected(db: Executor, id: string, patch: Partial<typeof appointments.$inferInsert>) {
  await db.update(appointments).set(patch).where(eq(appointments.id, id));
}

export async function projectToCalendar(
  db: Executor,
  google: Google,
  tenant: TenantConfig,
  cita: Appointment,
) {
  const calendarId = calendarFor(tenant, cita);
  if (!calendarId) return;
  const ev = eventFor(tenant, cita);
  if (cita.calendarEventId) {
    await google.calendar.updateEvent(calendarId, cita.calendarEventId, ev);
    return;
  }
  const eventId = await google.calendar.createEvent(calendarId, ev, eventIdFor(cita.id));
  await markProjected(db, cita.id, { calendarId, calendarEventId: eventId });
}

export async function projectToSheets(db: Executor, google: Google, tenant: TenantConfig, cita: Appointment) {
  if (!tenant.google.spreadsheet_id) return;
  const target = { spreadsheetId: tenant.google.spreadsheet_id, tab: tenant.google.pestana };
  await google.sheets.upsertRow(target, cita.code, sheetRow(tenant, cita));
  await markProjected(db, cita.id, { sheetSyncedAt: nowIso() });
}
