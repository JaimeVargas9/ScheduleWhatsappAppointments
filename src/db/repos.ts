import { and, asc, desc, eq, gt, gte, isNull, lt, ne, sql } from 'drizzle-orm';
import type { TenantConfig } from '../tenants/schema.js';
import { ConflictError } from '../util/errors.js';
import type { Executor } from './client.js';
import {
  appointments,
  auditLog,
  conversations,
  logs,
  messages,
  processedMessages,
  sentMessages,
  tenants,
  type Appointment,
  type ToolCall,
} from './schema.js';

export const nowIso = () => new Date().toISOString();

export type Affected = [{ affectedRows: number }, ...unknown[]];

export async function listTenants(db: Executor): Promise<TenantConfig[]> {
  const rows = await db.select().from(tenants).where(isNull(tenants.deletedAt)).orderBy(asc(tenants.id));
  return rows.map((t) => t.config);
}

export async function getTenant(db: Executor, id: string): Promise<TenantConfig | undefined> {
  const [row] = await db
    .select()
    .from(tenants)
    .where(and(eq(tenants.id, id), isNull(tenants.deletedAt)));
  return row?.config;
}

// Includes offboarded businesses: pending sync jobs may still need their configuration.
export async function getTenantAny(db: Executor, id: string): Promise<TenantConfig | undefined> {
  const [row] = await db.select().from(tenants).where(eq(tenants.id, id));
  return row?.config;
}

export async function tenantExists(db: Executor, id: string): Promise<boolean> {
  const [row] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, id));
  return !!row;
}

export async function saveTenant(db: Executor, config: TenantConfig): Promise<void> {
  await db
    .insert(tenants)
    .values({ id: config.id, config })
    .onDuplicateKeyUpdate({ set: { config, updatedAt: nowIso() } });
}

export async function getOrCreateConversation(db: Executor, tenantId: string, phone: string, jid: string) {
  await db.insert(conversations).ignore().values({ tenantId, phone, jid, summary: '' });
  const conv = (await findConversation(db, tenantId, phone))!;
  if (conv.jid !== jid) await db.update(conversations).set({ jid }).where(eq(conversations.id, conv.id));
  return { ...conv, jid };
}

export async function findConversation(db: Executor, tenantId: string, phone: string) {
  const [conv] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.phone, phone)));
  return conv;
}

export async function getConversation(db: Executor, id: number) {
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, id));
  return conv;
}

export function listConversations(db: Executor, tenantId: string) {
  return db
    .select({
      id: conversations.id,
      phone: conversations.phone,
      clientName: conversations.clientName,
      handoff: conversations.handoff,
      handoffReason: conversations.handoffReason,
      updatedAt: conversations.updatedAt,
      lastMessage: sql<
        string | null
      >`(select m.content from messages m where m.conversation_id = ${conversations.id} and m.role <> 'tool' order by m.id desc limit 1)`,
    })
    .from(conversations)
    .where(eq(conversations.tenantId, tenantId))
    .orderBy(desc(conversations.updatedAt));
}

export async function updateConversation(
  db: Executor,
  id: number,
  patch: Partial<{
    clientName: string;
    summary: string;
    summarizedUpTo: number;
    handoff: boolean;
    handoffReason: string | null;
    handoffAt: string | null;
    privacyInformedAt: string;
  }>,
): Promise<void> {
  await db
    .update(conversations)
    .set({ ...patch, updatedAt: nowIso() })
    .where(eq(conversations.id, id));
}

export async function addMessage(
  db: Executor,
  m: {
    conversationId: number;
    role: 'user' | 'assistant' | 'tool';
    content: string;
    toolCalls?: ToolCall[];
    toolName?: string;
  },
): Promise<number> {
  const [row] = await db
    .insert(messages)
    .values({ ...m, toolCalls: m.toolCalls ?? null, toolName: m.toolName ?? null })
    .$returningId();
  await db.update(conversations).set({ updatedAt: nowIso() }).where(eq(conversations.id, m.conversationId));
  return row!.id;
}

export function messagesAfter(db: Executor, conversationId: number, afterId: number) {
  return db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), gt(messages.id, afterId)))
    .orderBy(asc(messages.id));
}

export async function userMessagesText(db: Executor, conversationId: number): Promise<string> {
  const rows = await db
    .select({ content: messages.content })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.role, 'user')))
    .orderBy(asc(messages.id));
  return rows.map((m) => m.content).join('\n');
}

export async function markProcessed(db: Executor, tenantId: string, messageId: string): Promise<boolean> {
  const res = (await db.insert(processedMessages).ignore().values({ tenantId, messageId })) as Affected;
  return res[0].affectedRows === 1;
}

export async function rememberSent(db: Executor, tenantId: string, messageId: string): Promise<void> {
  await db.insert(sentMessages).ignore().values({ tenantId, messageId });
}

export async function wasSentByBot(db: Executor, tenantId: string, messageId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sentMessages.messageId })
    .from(sentMessages)
    .where(and(eq(sentMessages.tenantId, tenantId), eq(sentMessages.messageId, messageId)));
  return !!row;
}

export async function insertAppointment(db: Executor, a: typeof appointments.$inferInsert): Promise<void> {
  await db.insert(appointments).values(a);
}

// Optimistic concurrency: the update only applies to the version that was read.
export async function updateAppointment(
  db: Executor,
  cita: Pick<Appointment, 'id' | 'version'>,
  patch: Partial<typeof appointments.$inferInsert>,
): Promise<void> {
  const res = (await db
    .update(appointments)
    .set({ ...patch, version: cita.version + 1, updatedAt: nowIso() })
    .where(and(eq(appointments.id, cita.id), eq(appointments.version, cita.version)))) as Affected;
  if (res[0].affectedRows !== 1)
    throw new ConflictError('La cita ha cambiado mientras la editabas. Vuelve a cargarla.');
}

export async function getAppointment(db: Executor, tenantId: string, id: string) {
  const [row] = await db
    .select()
    .from(appointments)
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, id)));
  return row;
}

export async function getAppointmentByCode(db: Executor, tenantId: string, code: string) {
  const [row] = await db
    .select()
    .from(appointments)
    .where(and(eq(appointments.tenantId, tenantId), eq(appointments.code, code)));
  return row;
}

export function upcomingAppointmentsByPhone(db: Executor, tenantId: string, phone: string, fromIso: string) {
  return db
    .select()
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        eq(appointments.phone, phone),
        ne(appointments.status, 'cancelada'),
        gte(appointments.end, fromIso),
      ),
    )
    .orderBy(asc(appointments.start));
}

export function appointmentsInRange(
  db: Executor,
  tenantId: string,
  fromIso: string,
  toIso: string,
  includeCancelled = true,
) {
  return db
    .select()
    .from(appointments)
    .where(
      and(
        eq(appointments.tenantId, tenantId),
        lt(appointments.start, toIso),
        gt(appointments.end, fromIso),
        includeCancelled ? undefined : ne(appointments.status, 'cancelada'),
      ),
    )
    .orderBy(asc(appointments.start));
}

export function allAppointments(db: Executor, tenantId: string) {
  return db
    .select()
    .from(appointments)
    .where(eq(appointments.tenantId, tenantId))
    .orderBy(asc(appointments.start));
}

export async function addLog(
  db: Executor,
  level: 'info' | 'warn' | 'error',
  event: string,
  tenantId: string | null = null,
  data: Record<string, unknown> | null = null,
): Promise<void> {
  await db.insert(logs).values({ level, event, tenantId, data });
}

export function listLogs(db: Executor, tenantId: string | null, limit = 200) {
  return db
    .select()
    .from(logs)
    .where(tenantId ? eq(logs.tenantId, tenantId) : undefined)
    .orderBy(desc(logs.id))
    .limit(limit);
}

export async function deleteClientData(db: Executor, tenantId: string, phone: string) {
  return db.transaction(async (tx) => {
    const byPhone = and(eq(appointments.tenantId, tenantId), eq(appointments.phone, phone));
    const appts = await tx.select().from(appointments).where(byPhone);
    await tx.delete(appointments).where(byPhone);
    const res = (await tx
      .delete(conversations)
      .where(and(eq(conversations.tenantId, tenantId), eq(conversations.phone, phone)))) as Affected;
    return { appointments: appts, conversations: res[0].affectedRows };
  });
}

export async function audit(
  db: Executor,
  username: string,
  action: string,
  tenantId: string | null,
  detail: Record<string, unknown> | null,
): Promise<void> {
  await db.insert(auditLog).values({ username, action, tenantId, detail });
}
