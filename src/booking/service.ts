import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { DateTime } from 'luxon';
import type { Db, Executor } from '../db/client.js';
import {
  addLog,
  appointmentsInRange,
  getAppointment,
  getAppointmentByCode,
  insertAppointment,
  updateAppointment,
} from '../db/repos.js';
import { tenants, type Appointment } from '../db/schema.js';
import type { Google } from '../google/index.js';
import {
  comprobarHueco,
  huecosEnRango,
  type Busy,
  type Hueco,
  type Resource,
  type SlotContext,
} from '../scheduling/slots.js';
import { recordMetric } from '../db/metrics.js';
import { cancelReminders, scheduleReminder } from '../reminders/reminders.js';
import { enqueueSync } from '../sync/outbox.js';
import type { Profesional, Servicio, TenantConfig, Ubicacion } from '../tenants/schema.js';
import { ConflictError, NotFoundError } from '../util/errors.js';
import { log } from '../util/log.js';

export type Clock = () => DateTime;

export type SlotRequest = {
  service: Servicio;
  location: Ubicacion;
  professional?: Profesional;
};

export type BookingResult =
  | { creada: true; cita: Appointment }
  | { creada: false; motivo: string; detalle: string; alternativas: Omit<Hueco, 'recurso'>[] };

export function newAppointmentCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return 'C-' + [...randomBytes(6)].map((b) => alphabet[b % alphabet.length]).join('');
}

const publicHueco = ({ inicio, texto }: Hueco) => ({ inicio, texto });

function subtract(busy: Busy[], hole: Busy | undefined): Busy[] {
  if (!hole) return busy;
  return busy.flatMap((b) => {
    if (b.end <= hole.start || b.start >= hole.end) return [b];
    const parts: Busy[] = [];
    if (b.start < hole.start) parts.push({ start: b.start, end: hole.start });
    if (b.end > hole.end) parts.push({ start: hole.end, end: b.end });
    return parts;
  });
}

export class BookingService {
  constructor(
    private db: Db,
    private google: Google,
    private clock: Clock = () => DateTime.now(),
    // Runs after every committed change; in production it wakes the sync worker up.
    private afterCommit: () => unknown = () => undefined,
  ) {}

  now(tenant: TenantConfig): DateTime {
    return this.clock().setZone(tenant.zona_horaria);
  }

  private iso(): string {
    return this.clock().toUTC().toISO()!;
  }

  private professionalsFor(
    tenant: TenantConfig,
    service: Servicio,
    professional?: Profesional,
  ): (Profesional | null)[] {
    if (professional) return [professional];
    const pros = tenant.profesionales.filter((p) => p.servicios.includes(service.id));
    return pros.length ? pros : [null];
  }

  // Busy blocks of hand-made events. If Google is down the booking goes on with what MySQL knows:
  // the client must never see a failure because of Google.
  private async googleBusy(tenant: TenantConfig, calendarIds: string[], from: DateTime, to: DateTime) {
    if (!calendarIds.length) return {};
    try {
      return await this.google.calendar.freeBusy(calendarIds, from.toJSDate(), to.toJSDate());
    } catch (e) {
      log.warn({ tenant: tenant.id, err: (e as Error).message }, 'Calendar no responde: se usa solo MySQL');
      await addLog(this.db, 'warn', 'calendar_no_disponible', tenant.id, { error: (e as Error).message });
      return {};
    }
  }

  // ponytail: when rescheduling, the old appointment's interval is cut out of Google busy blocks; an unrelated event at exactly the same time would be freed too.
  private async context(
    db: Executor,
    tenant: TenantConfig,
    req: SlotRequest,
    ignore?: Appointment,
  ): Promise<SlotContext> {
    const now = this.now(tenant);
    const from = now.startOf('day');
    const to = now.plus({ days: tenant.reglas.max_dias_vista + 1 }).endOf('day');
    const pros = this.professionalsFor(tenant, req.service, req.professional);
    const calendarIds = [
      ...new Set([tenant.google.calendar_id, ...pros.map((p) => p?.calendar_id ?? '')].filter(Boolean)),
    ];
    const google = await this.googleBusy(tenant, calendarIds, from, to);
    const hole = ignore ? { start: Date.parse(ignore.start), end: Date.parse(ignore.end) } : undefined;
    const appts = (
      await appointmentsInRange(db, tenant.id, from.toUTC().toISO()!, to.toUTC().toISO()!, false)
    ).filter((a) => a.id !== ignore?.id);

    const resources: Resource[] = pros.map((p) => {
      const sharedCalendar = subtract(google[tenant.google.calendar_id] ?? [], hole);
      const ownCalendar = p?.calendar_id ? subtract(google[p.calendar_id] ?? [], hole) : [];
      const dbBusy = appts
        .filter((a) => !p || a.professionalId === p.id || !a.professionalId)
        .map((a) => ({ start: Date.parse(a.start), end: Date.parse(a.end) }));
      return { id: p?.id ?? null, busy: [...(p?.calendar_id ? ownCalendar : sharedCalendar), ...dbBusy] };
    });
    return { tenant, service: req.service, location: req.location, resources, now };
  }

  async check(tenant: TenantConfig, req: SlotRequest, start: DateTime, ignore?: Appointment) {
    return comprobarHueco(await this.context(this.db, tenant, req, ignore), start);
  }

  async list(tenant: TenantConfig, req: SlotRequest, from: DateTime, to: DateTime, ignore?: Appointment) {
    return huecosEnRango(await this.context(this.db, tenant, req, ignore), from, to);
  }

  requestFor(tenant: TenantConfig, cita: Appointment): SlotRequest {
    const service = tenant.servicios.find((s) => s.id === cita.serviceId);
    const location = tenant.ubicaciones.find((u) => u.id === cita.locationId);
    if (!service || !location)
      throw new ConflictError('El servicio o la ubicación de esta cita ya no existen.');
    return {
      service,
      location,
      professional: tenant.profesionales.find((p) => p.id === cita.professionalId),
    };
  }

  // One booking at a time per business, across processes: the tenant row is locked for the whole
  // check-then-insert. READ COMMITTED makes the overlap query see what the previous holder committed.
  private locked<T>(tenantId: string, fn: (tx: Executor) => Promise<T>): Promise<T> {
    return this.db.transaction(
      async (tx) => {
        await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId)).for('update');
        return fn(tx);
      },
      { isolationLevel: 'read committed' },
    );
  }

  private async fresh(tx: Executor, cita: Appointment): Promise<Appointment> {
    const current = await getAppointment(tx, cita.tenantId, cita.id);
    if (!current) throw new NotFoundError('Cita no encontrada');
    if (current.version !== cita.version)
      throw new ConflictError('La cita ha cambiado mientras la editabas. Vuelve a cargarla.');
    return current;
  }

  async create(
    tenant: TenantConfig,
    input: SlotRequest & { phone: string; clientName: string; start: DateTime; notes?: string },
  ): Promise<BookingResult> {
    const result = await this.locked(tenant.id, async (tx): Promise<BookingResult> => {
      const r = comprobarHueco(await this.context(tx, tenant, input), input.start);
      if (!r.libre)
        return {
          creada: false,
          motivo: r.motivo,
          detalle: r.detalle,
          alternativas: r.alternativas.map(publicHueco),
        };

      const professional = r.recurso ? tenant.profesionales.find((p) => p.id === r.recurso) : undefined;
      const start = DateTime.fromISO(r.inicio, { zone: tenant.zona_horaria });
      const cita: Appointment = {
        id: randomUUID(),
        code: newAppointmentCode(),
        tenantId: tenant.id,
        phone: input.phone,
        clientName: input.clientName,
        serviceId: input.service.id,
        serviceName: input.service.nombre,
        professionalId: professional?.id ?? null,
        professionalName: professional?.nombre ?? null,
        locationId: input.location.id,
        locationName: input.location.nombre,
        address: input.location.tipo === 'presencial' ? input.location.direccion : '',
        start: start.toUTC().toISO()!,
        end: start.plus({ minutes: input.service.duracion_min }).toUTC().toISO()!,
        status: 'confirmada',
        notes: input.notes ?? '',
        calendarId: professional?.calendar_id || tenant.google.calendar_id || null,
        calendarEventId: null,
        sheetSyncedAt: null,
        pendingConfirmation: false,
        version: 1,
        createdAt: this.iso(),
        updatedAt: this.iso(),
        cancelledAt: null,
      };
      await insertAppointment(tx, cita);
      await enqueueSync(tx, tenant, cita, 'create');
      await scheduleReminder(tx, tenant, cita, this.clock().toJSDate());
      await recordMetric(tx, tenant.id, 'cita_creada');
      await addLog(tx, 'info', 'cita_creada', tenant.id, { id: cita.code, inicio: cita.start });
      return { creada: true, cita };
    });
    if (result.creada) await this.afterCommit();
    return result;
  }

  async cancel(tenant: TenantConfig, cita: Appointment): Promise<Appointment> {
    const updated = await this.locked(tenant.id, async (tx) => {
      const current = await this.fresh(tx, cita);
      const patch = { status: 'cancelada' as const, pendingConfirmation: false, cancelledAt: this.iso() };
      await updateAppointment(tx, current, patch);
      const updated = { ...current, ...patch, version: current.version + 1 };
      await enqueueSync(tx, tenant, updated, 'cancel');
      await cancelReminders(tx, cita.id);
      await recordMetric(tx, tenant.id, 'cita_cancelada');
      await addLog(tx, 'info', 'cita_cancelada', tenant.id, { id: cita.code });
      return updated;
    });
    await this.afterCommit();
    return updated;
  }

  async reschedule(
    tenant: TenantConfig,
    cita: Appointment,
    newStart: DateTime,
    opts: { byBusiness?: boolean } = {},
  ): Promise<BookingResult> {
    const result = await this.locked(tenant.id, async (tx): Promise<BookingResult> => {
      const current = await this.fresh(tx, cita);
      const req = this.requestFor(tenant, current);
      const r = comprobarHueco(await this.context(tx, tenant, req, current), newStart);
      if (!r.libre)
        return {
          creada: false,
          motivo: r.motivo,
          detalle: r.detalle,
          alternativas: r.alternativas.map(publicHueco),
        };

      const start = DateTime.fromISO(r.inicio, { zone: tenant.zona_horaria });
      const patch = {
        start: start.toUTC().toISO()!,
        end: start.plus({ minutes: req.service.duracion_min }).toUTC().toISO()!,
        status: 'reprogramada' as const,
        pendingConfirmation: !!opts.byBusiness,
      };
      await updateAppointment(tx, current, patch);
      const updated = { ...current, ...patch, version: current.version + 1 };
      await enqueueSync(tx, tenant, updated, 'update');
      await scheduleReminder(tx, tenant, updated, this.clock().toJSDate());
      await recordMetric(tx, tenant.id, 'cita_reprogramada');
      const event = opts.byBusiness ? 'cita_cambiada_por_negocio' : 'cita_reprogramada';
      await addLog(tx, 'info', event, tenant.id, { id: cita.code, inicio: patch.start });
      return { creada: true, cita: updated };
    });
    if (result.creada) await this.afterCommit();
    return result;
  }

  async confirm(
    tenant: TenantConfig,
    cita: Appointment,
    opts: { byClient?: boolean } = { byClient: true },
  ): Promise<Appointment> {
    const updated = await this.locked(tenant.id, async (tx) => {
      const current = await this.fresh(tx, cita);
      await updateAppointment(tx, current, { pendingConfirmation: false });
      const updated = { ...current, pendingConfirmation: false, version: current.version + 1 };
      await enqueueSync(tx, tenant, updated, 'update');
      if (opts.byClient)
        await addLog(tx, 'info', 'cita_confirmada_por_cliente', tenant.id, { id: cita.code });
      return updated;
    });
    await this.afterCommit();
    return updated;
  }

  // After the appointment: did the client come? (NEG-01 counts no-shows.)
  async markAttendance(tenant: TenantConfig, cita: Appointment, status: 'completada' | 'ausente') {
    const updated = await this.locked(tenant.id, async (tx) => {
      const current = await this.fresh(tx, cita);
      if (current.status === 'cancelada') throw new ConflictError('La cita está cancelada');
      if (Date.parse(current.start) > this.clock().toMillis())
        throw new ConflictError('La cita todavía no ha empezado');
      await updateAppointment(tx, current, { status, pendingConfirmation: false });
      const updated = { ...current, status, pendingConfirmation: false, version: current.version + 1 };
      await enqueueSync(tx, tenant, updated, 'update');
      await cancelReminders(tx, cita.id);
      if (status === 'ausente') await recordMetric(tx, tenant.id, 'ausencia');
      return updated;
    });
    await this.afterCommit();
    return updated;
  }

  async findForClient(tenant: TenantConfig, phone: string, code: string): Promise<Appointment> {
    const cita = await getAppointmentByCode(this.db, tenant.id, code.trim().toUpperCase());
    if (!cita || cita.phone !== phone)
      throw new NotFoundError(`No existe ninguna cita ${code} de este cliente. Usa ver_citas_cliente.`);
    if (cita.status === 'cancelada') throw new ConflictError(`La cita ${code} ya está cancelada.`);
    return cita;
  }
}
