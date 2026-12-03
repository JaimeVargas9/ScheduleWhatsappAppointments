import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { allAppointments } from '../db/repos.js';
import { appointments, type Appointment } from '../db/schema.js';
import type { CalendarEvent } from '../google/calendar.js';
import type { Google } from '../google/index.js';
import type { TenantConfig } from '../tenants/schema.js';
import { enqueueSync } from './outbox.js';
import { calendarFor, eventFor, eventIdFor, sheetRow } from './project.js';

// Compares MySQL with Calendar and Sheets and, unless it is a dry run, makes Google match MySQL:
// missing or outdated entries get a sync job, orphan events created by the bot are deleted.

export type ReconcileReport = {
  tenant: string;
  dryRun: boolean;
  calendar: { faltan: string[]; desfasadas: string[]; huerfanos: string[] };
  sheets: { faltan: string[]; desfasadas: string[]; huerfanas: string[] };
  errores: string[];
  encolados: number;
  eventosBorrados: number;
};

const CODE = /^C-[A-Z0-9]{6}$/;
const CODE_IN_DESCRIPTION = /ID cita: (C-[A-Z0-9]{6})/;
const DAY = 86_400_000;

const sameInstant = (a: string, b: string) => Date.parse(a) === Date.parse(b);
const padRow = (r: string[]) => Array.from({ length: 12 }, (_, i) => r[i] ?? '');

function calendarDiff(tenant: TenantConfig, cita: Appointment, ev: CalendarEvent | undefined) {
  if (!ev) return 'falta';
  const want = eventFor(tenant, cita);
  const same =
    ev.summary === want.summary &&
    sameInstant(ev.start, want.start) &&
    sameInstant(ev.end, want.end) &&
    ev.transparent === want.cancelled;
  return same ? null : 'desfasada';
}

export async function reconcile(
  db: Db,
  google: Google,
  tenant: TenantConfig,
  opts: { dryRun: boolean; now?: Date },
): Promise<ReconcileReport> {
  const now = (opts.now ?? new Date()).getTime();
  const report: ReconcileReport = {
    tenant: tenant.id,
    dryRun: opts.dryRun,
    calendar: { faltan: [], desfasadas: [], huerfanos: [] },
    sheets: { faltan: [], desfasadas: [], huerfanas: [] },
    errores: [],
    encolados: 0,
    eventosBorrados: 0,
  };
  const citas = await allAppointments(db, tenant.id);
  const fix = new Map<string, { cita: Appointment; targets: Set<'calendar' | 'sheets'> }>();
  const needs = (cita: Appointment, target: 'calendar' | 'sheets') => {
    const entry = fix.get(cita.id) ?? { cita, targets: new Set() };
    entry.targets.add(target);
    fix.set(cita.id, entry);
  };

  // Calendar: only a window around today, the API pages beyond 2500 events.
  const from = new Date(now - 30 * DAY);
  const to = new Date(now + 400 * DAY);
  const inWindow = citas.filter(
    (c) => Date.parse(c.end) >= from.getTime() && Date.parse(c.start) <= to.getTime(),
  );
  const calendars = new Map<string, Appointment[]>();
  for (const c of inWindow) {
    const id = calendarFor(tenant, c);
    if (id) calendars.set(id, [...(calendars.get(id) ?? []), c]);
  }
  if (tenant.google.calendar_id && !calendars.has(tenant.google.calendar_id))
    calendars.set(tenant.google.calendar_id, []);
  const known = new Set(citas.map((c) => c.calendarEventId ?? eventIdFor(c.id)));
  for (const [calendarId, list] of calendars) {
    let events: CalendarEvent[];
    try {
      events = await google.calendar.listEvents(calendarId, from, to);
    } catch (e) {
      report.errores.push(`Calendar ${calendarId}: ${(e as Error).message}`);
      continue;
    }
    const byId = new Map(events.map((e) => [e.id, e]));
    for (const cita of list) {
      const diff = calendarDiff(tenant, cita, byId.get(cita.calendarEventId ?? eventIdFor(cita.id)));
      if (!diff) continue;
      (diff === 'falta' ? report.calendar.faltan : report.calendar.desfasadas).push(cita.code);
      needs(cita, 'calendar');
    }
    for (const ev of events) {
      if (known.has(ev.id) || !CODE_IN_DESCRIPTION.test(ev.description)) continue;
      report.calendar.huerfanos.push(`${ev.id} (${ev.description.match(CODE_IN_DESCRIPTION)![1]})`);
      if (!opts.dryRun) {
        await google.calendar.deleteEvent(calendarId, ev.id);
        report.eventosBorrados++;
      }
    }
  }

  if (tenant.google.spreadsheet_id) {
    try {
      const rows = await google.sheets.readAll({
        spreadsheetId: tenant.google.spreadsheet_id,
        tab: tenant.google.pestana,
      });
      const byCode = new Map<string, string[]>();
      for (const r of rows.slice(1)) if (r[0] && !byCode.has(r[0])) byCode.set(r[0], r);
      const codes = new Set(citas.map((c) => c.code));
      for (const cita of citas) {
        const row = byCode.get(cita.code);
        if (row && padRow(row).join('\u0000') === padRow(sheetRow(tenant, cita)).join('\u0000')) continue;
        (row ? report.sheets.desfasadas : report.sheets.faltan).push(cita.code);
        needs(cita, 'sheets');
      }
      // Rows are never deleted (that would shift the business' formulas): they are only reported.
      report.sheets.huerfanas = [...byCode.keys()].filter((c) => CODE.test(c) && !codes.has(c));
    } catch (e) {
      report.errores.push(`Sheets: ${(e as Error).message}`);
    }
  }

  if (!opts.dryRun) {
    for (const { cita, targets } of fix.values()) {
      // An event deleted by hand is recreated with the appointment's own id.
      if (report.calendar.faltan.includes(cita.code) && cita.calendarEventId) {
        await db.update(appointments).set({ calendarEventId: null }).where(eq(appointments.id, cita.id));
        cita.calendarEventId = null;
      }
      await enqueueSync(db, tenant, cita, 'update', [...targets]);
      report.encolados += targets.size;
    }
  }
  return report;
}
