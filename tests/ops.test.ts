import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OllamaProvider } from '../src/ai/ollama.js';
import {
  Alerts,
  NtfyNotifier,
  TelegramNotifier,
  notifiersFromEnv,
  type Notifier,
} from '../src/ops/alerts.js';
import { HealthMonitor } from '../src/ops/health.js';
import { runShutdown } from '../src/ops/shutdown.js';
import { testDb } from './helpers.js';
import { setup } from './panel.js';

class MemoryNotifier implements Notifier {
  readonly name = 'memoria';
  sent: string[] = [];
  async send(title: string, message: string) {
    this.sent.push(`${title} | ${message}`);
  }
}

const okLlm = {
  chat: async () => ({ content: '', toolCalls: [] }),
  check: async () => ({ ok: true, message: 'ok' }),
};

describe('alertas (OPS-03)', () => {
  it('deduplica por clave, limita por hora y avisa cuando se resuelve', async () => {
    let now = 0;
    const n = new MemoryNotifier();
    const a = new Alerts([n], { dedupMs: 60_000, maxPerHour: 3, now: () => now });
    expect(await a.alert('ollama', 'Ollama caído', 'x')).toBe(true);
    expect(await a.alert('ollama', 'Ollama caído', 'x')).toBe(false);
    now = 61_000;
    expect(await a.alert('ollama', 'Ollama caído', 'x')).toBe(true);
    await a.resolved('ollama', 'Ollama', 'vuelve');
    await a.resolved('ollama', 'Ollama', 'vuelve');
    expect(await a.alert('mysql', 'MySQL', 'x')).toBe(true);
    expect(await a.alert('disco', 'Disco', 'x')).toBe(false); // 3 per hour reached
    expect(n.sent).toEqual([
      '⚠️ Agendo: Ollama caído | x',
      '⚠️ Agendo: Ollama caído | x',
      '✅ Agendo: Ollama | vuelve',
      '⚠️ Agendo: MySQL | x',
    ]);
  });

  it('un canal que falla no impide los demás', async () => {
    const good = new MemoryNotifier();
    const bad: Notifier = { name: 'roto', send: async () => Promise.reject(new Error('caído')) };
    expect(await new Alerts([bad, good]).alert('k', 't', 'm')).toBe(true);
    expect(good.sent).toHaveLength(1);
  });

  it('Telegram y ntfy envían lo esperado; se configuran desde .env', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    await new TelegramNotifier('TOKEN', '42', fake).send('Título', 'Texto');
    await new NtfyNotifier('https://ntfy.sh/mi-tema', 'tk', fake).send('Disco casi lleno', 'Queda 5%');
    expect(calls[0]!.url).toBe('https://api.telegram.org/botTOKEN/sendMessage');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ chat_id: '42', text: 'Título\n\nTexto' });
    const headers = calls[1]!.init.headers as Record<string, string>;
    expect(calls[1]!.url).toBe('https://ntfy.sh/mi-tema');
    expect(Buffer.from(headers.Title!.slice(10, -2), 'base64').toString()).toBe('Disco casi lleno');
    expect(headers.Authorization).toBe('Bearer tk');
    expect(notifiersFromEnv({ ALERT_NTFY_URL: 'https://ntfy.sh/x' }).map((x) => x.name)).toEqual(['ntfy']);
    expect(notifiersFromEnv({ ALERT_TELEGRAM_BOT_TOKEN: 't' })).toEqual([]);
  });
});

describe('salud del sistema', () => {
  function monitor(
    db: Awaited<ReturnType<typeof testDb>>,
    over: Partial<ConstructorParameters<typeof HealthMonitor>[0]> = {},
  ) {
    const n = new MemoryNotifier();
    const dir = mkdtempSync(join(tmpdir(), 'agendo-health-'));
    const m = new HealthMonitor({
      db,
      llm: okLlm,
      alerts: new Alerts([n]),
      whatsapp: async () => [{ tenant: 'mi-estudio-web', status: 'conectado' }],
      diskPath: dir,
      minFreeDiskPercent: 0.001,
      backupStatusFile: join(dir, 'backup-status.json'),
      backupMaxAgeHours: 36,
      now: () => new Date('2026-10-29T12:00:00Z'),
      ...over,
    });
    return { m, n, dir };
  }

  it('todo bien: ok', async () => {
    const { m } = monitor(await testDb());
    const s = await m.check();
    expect(s).toMatchObject({
      status: 'ok',
      mysql: { ok: true },
      ollama: { ok: true },
      sync: { fallidos: 0 },
    });
    expect(s.disk!.freePercent).toBeGreaterThan(0);
  });

  it('degradado y con alerta si Ollama cae, WhatsApp no está conectado o el backup es viejo o falló', async () => {
    const db = await testDb();
    const down = monitor(db, {
      llm: { ...okLlm, check: async () => ({ ok: false, message: 'Ollama no responde' }) },
    });
    expect((await down.m.check()).status).toBe('degraded');
    expect(down.n.sent).toEqual(['⚠️ Agendo: Ollama caído | Ollama no responde']);

    const wa = monitor(db, { whatsapp: async () => [{ tenant: 'x', status: 'sesion_cerrada' }] });
    expect((await wa.m.check()).status).toBe('degraded');

    const old = monitor(db);
    writeFileSync(join(old.dir, 'backup-status.json'), '﻿{"ok":true,"at":"2026-10-27T03:00:00Z"}');
    expect((await old.m.check()).backup).toMatchObject({ ok: true, stale: true });
    expect(old.n.sent[0]).toMatch(/Copia de seguridad/);

    const failed = monitor(db);
    writeFileSync(
      join(failed.dir, 'backup-status.json'),
      '{"ok":false,"at":"2026-10-29T03:00:00Z","error":"mysqldump"}',
    );
    expect((await failed.m.check()).status).toBe('degraded');
    expect(failed.n.sent[0]).toMatch(/falló: mysqldump/);

    const fine = monitor(db);
    writeFileSync(join(fine.dir, 'backup-status.json'), '{"ok":true,"at":"2026-10-29T03:00:00Z"}');
    expect((await fine.m.check()).status).toBe('ok');
  });

  it('/health es público y mínimo; /health/detalle necesita sesión', async () => {
    const db = await testDb();
    const { m } = monitor(db, {
      llm: { ...okLlm, check: async () => ({ ok: false, message: 'secreto interno' }) },
    });
    const s = await setup({ health: m });
    const pub = await s.app.request('/health');
    expect(pub.status).toBe(200);
    expect(await pub.json()).toEqual({ status: 'degraded' });
    expect((await s.app.request('/health/detalle')).status).toBe(401);
    const detail = (await (await s.req('/health/detalle')).json()) as { mysql: { ok: boolean } };
    expect(detail.mysql.ok).toBe(true);
  });
});

describe('Ollama (COM-02)', () => {
  const reply = (body: string, status = 200) => new Response(body, { status });
  const fakeFetch = (responses: (() => Response | Promise<Response>)[]) => {
    let i = 0;
    const f = (async () => responses[Math.min(i++, responses.length - 1)]!()) as unknown as typeof fetch;
    return { f, calls: () => i };
  };

  it('reintenta errores de red y 5xx con espera, y devuelve la respuesta', async () => {
    const { f, calls } = fakeFetch([
      () => Promise.reject(new TypeError('fetch failed')),
      () => reply('{"error":"model is loading"}', 503),
      () => reply('{"message":{"content":" hola "}}'),
    ]);
    const llm = new OllamaProvider('http://ollama', 'qwen', { fetchImpl: f, retryDelayMs: 1 });
    expect(await llm.chat([{ role: 'user', content: 'x' }])).toEqual({ content: 'hola', toolCalls: [] });
    expect(calls()).toBe(3);
  });

  it('una respuesta que no es JSON da un error claro', async () => {
    const { f, calls } = fakeFetch([() => reply('<html>Bad gateway</html>', 200)]);
    const llm = new OllamaProvider('http://ollama', 'qwen', { fetchImpl: f, retryDelayMs: 1 });
    await expect(llm.chat([])).rejects.toThrow(/no es JSON \(HTTP 200\): <html>Bad gateway/);
    expect(calls()).toBe(1);
  });

  it('un timeout se reintenta y acaba en un error claro; una cancelación no se reintenta', async () => {
    const hang = (_u: string, init: RequestInit) =>
      new Promise<Response>((_, reject) =>
        init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
      );
    let n = 0;
    const counting = ((u: string, i: RequestInit) => (n++, hang(u, i))) as unknown as typeof fetch;
    const llm = new OllamaProvider('http://ollama', 'qwen', {
      fetchImpl: counting,
      timeoutMs: 20,
      retryDelayMs: 1,
    });
    await expect(llm.chat([])).rejects.toThrow(/no ha respondido en 0 s/);
    expect(n).toBe(3);
    n = 0;
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 10);
    const slow = new OllamaProvider('http://ollama', 'qwen', { fetchImpl: counting, timeoutMs: 10_000 });
    await expect(slow.chat([], undefined, ctrl.signal)).rejects.toThrow();
    expect(n).toBe(1);
  });
});

describe('apagado ordenado (COD-03)', () => {
  it('ejecuta los pasos en orden aunque uno falle y devuelve el código de salida', async () => {
    const order: string[] = [];
    const code = await runShutdown(
      [
        { name: 'a', run: () => void order.push('a') },
        { name: 'b', run: async () => Promise.reject(new Error('x')) },
        { name: 'c', run: () => void order.push('c') },
      ],
      1000,
    );
    expect(order).toEqual(['a', 'c']);
    expect(code).toBe(1);
    expect(await runShutdown([{ name: 'ok', run: () => undefined }], 1000)).toBe(0);
    expect(await runShutdown([{ name: 'colgado', run: () => new Promise(() => {}) }], 20)).toBe(1);
  });
});
