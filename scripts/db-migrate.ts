import { dbConfig, env } from '../src/config/env.js';
import { closeDb, openDb } from '../src/db/client.js';

// Applies pending migrations (the bot also does it on start, under the same lock).
const db = await openDb(dbConfig(env()));
await closeDb(db);
console.log('Base de datos al día.');
