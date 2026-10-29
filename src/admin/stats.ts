import { and, between, eq, sql } from 'drizzle-orm';
import type { Executor } from '../db/client.js';
import { appointments, conversations, metrics } from '../db/schema.js';

// NEG-01: aggregated figures only (counts and averages), never names or phone numbers.

export type Stats = {
  desde: string;
  hasta: string;
  citasCreadas: number;
  canceladas: number;
  reprogramadas: number;
  derivadas: number;
  ausencias: number;
  herramientas: { ok: number; error: number; tasaError: number | null };
  respuestaMediaMs: number | null;
  conversacionesAbandonadas: number;
};

export async function tenantStats(
  db: Executor,
  tenantId: string,
  from: Date,
  to: Date,
  now = new Date(),
): Promise<Stats> {
  const range = between(metrics.createdAt, from.toISOString(), to.toISOString());
  const rows = await db
    .select({ kind: metrics.kind, n: sql<number>`count(*)`, avg: sql<number | null>`avg(${metrics.value})` })
    .from(metrics)
    .where(and(eq(metrics.tenantId, tenantId), range))
    .groupBy(metrics.kind);
  const n = (k: string) => Number(rows.find((r) => r.kind === k)?.n ?? 0);
  const avg = rows.find((r) => r.kind === 'respuesta_ms')?.avg;
  const ok = n('herramienta_ok');
  const error = n('herramienta_error');

  // Abandoned: the client talked to the bot in the range, nothing has happened for 24 h, it was not
  // handed to a person and that number has no appointment booked since the range started.
  const quiet = new Date(Math.min(to.getTime(), now.getTime() - 86_400_000)).toISOString();
  const [abandoned] = await db
    .select({ n: sql<number>`count(*)` })
    .from(conversations)
    .where(
      and(
        eq(conversations.tenantId, tenantId),
        between(conversations.updatedAt, from.toISOString(), quiet),
        eq(conversations.handoff, false),
        sql`not exists (select 1 from ${appointments} a where a.tenant_id = ${conversations.tenantId} and a.client_phone = ${conversations.phone} and a.created_at >= ${from.toISOString().slice(0, 23).replace('T', ' ')})`,
      ),
    );

  return {
    desde: from.toISOString(),
    hasta: to.toISOString(),
    citasCreadas: n('cita_creada'),
    canceladas: n('cita_cancelada'),
    reprogramadas: n('cita_reprogramada'),
    derivadas: n('derivada'),
    ausencias: n('ausencia'),
    herramientas: {
      ok,
      error,
      tasaError: ok + error ? Math.round((error / (ok + error)) * 1000) / 10 : null,
    },
    respuestaMediaMs: avg === null || avg === undefined ? null : Math.round(Number(avg)),
    conversacionesAbandonadas: Number(abandoned!.n),
  };
}
