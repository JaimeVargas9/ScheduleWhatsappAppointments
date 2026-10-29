import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { runAgent } from '../src/ai/agent.js';
import { OllamaProvider } from '../src/ai/ollama.js';
import { BookingService } from '../src/booking/service.js';
import { dbConfig, env } from '../src/config/env.js';
import { closeDb, openDb } from '../src/db/client.js';
import { getOrCreateConversation, messagesAfter, saveTenant } from '../src/db/repos.js';
import { tenants } from '../src/db/schema.js';
import { parseTenantConfig } from '../src/tenants/schema.js';
import { fakeGoogle } from '../tests/fakes.js';

// Talks to the real model with a throwaway business ("probar-ia") that is deleted at the end.
const tenant = parseTenantConfig({
  ...JSON.parse(readFileSync('examples/negocio.ejemplo.json', 'utf8')),
  id: 'probar-ia',
  google: { calendar_id: 'cal', spreadsheet_id: 'sheet', pestana: 'Citas' },
});
const db = await openDb(dbConfig(env()));
await db.delete(tenants).where(eq(tenants.id, tenant.id));
await saveTenant(db, tenant);
const g = fakeGoogle();
const booking = new BookingService(db, g.google);
const llm = new OllamaProvider(env().OLLAMA_URL, env().OLLAMA_MODEL);
console.log(await llm.check());
const conv = await getOrCreateConversation(db, tenant.id, '34600111222', '34600111222@s.whatsapp.net');

try {
  for (const text of process.argv.slice(2)) {
    const t0 = Date.now();
    const reply = await runAgent(
      { db, llm, booking, historyMessages: 20 },
      {
        tenant,
        conversationId: conv.id,
        phone: '34600111222',
        text,
        handoff: async (r) => console.log('HANDOFF', r),
      },
    );
    console.log(`\n> ${text}\n< ${reply}   (${Date.now() - t0} ms)`);
  }
  console.log('\nTraza:');
  for (const m of await messagesAfter(db, conv.id, 0)) {
    console.log(m.role, m.toolCalls ? JSON.stringify(m.toolCalls) : m.content.slice(0, 300));
  }
  console.log(
    'Eventos:',
    [...g.calendar.events.values()].map((e) => `${e.summary} ${e.start}`),
  );
  console.log('Filas hoja:', g.sheets.rows);
} finally {
  await db.delete(tenants).where(eq(tenants.id, tenant.id));
  await closeDb(db);
}
