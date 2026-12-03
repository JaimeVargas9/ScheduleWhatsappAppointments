import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PipelineDeps } from '../src/whatsapp/inbound.js';
import { SessionManager, type WaEvent } from '../src/whatsapp/manager.js';
import { RateLimiter, Semaphore } from '../src/whatsapp/limits.js';

type Handler = (data: unknown) => void;

// A stand-in for a Baileys socket: the test drives its connection events.
function fakeBaileys() {
  const sockets: { emit: (event: string, data: unknown) => void; ended: boolean }[] = [];
  const makeSocket = (() => {
    const handlers = new Map<string, Handler[]>();
    const sock = {
      ended: false,
      user: { id: '34611000000:1@s.whatsapp.net' },
      ev: { on: (event: string, cb: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), cb]) },
      end: () => void (sock.ended = true),
      logout: async () => {},
      emit: (event: string, data: unknown) => handlers.get(event)?.forEach((h) => h(data)),
    };
    sockets.push(sock);
    return sock;
  }) as unknown as NonNullable<ConstructorParameters<typeof SessionManager>[0]['makeSocket']>;
  const authState = (async () => ({ state: {}, saveCreds: async () => {} })) as unknown as NonNullable<
    ConstructorParameters<typeof SessionManager>[0]['authState']
  >;
  return { sockets, makeSocket, authState };
}

const close = (statusCode: number) => ({
  connection: 'close',
  lastDisconnect: { error: { output: { statusCode } } },
});

function setup() {
  const fake = fakeBaileys();
  const events: WaEvent[] = [];
  const deps = {
    db: { insert: () => ({ values: async () => undefined }) },
    allowedTestNumbers: [],
    humanDelay: async () => {},
    historyMessages: 20,
    limits: { maxChars: 1000, rate: new RateLimiter(10, 100), llm: new Semaphore(1), deadlineMs: 1000 },
  } as unknown as PipelineDeps;
  const manager = new SessionManager({
    ...deps,
    sessionsDir: mkdtempSync(join(tmpdir(), 'wa-test-')),
    getTenant: async () => undefined,
    onEvent: (e) => events.push(e),
    makeSocket: fake.makeSocket,
    authState: fake.authState,
  });
  return { manager, events, ...fake };
}

describe('reconexión de WhatsApp (manager.ts)', () => {
  afterEach(() => void vi.useRealTimers());

  it('reconecta con espera exponencial (1, 2, 4… s, máx. 60 s) y avisa de cada intento', async () => {
    vi.useFakeTimers();
    const s = setup();
    await s.manager.start('negocio');
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      s.sockets.at(-1)!.emit('connection.update', close(428));
      const before = s.sockets.length;
      let waited = 0;
      while (s.sockets.length === before) {
        await vi.advanceTimersByTimeAsync(500);
        waited += 500;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    expect(
      s.events.filter((e) => e.kind === 'reconectando').map((e) => (e as { retries: number }).retries),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect((await s.manager.status('negocio')).status).toBe('conectando');

    // Once connected, the counter starts again from zero.
    s.sockets.at(-1)!.emit('connection.update', { connection: 'open' });
    expect(s.events.at(-1)).toEqual({ tenant: 'negocio', kind: 'conectado' });
    s.sockets.at(-1)!.emit('connection.update', close(428));
    const before = s.sockets.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.sockets.length).toBe(before + 1);
  });

  it('un reinicio pedido por WhatsApp reconecta al momento y sin alerta', async () => {
    vi.useFakeTimers();
    const s = setup();
    await s.manager.start('negocio');
    s.sockets[0]!.emit('connection.update', close(515));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.sockets).toHaveLength(2);
    expect(s.events).toEqual([]);
  });

  it('si la sesión se cierra en el móvil pide escanear de nuevo y lo notifica', async () => {
    vi.useFakeTimers();
    const s = setup();
    await s.manager.start('negocio');
    s.sockets[0]!.emit('connection.update', close(401));
    expect(s.events[0]).toEqual({ tenant: 'negocio', kind: 'sesion_cerrada' });
    expect(await s.manager.status('negocio')).toMatchObject({ status: 'sesion_cerrada', needsRescan: true });
  });

  it('parar un negocio cancela la reconexión pendiente y el apagado espera a lo que está en curso', async () => {
    vi.useFakeTimers();
    const s = setup();
    await s.manager.start('negocio');
    s.sockets[0]!.emit('connection.update', close(428));
    s.manager.stopAll();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(s.sockets).toHaveLength(1);
    await s.manager.start('otro');
    s.sockets[1]!.emit('connection.update', { connection: 'open' });
    s.manager.stopAll();
    expect(s.sockets[1]!.ended).toBe(true);
    vi.useRealTimers();
    expect(await s.manager.drain(1000)).toBe(true);
  });
});
