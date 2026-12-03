import { describe, expect, it } from 'vitest';
import {
  addMessage,
  getOrCreateConversation,
  markProcessed,
  rememberSent,
  wasSentByBot,
  messagesAfter,
} from '../src/db/repos.js';
import { testDb } from './helpers.js';

describe('repositorios', () => {
  it('markProcessed devuelve false para un ID repetido (deduplicación)', async () => {
    const db = await testDb();
    expect(await markProcessed(db, 'mi-estudio-web', 'ABC')).toBe(true);
    expect(await markProcessed(db, 'mi-estudio-web', 'ABC')).toBe(false);
    expect(await markProcessed(db, 'otro', 'ABC')).toBe(true);
  });

  it('recuerda los IDs enviados por el bot', async () => {
    const db = await testDb();
    await rememberSent(db, 'mi-estudio-web', 'OUT1');
    expect(await wasSentByBot(db, 'mi-estudio-web', 'OUT1')).toBe(true);
    expect(await wasSentByBot(db, 'mi-estudio-web', 'IN1')).toBe(false);
  });

  it('una conversación por teléfono y negocio, con su historial', async () => {
    const db = await testDb();
    const a = await getOrCreateConversation(
      db,
      'mi-estudio-web',
      '34600111222',
      '34600111222@s.whatsapp.net',
    );
    const b = await getOrCreateConversation(
      db,
      'mi-estudio-web',
      '34600111222',
      '34600111222@s.whatsapp.net',
    );
    expect(a.id).toBe(b.id);
    await addMessage(db, { conversationId: a.id, role: 'user', content: 'hola' });
    expect((await messagesAfter(db, a.id, 0)).map((m) => m.content)).toEqual(['hola']);
  });
});
