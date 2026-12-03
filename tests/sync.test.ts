import { eq } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { BookingService } from '../src/booking/service.js';
import { getAppointment, listLogs } from '../src/db/repos.js';
import { syncJobs } from '../src/db/schema.js';
import { googleCalendar, type CalendarApi } from '../src/google/calendar.js';
import { retryFailed, syncCounts, syncStates } from '../src/sync/outbox.js';
import { reconcile } from '../src/sync/reconcile.js';
import { backoffMs, SyncWorker } from '../src/sync/worker.js';
import { fakeGoogle } from './fakes.js';
import { exampleTenant, testDb } from './helpers.js';

const at = (iso: string) => DateTime.fromISO(iso, { zone: 'Europe/Madrid' });
const quota = () => Object.assign(new Error('Quota exceeded'), { code: 429 });
const outage = () => Object.assign(new Error('503 Service Unavailable'), { code: 503 });

async function setup(opts: { maxAttempts?: number } = {}) {
  const tenant = exampleTenant({ google: { calendar_id: 'cal', spreadsheet_id: 'sheet', pestana: 'Citas' } });
  const db = await testDb(tenant);
  const g = fakeGoogle();
  // Jobs are due from the moment MySQL stores them, so the worker's clock starts at the real now.
  const start = new Date(Date.now() + 1000);
  const clock = { now: start };
  const failed: string[] = [];
  const worker = new SyncWorker(db, g.google, {
    now: () => clock.now,
    random: () => 0.5,
    maxAttempts: opts.maxAttempts ?? 5,
    onFailed: (job) => failed.push(`${job.target}:${job.payload.code}`),
  });
  const booking = new BookingService(db, g.google, () => at('2026-10-27T08:00'));
  const later = (ms: number) => (clock.now = new Date(clock.now.getTime() + ms));
  let n = 0;
  const book = async (hour = 10) => {
    const r = await booking.create(tenant, {
      service: tenant.servicios[0]!,
      location: tenant.ubicaciones[0]!,
      phone: `3460011122${n++}`,
      clientName: 'Ana',
      start: at(`2026-10-29T${String(hour).padStart(2, '0')}:00`),
    });
    if (!r.creada) throw new Error('debería crearse');
    return r.cita;
  };
  return { tenant, db, ...g, worker, booking, book, later, failed, start };
}

const jobsOf = (db: Awaited<ReturnType<typeof testDb>>, appointmentId: string) =>
  db.select().from(syncJobs).where(eq(syncJobs.appointmentId, appointmentId));

describe('outbox hacia Google', () => {
  it('la cita se guarda aunque Google falle y se refleja cuando vuelve, con reintentos', async () => {
    const s = await setup();
    const real = s.calendar.createEvent.bind(s.calendar);
    let failures = 2;
    s.calendar.createEvent = async (...args) => {
      if (failures-- > 0) throw outage();
      return real(...args);
    };
    const cita = await s.book();
    expect(await getAppointment(s.db, s.tenant.id, cita.id)).toBeDefined();

    expect(await s.worker.runOnce()).toBe(2); // calendar fails, sheets works
    expect(await s.worker.runOnce()).toBe(0); // the retry is not due yet
    expect((await syncStates(s.db, [cita.id])).get(cita.id)).toBe('pendiente');
    s.later(10_000);
    await s.worker.runOnce();
    s.later(20_000);
    await s.worker.runOnce();
    expect(s.calendar.events.size).toBe(1);
    expect((await getAppointment(s.db, s.tenant.id, cita.id))!.calendarEventId).toBe(
      cita.id.replace(/-/g, ''),
    );
    expect(await syncStates(s.db, [cita.id])).toEqual(new Map());
    expect(s.sheets.rows.map((r) => r[0])).toEqual(['ID cita', cita.code]);
  });

  it('reintentar un alta que llegó a Google no duplica el evento (idempotencia)', async () => {
    const s = await setup();
    const real = s.calendar.createEvent.bind(s.calendar);
    let lostResponse = true;
    s.calendar.createEvent = async (...args) => {
      const id = await real(...args);
      if (lostResponse) {
        lostResponse = false;
        throw new Error('socket hang up');
      }
      return id;
    };
    await s.book();
    await s.worker.runOnce();
    s.later(60_000);
    await s.worker.runOnce();
    expect(s.calendar.events.size).toBe(1);
  });

  it('el cliente de Calendar convierte un 409 (ya existía) en una actualización', async () => {
    const calls: string[] = [];
    const api = {
      events: {
        insert: async () => {
          calls.push('insert');
          throw Object.assign(new Error('The requested identifier already exists.'), { code: 409 });
        },
        patch: async (p: { requestBody: { status: string } }) =>
          void calls.push(`patch:${p.requestBody.status}`),
      },
    } as unknown as CalendarApi;
    const id = await googleCalendar(api).createEvent(
      'cal',
      { summary: 's', location: '', description: '', start: '', end: '', timeZone: 'UTC' },
      'abc123',
    );
    expect(id).toBe('abc123');
    expect(calls).toEqual(['insert', 'patch:confirmed']);
  });

  it('fallo parcial: Calendar al día y Sheets pendiente', async () => {
    const s = await setup();
    s.sheets.upsertRow = async () => {
      throw outage();
    };
    const cita = await s.book();
    await s.worker.runOnce();
    const jobs = await jobsOf(s.db, cita.id);
    expect(jobs.map((j) => [j.target, j.status])).toEqual([
      ['calendar', 'done'],
      ['sheets', 'pending'],
    ]);
    expect(await syncCounts(s.db, s.tenant.id)).toEqual({ pendientes: 1, fallidos: 0 });
  });

  it('ante un 429 espera al menos un minuto y no sigue con la cola', async () => {
    expect(backoffMs(1, quota(), { baseDelayMs: 5000, maxDelayMs: 3_600_000, random: () => 0 })).toBe(60_000);
    const s = await setup();
    s.calendar.createEvent = async () => {
      throw quota();
    };
    const cita = await s.book();
    await s.book(12);
    expect(await s.worker.runOnce()).toBe(1);
    const [job] = (await jobsOf(s.db, cita.id)).filter((j) => j.target === 'calendar');
    expect(Date.parse(job!.nextAttemptAt) - Date.parse('2026-10-27T08:00:00Z')).toBeGreaterThanOrEqual(
      60_000,
    );
  });

  it('tras N intentos el trabajo queda en fallido, avisa, y "Resincronizar" lo reactiva', async () => {
    const s = await setup({ maxAttempts: 3 });
    s.sheets.upsertRow = async () => {
      throw outage();
    };
    const cita = await s.book();
    for (let i = 0; i < 4; i++) {
      await s.worker.runOnce();
      s.later(3_600_000);
    }
    expect(s.failed).toEqual([`sheets:${cita.code}`]);
    expect((await syncStates(s.db, [cita.id])).get(cita.id)).toBe('error');
    expect((await listLogs(s.db, s.tenant.id)).map((l) => l.event)).toContain('sync_fallido');
    expect(await retryFailed(s.db, s.tenant.id)).toBe(1);
    expect(await syncCounts(s.db, s.tenant.id)).toEqual({ pendientes: 1, fallidos: 0 });
  });

  it('nunca se pierden filas: con fallos intermitentes cada cita acaba exactamente una vez', async () => {
    const s = await setup({ maxAttempts: 50 });
    const real = s.sheets.upsertRow.bind(s.sheets);
    let call = 0;
    s.sheets.upsertRow = async (...args) => {
      if (call++ % 3 === 0) throw outage();
      return real(...args);
    };
    const citas: Awaited<ReturnType<typeof s.book>>[] = [];
    for (const hour of [9, 10, 11, 12, 13, 16, 17, 18]) citas.push(await s.book(hour));
    await s.booking.cancel(s.tenant, citas[0]!);
    await s.booking.reschedule(s.tenant, citas[1]!, at('2026-10-30T10:00'));
    for (let i = 0; i < 30 && (await syncCounts(s.db, s.tenant.id)).pendientes; i++) {
      await s.worker.runOnce();
      s.later(3_600_000);
    }
    const codes = s.sheets.rows.slice(1).map((r) => r[0]);
    expect(codes.sort()).toEqual(citas.map((c) => c.code).sort());
    expect(s.sheets.rows.find((r) => r[0] === citas[0]!.code)![10]).toBe('Cancelada');
    expect(s.sheets.rows.find((r) => r[0] === citas[1]!.code)![8]).toBe('30/10/2026 10:00');
    const event = s.calendar.events.get(citas[0]!.id.replace(/-/g, ''))!;
    expect(event.summary).toMatch(/^\[CANCELADA\]/);
    expect(event.cancelled).toBe(true);
  });

  it('solo un worker procesa a la vez (GET_LOCK) y recupera trabajos a medias', async () => {
    const s = await setup();
    const cita = await s.book();
    await s.db.update(syncJobs).set({ status: 'running' }).where(eq(syncJobs.appointmentId, cita.id));
    const other = new SyncWorker(s.db, s.google, { now: () => s.start });
    const [a, b] = await Promise.all([s.worker.runOnce(), other.runOnce()]);
    expect(a + b).toBe(2);
    expect(Math.min(a, b)).toBe(0);
    expect(s.calendar.events.size).toBe(1);
  });
});

describe('reconciliación (COD-02)', () => {
  it('detecta lo que falta, lo desfasado y lo huérfano; la simulación no toca nada', async () => {
    const s = await setup();
    const a = await s.book(9);
    const b = await s.book(11);
    await s.worker.runOnce();
    s.calendar.events.delete(a.id.replace(/-/g, ''));
    s.sheets.rows = s.sheets.rows.filter((r) => r[0] !== b.code);
    s.sheets.rows.push(['C-ZZZZZZ', ...Array(11).fill('x')]);
    s.calendar.events.get(b.id.replace(/-/g, ''))!.start = '2026-10-29T15:00:00+01:00';
    s.calendar.events.set('orphan1', {
      calendarId: 'cal',
      summary: 'Antigua',
      location: '',
      description: 'ID cita: C-QQQQQQ',
      start: '2026-10-28T10:00:00Z',
      end: '2026-10-28T10:30:00Z',
      timeZone: 'UTC',
    });

    const dry = await reconcile(s.db, s.google, s.tenant, {
      dryRun: true,
      now: new Date('2026-10-27T08:00:00Z'),
    });
    expect(dry.calendar).toEqual({
      faltan: [a.code],
      desfasadas: [b.code],
      huerfanos: ['orphan1 (C-QQQQQQ)'],
    });
    expect(dry.sheets).toEqual({ faltan: [b.code], desfasadas: [], huerfanas: ['C-ZZZZZZ'] });
    expect(dry.encolados).toBe(0);
    expect(s.calendar.events.has('orphan1')).toBe(true);

    const real = await reconcile(s.db, s.google, s.tenant, {
      dryRun: false,
      now: new Date('2026-10-27T08:00:00Z'),
    });
    expect(real.encolados).toBe(3);
    expect(real.eventosBorrados).toBe(1);
    await s.worker.runOnce();
    const again = await reconcile(s.db, s.google, s.tenant, {
      dryRun: true,
      now: new Date('2026-10-27T08:00:00Z'),
    });
    expect(again.calendar).toEqual({ faltan: [], desfasadas: [], huerfanos: [] });
    expect(again.sheets).toEqual({ faltan: [], desfasadas: [], huerfanas: ['C-ZZZZZZ'] });
    expect(s.sheets.rows.find((r) => r[0] === 'C-ZZZZZZ')).toBeDefined();
  });
});
