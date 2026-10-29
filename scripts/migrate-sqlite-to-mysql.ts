import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { dbConfig, env } from '../src/config/env.js';
import { closeDb, openDb } from '../src/db/client.js';
import { importSqlite } from '../src/db/sqlite-import.js';

const { values } = parseArgs({
  options: {
    sqlite: { type: 'string', default: './data/bot.db' },
    'dry-run': { type: 'boolean', default: false },
  },
});
const dryRun = values['dry-run'];
if (!existsSync(values.sqlite)) {
  console.error(`No existe ${values.sqlite}. Uso: npm run db:import-sqlite -- [--sqlite ruta] [--dry-run]`);
  process.exit(1);
}

console.log(`${dryRun ? '[SIMULACIÓN] ' : ''}Importando ${values.sqlite} (solo lectura) a MySQL…`);
// The dry run does not create tables either: it only reads SQLite and counts what MySQL has.
const db = await openDb(dbConfig(env()), { migrate: !dryRun });
try {
  const report = await importSqlite(values.sqlite, db, { dryRun });
  console.table(report.tables.map((t) => ({ tabla: t.table, sqlite: t.source, mysql: t.target })));
  if (dryRun) {
    console.log('Simulación terminada: los datos de SQLite se leen y validan bien; no se ha escrito nada.');
  } else if (report.ok) {
    console.log('Importación correcta: los recuentos coinciden y las filas de muestra están en MySQL.');
    console.log('El archivo SQLite no se ha modificado; guárdalo como copia de seguridad.');
  } else {
    console.error('La verificación ha fallado:\n' + report.problems.map((p) => `  - ${p}`).join('\n'));
    console.error('Si MySQL ya tenía datos de antes, impórtalo en una base de datos vacía.');
    process.exitCode = 1;
  }
} catch (e) {
  console.error(`Error: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await closeDb(db);
}
