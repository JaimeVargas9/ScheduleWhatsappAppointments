import { describe, expect, it } from 'vitest';
import {
  createSession,
  createUser,
  ensureFirstAdmin,
  hashPassword,
  lockMsAfter,
  validateSession,
  verifyPassword,
} from '../src/admin/auth.js';
import { getOrCreateConversation, saveTenant } from '../src/db/repos.js';
import { loginAttempts, sessions } from '../src/db/schema.js';
import { exampleTenant, testDb } from './helpers.js';
import { setup } from './panel.js';

const json = { 'content-type': 'application/json' };
const cookieOf = (res: Response) => res.headers.get('set-cookie')?.split(';')[0] ?? '';

describe('contraseñas y sesiones (SEG-01)', () => {
  it('scrypt con sal: dos hashes distintos de la misma contraseña, ambos válidos', async () => {
    const a = await hashPassword('una contraseña larga');
    const b = await hashPassword('una contraseña larga');
    expect(a).toMatch(/^scrypt\$32768\$8\$1\$[\w-]{22}\$[\w-]{86}$/);
    expect(a).not.toBe(b);
    expect(await verifyPassword('una contraseña larga', a)).toBe(true);
    expect(await verifyPassword('otra', a)).toBe(false);
  });

  it('la cookie es opaca, HttpOnly y SameSite=Strict, y Secure solo con HTTPS', async () => {
    const s = await setup();
    const http = await s.login('admin', 'secreto1234');
    const set = http.headers.get('set-cookie')!;
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/SameSite=Strict/);
    expect(set).not.toMatch(/Secure/);
    expect(set).not.toContain('admin');
    const [row] = await s.db.select().from(sessions);
    expect(row!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(set).not.toContain(row!.tokenHash);
    const https = await s.app.request('https://panel.local/login', {
      method: 'POST',
      body: new URLSearchParams({ user: 'admin', password: 'secreto1234' }),
    });
    expect(https.headers.get('set-cookie')).toMatch(/Secure/);
    expect(https.headers.get('strict-transport-security')).toMatch(/max-age/);
    expect(http.headers.get('strict-transport-security')).toBeNull();
  });

  it('cerrar sesión la revoca en el servidor y entrar de nuevo la rota', async () => {
    const s = await setup();
    const first = cookieOf(await s.login('admin', 'secreto1234'));
    const second = cookieOf(await s.login('admin', 'secreto1234', { cookie: first }));
    expect(second).not.toBe(first);
    const me = (c: string) => s.app.request('/api/me', { headers: { cookie: c } });
    expect((await me(first)).status).toBe(401);
    expect((await me(second)).status).toBe(200);
    await s.app.request('/logout', { method: 'POST', headers: { cookie: second } });
    expect((await me(second)).status).toBe(401);
  });

  it('cambiar la contraseña cierra todas las sesiones y deja abierta solo la nueva', async () => {
    const s = await setup();
    const other = cookieOf(await s.login('admin', 'secreto1234'));
    const mine = cookieOf(await s.login('admin', 'secreto1234'));
    const change = (actual: string) =>
      s.app.request('/api/me/password', {
        method: 'POST',
        headers: { cookie: mine, ...json },
        body: JSON.stringify({ actual, nueva: 'nueva-clave-segura' }),
      });
    expect((await change('mal')).status).toBe(400);
    const ok = await change('secreto1234');
    expect(ok.status).toBe(200);
    const renewed = cookieOf(ok);
    for (const c of [other, mine])
      expect((await s.app.request('/api/me', { headers: { cookie: c } })).status).toBe(401);
    expect((await s.app.request('/api/me', { headers: { cookie: renewed } })).status).toBe(200);
  });

  it('caduca por inactividad y por tiempo absoluto', async () => {
    const db = await testDb();
    const u = await createUser(db, { username: 'ana', password: 'secreto1234', role: 'admin' });
    const policy = { absoluteMs: 10 * 3_600_000, idleMs: 3_600_000 };
    const t0 = new Date('2026-10-27T08:00:00Z');
    const at = (h: number) => new Date(t0.getTime() + h * 3_600_000);
    const idle = await createSession(db, u.id, policy, t0);
    expect(await validateSession(db, idle, policy, at(0.5))).toMatchObject({ username: 'ana' });
    expect(await validateSession(db, idle, policy, at(1.4))).not.toBeNull();
    expect(await validateSession(db, idle, policy, at(3))).toBeNull();
    const busy = await createSession(db, u.id, policy, t0);
    for (let h = 0.9; h < 10; h += 0.9) expect(await validateSession(db, busy, policy, at(h))).not.toBeNull();
    expect(await validateSession(db, busy, policy, at(10.1))).toBeNull();
  });

  it('el primer administrador sale del .env solo si no hay usuarios', async () => {
    const db = await testDb();
    await expect(ensureFirstAdmin(db, {})).rejects.toThrow(/ADMIN_USER/);
    expect(await ensureFirstAdmin(db, { ADMIN_USER: 'Jefe', ADMIN_PASSWORD: '12345678' })).toBe('jefe');
    expect(await ensureFirstAdmin(db, { ADMIN_USER: 'otro', ADMIN_PASSWORD: '12345678' })).toBeNull();
  });
});

describe('usuarios, roles y acceso por negocio (UX-02)', () => {
  async function withBusinessUser() {
    const s = await setup();
    await saveTenant(s.db, exampleTenant({ id: 'otro-negocio', nombre: 'Otro' }));
    await createUser(s.db, {
      username: 'ana',
      password: 'clave-de-ana',
      role: 'negocio',
      tenantId: 'mi-estudio-web',
    });
    // Logged in apart from s.login, which keeps the admin session used by s.req.
    const ana = cookieOf(
      await s.app.request('/login', {
        method: 'POST',
        body: new URLSearchParams({ user: 'ana', password: 'clave-de-ana' }),
      }),
    );
    const asAna = (path: string, init: RequestInit = {}) =>
      s.app.request(path, { ...init, headers: { cookie: ana, ...json, ...(init.headers ?? {}) } });
    return { ...s, asAna };
  }

  it('un usuario de negocio no puede ver ni tocar otro negocio', async () => {
    const s = await withBusinessUser();
    expect((await s.asAna('/api/tenants/mi-estudio-web')).status).toBe(200);
    for (const path of [
      '/api/tenants/otro-negocio',
      '/api/tenants/otro-negocio/events',
      '/api/tenants/otro-negocio/conversations',
      '/api/tenants/otro-negocio/sheet',
      '/api/tenants/otro-negocio/sync',
      '/api/tenants/no-existe',
    ])
      expect((await s.asAna(path)).status).toBe(403);
    expect((await s.asAna('/api/tenants/otro-negocio', { method: 'PUT', body: '{}' })).status).toBe(403);
    expect((await s.asAna('/api/tenants/otro-negocio/sync/reconcile', { method: 'POST' })).status).toBe(403);

    const conv = await getOrCreateConversation(
      s.db,
      'otro-negocio',
      '34600111222',
      '34600111222@s.whatsapp.net',
    );
    expect((await s.asAna(`/api/conversations/${conv.id}/messages`)).status).toBe(404);
    expect((await s.asAna(`/api/conversations/${conv.id}/reactivate`, { method: 'POST' })).status).toBe(404);

    const overview = (await (await s.asAna('/api/overview')).json()) as { tenants: { id: string }[] };
    expect(overview.tenants.map((t) => t.id)).toEqual(['mi-estudio-web']);
  });

  it('solo un administrador gestiona usuarios y crea negocios', async () => {
    const s = await withBusinessUser();
    expect((await s.asAna('/api/users')).status).toBe(403);
    expect((await s.asAna('/api/tenants', { method: 'POST', body: '{}' })).status).toBe(403);
    const create = (body: object) => s.req('/api/users', { method: 'POST', body: JSON.stringify(body) });
    expect(
      (
        await create({
          username: 'luis',
          password: 'clave-de-luis',
          role: 'negocio',
          tenantId: 'otro-negocio',
        })
      ).status,
    ).toBe(201);
    expect((await create({ username: 'pepe', password: 'corta', role: 'admin' })).status).toBe(400);
    expect((await create({ username: 'luis', password: 'clave-de-luis', role: 'admin' })).status).toBe(409);
    const list = (await (await s.req('/api/users')).json()) as { username: string }[];
    expect(list.map((u) => u.username)).toEqual(['admin', 'ana', 'luis']);
    expect(JSON.stringify(list)).not.toContain('scrypt');
    const me = (await (await s.req('/api/me')).json()) as { id: number };
    expect((await s.req(`/api/users/${me.id}`, { method: 'DELETE' })).status).toBe(409);
  });
});

describe('límite de intentos de acceso (SEG-02)', () => {
  it('bloqueo progresivo por usuario y por IP, con el mismo mensaje genérico', async () => {
    expect([4, 5, 6, 7, 20].map(lockMsAfter)).toEqual([0, 60_000, 120_000, 240_000, 3_600_000]);
    const s = await setup();
    const unknown = await s.login('nadie', 'x');
    for (let i = 0; i < 4; i++) await s.login('admin', 'mal');
    const locked = await s.login('admin', 'secreto1234');
    expect(locked.headers.get('location')).toBe(unknown.headers.get('location'));
    expect(locked.headers.get('set-cookie')).toBeNull();
    // The IP is locked too, so another user from it cannot get in either.
    await createUser(s.db, { username: 'ana', password: 'clave-de-ana', role: 'admin' });
    expect((await s.login('ana', 'clave-de-ana')).headers.get('set-cookie')).toBeNull();
    // Once the lock-out is over, the right password works and the counters are cleared.
    await s.db.update(loginAttempts).set({ lockedUntil: null });
    expect((await s.login('admin', 'secreto1234')).headers.get('set-cookie')).toMatch(/panel_session=/);
    expect((await s.db.select().from(loginAttempts)).map((r) => r.key)).toEqual(['user:nadie']);
  });
});

describe('errores y cabeceras (SEG-04, SEG-05)', () => {
  it('errores tipados; el 500 es genérico con id de correlación', async () => {
    const s = await setup();
    expect((await s.req('/api/tenants/mi-estudio-web/appointments/nada/slots?date=2026-10-29')).status).toBe(
      404,
    );
    expect((await s.req('/api/conversations/999/messages')).status).toBe(404);
    expect((await s.req('/api/no-existe')).status).toBe(404);
    expect((await s.req('/api/tenants/mi-estudio-web/events?start=ayer')).status).toBe(400);

    const broken = await setup({
      llm: {
        chat: async () => ({ content: '', toolCalls: [] }),
        check: async () => {
          throw new Error('ECONNREFUSED 10.0.0.5 clave-interna');
        },
      },
    });
    const res = await broken.req('/api/overview');
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; id: string };
    expect(body.id).toMatch(/^[0-9a-f]{8}$/);
    expect(body.error).toContain(body.id);
    expect(body.error).not.toMatch(/ECONNREFUSED|clave-interna/);
  });

  it('cabeceras de seguridad, CSP con nonce para FullCalendar y no-store', async () => {
    const s = await setup();
    const res = await s.req('/');
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy')!;
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/fonts\.googleapis|unsafe-eval|script-src[^;]*unsafe-inline/);
    const nonce = csp.match(/'nonce-([^']+)'/)![1]!;
    const html = await res.text();
    expect(html).toContain(`<meta name="csp-nonce" content="${nonce}" />`);
    expect(html).not.toMatch(/fonts\.googleapis|fonts\.gstatic/);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
    expect(res.headers.get('permissions-policy')).toContain('camera=()');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await s.req('/api/me')).headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    const font = await s.app.request('/fonts/plus-jakarta-sans-latin-wght-normal.woff2');
    expect(font.status).toBe(200);
    expect(font.headers.get('cache-control')).toContain('immutable');
    const login = await s.app.request('/login');
    expect(await login.text()).not.toContain('<script>');
    expect((await s.app.request('/login.js')).status).toBe(200);
  });

  it('rechaza escrituras desde otro origen y cuerpos demasiado grandes', async () => {
    const s = await setup();
    const evil = await s.req('/api/tenants/mi-estudio-web/sync/reconcile', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });
    expect(evil.status).toBe(403);
    const opaque = await s.app.request('/login', {
      method: 'POST',
      headers: { origin: 'null' },
      body: new URLSearchParams({ user: 'admin', password: 'secreto1234' }),
    });
    expect(opaque.status).toBe(403);
    const same = await s.app.request('http://localhost/login', {
      method: 'POST',
      headers: { origin: 'http://localhost' },
      body: new URLSearchParams({ user: 'admin', password: 'secreto1234' }),
    });
    expect(same.status).toBe(302);
    const huge = await s.req('/api/tenants/mi-estudio-web', { method: 'PUT', body: 'x'.repeat(1_100_000) });
    expect(huge.status).toBe(413);
  });
});
