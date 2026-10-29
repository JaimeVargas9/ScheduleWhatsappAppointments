import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { serve, type ServerType } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { NONCE, secureHeaders } from 'hono/secure-headers';
import { DateTime } from 'luxon';
import { z } from 'zod';
import type { LLMProvider } from '../ai/llm.js';
import { cancellationMessage, rescheduleMessage } from '../booking/messages.js';
import type { BookingService } from '../booking/service.js';
import type { Db } from '../db/client.js';
import {
  addLog,
  allAppointments,
  appointmentsInRange,
  audit,
  getAppointment,
  getConversation,
  getTenant,
  listConversations,
  listLogs,
  listTenants,
  messagesAfter,
  saveTenant,
  tenantExists,
  updateConversation,
} from '../db/repos.js';
import type { Google } from '../google/index.js';
import { promptBudget } from '../ai/context.js';
import { buildSystemPrompt } from '../ai/prompt.js';
import { TOOL_DEFINITIONS } from '../ai/tools/index.js';
import { eraseClient, exportClient, exportTenant, offboardTenant } from '../legal/gdpr.js';
import { rescheduleTenantReminders } from '../reminders/reminders.js';
import { tenantStats } from './stats.js';
import type { HealthMonitor } from '../ops/health.js';
import { SHEET_HEADER } from '../google/sheets.js';
import { retryFailed, syncCounts, syncStates } from '../sync/outbox.js';
import { sheetRow } from '../sync/project.js';
import { reconcile } from '../sync/reconcile.js';
import type { SyncWorker } from '../sync/worker.js';
import { parseTenantConfig, type TenantConfig } from '../tenants/schema.js';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../util/errors.js';
import { log, maskPhone } from '../util/log.js';
import { fromRoot } from '../util/paths.js';
import type { SessionManager } from '../whatsapp/manager.js';
import {
  attemptKeys,
  clearFailures,
  countOtherAdmins,
  createSession,
  createUser,
  deleteUser,
  dummyPasswordHash,
  findUser,
  isLocked,
  listUsers,
  recordFailure,
  revokeSession,
  setPassword,
  validateSession,
  verifyPassword,
  type PublicUser,
  type SessionPolicy,
} from './auth.js';

export type SecurityOptions = SessionPolicy & {
  // 'auto': Secure cookie + HSTS only when the request arrived over HTTPS.
  cookieSecure: 'auto' | 'always' | 'never';
  // Trust X-Forwarded-For / X-Forwarded-Proto (only behind your own reverse proxy or tunnel).
  trustProxy: boolean;
  maxBodyBytes: number;
};

export const DEFAULT_SECURITY: SecurityOptions = {
  absoluteMs: 7 * 24 * 3_600_000,
  idleMs: 8 * 3_600_000,
  cookieSecure: 'auto',
  trustProxy: false,
  maxBodyBytes: 1_000_000,
};

export type AdminDeps = {
  db: Db;
  google: Google;
  booking: BookingService;
  llm: LLMProvider;
  sessions: SessionManager;
  sync: Pick<SyncWorker, 'kick'>;
  model: string;
  security?: Partial<SecurityOptions>;
  health?: Pick<HealthMonitor, 'last' | 'check'>;
  // OLLAMA_NUM_CTX, to warn when a business' configuration makes the prompt too long (COM-01).
  numCtx?: number;
};

type Env = { Variables: { user: PublicUser; secureHeadersNonce?: string } };

const PUBLIC = fromRoot('src/admin/public');
const SESSION = 'panel_session';
const FONTS = fromRoot('node_modules/@fontsource-variable/plus-jakarta-sans/files');
const vendor = (path: string) => readFileSync(fromRoot('node_modules', path), 'utf8');
const mutating = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function createAdminApp(deps: AdminDeps) {
  const { db, google, booking, sessions } = deps;
  const security = { ...DEFAULT_SECURITY, ...deps.security };
  const app = new Hono<Env>();

  const clientIp = (c: Context) => {
    if (security.trustProxy) {
      const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
      if (forwarded) return forwarded;
    }
    try {
      return getConnInfo(c).remote.address ?? 'desconocida';
    } catch {
      return 'desconocida';
    }
  };
  const isHttps = (c: Context) =>
    new URL(c.req.url).protocol === 'https:' ||
    (security.trustProxy && c.req.header('x-forwarded-proto') === 'https');
  const secureCookie = (c: Context) =>
    security.cookieSecure === 'always' || (security.cookieSecure === 'auto' && isHttps(c));

  // ---- headers and request hygiene (SEG-05) ----

  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        // FullCalendar injects its CSS in a <style> element: it takes the nonce from <meta name="csp-nonce">.
        styleSrc: ["'self'", NONCE],
        // The panel's HTML templates use a few style="" attributes. Attributes cannot load or run
        // anything, so this only allows inline presentation, never scripts.
        styleSrcAttr: ["'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        // FullCalendar embeds its small icon font as a data: URL.
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
      xFrameOptions: 'DENY',
      xContentTypeOptions: 'nosniff',
      // same-origin (not no-referrer): with no-referrer browsers send "Origin: null" on form posts.
      referrerPolicy: 'same-origin',
      strictTransportSecurity: false,
      permissionsPolicy: {
        camera: [],
        microphone: [],
        geolocation: [],
        payment: [],
        usb: [],
      },
    }),
  );
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Robots-Tag', 'noindex, nofollow');
    if (isHttps(c)) c.header('Strict-Transport-Security', 'max-age=31536000');
    if (!c.res.headers.has('cache-control')) c.header('Cache-Control', 'no-store');
  });
  app.use(
    '*',
    bodyLimit({
      maxSize: security.maxBodyBytes,
      onError: (c) => c.json({ error: 'La petición es demasiado grande.' }, 413),
    }),
  );
  // No CORS headers are ever sent; on top of that, a write must come from the panel itself.
  const hostOf = (url: string) => {
    try {
      return new URL(url).host;
    } catch {
      return null; // "null" or garbage: treated as a foreign origin
    }
  };
  app.use('*', async (c, next) => {
    const origin = c.req.header('origin');
    if (mutating.has(c.req.method) && origin && hostOf(origin) !== hostOf(c.req.url))
      return c.json({ error: 'Origen no permitido' }, 403);
    return next();
  });

  // ---- errors (SEG-04) ----

  app.onError((err, c) => {
    if (err instanceof AppError) return c.json({ error: err.message }, err.status);
    if (err instanceof z.ZodError) return c.json({ error: err.issues.map((i) => i.message).join(', ') }, 400);
    const id = randomUUID().slice(0, 8);
    log.error({ err: err.message, stack: err.stack, path: c.req.path, id }, 'Error interno en el panel');
    return c.json({ error: `Error interno. Si se repite, comunica este código: ${id}`, id }, 500);
  });
  app.notFound((c) => c.json({ error: 'No encontrado' }, 404));

  // ---- public routes ----

  // Minimal and public (for uptime checkers): no internal details.
  app.get('/health', async (c) => {
    const snap = deps.health ? (deps.health.last ?? (await deps.health.check())) : null;
    return c.json({ status: snap?.status ?? 'ok' });
  });

  app.get('/login', serveStatic({ path: `${PUBLIC}/login.html` }));
  app.get('/login.js', serveStatic({ path: `${PUBLIC}/login.js` }));
  app.get('/login.css', serveStatic({ path: `${PUBLIC}/app.css` }));
  app.get('/logo.svg', serveStatic({ path: `${PUBLIC}/logo.svg` }));
  app.get('/fonts/:file{[a-z0-9-]+\\.woff2}', async (c, next) => {
    c.header('Cache-Control', 'public, max-age=31536000, immutable');
    return serveStatic({ path: `${FONTS}/${c.req.param('file')}` })(c, next);
  });
  app.get('/vendor/fullcalendar.js', (c) =>
    c.body(
      vendor('fullcalendar/index.global.min.js') +
        '\n' +
        vendor('@fullcalendar/core/locales/es.global.min.js'),
      200,
      {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'public, max-age=86400',
      },
    ),
  );

  // Same answer for a wrong password, an unknown user and a locked account (SEG-02).
  app.post('/login', async (c) => {
    const form = await c.req.parseBody();
    const username = String(form.user ?? '').slice(0, 64);
    const password = String(form.password ?? '').slice(0, 256);
    const keys = attemptKeys(clientIp(c), username);
    const fail = () => c.redirect('/login?error=1');
    if (await isLocked(db, keys)) {
      await verifyPassword(password, await dummyPasswordHash());
      return fail();
    }
    const user = await findUser(db, username);
    const ok = await verifyPassword(password, user?.passwordHash ?? (await dummyPasswordHash()));
    if (!user || !ok) {
      await recordFailure(db, keys);
      log.warn({ ip: clientIp(c) }, 'Intento de acceso fallido al panel');
      return fail();
    }
    await clearFailures(db, keys);
    const previous = getCookie(c, SESSION);
    if (previous) await revokeSession(db, previous);
    await startSession(c, user.id);
    return c.redirect('/');
  });

  const startSession = async (c: Context, userId: number) => {
    const token = await createSession(db, userId, security);
    setCookie(c, SESSION, token, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      secure: secureCookie(c),
      maxAge: Math.floor(security.absoluteMs / 1000),
    });
  };

  app.post('/logout', async (c) => {
    const token = getCookie(c, SESSION);
    if (token) await revokeSession(db, token);
    deleteCookie(c, SESSION, { path: '/', secure: secureCookie(c) });
    return c.redirect('/login');
  });

  // ---- everything below needs a session ----

  app.use('*', async (c, next) => {
    const token = getCookie(c, SESSION);
    const user = token ? await validateSession(db, token, security) : null;
    if (user) {
      c.set('user', user);
      return next();
    }
    if (/^\/(api|health)\//.test(c.req.path)) throw new UnauthorizedError();
    return c.redirect('/login');
  });

  const me = (c: Context<Env>) => c.get('user');
  const canSee = (user: PublicUser, tenantId: string) => user.role === 'admin' || user.tenantId === tenantId;
  const assertTenant = (c: Context<Env>, tenantId: string) => {
    if (!canSee(me(c), tenantId)) throw new ForbiddenError('No tienes acceso a este negocio');
  };
  const adminOnly: MiddlewareHandler<Env> = async (c, next) => {
    if (me(c).role !== 'admin') throw new ForbiddenError('Solo un administrador puede hacer esto');
    return next();
  };
  // Access is checked before looking the business up, so other businesses cannot even be probed.
  const tenantOr404 = async (c: Context<Env>): Promise<TenantConfig> => {
    const id = c.req.param('id') ?? '';
    assertTenant(c, id);
    const t = await getTenant(db, id);
    if (!t) throw new NotFoundError('Negocio no encontrado');
    return t;
  };
  const conversationOr404 = async (c: Context<Env>) => {
    const conv = await getConversation(db, Number(c.req.param('cid')));
    if (!conv || !canSee(me(c), conv.tenantId)) throw new NotFoundError('Conversación no encontrada');
    return conv;
  };

  app.get('/api/me', (c) => c.json(me(c)));

  app.get('/health/detalle', async (c) => {
    if (!deps.health) return c.json({ status: 'ok' });
    const snap = await deps.health.check();
    return c.json({ ...snap, whatsapp: snap.whatsapp.filter((w) => canSee(me(c), w.tenant)) });
  });

  app.post('/api/me/password', async (c) => {
    const body = z.object({ actual: z.string(), nueva: z.string().max(256) }).parse(await c.req.json());
    const user = (await findUser(db, me(c).username))!;
    if (!(await verifyPassword(body.actual, user.passwordHash)))
      throw new ValidationError('La contraseña actual no es correcta');
    await setPassword(db, user.id, body.nueva).catch((e: Error) => {
      throw new ValidationError(e.message);
    });
    await startSession(c, user.id);
    await audit(db, me(c).username, 'cambio_contraseña', me(c).tenantId, null);
    return c.json({ ok: true });
  });

  // ---- users (UX-02, admin only) ----

  app.use('/api/users/*', adminOnly);
  app.use('/api/users', adminOnly);

  app.get('/api/users', async (c) => c.json(await listUsers(db)));

  app.post('/api/users', async (c) => {
    const body = z
      .object({
        username: z
          .string()
          .trim()
          .min(3)
          .max(64)
          .regex(/^[a-zA-Z0-9._@-]+$/, 'Usuario: letras, números y . _ @ -'),
        password: z.string().max(256),
        role: z.enum(['admin', 'negocio']),
        tenantId: z.string().nullish(),
      })
      .parse(await c.req.json());
    if (await findUser(db, body.username)) throw new ConflictError('Ya existe un usuario con ese nombre');
    if (body.role === 'negocio' && !(await tenantExists(db, body.tenantId ?? '')))
      throw new ValidationError('Elige el negocio de este usuario');
    const user = await createUser(db, body).catch((e: Error) => {
      throw new ValidationError(e.message);
    });
    await audit(db, me(c).username, 'usuario_creado', user.tenantId, {
      usuario: user.username,
      rol: user.role,
    });
    return c.json(user, 201);
  });

  app.post('/api/users/:uid/password', async (c) => {
    const target = (await listUsers(db)).find((u) => u.id === Number(c.req.param('uid')));
    if (!target) throw new NotFoundError('Usuario no encontrado');
    const { password } = z.object({ password: z.string().max(256) }).parse(await c.req.json());
    await setPassword(db, target.id, password).catch((e: Error) => {
      throw new ValidationError(e.message);
    });
    if (target.id === me(c).id) await startSession(c, target.id);
    await audit(db, me(c).username, 'contraseña_restablecida', target.tenantId, { usuario: target.username });
    return c.json({ ok: true });
  });

  app.delete('/api/users/:uid', async (c) => {
    const target = (await listUsers(db)).find((u) => u.id === Number(c.req.param('uid')));
    if (!target) throw new NotFoundError('Usuario no encontrado');
    if (target.id === me(c).id) throw new ConflictError('No puedes borrar tu propio usuario');
    if (target.role === 'admin' && !(await countOtherAdmins(db, target.id)))
      throw new ConflictError('Tiene que quedar al menos un administrador');
    await deleteUser(db, target.id);
    await audit(db, me(c).username, 'usuario_borrado', target.tenantId, { usuario: target.username });
    return c.json({ ok: true });
  });

  // ---- businesses ----

  app.get('/api/overview', async (c) => {
    const ollama = await deps.llm.check();
    const now = DateTime.now();
    const visible = (await listTenants(db)).filter((t) => canSee(me(c), t.id));
    const tenants = await Promise.all(
      visible.map(async (t) => {
        const local = now.setZone(t.zona_horaria);
        const week = await appointmentsInRange(
          db,
          t.id,
          local.startOf('day').toUTC().toISO()!,
          local.plus({ days: 7 }).endOf('day').toUTC().toISO()!,
          false,
        );
        const today = week.filter((a) =>
          DateTime.fromISO(a.start).setZone(t.zona_horaria).hasSame(local, 'day'),
        );
        const convs = await listConversations(db, t.id);
        return {
          id: t.id,
          nombre: t.nombre,
          descripcion: t.descripcion,
          modo: t.modo,
          activo: t.activo,
          zona_horaria: t.zona_horaria,
          pendientes: t.pendientes,
          google: { calendar: !!t.google.calendar_id, sheet: !!t.google.spreadsheet_id },
          sync: await syncCounts(db, t.id),
          whatsapp: await sessions.status(t.id),
          hoy: today,
          proximas: week.filter((a) => a.start >= now.toUTC().toISO()!).slice(0, 8),
          stats: {
            citasHoy: today.length,
            citasSemana: week.length,
            conversaciones: convs.length,
            derivadas: convs.filter((x) => x.handoff).length,
          },
        };
      }),
    );
    return c.json({
      user: me(c),
      ollama: { ...ollama, model: deps.model },
      google: { configured: !!google.serviceAccountEmail, email: google.serviceAccountEmail },
      tenants,
    });
  });

  app.get('/api/tenants/:id', async (c) => c.json(await tenantOr404(c)));

  app.post('/api/tenants', adminOnly, async (c) => {
    const config = parseTenantConfig(await c.req.json());
    if (await tenantExists(db, config.id))
      throw new ConflictError(`Ya existe un negocio con id "${config.id}"`);
    await saveTenant(db, config);
    await sessions.sync([config]);
    await audit(db, me(c).username, 'negocio_creado', config.id, null);
    return c.json(config, 201);
  });

  app.put('/api/tenants/:id', async (c) => {
    const current = await tenantOr404(c);
    const config = parseTenantConfig(await c.req.json());
    if (config.id !== current.id) throw new ValidationError('No se puede cambiar el id de un negocio');
    await saveTenant(db, config);
    await sessions.sync([config]);
    if (JSON.stringify(config.recordatorios) !== JSON.stringify(current.recordatorios))
      await rescheduleTenantReminders(db, config);
    return c.json(config);
  });

  // COM-01: how much of the model's context the business configuration takes.
  app.get('/api/tenants/:id/prompt-size', async (c) => {
    const t = await tenantOr404(c);
    const numCtx = deps.numCtx ?? 8192;
    const system = buildSystemPrompt(t, {
      now: DateTime.now(),
      clientName: null,
      phone: '34600000000',
      citas: [],
    });
    const { fixed, available } = promptBudget(system, TOOL_DEFINITIONS, numCtx);
    const porcentaje = Math.round((fixed / numCtx) * 100);
    return c.json({
      tokens: fixed,
      numCtx,
      porcentaje,
      aviso:
        available < numCtx * 0.25
          ? `La configuración de este negocio ocupa ~${porcentaje}% de la memoria del modelo (${fixed} de ${numCtx} tokens): queda poco sitio para la conversación y se recortarán mensajes antiguos. Acorta la información del asistente o sube OLLAMA_NUM_CTX.`
          : null,
    });
  });

  app.get('/api/tenants/:id/stats', async (c) => {
    const t = await tenantOr404(c);
    const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha no válida');
    const now = DateTime.now().setZone(t.zona_horaria);
    const from = DateTime.fromISO(day.parse(c.req.query('desde') ?? now.minus({ days: 30 }).toISODate()), {
      zone: t.zona_horaria,
    }).startOf('day');
    const to = DateTime.fromISO(day.parse(c.req.query('hasta') ?? now.toISODate()), {
      zone: t.zona_horaria,
    }).endOf('day');
    if (to < from) throw new ValidationError('La fecha final es anterior a la inicial');
    return c.json(await tenantStats(db, t.id, from.toJSDate(), to.toJSDate()));
  });

  app.get('/api/tenants/:id/whatsapp', async (c) => c.json(await sessions.status((await tenantOr404(c)).id)));

  app.post('/api/tenants/:id/whatsapp/relink', async (c) => {
    const id = (await tenantOr404(c)).id;
    await sessions.logout(id);
    await addLog(db, 'warn', 'whatsapp_desvinculado', id);
    return c.json({ ok: true });
  });

  // ---- agenda ----

  app.get('/api/tenants/:id/events', async (c) => {
    const t = await tenantOr404(c);
    const start = new Date(c.req.query('start') ?? Date.now());
    const end = new Date(c.req.query('end') ?? Date.now() + 7 * 864e5);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()))
      throw new ValidationError('Fechas no válidas');
    const appts = await appointmentsInRange(db, t.id, start.toISOString(), end.toISOString());
    const states = await syncStates(
      db,
      appts.map((a) => a.id),
    );
    const events: unknown[] = appts.map((a) => ({
      id: a.id,
      title: `${a.clientName} · ${a.serviceName}`,
      start: a.start,
      end: a.end,
      classNames: [a.pendingConfirmation ? 'ev-pendiente' : `ev-${a.status}`],
      extendedProps: { kind: 'cita', ...a, sync: states.get(a.id) ?? 'sincronizada' },
    }));
    let warning: string | null = null;
    if (t.google.calendar_id) {
      try {
        const own = new Set(appts.map((a) => a.calendarEventId));
        for (const e of await google.calendar.listEvents(t.google.calendar_id, start, end)) {
          if (own.has(e.id) || e.transparent) continue;
          events.push({
            id: `g-${e.id}`,
            title: e.summary,
            start: e.start,
            end: e.end,
            allDay: e.start.length === 10,
            classNames: ['ev-google'],
            extendedProps: { kind: 'google' },
          });
        }
      } catch (e) {
        warning = `No se pudo leer Google Calendar: ${(e as Error).message}`;
      }
    } else {
      warning = 'Este negocio aún no tiene calendar_id: solo se muestran las citas guardadas en el sistema.';
    }
    return c.json({ events, warning });
  });

  const activeAppointment = async (c: Context<Env>, t: TenantConfig) => {
    const cita = await getAppointment(db, t.id, c.req.param('aid') ?? '');
    if (!cita) throw new NotFoundError('Cita no encontrada');
    if (cita.status === 'cancelada') throw new ConflictError('La cita ya está cancelada');
    return cita;
  };
  const changeBody = z.object({
    nota: z.string().max(500).optional(),
    avisar: z.boolean().default(true),
  });

  app.get('/api/tenants/:id/appointments/:aid/slots', async (c) => {
    const t = await tenantOr404(c);
    const cita = await activeAppointment(c, t);
    const date = z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha no válida')
      .parse(c.req.query('date'));
    const day = DateTime.fromISO(date, { zone: t.zona_horaria });
    const slots = await booking.list(t, booking.requestFor(t, cita), day, day, cita);
    return c.json(
      slots.map((s) => ({ inicio: s.inicio.slice(0, 16), hora: s.inicio.slice(11, 16), texto: s.texto })),
    );
  });

  app.post('/api/tenants/:id/appointments/:aid/cancel', async (c) => {
    const t = await tenantOr404(c);
    const cita = await activeAppointment(c, t);
    const body = changeBody.parse(await c.req.json().catch(() => ({})));
    const updated = await booking.cancel(t, cita);
    const aviso = body.avisar
      ? await sessions.notify(t.id, cita.phone, cancellationMessage(t, cita, body.nota))
      : null;
    return c.json({ cita: updated, aviso });
  });

  app.post('/api/tenants/:id/appointments/:aid/reschedule', async (c) => {
    const t = await tenantOr404(c);
    const cita = await activeAppointment(c, t);
    const body = changeBody
      .extend({ inicio: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Fecha y hora no válidas') })
      .parse(await c.req.json());
    const start = DateTime.fromISO(body.inicio, { zone: t.zona_horaria });
    const r = await booking.reschedule(t, cita, start, { byBusiness: body.avisar });
    if (!r.creada) return c.json(r, 409);
    const aviso = body.avisar
      ? await sessions.notify(t.id, cita.phone, rescheduleMessage(t, cita, r.cita, body.nota))
      : null;
    const final = aviso && !aviso.sent ? await booking.confirm(t, r.cita, { byClient: false }) : r.cita;
    return c.json({ cita: final, aviso });
  });

  app.post('/api/tenants/:id/appointments/:aid/status', async (c) => {
    const t = await tenantOr404(c);
    const cita = await getAppointment(db, t.id, c.req.param('aid'));
    if (!cita) throw new NotFoundError('Cita no encontrada');
    const { status } = z.object({ status: z.enum(['completada', 'ausente']) }).parse(await c.req.json());
    return c.json({ cita: await booking.markAttendance(t, cita, status) });
  });

  app.get('/api/tenants/:id/sheet', async (c) => {
    const t = await tenantOr404(c);
    const local = async () => [SHEET_HEADER, ...(await allAppointments(db, t.id)).map((a) => sheetRow(t, a))];
    if (!t.google.spreadsheet_id) {
      return c.json({
        source: 'local',
        rows: await local(),
        url: null,
        warning:
          'Este negocio aún no tiene spreadsheet_id: se muestran las citas guardadas en el sistema con el mismo formato.',
      });
    }
    const url = `https://docs.google.com/spreadsheets/d/${t.google.spreadsheet_id}`;
    try {
      const rows = await google.sheets.readAll({
        spreadsheetId: t.google.spreadsheet_id,
        tab: t.google.pestana,
      });
      return c.json({ source: 'google', rows, url, warning: null });
    } catch (e) {
      return c.json({
        source: 'local',
        rows: await local(),
        url,
        warning: `No se pudo leer Google Sheets: ${(e as Error).message}`,
      });
    }
  });

  // ---- synchronisation with Google ----

  app.get('/api/tenants/:id/sync', async (c) => c.json(await syncCounts(db, (await tenantOr404(c)).id)));

  // "Resincronizar": retries failed jobs and makes Calendar and Sheets match MySQL again.
  app.post('/api/tenants/:id/sync/reconcile', async (c) => {
    const t = await tenantOr404(c);
    const { dryRun } = z
      .object({ dryRun: z.boolean().default(false) })
      .parse(await c.req.json().catch(() => ({})));
    const reintentados = dryRun ? 0 : await retryFailed(db, t.id);
    const report = await reconcile(db, google, t, { dryRun });
    deps.sync.kick();
    return c.json({ ...report, reintentados });
  });

  // ---- conversations ----

  app.get('/api/tenants/:id/conversations', async (c) =>
    c.json(await listConversations(db, (await tenantOr404(c)).id)),
  );

  app.get('/api/conversations/:cid/messages', async (c) => {
    const conv = await conversationOr404(c);
    return c.json({ conversation: conv, messages: await messagesAfter(db, conv.id, 0) });
  });

  app.post('/api/conversations/:cid/reactivate', async (c) => {
    const conv = await conversationOr404(c);
    await updateConversation(db, conv.id, { handoff: false, handoffReason: null, handoffAt: null });
    return c.json({ ok: true });
  });

  // ---- GDPR (UX-01, LEG-03): admin only ----

  const phoneParam = (c: Context<Env>) => {
    const phone = (c.req.param('phone') ?? '').replace(/\D/g, '');
    if (phone.length < 8) throw new ValidationError('Teléfono no válido');
    return phone;
  };
  const download = (c: Context<Env>, name: string, data: unknown) =>
    c.body(JSON.stringify(data, null, 2), 200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${name}"`,
    });

  app.get('/api/tenants/:id/clients/:phone/export', adminOnly, async (c) => {
    const t = await tenantOr404(c);
    const phone = phoneParam(c);
    await audit(db, me(c).username, 'exportacion_cliente', t.id, { telefono: maskPhone(phone) });
    return download(c, `datos-${t.id}-${phone}.json`, await exportClient(db, t.id, phone));
  });

  app.post('/api/tenants/:id/clients/:phone/erase', adminOnly, async (c) => {
    const t = await tenantOr404(c);
    const phone = phoneParam(c);
    const { confirmacion } = z.object({ confirmacion: z.string() }).parse(await c.req.json());
    if (confirmacion.replace(/\D/g, '') !== phone)
      throw new ValidationError('Para confirmar, escribe el teléfono del cliente tal cual');
    const result = await eraseClient(db, t, phone, me(c).username);
    deps.sync.kick();
    return c.json(result);
  });

  app.get('/api/tenants/:id/export', adminOnly, async (c) => {
    const t = await tenantOr404(c);
    await audit(db, me(c).username, 'exportacion_negocio', t.id, null);
    return download(c, `datos-${t.id}.json`, await exportTenant(db, t));
  });

  app.post('/api/tenants/:id/offboard', adminOnly, async (c) => {
    const t = await tenantOr404(c);
    const { confirmacion } = z.object({ confirmacion: z.string() }).parse(await c.req.json());
    if (confirmacion.trim() !== t.id)
      throw new ValidationError('Para confirmar, escribe el identificador del negocio');
    await sessions.unlink(t.id);
    return c.json(await offboardTenant(db, t, me(c).username));
  });

  app.get('/api/logs', async (c) => {
    const user = me(c);
    const tenant = user.role === 'admin' ? c.req.query('tenant') || null : user.tenantId;
    return c.json(await listLogs(db, tenant));
  });

  // ---- the panel itself ----

  // index.html carries the per-request CSP nonce that FullCalendar uses for its styles.
  const indexHtml = (c: Context<Env>) =>
    c.html(
      readFileSync(`${PUBLIC}/index.html`, 'utf8').replace(
        '__CSP_NONCE__',
        c.get('secureHeadersNonce') ?? '',
      ),
    );
  app.get('/', indexHtml);
  app.get('/index.html', indexHtml);
  app.use('/*', serveStatic({ root: PUBLIC }));
  return app;
}

export function startAdmin(deps: AdminDeps, port: number): ServerType[] {
  const app = createAdminApp(deps);
  const v6 = serve({ fetch: app.fetch, port, hostname: '::1' });
  v6.on('error', (e) => log.debug({ err: e.message }, 'Panel sin IPv6 local'));
  return [v6, serve({ fetch: app.fetch, port, hostname: '127.0.0.1' })];
}
