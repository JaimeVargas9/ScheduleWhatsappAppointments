import { eq } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { createUser } from '../src/admin/auth.js';
import { runAgent } from '../src/ai/agent.js';
import {
  addMessage,
  findConversation,
  getAppointment,
  getOrCreateConversation,
  getTenant,
  listLogs,
  markProcessed,
  saveTenant,
  updateConversation,
} from '../src/db/repos.js';
import { auditLog, conversations, processedMessages, syncJobs } from '../src/db/schema.js';
import { runRetention } from '../src/legal/retention.js';
import { parseTenantConfig } from '../src/tenants/schema.js';
import { exampleTenant } from './helpers.js';
import { setup } from './panel.js';

const PHONE = '34600111222';
const at = (iso: string) => DateTime.fromISO(iso, { zone: 'Europe/Madrid' });

async function withClient() {
  const s = await setup();
  const conv = await getOrCreateConversation(s.db, s.tenant.id, PHONE, `${PHONE}@s.whatsapp.net`);
  await addMessage(s.db, {
    conversationId: conv.id,
    role: 'user',
    content: 'Hola, soy Ana López, mi email es ana@x.es',
  });
  const r = await s.booking.create(s.tenant, {
    service: s.tenant.servicios[0]!,
    location: s.tenant.ubicaciones[0]!,
    phone: PHONE,
    clientName: 'Ana López',
    start: at('2026-10-29T10:00'),
    notes: 'alérgica al látex',
  });
  if (!r.creada) throw new Error('debería crearse');
  return { ...s, conv, cita: r.cita };
}

// Every text column of every table, to prove nothing personal is left behind.
async function dump(s: Awaited<ReturnType<typeof setup>>) {
  const [tables] = await s.db.$client.query(
    "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name NOT IN ('audit_log', '__drizzle_migrations')",
  );
  let all = '';
  for (const { t } of tables as { t: string }[]) {
    const [rows] = await s.db.$client.query(`SELECT * FROM \`${t}\``);
    all += JSON.stringify(rows);
  }
  return all;
}

describe('información de privacidad (LEG-01)', () => {
  it('el primer mensaje incluye el aviso RGPD con la URL y se registra la fecha; los siguientes no', async () => {
    const s = await setup();
    await saveTenant(s.db, { ...s.tenant, politica_privacidad_url: 'https://ejemplo.es/privacidad' });
    const tenant = (await getTenant(s.db, s.tenant.id))!;
    const conv = await getOrCreateConversation(s.db, tenant.id, PHONE, `${PHONE}@s.whatsapp.net`);
    const llm = {
      chat: async () => ({ content: '¡Hola! ¿En qué te ayudo?', toolCalls: [] }),
      check: async () => ({ ok: true, message: '' }),
    };
    const send = (text: string) =>
      runAgent(
        { db: s.db, llm, booking: s.booking, historyMessages: 20 },
        { tenant, conversationId: conv.id, phone: PHONE, text, handoff: async () => {} },
      );
    const first = await send('hola');
    expect(first).toContain('asistente virtual (IA)');
    expect(first).toContain('Mi Estudio Web usa tu nombre, tu teléfono');
    expect(first).toContain('https://ejemplo.es/privacidad');
    expect((await findConversation(s.db, tenant.id, PHONE))!.privacyInformedAt).not.toBeNull();
    expect(await send('otra cosa')).not.toContain('privacidad');
  });

  it('en modo live la URL de la política es obligatoria', () => {
    const t = exampleTenant();
    expect(() => parseTenantConfig({ ...t, modo: 'live' })).toThrow(/politica_privacidad_url/);
    expect(() => parseTenantConfig({ ...t, modo: 'live', politica_privacidad_url: 'no es url' })).toThrow(
      /URL no válida/,
    );
    expect(parseTenantConfig({ ...t, modo: 'live', politica_privacidad_url: 'https://x.es/p' }).modo).toBe(
      'live',
    );
  });
});

describe('derecho de acceso y borrado (UX-01, LEG-03)', () => {
  it('exporta en JSON todo lo que hay del cliente', async () => {
    const s = await withClient();
    const res = await s.req(`/api/tenants/${s.tenant.id}/clients/${PHONE}/export`);
    expect(res.headers.get('content-disposition')).toContain('attachment');
    const data = (await res.json()) as {
      citas: { codigo: string; notas: string }[];
      conversaciones: { mensajes: unknown[] }[];
    };
    expect(data.citas).toEqual([
      expect.objectContaining({ codigo: s.cita.code, notas: 'alérgica al látex' }),
    ]);
    expect(data.conversaciones[0]!.mensajes).toHaveLength(1);
  });

  it('borra todo lo personal de MySQL y anonimiza Google sin borrar la fila de la hoja', async () => {
    const s = await withClient();
    const bad = await s.req(`/api/tenants/${s.tenant.id}/clients/${PHONE}/erase`, {
      method: 'POST',
      body: JSON.stringify({ confirmacion: '34699999999' }),
    });
    expect(bad.status).toBe(400);
    const res = await s.req(`/api/tenants/${s.tenant.id}/clients/${PHONE}/erase`, {
      method: 'POST',
      body: JSON.stringify({ confirmacion: '+34 600 111 222' }),
    });
    expect(await res.json()).toEqual({ citas: 1, conversaciones: 1 });
    await s.settle();

    const all = await dump(s);
    for (const secret of [PHONE, 'Ana', 'López', 'látex', 'ana@x.es']) expect(all).not.toContain(secret);
    expect((await getAppointment(s.db, s.tenant.id, s.cita.id))!.code).toBe(s.cita.code);
    expect(s.sheets.rows).toHaveLength(2);
    expect(s.sheets.rows[1]!.slice(2, 4)).toEqual(['[borrado]', '[borrado]']);
    const ev = [...s.calendar.events.values()][0]!;
    expect(`${ev.summary} ${ev.description}`).not.toMatch(/Ana|600111222|látex/);
    const [entry] = await s.db.select().from(auditLog);
    expect(entry).toMatchObject({ username: 'admin', action: 'borrado_rgpd' });
    expect(JSON.stringify(entry!.detail)).not.toContain(PHONE);
  });

  it('si Google está caído el dato personal se borra igual de MySQL y la anonimización queda en cola', async () => {
    const s = await withClient();
    s.sheets.upsertRow = async () => {
      throw new Error('503');
    };
    await s.req(`/api/tenants/${s.tenant.id}/clients/${PHONE}/erase`, {
      method: 'POST',
      body: JSON.stringify({ confirmacion: PHONE }),
    });
    await s.settle();
    expect(await dump(s)).not.toContain('Ana López');
    const jobs = await s.db.select().from(syncJobs);
    expect(jobs.some((j) => j.target === 'sheets' && j.status === 'pending' && j.op === 'anonymize')).toBe(
      true,
    );
  });

  it('solo un administrador puede exportar, borrar o dar de baja', async () => {
    const s = await withClient();
    await createUser(s.db, {
      username: 'ana',
      password: 'clave-de-ana',
      role: 'negocio',
      tenantId: s.tenant.id,
    });
    const login = await s.app.request('/login', {
      method: 'POST',
      body: new URLSearchParams({ user: 'ana', password: 'clave-de-ana' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const asAna = (path: string, method = 'GET') =>
      s.app.request(path, {
        method,
        headers: { cookie, 'content-type': 'application/json' },
        body: method === 'POST' ? '{"confirmacion":"x"}' : undefined,
      });
    expect((await asAna(`/api/tenants/${s.tenant.id}/clients/${PHONE}/export`)).status).toBe(403);
    expect((await asAna(`/api/tenants/${s.tenant.id}/clients/${PHONE}/erase`, 'POST')).status).toBe(403);
    expect((await asAna(`/api/tenants/${s.tenant.id}/offboard`, 'POST')).status).toBe(403);
  });

  it('dar de baja el negocio borra sus datos personales, sus usuarios y lo oculta', async () => {
    const s = await withClient();
    await createUser(s.db, {
      username: 'ana',
      password: 'clave-de-ana',
      role: 'negocio',
      tenantId: s.tenant.id,
    });
    const exported = await s.req(`/api/tenants/${s.tenant.id}/export`);
    expect(((await exported.json()) as { clientes: unknown[] }).clientes).toHaveLength(1);
    expect(
      (
        await s.req(`/api/tenants/${s.tenant.id}/offboard`, {
          method: 'POST',
          body: '{"confirmacion":"otro"}',
        })
      ).status,
    ).toBe(400);
    const res = await s.req(`/api/tenants/${s.tenant.id}/offboard`, {
      method: 'POST',
      body: JSON.stringify({ confirmacion: s.tenant.id }),
    });
    expect(await res.json()).toEqual({ citas: 1, conversaciones: 1 });
    expect(await getTenant(s.db, s.tenant.id)).toBeUndefined();
    expect((await s.req(`/api/tenants/${s.tenant.id}`)).status).toBe(404);
    const all = await dump(s);
    expect(all).not.toContain('Ana López');
    expect(all).not.toContain('"username":"ana"');
  });
});

describe('conservación y purga (LEG-02, REN-03)', () => {
  it('purga conversaciones viejas salvo cita reciente, anonimiza citas viejas y limpia lo técnico', async () => {
    const s = await withClient(); // Ana: appointment on 29/10/2026, kept
    await getOrCreateConversation(s.db, s.tenant.id, '34611000000', '34611000000@s.whatsapp.net');
    await s.db.update(conversations).set({ updatedAt: '2024-01-01T00:00:00.000Z' });
    await markProcessed(s.db, s.tenant.id, 'VIEJO');
    await s.db.update(processedMessages).set({ createdAt: '2024-01-01T00:00:00.000Z' });
    await markProcessed(s.db, s.tenant.id, 'NUEVO');
    await s.db
      .update(processedMessages)
      .set({ createdAt: '2027-05-25T00:00:00.000Z' })
      .where(eq(processedMessages.messageId, 'NUEVO'));

    const now = new Date('2027-06-01T00:00:00Z'); // 7 months after Ana's appointment
    const r1 = await runRetention(s.db, [s.tenant], { now });
    expect(r1.negocios[s.tenant.id]).toEqual({ conversaciones: 1, citas: 0 });
    expect(await findConversation(s.db, s.tenant.id, '34611000000')).toBeUndefined();
    expect(await findConversation(s.db, s.tenant.id, PHONE)).toBeDefined();
    expect(r1.tecnico.processed_messages).toBe(1);

    const later = new Date('2029-01-01T00:00:00Z'); // > 24 months: the appointment is anonymised too
    const r2 = await runRetention(s.db, [s.tenant], { now: later });
    expect(r2.negocios[s.tenant.id]).toEqual({ conversaciones: 1, citas: 1 });
    expect((await getAppointment(s.db, s.tenant.id, s.cita.id))!.clientName).toBe('[borrado]');
    await s.worker.runOnce();
    expect(s.sheets.rows[1]![2]).toBe('[borrado]');
    expect((await listLogs(s.db, null)).some((l) => l.event === 'purga_conservacion')).toBe(true);
    const again = await runRetention(s.db, [s.tenant], { now: later });
    expect(again.negocios[s.tenant.id]).toEqual({ conversaciones: 0, citas: 0 });
  });

  it('respeta los plazos configurados por negocio', async () => {
    const s = await withClient();
    const tenant = { ...s.tenant, conservacion: { conversaciones_meses: 1, citas_meses: 1 } };
    await updateConversation(s.db, s.conv.id, {});
    await s.db.update(conversations).set({ updatedAt: '2026-11-01T00:00:00.000Z' });
    const r = await runRetention(s.db, [tenant], { now: new Date('2027-01-15T00:00:00Z') });
    expect(r.negocios[tenant.id]).toEqual({ conversaciones: 1, citas: 1 });
  });
});
