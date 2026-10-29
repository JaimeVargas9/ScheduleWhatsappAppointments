import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { dbConfig, env } from '../src/config/env.js';
import { closeDb, openDb } from '../src/db/client.js';
import { getTenant } from '../src/db/repos.js';
import { createGoogle } from '../src/google/index.js';
import { eraseClient, exportClient } from '../src/legal/gdpr.js';
import { syncCounts } from '../src/sync/outbox.js';
import { SyncWorker } from '../src/sync/worker.js';
import { maskPhone } from '../src/util/log.js';

const { values } = parseArgs({
  options: { tenant: { type: 'string' }, phone: { type: 'string' }, export: { type: 'string' } },
});
const phone = values.phone?.replace(/\D/g, '');
if (!values.tenant || !phone) {
  console.error(
    'Uso: npm run gdpr:delete -- --tenant <id-negocio> --phone 34600111222 [--export copia-del-cliente.json]',
  );
  process.exit(1);
}

const config = env();
const db = await openDb(dbConfig(config));
try {
  const tenant = await getTenant(db, values.tenant);
  if (!tenant) throw new Error(`No existe el negocio "${values.tenant}".`);
  if (values.export) {
    writeFileSync(values.export, JSON.stringify(await exportClient(db, tenant.id, phone), null, 2));
    console.log(
      `Datos del cliente exportados a ${values.export} (contiene datos personales: guárdalo con cuidado).`,
    );
  }
  const result = await eraseClient(db, tenant, phone, 'cli');
  console.log(
    `Borrado de ${maskPhone(phone)} en "${tenant.id}": ${result.conversaciones} conversación(es) borradas y ${result.citas} cita(s) anonimizadas.`,
  );
  // The anonymisation of Calendar and Sheets is queued; try it now, the bot retries anything left.
  await new SyncWorker(db, createGoogle(config.GOOGLE_SERVICE_ACCOUNT_KEY_FILE)).runOnce();
  const pending = await syncCounts(db, tenant.id);
  console.log(
    pending.pendientes + pending.fallidos
      ? `Quedan ${pending.pendientes + pending.fallidos} cambio(s) por anonimizar en Google: el bot los reintentará (míralo en la agenda del panel).`
      : 'Google Calendar y Sheets también están anonimizados (o el negocio no los usa).',
  );
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await closeDb(db);
}
