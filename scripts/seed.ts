import { readFileSync } from 'node:fs';
import { dbConfig, env } from '../src/config/env.js';
import { closeDb, openDb } from '../src/db/client.js';
import { getTenant, saveTenant } from '../src/db/repos.js';
import { parseTenantConfig } from '../src/tenants/schema.js';

const config = parseTenantConfig(JSON.parse(readFileSync('examples/negocio.ejemplo.json', 'utf8')));
const db = await openDb(dbConfig(env()));

if (await getTenant(db, config.id)) {
  console.log(`El negocio "${config.id}" ya existe; no se modifica.`);
} else {
  await saveTenant(db, config);
  console.log(`Negocio de prueba "${config.nombre}" (${config.id}) creado en modo ${config.modo}.`);
}
await closeDb(db);
