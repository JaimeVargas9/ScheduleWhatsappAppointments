import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { getAppointmentByCode, getTenant, messagesAfter } from '../src/db/repos.js';
import { importSqlite, legacyAppointmentId } from '../src/db/sqlite-import.js';
import { exampleTenant, testDb } from './helpers.js';

// A database file exactly like the ones written by the SQLite version of the bot.
function legacyFile() {
  const path = join(mkdtempSync(join(tmpdir(), 'agendo-')), 'bot.db');
  const db = new DatabaseSync(path);
  db.exec(readFileSync('tests/fixtures/sqlite-v1.sql', 'utf8'));
  const { pregunta_inicial: _p, servicio_por_defecto: _s, ...old } = exampleTenant();
  db.prepare('INSERT INTO tenants (id, config) VALUES (?, ?)').run(old.id, JSON.stringify(old));
  db.prepare(
    `INSERT INTO conversations (tenant_id, phone, jid, client_name, handoff, handoff_reason)
     VALUES ('mi-estudio-web', '34600111222', '34600111222@s.whatsapp.net', 'Ana', 1, 'enfadada')`,
  ).run();
  db.prepare(
    "INSERT INTO messages (conversation_id, role, content) VALUES (1, 'user', 'hola ñandú 👋')",
  ).run();
  db.prepare(
    `INSERT INTO messages (conversation_id, role, content, tool_calls) VALUES (1, 'assistant', '', ?)`,
  ).run(JSON.stringify([{ name: 'ver_citas_cliente', arguments: {} }]));
  db.prepare(
    `INSERT INTO appointments (id, tenant_id, phone, client_name, service_id, service_name, location_id,
       location_name, start, end, status, calendar_event_id, pending_confirmation)
     VALUES ('C-AB12CD', 'mi-estudio-web', '34600111222', 'Ana', 'reunion-inicial', 'Reunión inicial gratuita',
       'videollamada', 'Videollamada', '2026-10-29T09:00:00.000Z', '2026-10-29T09:30:00.000Z', 'cancelada', 'abc123', 0)`,
  ).run();
  db.prepare("INSERT INTO processed_messages (tenant_id, message_id) VALUES ('mi-estudio-web', 'IN1')").run();
  db.prepare("INSERT INTO sent_messages (tenant_id, message_id) VALUES ('mi-estudio-web', 'OUT1')").run();
  db.prepare(
    "INSERT INTO logs (tenant_id, level, event, data) VALUES ('mi-estudio-web', 'info', 'x', '{\"a\":1}')",
  ).run();
  db.close();
  return path;
}

describe('importación desde SQLite', () => {
  it('la simulación no escribe nada', async () => {
    const db = await testDb(null);
    const report = await importSqlite(legacyFile(), db, { dryRun: true });
    expect(report.tables.find((t) => t.table === 'messages')).toEqual({
      table: 'messages',
      source: 2,
      target: 0,
    });
    expect(await getTenant(db, 'mi-estudio-web')).toBeUndefined();
  });

  it('importa todo, verifica recuentos y se puede repetir sin duplicar', async () => {
    const db = await testDb(null);
    const file = legacyFile();
    const before = readFileSync(file);
    const first = await importSqlite(file, db, { dryRun: false });
    expect(first.problems).toEqual([]);
    expect(first.tables.every((t) => t.source === t.target && t.source > 0)).toBe(true);
    const again = await importSqlite(file, db, { dryRun: false, batchSize: 1 });
    expect(again.ok).toBe(true);
    expect(readFileSync(file).equals(before)).toBe(true);

    const tenant = await getTenant(db, 'mi-estudio-web');
    expect(tenant).toMatchObject({
      pregunta_inicial: 'tipo de web o de negocio',
      servicio_por_defecto: 'reunion-inicial',
    });
    const msgs = await messagesAfter(db, 1, 0);
    expect(msgs.map((m) => m.content)).toEqual(['hola ñandú 👋', '']);
    expect(msgs[1]!.toolCalls).toEqual([{ name: 'ver_citas_cliente', arguments: {} }]);
    const cita = await getAppointmentByCode(db, 'mi-estudio-web', 'C-AB12CD');
    expect(cita).toMatchObject({
      id: legacyAppointmentId('mi-estudio-web', 'C-AB12CD'),
      status: 'cancelada',
      start: '2026-10-29T09:00:00.000Z',
      calendarEventId: 'abc123',
      pendingConfirmation: false,
      version: 1,
    });
    expect(cita!.cancelledAt).not.toBeNull();
  });
});
