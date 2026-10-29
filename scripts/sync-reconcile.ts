import { parseArgs } from 'node:util';
import { dbConfig, env } from '../src/config/env.js';
import { closeDb, openDb } from '../src/db/client.js';
import { getTenant, listTenants } from '../src/db/repos.js';
import { createGoogle } from '../src/google/index.js';
import { retryFailed, syncCounts } from '../src/sync/outbox.js';
import { reconcile } from '../src/sync/reconcile.js';
import { SyncWorker } from '../src/sync/worker.js';

const { values } = parseArgs({
  options: { tenant: { type: 'string' }, 'dry-run': { type: 'boolean', default: false } },
});
const dryRun = values['dry-run'];
const config = env();
const db = await openDb(dbConfig(config));
const google = createGoogle(config.GOOGLE_SERVICE_ACCOUNT_KEY_FILE);

try {
  const tenants = values.tenant ? [await getTenant(db, values.tenant)] : await listTenants(db);
  if (tenants.some((t) => !t)) throw new Error(`No existe el negocio "${values.tenant}".`);
  for (const tenant of tenants.filter((t) => !!t)) {
    if (!dryRun) await retryFailed(db, tenant.id);
    const r = await reconcile(db, google, tenant, { dryRun });
    console.log(`\n${dryRun ? '[SIMULACIÓN] ' : ''}Negocio ${tenant.id}`);
    console.log(
      `  Calendar: faltan ${r.calendar.faltan.length}, desfasadas ${r.calendar.desfasadas.length}, huérfanos ${r.calendar.huerfanos.length}`,
    );
    console.log(
      `  Sheets:   faltan ${r.sheets.faltan.length}, desfasadas ${r.sheets.desfasadas.length}, filas huérfanas ${r.sheets.huerfanas.length}`,
    );
    for (const [label, list] of [
      ['Faltan en Calendar', r.calendar.faltan],
      ['Desfasadas en Calendar', r.calendar.desfasadas],
      ['Eventos huérfanos', r.calendar.huerfanos],
      ['Faltan en Sheets', r.sheets.faltan],
      ['Desfasadas en Sheets', r.sheets.desfasadas],
      ['Filas sin cita en MySQL (no se tocan)', r.sheets.huerfanas],
    ] as const)
      if (list.length) console.log(`  ${label}: ${list.join(', ')}`);
    for (const e of r.errores) console.error(`  Error: ${e}`);
    if (!dryRun)
      console.log(`  Trabajos encolados: ${r.encolados}; eventos huérfanos borrados: ${r.eventosBorrados}`);
  }
  if (!dryRun) {
    await new SyncWorker(db, google).runOnce();
    for (const tenant of tenants.filter((t) => !!t)) {
      const c = await syncCounts(db, tenant.id);
      console.log(`${tenant.id}: ${c.pendientes} pendiente(s) de reintento, ${c.fallidos} fallido(s).`);
    }
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await closeDb(db);
}
