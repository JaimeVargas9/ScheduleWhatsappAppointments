import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  char,
  customType,
  index,
  int,
  json,
  mediumtext,
  mysqlEnum,
  mysqlTable,
  primaryKey,
  text,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/mysql-core';
import type { TenantConfig } from '../tenants/schema.js';

// DATETIME(3) stored in UTC and exposed to the app as an ISO string ("2026-10-27T08:00:00.000Z").
// The pool uses dateStrings + time_zone '+00:00', so the driver hands us "2026-10-27 08:00:00.000".
export const toMysqlDatetime = (iso: string) => new Date(iso).toISOString().slice(0, 23).replace('T', ' ');
export const fromMysqlDatetime = (v: string) => `${v.replace(' ', 'T').padEnd(23, '.000').slice(0, 23)}Z`;

const datetime = customType<{ data: string; driverData: string }>({
  dataType: () => 'datetime(3)',
  toDriver: toMysqlDatetime,
  fromDriver: fromMysqlDatetime,
});

const now = sql`CURRENT_TIMESTAMP(3)`;
const createdAt = () => datetime('created_at').notNull().default(now);
const updatedAt = () => datetime('updated_at').notNull().default(now);
const tenantRef = () =>
  varchar('tenant_id', { length: 64 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });

export const tenants = mysqlTable('tenants', {
  id: varchar('id', { length: 64 }).primaryKey(),
  config: json('config').$type<TenantConfig>().notNull(),
  // Set when the business is offboarded: its personal data is gone and it no longer runs.
  deletedAt: datetime('deleted_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const users = mysqlTable(
  'users',
  {
    id: int('id').autoincrement().primaryKey(),
    username: varchar('username', { length: 64 }).notNull(),
    passwordHash: varchar('password_hash', { length: 255 }).notNull(),
    role: mysqlEnum('role', ['admin', 'negocio']).notNull(),
    tenantId: varchar('tenant_id', { length: 64 }).references(() => tenants.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('users_username').on(t.username)],
);

export const sessions = mysqlTable(
  'sessions',
  {
    tokenHash: char('token_hash', { length: 64 }).primaryKey(),
    userId: int('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    lastSeenAt: datetime('last_seen_at').notNull().default(now),
    expiresAt: datetime('expires_at').notNull(),
  },
  (t) => [index('sessions_user').on(t.userId), index('sessions_expires').on(t.expiresAt)],
);

export const loginAttempts = mysqlTable(
  'login_attempts',
  {
    key: varchar('key', { length: 191 }).primaryKey(),
    failures: int('failures').notNull().default(0),
    lockedUntil: datetime('locked_until'),
    updatedAt: updatedAt(),
  },
  (t) => [index('login_attempts_updated').on(t.updatedAt)],
);

export const conversations = mysqlTable(
  'conversations',
  {
    id: int('id').autoincrement().primaryKey(),
    tenantId: tenantRef(),
    phone: varchar('phone', { length: 32 }).notNull(),
    jid: varchar('jid', { length: 128 }).notNull(),
    clientName: varchar('client_name', { length: 255 }),
    summary: text('summary').notNull(),
    summarizedUpTo: int('summarized_up_to').notNull().default(0),
    handoff: boolean('handoff').notNull().default(false),
    handoffReason: varchar('handoff_reason', { length: 500 }),
    handoffAt: datetime('handoff_at'),
    privacyInformedAt: datetime('privacy_informed_at'),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('conversations_tenant_phone').on(t.tenantId, t.phone),
    index('conversations_updated').on(t.tenantId, t.updatedAt),
  ],
);

export type ToolCall = { name: string; arguments: Record<string, unknown> };

export const messages = mysqlTable(
  'messages',
  {
    id: int('id').autoincrement().primaryKey(),
    conversationId: int('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    role: mysqlEnum('role', ['user', 'assistant', 'tool']).notNull(),
    content: mediumtext('content').notNull(),
    toolCalls: json('tool_calls').$type<ToolCall[]>(),
    toolName: varchar('tool_name', { length: 64 }),
    createdAt: createdAt(),
  },
  (t) => [index('messages_conversation').on(t.conversationId, t.id)],
);

export const APPOINTMENT_STATUS = [
  'confirmada',
  'reprogramada',
  'cancelada',
  'completada',
  'ausente',
] as const;

export const appointments = mysqlTable(
  'appointments',
  {
    id: char('id', { length: 36 }).primaryKey(),
    code: varchar('code', { length: 16 }).notNull(),
    tenantId: tenantRef(),
    phone: varchar('client_phone', { length: 32 }).notNull(),
    clientName: varchar('client_name', { length: 255 }).notNull(),
    serviceId: varchar('service_id', { length: 64 }).notNull(),
    serviceName: varchar('service_name', { length: 255 }).notNull(),
    professionalId: varchar('professional_id', { length: 64 }),
    professionalName: varchar('professional_name', { length: 255 }),
    locationId: varchar('modality_id', { length: 64 }).notNull(),
    locationName: varchar('modality_name', { length: 255 }).notNull(),
    address: varchar('address', { length: 500 }).notNull().default(''),
    start: datetime('start_at').notNull(),
    end: datetime('end_at').notNull(),
    status: mysqlEnum('status', APPOINTMENT_STATUS).notNull().default('confirmada'),
    notes: text('notes').notNull(),
    calendarId: varchar('calendar_id', { length: 255 }),
    calendarEventId: varchar('calendar_event_id', { length: 1024 }),
    sheetSyncedAt: datetime('sheet_synced_at'),
    pendingConfirmation: boolean('pending_confirmation').notNull().default(false),
    version: int('version').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    cancelledAt: datetime('cancelled_at'),
  },
  (t) => [
    uniqueIndex('appointments_tenant_code').on(t.tenantId, t.code),
    index('appointments_tenant_start').on(t.tenantId, t.start),
    index('appointments_tenant_phone').on(t.tenantId, t.phone),
    index('appointments_status').on(t.status),
  ],
);

export const processedMessages = mysqlTable(
  'processed_messages',
  {
    tenantId: varchar('tenant_id', { length: 64 }).notNull(),
    messageId: varchar('message_id', { length: 128 }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.messageId] }), index('processed_created').on(t.createdAt)],
);

export const sentMessages = mysqlTable(
  'sent_messages',
  {
    tenantId: varchar('tenant_id', { length: 64 }).notNull(),
    messageId: varchar('message_id', { length: 128 }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.messageId] }), index('sent_created').on(t.createdAt)],
);

export const logs = mysqlTable(
  'logs',
  {
    id: int('id').autoincrement().primaryKey(),
    tenantId: varchar('tenant_id', { length: 64 }),
    level: mysqlEnum('level', ['info', 'warn', 'error']).notNull(),
    event: varchar('event', { length: 64 }).notNull(),
    data: json('data').$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [index('logs_created').on(t.createdAt), index('logs_tenant').on(t.tenantId, t.id)],
);

// Who did what from the panel (GDPR deletions, user management...). Kept longer than technical logs.
export const auditLog = mysqlTable(
  'audit_log',
  {
    id: int('id').autoincrement().primaryKey(),
    username: varchar('username', { length: 64 }).notNull(),
    tenantId: varchar('tenant_id', { length: 64 }),
    action: varchar('action', { length: 64 }).notNull(),
    detail: json('detail').$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [index('audit_created').on(t.createdAt)],
);

export const SYNC_TARGETS = ['calendar', 'sheets'] as const;
export const SYNC_OPS = ['create', 'update', 'cancel', 'anonymize'] as const;

export type SyncPayload = {
  // Enough to reach Google even if the appointment row is gone.
  calendarId?: string | null;
  calendarEventId?: string | null;
  code?: string;
};

export const syncJobs = mysqlTable(
  'sync_jobs',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
    tenantId: tenantRef(),
    appointmentId: char('appointment_id', { length: 36 }).notNull(),
    target: mysqlEnum('target', SYNC_TARGETS).notNull(),
    op: mysqlEnum('op', SYNC_OPS).notNull(),
    payload: json('payload').$type<SyncPayload>().notNull(),
    status: mysqlEnum('status', ['pending', 'running', 'done', 'failed']).notNull().default('pending'),
    attempts: int('attempts').notNull().default(0),
    nextAttemptAt: datetime('next_attempt_at').notNull().default(now),
    lastError: varchar('last_error', { length: 1000 }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('sync_jobs_due').on(t.status, t.nextAttemptAt),
    index('sync_jobs_appointment').on(t.appointmentId),
  ],
);

export const reminders = mysqlTable(
  'reminders',
  {
    id: int('id').autoincrement().primaryKey(),
    tenantId: tenantRef(),
    appointmentId: char('appointment_id', { length: 36 })
      .notNull()
      .references(() => appointments.id, { onDelete: 'cascade' }),
    sendAt: datetime('send_at').notNull(),
    status: mysqlEnum('status', ['pendiente', 'enviado', 'cancelado', 'fallido'])
      .notNull()
      .default('pendiente'),
    attempts: int('attempts').notNull().default(0),
    sentAt: datetime('sent_at'),
    lastError: varchar('last_error', { length: 500 }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('reminders_due').on(t.status, t.sendAt), index('reminders_appointment').on(t.appointmentId)],
);

// Anonymous counters for the statistics page; no personal data, so they outlive conversations.
export const METRIC_KINDS = [
  'cita_creada',
  'cita_cancelada',
  'cita_reprogramada',
  'derivada',
  'herramienta_ok',
  'herramienta_error',
  'respuesta_ms',
  'ausencia',
] as const;

export const metrics = mysqlTable(
  'metrics',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
    tenantId: tenantRef(),
    kind: mysqlEnum('kind', METRIC_KINDS).notNull(),
    value: int('value').notNull().default(1),
    createdAt: createdAt(),
  },
  (t) => [index('metrics_tenant_kind').on(t.tenantId, t.kind, t.createdAt)],
);

export type Tenant = typeof tenants.$inferSelect;
export type User = typeof users.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Appointment = typeof appointments.$inferSelect;
export type LogEntry = typeof logs.$inferSelect;
export type SyncJob = typeof syncJobs.$inferSelect;
export type Reminder = typeof reminders.$inferSelect;
export type MetricKind = (typeof METRIC_KINDS)[number];
