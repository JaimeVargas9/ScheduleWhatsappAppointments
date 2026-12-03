import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import type { ChatMessage, LLMProvider, LLMReply } from '../src/ai/llm.js';
import { BookingService } from '../src/booking/service.js';
import { findConversation, messagesAfter } from '../src/db/repos.js';
import { handleInbound, type PipelineDeps, type Transport } from '../src/whatsapp/inbound.js';
import type { Inbound } from '../src/whatsapp/jid.js';
import { DeadlineError, RateLimiter, Semaphore, truncate, withDeadline } from '../src/whatsapp/limits.js';
import { fakeGoogle } from './fakes.js';
import { exampleTenant, testDb } from './helpers.js';

const PHONE = '34600111222';

class FakeLLM implements LLMProvider {
  calls = 0;
  active = 0;
  maxActive = 0;
  constructor(private reply: (signal?: AbortSignal) => Promise<LLMReply>) {}
  async chat(_m: ChatMessage[], _t?: unknown, signal?: AbortSignal) {
    this.calls++;
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      return await this.reply(signal);
    } finally {
      this.active--;
    }
  }
  async check() {
    return { ok: true, message: 'ok' };
  }
}

const quick = () => new FakeLLM(async () => ({ content: 'Hola, ¿en qué te ayudo?', toolCalls: [] }));

async function setup(llm: LLMProvider, limits: Partial<PipelineDeps['limits']> = {}, maxSteps = 5) {
  const tenant = exampleTenant({ modo: 'live' });
  const db = await testDb(tenant);
  const booking = new BookingService(db, fakeGoogle().google, () =>
    DateTime.fromISO('2026-10-27T10:00', { zone: 'Europe/Madrid' }),
  );
  const deps: PipelineDeps = {
    db,
    llm,
    booking,
    historyMessages: 20,
    maxSteps,
    allowedTestNumbers: [],
    humanDelay: async () => {},
    limits: {
      maxChars: 1000,
      rate: new RateLimiter(100, 1000),
      llm: new Semaphore(4),
      deadlineMs: 10_000,
      ...limits,
    },
  };
  const sent: { jid: string; text: string }[] = [];
  let seq = 0;
  const transport: Transport = {
    newMessageId: () => `BOT${++seq}`,
    typing: async () => {},
    sendText: async (jid, text) => void sent.push({ jid, text }),
  };
  let n = 0;
  const msg = (text: string, phone = PHONE): Inbound => ({
    id: `IN${++n}`,
    chatJid: `${phone}@s.whatsapp.net`,
    phone,
    fromMe: false,
    selfChat: false,
    text,
  });
  return { db, tenant, sent, handle: (m: Inbound) => handleInbound(deps, tenant, m, transport), msg };
}

describe('límites contra abusos (SEG-03 / REN-01)', () => {
  it('recorta los mensajes largos y avisa con amabilidad', async () => {
    expect(truncate('ñ'.repeat(5), 3)).toEqual({ text: 'ñññ', truncated: true });
    const s = await setup(quick(), { maxChars: 100 });
    expect(await s.handle(s.msg('a'.repeat(1500)))).toBe('respondido');
    const conv = (await findConversation(s.db, s.tenant.id, PHONE))!;
    const [user] = await messagesAfter(s.db, conv.id, 0);
    expect(user!.content).toHaveLength(100);
    expect(s.sent[0]!.text).toMatch(/^_\(Tu mensaje era muy largo/);
  });

  it('por encima del límite por número no llama al modelo: avisa una vez y luego calla', async () => {
    const llm = quick();
    const s = await setup(llm, { rate: new RateLimiter(2, 100) });
    const out = [];
    for (let i = 0; i < 4; i++) out.push(await s.handle(s.msg(`mensaje ${i}`)));
    expect(out).toEqual(['respondido', 'respondido', 'limitado', 'limitado']);
    expect(llm.calls).toBe(2);
    expect(s.sent.filter((m) => m.text.includes('muchos mensajes seguidos'))).toHaveLength(1);
    // Other numbers are not affected.
    expect(await s.handle(s.msg('hola', '34611222333'))).toBe('respondido');
  });

  it('la ventana se desliza por minuto y por hora', () => {
    let now = 0;
    const r = new RateLimiter(2, 3, () => now);
    expect([r.hit('a'), r.hit('a'), r.hit('a')]).toEqual(['ok', 'ok', 'limited']);
    now = 61_000;
    expect(r.hit('a')).toBe('ok');
    now = 122_000;
    expect(r.hit('a')).toBe('limited'); // 3 per hour reached
    now = 3_700_000;
    expect(r.hit('a')).toBe('ok');
  });

  it('como mucho N conversaciones a la vez contra el modelo; el resto espera en cola', async () => {
    const llm = new FakeLLM(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return { content: 'ok', toolCalls: [] };
    });
    const s = await setup(llm, { llm: new Semaphore(1) });
    const phones = ['34600000001', '34600000002', '34600000003'];
    const out = await Promise.all(phones.map((p) => s.handle(s.msg('hola', p))));
    expect(out).toEqual(['respondido', 'respondido', 'respondido']);
    expect(llm.maxActive).toBe(1);
  });

  it('si se agota el tiempo total, se disculpa, deriva a una persona y corta la llamada al modelo', async () => {
    let aborted = false;
    const llm = new FakeLLM(
      (signal) =>
        new Promise((_, reject) =>
          signal?.addEventListener('abort', () => {
            aborted = true;
            reject(signal.reason);
          }),
        ),
    );
    const s = await setup(llm, { deadlineMs: 50 });
    expect(await s.handle(s.msg('hola'))).toBe('tiempo_agotado');
    expect(aborted).toBe(true);
    expect(s.sent.at(-1)!.text).toMatch(/tardando demasiado/);
    const conv = (await findConversation(s.db, s.tenant.id, PHONE))!;
    expect(conv.handoff).toBe(true);
    await expect(withDeadline(10, () => new Promise(() => {}))).rejects.toBeInstanceOf(DeadlineError);
  });

  it('limita las vueltas de herramientas por mensaje', async () => {
    const llm = new FakeLLM(async () => ({
      content: '',
      toolCalls: [{ name: 'listar_servicios', arguments: {} }],
    }));
    const s = await setup(llm, {}, 3);
    expect(await s.handle(s.msg('hola'))).toBe('respondido');
    expect(llm.calls).toBe(3);
    expect((await findConversation(s.db, s.tenant.id, PHONE))!.handoff).toBe(true);
  });
});
