import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { createUser, findUser, setPassword } from '../src/admin/auth.js';
import { dbConfig, env } from '../src/config/env.js';
import { closeDb, openDb } from '../src/db/client.js';
import { tenantExists } from '../src/db/repos.js';

const { values } = parseArgs({
  options: {
    username: { type: 'string' },
    role: { type: 'string', default: 'negocio' },
    tenant: { type: 'string' },
    'reset-password': { type: 'boolean', default: false },
  },
});
const role = values.role as 'admin' | 'negocio';
if (!values.username || !['admin', 'negocio'].includes(role) || (role === 'negocio' && !values.tenant)) {
  console.error(
    'Uso: npm run user:create -- --username ana --role negocio --tenant mi-negocio\n' +
      '     npm run user:create -- --username jefe --role admin\n' +
      '     npm run user:create -- --username ana --reset-password',
  );
  process.exit(1);
}

// The password is typed (never passed as an argument, so it does not end up in the shell history).
const rl = createInterface({ input: process.stdin, output: process.stdout });
const password = (await rl.question('Contraseña (mínimo 10 caracteres): ')).trim();
rl.close();

const db = await openDb(dbConfig(env()));
try {
  const existing = await findUser(db, values.username);
  if (values['reset-password']) {
    if (!existing) throw new Error(`No existe el usuario ${values.username}.`);
    await setPassword(db, existing.id, password);
    console.log(`Contraseña de ${existing.username} cambiada; sus sesiones abiertas se han cerrado.`);
  } else {
    if (existing)
      throw new Error(`Ya existe el usuario ${values.username}. Usa --reset-password para cambiarla.`);
    if (role === 'negocio' && !(await tenantExists(db, values.tenant!)))
      throw new Error(`No existe el negocio "${values.tenant}".`);
    const u = await createUser(db, { username: values.username, password, role, tenantId: values.tenant });
    console.log(`Usuario ${u.username} creado (${u.role}${u.tenantId ? `, negocio ${u.tenantId}` : ''}).`);
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await closeDb(db);
}
