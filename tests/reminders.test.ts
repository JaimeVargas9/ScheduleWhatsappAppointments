import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { BookingService } from '../src/booking/service.js';
import { saveTenant } from '../src/db/repos.js';
import { reminders } from '../src/db/schema.js';
import { ReminderWorker, reminderText, rescheduleTenantReminders } from '../src/reminders/reminders.js';
import type { TenantConfig } from '../src/tenants/schema.js';
import type { NotifyResult } from '../src/whatsapp/inbound.js';
import { SendQueue } from '../src/whatsapp/send-queue.js';
import { fakeGoogle } from './fakes.js';
import { exampleTenant, testDb } from './helpers.js';

const TZ = 'Europe/Madrid';
const at = (iso: string) => DateTime.fromISO(iso, { zone: TZ });

async function setup(recordatorios: Partial<TenantConfig['recordatorios']> = {}) {
  const base = exampleTenant();
  const tenant = {
    ...base,
    recordatorios: { ...base.recordatorios, activo: true, horas_antes: 24, ...recordatorios },
  };
  const db = await testDb(tenant);
  const clock = { now: at('2026-10-27T08:00') };
  const booking = new BookingService(db, fakeGoogle().google, () => clock.now);
  const sent: { phone: string; text: string }[] = [];
  const result: { value: NotifyResult } = { value: { sent: true } };
  const worker = new ReminderWorker(
    db,
    async () => tenant,
    async (_t, phone, text) => {
      if (result.value.sent) sent.push({ phone, text });
      return result.value;
    },
    { now: () => clock.now.toJSDate() },
  );
  const book = async (start: string, phone = '34600111222') => {
    const r = await booking.create(tenant, {
      service: tenant.servicios[0]!,
      location: tenant.ubicaciones[0]!,
      phone,
      clientName: 'Ana López',
      start: at(start),
    });
    if (!r.creada) throw new Error('debería crearse');
    return r.cita;
  };
  const rows = () => db.select().from(reminders);
  return { db, tenant, clock, booking, worker, sent, result, book, rows };
}

describe('recordatorios de cita', () => {
  it('se programa al reservar y sale a su hora con la plantilla, una sola vez', async () => {
    const s = await setup();
    const cita = await s.book('2026-10-29T10:00');
    const [r] = await s.rows();
    expect(r).toMatchObject({ status: 'pendiente', sendAt: '2026-10-28T09:00:00.000Z' });

    s.clock.now = at('2026-10-28T09:59');
    expect(await s.worker.runOnce()).toBe(0);
    s.clock.now = at('2026-10-28T10:00');
    expect(await s.worker.runOnce()).toBe(1);
    expect(await s.worker.runOnce()).toBe(0);
    expect(s.sent).toEqual([
      {
        phone: '34600111222',
        text: 'Hola Ana, te recordamos tu cita de Reunión inicial gratuita el jueves 29/10/2026 a las 10:00 (Videollamada). Si todo está bien, responde CONFIRMAR; si no puedes venir, responde CANCELAR.',
      },
    ]);
    expect((await s.rows())[0]).toMatchObject({ status: 'enviado', attempts: 1 });
    expect(reminderText(s.tenant, cita)).not.toContain('{{');
  });

  it('se cancela si la cita se cancela y se reprograma si se mueve', async () => {
    const s = await setup();
    const a = await s.book('2026-10-29T10:00');
    const b = await s.book('2026-10-29T12:00', '34611222333');
    await s.booking.cancel(s.tenant, a);
    await s.booking.reschedule(s.tenant, b, at('2026-10-30T16:00'));
    const rows = await s.rows();
    expect(rows.map((r) => [r.appointmentId === a.id ? 'a' : 'b', r.status, r.sendAt])).toEqual([
      ['a', 'cancelado', '2026-10-28T09:00:00.000Z'],
      ['b', 'cancelado', '2026-10-28T11:00:00.000Z'],
      ['b', 'pendiente', '2026-10-29T15:00:00.000Z'],
    ]);
    s.clock.now = at('2026-10-29T16:00');
    await s.worker.runOnce();
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.text).toContain('viernes 30/10/2026 a las 16:00');
  });

  it('no se programa si la cita es demasiado pronto o los recordatorios están apagados', async () => {
    const soon = await setup({ horas_antes: 72 });
    await soon.book('2026-10-29T10:00');
    expect(await soon.rows()).toEqual([]);
    const off = await setup({ activo: false });
    await off.book('2026-10-29T10:00');
    expect(await off.rows()).toEqual([]);
  });

  it('si WhatsApp no está conectado reintenta y a los 3 intentos lo marca como fallido', async () => {
    const s = await setup();
    await s.book('2026-10-29T10:00');
    s.result.value = { sent: false, reason: 'el WhatsApp del negocio no está conectado' };
    s.clock.now = at('2026-10-28T10:00');
    for (let i = 0; i < 4; i++) await s.worker.runOnce();
    expect((await s.rows())[0]).toMatchObject({ status: 'fallido', attempts: 3 });
  });

  it('al cambiar la configuración del negocio se recolocan los pendientes', async () => {
    const s = await setup();
    await s.book('2026-10-30T10:00');
    const changed = { ...s.tenant, recordatorios: { ...s.tenant.recordatorios, horas_antes: 2 } };
    await saveTenant(s.db, changed);
    await rescheduleTenantReminders(s.db, changed, s.clock.now.toJSDate());
    const pending = (await s.rows()).filter((r) => r.status === 'pendiente');
    expect(pending.map((r) => r.sendAt)).toEqual(['2026-10-30T07:00:00.000Z']);
  });
});

describe('cola de envíos automáticos (NEG-02)', () => {
  it('espacia los envíos de un negocio con un mínimo más jitter y respeta el máximo por hora', async () => {
    let now = 0;
    const waits: number[] = [];
    const q = new SendQueue({
      minGapMs: 1000,
      jitterMs: 500,
      maxPerHour: 3,
      now: () => now,
      random: () => 0.5,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
    });
    const order: number[] = [];
    await Promise.all([1, 2, 3].map((i) => q.run('a', async () => void order.push(i))));
    expect(order).toEqual([1, 2, 3]);
    expect(waits).toEqual([1250, 1250]);
    await expect(q.run('a', async () => 'x')).rejects.toThrow(/máximo de mensajes automáticos/);
    expect(await q.run('b', async () => 'otro negocio')).toBe('otro negocio');
    now += 3_600_001;
    expect(await q.run('a', async () => 'ok')).toBe('ok');
  });
});
