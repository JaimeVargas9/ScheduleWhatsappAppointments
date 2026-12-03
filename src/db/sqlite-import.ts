import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { eq, sql, type SQL } from 'drizzle-orm';
import type { MySqlTable } from 'drizzle-orm/mysql-core';
import { parseTenantConfig, withLegacyPromptDefaults, type TenantConfig } from '../tenants/schema.js';
import type { Db } from './client.js';
import {
  appointments,
  conversations,
  logs,
  messages,
  processedMessages,
  sentMessages,
  tenants,
  type ToolCall,
} from './schema.js';

// Imports the data of the old SQLite version (data/bot.db). The SQLite file is opened read-only
// and never modified. Rows keep their ids, so running it twice inserts nothing new.

type Row = Record<string, string | number | null>;
type Table = { name: string; table: MySqlTable; rows: Record<string, unknown>[]; key: (r: Row) => SQL };

export type TableReport = { table: string; source: number; target: number };
export type ImportReport = { dryRun: boolean; ok: boolean; tables: TableReport[]; problems: string[] };

const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
const json = <T>(v: unknown): T | null =>
  v === null || v === undefined || v === '' ? null : JSON.parse(String(v));

// Old appointments were identified by their public code ("C-AB12CD"); the new primary key is a UUID.
// Deriving it from tenant + code keeps the import repeatable.
export function legacyAppointmentId(tenantId: string, code: string): string {
  const h = createHash('sha256').update(`${tenantId}:${code}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function calendarOf(config: TenantConfig, professionalId: string | null): string | null {
  const pro = config.profesionales.find((p) => p.id === professionalId);
  return pro?.calendar_id || config.google.calendar_id || null;
}

function readSource(path: string) {
  const src = new DatabaseSync(path, { readOnly: true });
  try {
    const all = (table: string) => src.prepare(`SELECT * FROM ${table}`).all() as Row[];
    const columns = (table: string) =>
      (src.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    return {
      tenants: all('tenants'),
      conversations: all('conversations'),
      messages: all('messages'),
      appointments: all('appointments'),
      appointmentColumns: columns('appointments'),
      processed: all('processed_messages'),
      sent: all('sent_messages'),
      logs: all('logs'),
    };
  } finally {
    src.close();
  }
}

function transform(source: ReturnType<typeof readSource>): Table[] {
  const configs = new Map<string, TenantConfig>();
  for (const t of source.tenants) {
    const config = parseTenantConfig(withLegacyPromptDefaults(json<TenantConfig>(t.config)!));
    configs.set(String(t.id), config);
  }
  return [
    {
      name: 'tenants',
      table: tenants,
      key: (r) => eq(tenants.id, String(r.id)),
      rows: source.tenants.map((t) => ({
        id: String(t.id),
        config: configs.get(String(t.id))!,
        createdAt: String(t.created_at),
        updatedAt: String(t.updated_at),
      })),
    },
    {
      name: 'conversations',
      table: conversations,
      key: (r) => eq(conversations.id, Number(r.id)),
      rows: source.conversations.map((c) => ({
        id: Number(c.id),
        tenantId: String(c.tenant_id),
        phone: String(c.phone),
        jid: String(c.jid),
        clientName: str(c.client_name),
        summary: String(c.summary ?? ''),
        summarizedUpTo: Number(c.summarized_up_to ?? 0),
        handoff: Number(c.handoff) === 1,
        handoffReason: str(c.handoff_reason),
        handoffAt: str(c.handoff_at),
        updatedAt: String(c.updated_at),
      })),
    },
    {
      name: 'messages',
      table: messages,
      key: (r) => eq(messages.id, Number(r.id)),
      rows: source.messages.map((m) => ({
        id: Number(m.id),
        conversationId: Number(m.conversation_id),
        role: String(m.role) as 'user' | 'assistant' | 'tool',
        content: String(m.content),
        toolCalls: json<ToolCall[]>(m.tool_calls),
        toolName: str(m.tool_name),
        createdAt: String(m.created_at),
      })),
    },
    {
      name: 'appointments',
      table: appointments,
      key: (r) => eq(appointments.id, legacyAppointmentId(String(r.tenant_id), String(r.id))),
      rows: source.appointments.map((a) => {
        const status = String(a.status) as 'confirmada' | 'reprogramada' | 'cancelada';
        return {
          id: legacyAppointmentId(String(a.tenant_id), String(a.id)),
          code: String(a.id),
          tenantId: String(a.tenant_id),
          phone: String(a.phone),
          clientName: String(a.client_name),
          serviceId: String(a.service_id),
          serviceName: String(a.service_name),
          professionalId: str(a.professional_id),
          professionalName: str(a.professional_name),
          locationId: String(a.location_id),
          locationName: String(a.location_name),
          address: String(a.address ?? ''),
          start: String(a.start),
          end: String(a.end),
          status,
          notes: String(a.notes ?? ''),
          calendarId: configs.has(String(a.tenant_id))
            ? calendarOf(configs.get(String(a.tenant_id))!, str(a.professional_id))
            : null,
          calendarEventId: str(a.calendar_event_id),
          pendingConfirmation: Number(a.pending_confirmation ?? 0) === 1,
          createdAt: String(a.created_at),
          updatedAt: String(a.updated_at),
          cancelledAt: status === 'cancelada' ? String(a.updated_at) : null,
        };
      }),
    },
    {
      name: 'processed_messages',
      table: processedMessages,
      key: (r) =>
        sql`${processedMessages.tenantId} = ${r.tenant_id} and ${processedMessages.messageId} = ${r.message_id}`,
      rows: source.processed.map((p) => ({
        tenantId: String(p.tenant_id),
        messageId: String(p.message_id),
        createdAt: String(p.created_at),
      })),
    },
    {
      name: 'sent_messages',
      table: sentMessages,
      key: (r) =>
        sql`${sentMessages.tenantId} = ${r.tenant_id} and ${sentMessages.messageId} = ${r.message_id}`,
      rows: source.sent.map((p) => ({
        tenantId: String(p.tenant_id),
        messageId: String(p.message_id),
        createdAt: String(p.created_at),
      })),
    },
    {
      name: 'logs',
      table: logs,
      key: (r) => eq(logs.id, Number(r.id)),
      rows: source.logs.map((l) => ({
        id: Number(l.id),
        tenantId: str(l.tenant_id),
        level: String(l.level) as 'info' | 'warn' | 'error',
        event: String(l.event),
        data: json<Record<string, unknown>>(l.data),
        createdAt: String(l.created_at),
      })),
    },
  ];
}

const sourceRows = (source: ReturnType<typeof readSource>): Record<string, Row[]> => ({
  tenants: source.tenants,
  conversations: source.conversations,
  messages: source.messages,
  appointments: source.appointments,
  processed_messages: source.processed,
  sent_messages: source.sent,
  logs: source.logs,
});

// In a dry run the tables may not exist yet: that counts as empty.
async function count(db: Db, table: MySqlTable): Promise<number> {
  try {
    const [row] = await db.select({ n: sql<number>`count(*)` }).from(table);
    return Number(row!.n);
  } catch (e) {
    if ((e as { cause?: { code?: string } }).cause?.code === 'ER_NO_SUCH_TABLE') return 0;
    throw e;
  }
}

export async function importSqlite(
  path: string,
  db: Db,
  opts: { dryRun: boolean; batchSize?: number },
): Promise<ImportReport> {
  const source = readSource(path);
  const tables = transform(source);
  const batch = opts.batchSize ?? 500;

  if (!opts.dryRun) {
    // ponytail: the whole SQLite file is read into memory; fine for one bot's history, stream it if it grows to GBs.
    await db.transaction(async (tx) => {
      for (const t of tables)
        for (let i = 0; i < t.rows.length; i += batch)
          await tx
            .insert(t.table)
            .ignore()
            .values(t.rows.slice(i, i + batch) as never);
    });
  }

  const problems: string[] = [];
  const reports: TableReport[] = [];
  const raw = sourceRows(source);
  for (const t of tables) {
    const target = await count(db, t.table);
    reports.push({ table: t.name, source: t.rows.length, target });
    if (opts.dryRun) continue;
    if (target !== t.rows.length)
      problems.push(`${t.name}: ${t.rows.length} filas en SQLite y ${target} en MySQL`);
    // Spot check: the first, middle and last rows must be present in MySQL.
    const sample = raw[t.name]!;
    for (const r of [sample[0], sample[Math.floor(sample.length / 2)], sample.at(-1)].filter(Boolean)) {
      const [found] = await db
        .select({ n: sql<number>`count(*)` })
        .from(t.table)
        .where(t.key(r!));
      if (Number(found!.n) !== 1)
        problems.push(`${t.name}: falta la fila ${JSON.stringify(r).slice(0, 120)}`);
    }
  }
  return { dryRun: opts.dryRun, ok: problems.length === 0, tables: reports, problems };
}
