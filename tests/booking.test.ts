import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { BookingService } from '../src/booking/service.js';
import { closeDb, migrateWithLock, openDb } from '../src/db/client.js';
import { appointmentsInRange, getAppointment, listLogs } from '../src/db/repos.js';
import { fromMysqlDatetime, toMysqlDatetime } from '../src/db/schema.js';
import { fakeGoogle } from './fakes.js';
import { createTestDatabase, exampleTenant, testDb, testDbConfig } from './helpers.js';

const at = (iso: string) => DateTime.fromISO(iso, { zone: 'Europe/Madrid' });
const clock = () => at('2026-10-27T08:00');

async function setup() {
  const tenant = exampleTenant({ google: { calendar_id: 'cal', spreadsheet_id: 'sheet', pestana: 'Citas' } });
  const db = await testDb(tenant);
  const g = fakeGoogle();
  const input = (phone: string) => ({
    service: tenant.servicios[0]!,
    location: tenant.ubicaciones[0]!,
    phone,
    clientName: `Cliente ${phone}`,
    start: at('2026-10-29T10:00'),
  });
  return { tenant, db, ...g, booking: new BookingService(db, g.google, clock), input };
}

describe('reservas en MySQL', () => {
  it('N reservas simultáneas al mismo hueco desde dos procesos: solo una se confirma', async () => {
    const s = await setup();
    const other = await openDb(testDbConfig(), { migrate: false });
    try {
      const second = new BookingService(other, s.google, clock);
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          (i % 2 ? second : s.booking).create(s.tenant, s.input(`3460000000${i}`)),
        ),
      );
      expect(results.filter((r) => r.creada)).toHaveLength(1);
      expect(results.filter((r) => !r.creada).every((r) => !r.creada && r.motivo === 'ocupado')).toBe(true);
      const stored = await appointmentsInRange(
        s.db,
        s.tenant.id,
        '2026-10-29T00:00:00Z',
        '2026-10-30T00:00:00Z',
      );
      expect(stored).toHaveLength(1);
    } finally {
      await closeDb(other);
    }
  });

  it('guarda las fechas en UTC con milisegundos y las devuelve en ISO', async () => {
    expect(toMysqlDatetime('2026-10-29T10:00:00.000+01:00')).toBe('2026-10-29 09:00:00.000');
    expect(fromMysqlDatetime('2026-10-29 09:00:00.000')).toBe('2026-10-29T09:00:00.000Z');
    const s = await setup();
    const r = await s.booking.create(s.tenant, s.input('34600111222'));
    if (!r.creada) throw new Error('debería crearse');
    const stored = await getAppointment(s.db, s.tenant.id, r.cita.id);
    expect(stored).toMatchObject({ start: '2026-10-29T09:00:00.000Z', end: '2026-10-29T09:30:00.000Z' });
    expect(stored!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(stored!.code).toMatch(/^C-[A-Z0-9]{6}$/);
  });

  it('rechaza cambiar una cita con una versión antigua (control de concurrencia)', async () => {
    const s = await setup();
    const r = await s.booking.create(s.tenant, s.input('34600111222'));
    if (!r.creada) throw new Error('debería crearse');
    await s.booking.reschedule(s.tenant, r.cita, at('2026-10-30T10:00'));
    await expect(s.booking.cancel(s.tenant, r.cita)).rejects.toThrow(/ha cambiado/);
  });

  it('si Google Calendar no responde, la reserva sigue adelante con los datos de MySQL', async () => {
    const s = await setup();
    s.calendar.freeBusy = async () => {
      throw new Error('503 Service Unavailable');
    };
    const r = await s.booking.create(s.tenant, s.input('34600111222'));
    expect(r.creada).toBe(true);
    expect((await listLogs(s.db, s.tenant.id)).map((l) => l.event)).toContain('calendar_no_disponible');
  });

  it('dos procesos que arrancan a la vez migran una sola vez (GET_LOCK)', async () => {
    await createTestDatabase('test_migrate_lock');
    const [a, b] = await Promise.all([
      openDb(testDbConfig('test_migrate_lock'), { migrate: false }),
      openDb(testDbConfig('test_migrate_lock'), { migrate: false }),
    ]);
    try {
      await Promise.all([migrateWithLock(a), migrateWithLock(b)]);
      const [rows] = await a.$client.query('SELECT COUNT(*) AS n FROM __drizzle_migrations');
      expect((rows as { n: number }[])[0]!.n).toBeGreaterThan(0);
    } finally {
      await Promise.all([closeDb(a), closeDb(b)]);
    }
  });
});
