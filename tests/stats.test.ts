import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { RESPONSE_RESERVE, estimateTokens, fitHistory, promptBudget } from '../src/ai/context.js';
import type { ChatMessage } from '../src/ai/llm.js';
import { tenantStats } from '../src/admin/stats.js';
import { recordMetric } from '../src/db/metrics.js';
import { addMessage, getOrCreateConversation } from '../src/db/repos.js';
import { conversations, metrics } from '../src/db/schema.js';
import { eq } from 'drizzle-orm';
import { setup } from './panel.js';
import { DateTime } from 'luxon';

describe('estadísticas (NEG-01)', () => {
  it('cuenta citas, cambios, derivaciones, errores, tiempos y abandonos sin datos personales', async () => {
    const s = await setup();
    const t = s.tenant;
    const book = async (hour: string, phone: string) => {
      const r = await s.booking.create(t, {
        service: t.servicios[0]!,
        location: t.ubicaciones[0]!,
        phone,
        clientName: 'Ana',
        start: DateTime.fromISO(`2026-10-29T${hour}`, { zone: t.zona_horaria }),
      });
      if (!r.creada) throw new Error('debería crearse');
      return r.cita;
    };
    const a = await book('10:00', '34600000001');
    await book('12:00', '34600000002');
    await s.booking.cancel(t, a);
    for (const [kind, value] of [
      ['derivada', 1],
      ['herramienta_ok', 1],
      ['herramienta_ok', 1],
      ['herramienta_ok', 1],
      ['herramienta_error', 1],
      ['respuesta_ms', 2000],
      ['respuesta_ms', 4000],
    ] as const)
      await recordMetric(s.db, t.id, kind, value);
    // One client wrote two days ago and never booked: abandoned. The other booked.
    const lost = await getOrCreateConversation(s.db, t.id, '34699999999', 'x@s.whatsapp.net');
    await addMessage(s.db, { conversationId: lost.id, role: 'user', content: 'precio?' });
    await getOrCreateConversation(s.db, t.id, '34600000002', 'y@s.whatsapp.net');
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    await s.db.update(conversations).set({ updatedAt: twoDaysAgo }).where(eq(conversations.id, lost.id));

    const from = new Date(Date.now() - 7 * 86_400_000);
    const stats = await tenantStats(s.db, t.id, from, new Date());
    expect(stats).toMatchObject({
      citasCreadas: 2,
      canceladas: 1,
      reprogramadas: 0,
      derivadas: 1,
      herramientas: { ok: 3, error: 1, tasaError: 25 },
      respuestaMediaMs: 3000,
      conversacionesAbandonadas: 1,
    });
    expect(JSON.stringify(stats)).not.toMatch(/346|Ana/);

    const res = await s.req(`/api/tenants/${t.id}/stats?desde=2020-01-01&hasta=2030-01-01`);
    expect(((await res.json()) as { citasCreadas: number }).citasCreadas).toBe(2);
    expect((await s.req(`/api/tenants/${t.id}/stats?desde=ayer`)).status).toBe(400);
    expect((await s.db.select().from(metrics)).every((m) => !('phone' in m))).toBe(true);
  });

  it('marcar una cita pasada como "no se presentó" la cuenta como ausencia y la refleja en la hoja', async () => {
    const s = await setup();
    const t = s.tenant;
    const r = await s.booking.create(t, {
      service: t.servicios[0]!,
      location: t.ubicaciones[0]!,
      phone: '34600000001',
      clientName: 'Ana',
      start: DateTime.fromISO('2026-10-29T10:00', { zone: t.zona_horaria }),
    });
    if (!r.creada) throw new Error('debería crearse');
    const mark = (status: string) =>
      s.req(`/api/tenants/${t.id}/appointments/${r.cita.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status }),
      });
    expect((await mark('ausente')).status).toBe(409); // still in the future for the test clock
    (s.booking as unknown as { clock: () => DateTime }).clock = () =>
      DateTime.fromISO('2026-10-30T10:00', { zone: t.zona_horaria });
    expect((await mark('ausente')).status).toBe(200);
    await s.settle();
    expect(s.sheets.rows[1]![10]).toBe('No se presentó');
    const stats = await tenantStats(
      s.db,
      t.id,
      new Date(Date.now() - 86_400_000),
      new Date(Date.now() + 86_400_000),
    );
    expect(stats.ausencias).toBe(1);
  });
});

describe('contexto del modelo (COM-01)', () => {
  const msg = (role: 'user' | 'assistant', chars: number): ChatMessage => ({
    role,
    content: 'x'.repeat(chars),
  });

  it('recorta el historial más antiguo y siempre empieza por un mensaje del cliente', () => {
    const history = [
      msg('user', 700),
      msg('assistant', 700),
      msg('user', 700),
      msg('assistant', 700),
      msg('user', 350),
    ];
    const all = fitHistory(history, 10_000);
    expect(all).toEqual({ kept: history, dropped: 0 });
    const some = fitHistory(history, estimateTokens('x'.repeat(1400)) + 20);
    expect(some.kept[0]!.role).toBe('user');
    expect(some.kept.at(-1)).toBe(history.at(-1));
    expect(some.dropped).toBeGreaterThan(0);
    expect(promptBudget('x'.repeat(3500), undefined, 8192)).toEqual({
      fixed: 1000,
      available: 8192 - RESPONSE_RESERVE - 1000,
    });
  });

  it('el panel avisa cuando la configuración ocupa demasiado contexto', async () => {
    const s = await setup({ numCtx: 4096 });
    const big = {
      ...s.tenant,
      info_extra: Array.from({ length: 40 }, (_, i) => `Dato ${i}: ${'texto largo '.repeat(20)}`),
    };
    expect(
      (await s.req(`/api/tenants/${s.tenant.id}`, { method: 'PUT', body: JSON.stringify(big) })).status,
    ).toBe(200);
    const p = (await (await s.req(`/api/tenants/${s.tenant.id}/prompt-size`)).json()) as {
      aviso: string | null;
      porcentaje: number;
    };
    expect(p.porcentaje).toBeGreaterThan(75);
    expect(p.aviso).toMatch(/memoria del modelo/);
    const normal = await setup();
    expect(
      ((await (await normal.req(`/api/tenants/${normal.tenant.id}/prompt-size`)).json()) as { aviso: null })
        .aviso,
    ).toBeNull();
  });
});

describe('accesibilidad (ACC-02)', () => {
  it('los colores del panel cumplen el contraste WCAG AA en ambos temas', () => {
    expect(execFileSync(process.execPath, ['scripts/check-contrast.mjs'], { encoding: 'utf8' })).toMatch(
      /correcto/,
    );
  });
});
