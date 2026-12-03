import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { Db, Executor } from '../db/client.js';
import { audit, nowIso, type Affected } from '../db/repos.js';
import {
  appointments,
  conversations,
  messages,
  reminders,
  tenants,
  users,
  type Appointment,
} from '../db/schema.js';
import { enqueueSync } from '../sync/outbox.js';
import { ANONYMOUS } from '../sync/project.js';
import type { TenantConfig } from '../tenants/schema.js';
import { maskPhone } from '../util/log.js';

// LEG-03 / UX-01. Personal data is removed from MySQL and, in the same transaction, sync jobs are
// queued that anonymise Calendar and Sheets. The appointment row stays, without personal data, as
// the minimal record those jobs need: if Google is down they retry until it is anonymised there too.

const anonymous = { clientName: ANONYMOUS, phone: ANONYMOUS, notes: '' } as const;

async function anonymiseAppointments(
  tx: Executor,
  tenant: TenantConfig,
  list: Appointment[],
  google: boolean,
) {
  for (const cita of list) {
    await tx
      .update(appointments)
      .set({ ...anonymous, version: cita.version + 1, updatedAt: nowIso() })
      .where(eq(appointments.id, cita.id));
    if (google) await enqueueSync(tx, tenant, { ...cita, ...anonymous }, 'anonymize');
  }
  if (list.length)
    await tx
      .update(reminders)
      .set({ status: 'cancelado', updatedAt: nowIso() })
      .where(
        and(
          inArray(
            reminders.appointmentId,
            list.map((c) => c.id),
          ),
          eq(reminders.status, 'pendiente'),
        ),
      );
}

// Right of access / portability: everything stored about one client, as JSON.
export async function exportClient(db: Executor, tenantId: string, phone: string) {
  const citas = await db
    .select()
    .from(appointments)
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.phone, phone)))
    .orderBy(asc(appointments.start));
  const convs = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.phone, phone)));
  const out = [];
  for (const c of convs) {
    const msgs = await db
      .select({ rol: messages.role, texto: messages.content, fecha: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.conversationId, c.id), ne(messages.role, 'tool')))
      .orderBy(asc(messages.id));
    out.push({
      telefono: c.phone,
      nombre: c.clientName,
      informado_privacidad: c.privacyInformedAt,
      derivada_a_persona: c.handoff,
      resumen: c.summary,
      mensajes: msgs,
    });
  }
  return {
    negocio: tenantId,
    telefono: phone,
    exportado: nowIso(),
    citas: citas.map((c) => ({
      codigo: c.code,
      servicio: c.serviceName,
      modalidad: c.locationName,
      direccion: c.address,
      profesional: c.professionalName,
      inicio: c.start,
      fin: c.end,
      estado: c.status,
      a_nombre_de: c.clientName,
      notas: c.notes,
      creada: c.createdAt,
    })),
    conversaciones: out,
  };
}

export async function eraseClient(db: Db, tenant: TenantConfig, phone: string, actor: string) {
  return db.transaction(async (tx) => {
    const citas = await tx
      .select()
      .from(appointments)
      .where(and(eq(appointments.tenantId, tenant.id), eq(appointments.phone, phone)));
    await anonymiseAppointments(tx, tenant, citas, true);
    const res = (await tx
      .delete(conversations)
      .where(and(eq(conversations.tenantId, tenant.id), eq(conversations.phone, phone)))) as Affected;
    const result = { citas: citas.length, conversaciones: res[0].affectedRows };
    await audit(tx, actor, 'borrado_rgpd', tenant.id, { telefono: maskPhone(phone), ...result });
    return result;
  });
}

// "Dar de baja el negocio": the bot stops, its client data is erased from MySQL and its panel users
// are removed. Calendar and Sheets belong to the business (the controller) and are left as they are:
// export the data first if they need a copy. The row stays (deleted_at) for the audit trail.
export async function offboardTenant(db: Db, tenant: TenantConfig, actor: string) {
  return db.transaction(async (tx) => {
    const citas = await tx.select().from(appointments).where(eq(appointments.tenantId, tenant.id));
    await anonymiseAppointments(tx, tenant, citas, false);
    const convs = (await tx.delete(conversations).where(eq(conversations.tenantId, tenant.id))) as Affected;
    await tx.delete(users).where(eq(users.tenantId, tenant.id));
    await tx
      .update(tenants)
      .set({ config: { ...tenant, activo: false }, deletedAt: nowIso(), updatedAt: nowIso() })
      .where(and(eq(tenants.id, tenant.id), isNull(tenants.deletedAt)));
    const result = { citas: citas.length, conversaciones: convs[0].affectedRows };
    await audit(tx, actor, 'baja_negocio', tenant.id, result);
    return result;
  });
}

export async function exportTenant(db: Executor, tenant: TenantConfig) {
  const phones = new Set<string>();
  for (const c of await db
    .select({ phone: conversations.phone })
    .from(conversations)
    .where(eq(conversations.tenantId, tenant.id)))
    phones.add(c.phone);
  for (const a of await db
    .select({ phone: appointments.phone })
    .from(appointments)
    .where(eq(appointments.tenantId, tenant.id)))
    if (a.phone !== ANONYMOUS) phones.add(a.phone);
  const clientes = [];
  for (const phone of phones) clientes.push(await exportClient(db, tenant.id, phone));
  return { negocio: tenant, exportado: nowIso(), clientes };
}
