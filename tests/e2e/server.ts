import { readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { DateTime } from 'luxon';
import mysql from 'mysql2/promise';
import { createUser } from '../../src/admin/auth.js';
import { createAdminApp } from '../../src/admin/server.js';
import { BookingService } from '../../src/booking/service.js';
import { closeDb, openDb } from '../../src/db/client.js';
import { addMessage, getOrCreateConversation, saveTenant } from '../../src/db/repos.js';
import { SyncWorker } from '../../src/sync/worker.js';
import { parseTenantConfig } from '../../src/tenants/schema.js';
import type { SessionManager } from '../../src/whatsapp/manager.js';
import { fakeGoogle } from '../fakes.js';

// Panel for the Playwright tests: real MySQL (TEST_DB_* or a throwaway server), fake Google and
// a fake WhatsApp manager. Seeds a business, an admin user and two appointments.
export const E2E = { port: 3998, user: 'e2e-admin', password: 'e2e-clave-segura', tenant: 'mi-estudio-web' };

let server = process.env.TEST_DB_HOST
  ? {
      host: process.env.TEST_DB_HOST,
      port: Number(process.env.TEST_DB_PORT ?? 3306),
      user: process.env.TEST_DB_USER ?? 'root',
      password: process.env.TEST_DB_PASSWORD ?? '',
      stop: async () => {},
    }
  : null;
if (!server) {
  const { createDB } = await import('mysql-memory-server');
  const m = await createDB({ version: '8.4.x', logLevel: 'ERROR', dbName: 'e2e_bootstrap' });
  server = { host: '127.0.0.1', port: m.port, user: m.username, password: '', stop: () => m.stop() };
}
const login = { host: server.host, port: server.port, user: server.user, password: server.password };
const conn = await mysql.createConnection(login);
await conn.query('DROP DATABASE IF EXISTS agendo_e2e');
await conn.query('CREATE DATABASE agendo_e2e CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');
await conn.end();
const db = await openDb({ ...login, database: 'agendo_e2e' });

const tenant = parseTenantConfig({
  ...JSON.parse(readFileSync('examples/negocio.ejemplo.json', 'utf8')),
  google: { calendar_id: 'cal', spreadsheet_id: 'sheet', pestana: 'Citas' },
});
await saveTenant(db, tenant);
await createUser(db, { username: E2E.user, password: E2E.password, role: 'admin' });

const g = fakeGoogle();
const worker = new SyncWorker(db, g.google);
const booking = new BookingService(db, g.google, undefined, () => worker.runOnce());

// A working day at least two days ahead.
let day = DateTime.now().setZone(tenant.zona_horaria).plus({ days: 2 }).startOf('day');
while (day.weekday > 5) day = day.plus({ days: 1 });
for (const [phone, name, hour] of [
  ['34600111222', 'Lucía Martín', 10],
  ['34600333444', 'Pedro Sanz', 12],
] as const) {
  const r = await booking.create(tenant, {
    service: tenant.servicios[0]!,
    location: tenant.ubicaciones[0]!,
    phone,
    clientName: name,
    start: day.set({ hour }),
  });
  if (!r.creada) throw new Error(`No se pudo crear la cita de prueba: ${r.detalle}`);
  const conv = await getOrCreateConversation(db, tenant.id, phone, `${phone}@s.whatsapp.net`);
  await addMessage(db, {
    conversationId: conv.id,
    role: 'user',
    content: `Hola, soy ${name} y quiero una cita`,
  });
  await addMessage(db, { conversationId: conv.id, role: 'assistant', content: 'Perfecto, te la reservo.' });
}

const sessions = {
  notify: async () => ({ sent: true }),
  sync: async () => {},
  status: async () => ({ status: 'conectado', qr: null, phone: '34611000000', needsRescan: false }),
  logout: async () => {},
  unlink: async () => {},
} as unknown as SessionManager;
const llm = {
  chat: async () => ({ content: '', toolCalls: [] }),
  check: async () => ({ ok: true, message: 'ok' }),
};
const app = createAdminApp({ db, google: g.google, booking, llm, sessions, sync: worker, model: 'e2e' });
const http = serve({ fetch: app.fetch, port: E2E.port, hostname: '127.0.0.1' });
console.log(`Panel e2e en http://127.0.0.1:${E2E.port}`);

const stop = async () => {
  http.close();
  await closeDb(db);
  await server!.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
