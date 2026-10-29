import { ensureFirstAdmin, purgeExpiredSessions } from './admin/auth.js';
import { startAdmin } from './admin/server.js';
import { OllamaProvider } from './ai/ollama.js';
import { BookingService } from './booking/service.js';
import { dbConfig, env } from './config/env.js';
import { closeDb, openDb } from './db/client.js';
import { getTenant, listTenants } from './db/repos.js';
import { createGoogle } from './google/index.js';
import { runRetention } from './legal/retention.js';
import { Alerts, notifiersFromEnv } from './ops/alerts.js';
import { HealthMonitor } from './ops/health.js';
import { runShutdown } from './ops/shutdown.js';
import { SyncWorker } from './sync/worker.js';
import { log } from './util/log.js';
import { fromRoot } from './util/paths.js';
import { randomHumanDelay } from './whatsapp/inbound.js';
import { RateLimiter, Semaphore } from './whatsapp/limits.js';
import { SessionManager } from './whatsapp/manager.js';
import { SendQueue } from './whatsapp/send-queue.js';
import { ReminderWorker } from './reminders/reminders.js';

const config = env();
log.level = config.LOG_LEVEL;

const db = await openDb(dbConfig(config));
const firstAdmin = await ensureFirstAdmin(db, config);
if (firstAdmin) log.info(`Creado el primer administrador del panel: ${firstAdmin}`);

const alerts = new Alerts(notifiersFromEnv(config), { dedupMs: config.ALERT_DEDUP_MINUTES * 60_000 });
if (!alerts.configured)
  log.warn(
    '⚠️  Sin canal de alertas: configura ALERT_TELEGRAM_* o ALERT_NTFY_URL en .env para enterarte de los fallos.',
  );

const google = createGoogle(config.GOOGLE_SERVICE_ACCOUNT_KEY_FILE);
const llm = new OllamaProvider(config.OLLAMA_URL, config.OLLAMA_MODEL, {
  numCtx: config.OLLAMA_NUM_CTX,
  timeoutMs: config.OLLAMA_TIMEOUT_SECONDS * 1000,
});
const sync = new SyncWorker(db, google, {
  maxAttempts: config.SYNC_MAX_ATTEMPTS,
  onFailed: (job, error) =>
    void alerts.alert(
      `sync:${job.tenantId}`,
      'Cambios sin pasar a Google',
      `Negocio ${job.tenantId}: la cita ${job.payload.code} no se ha podido reflejar en ${job.target === 'calendar' ? 'Google Calendar' : 'Google Sheets'} tras ${job.attempts} intentos (${error}). Revisa la configuración y pulsa "Resincronizar" en la agenda.`,
    ),
});
const booking = new BookingService(db, google, undefined, () => sync.kick());

const ollama = await llm.check();
if (ollama.ok) log.info(ollama.message);
else log.warn(`⚠️  ${ollama.message}`);

if (google.serviceAccountEmail) log.info(`Google: cuenta de servicio ${google.serviceAccountEmail}`);
else
  log.warn(
    `⚠️  Google sin configurar: falta ${config.GOOGLE_SERVICE_ACCOUNT_KEY_FILE}. Las citas se guardan en MySQL y sus cambios quedan en cola; se reflejarán en Calendar y Sheets cuando configures la clave (usa "Resincronizar" en el panel si hace falta).`,
  );

const sessions = new SessionManager({
  db,
  llm,
  booking,
  historyMessages: config.HISTORY_MESSAGES,
  maxSteps: config.AGENT_MAX_STEPS,
  numCtx: config.OLLAMA_NUM_CTX,
  limits: {
    maxChars: config.MAX_INBOUND_CHARS,
    rate: new RateLimiter(config.RATE_LIMIT_PER_MINUTE, config.RATE_LIMIT_PER_HOUR),
    llm: new Semaphore(config.OLLAMA_CONCURRENCY),
    deadlineMs: config.MESSAGE_DEADLINE_SECONDS * 1000,
  },
  allowedTestNumbers: config.ALLOWED_TEST_NUMBERS,
  humanDelay: randomHumanDelay(),
  sessionsDir: config.SESSIONS_DIR,
  getTenant: (id) => getTenant(db, id),
  proactive: new SendQueue(),
  onEvent: (e) => {
    const key = `whatsapp:${e.tenant}`;
    if (e.kind === 'conectado')
      void alerts.resolved(key, 'WhatsApp conectado', `El WhatsApp de ${e.tenant} vuelve a funcionar.`);
    else if (e.kind === 'sesion_cerrada')
      void alerts.alert(
        key,
        'WhatsApp desvinculado',
        `El WhatsApp de ${e.tenant} se ha desvinculado. Vuelve a escanear el QR desde el panel.`,
      );
    else if (e.retries >= config.ALERT_WHATSAPP_RETRIES)
      void alerts.alert(
        key,
        'WhatsApp sin conexión',
        `El WhatsApp de ${e.tenant} lleva ${e.retries} intentos de reconexión.`,
      );
  },
});

const health = new HealthMonitor({
  db,
  llm,
  alerts,
  whatsapp: async () => {
    const active = new Set((await listTenants(db)).filter((t) => t.activo).map((t) => t.id));
    return (await sessions.statuses()).filter((s) => active.has(s.tenant));
  },
  diskPath: fromRoot(),
  minFreeDiskPercent: config.DISK_MIN_FREE_PERCENT,
  backupStatusFile: fromRoot(config.BACKUP_STATUS_FILE),
  backupMaxAgeHours: config.BACKUP_MAX_AGE_HOURS,
});

const security = {
  absoluteMs: config.SESSION_ABSOLUTE_HOURS * 3_600_000,
  idleMs: config.SESSION_IDLE_MINUTES * 60_000,
  cookieSecure: config.COOKIE_SECURE,
  trustProxy: config.TRUST_PROXY,
};
const servers = startAdmin(
  {
    db,
    google,
    booking,
    llm,
    sessions,
    sync,
    model: config.OLLAMA_MODEL,
    security,
    health,
    numCtx: config.OLLAMA_NUM_CTX,
  },
  config.PORT,
);
log.info(`Panel de control: http://localhost:${config.PORT}`);

const tenants = await listTenants(db);
if (!tenants.length) log.warn('No hay negocios. Ejecuta "npm run seed" o crea uno desde el panel.');
await sessions.sync(tenants);
sync.start();
health.start();
const remindersWorker = new ReminderWorker(
  db,
  (id) => getTenant(db, id),
  (tenant, phone, text) => sessions.notify(tenant.id, phone, text),
);
remindersWorker.start();
const housekeeping = setInterval(
  () => void purgeExpiredSessions(db, security).catch(() => undefined),
  3_600_000,
);
// LEG-02 / REN-03: daily purge, first run a minute after start.
const purge = async () => {
  try {
    const r = await runRetention(db, await listTenants(db), { techDays: config.RETENTION_TECH_DAYS });
    log.info({ purga: r }, 'Purga de conservación hecha');
    sync.kick();
  } catch (e) {
    log.error({ err: (e as Error).message }, 'La purga de conservación ha fallado');
  }
};
const retentionStart = setTimeout(() => void purge(), 60_000);
const retention = setInterval(() => void purge(), 24 * 3_600_000);

// COD-03: stop taking messages, let the ones in progress finish, then close everything in order.
let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info(`Recibido ${signal}: apagando de forma ordenada…`);
  const timeoutMs = config.SHUTDOWN_TIMEOUT_SECONDS * 1000;
  const code = await runShutdown(
    [
      {
        name: 'parar las tareas periódicas',
        run: () => (
          health.stop(),
          clearInterval(housekeeping),
          clearTimeout(retentionStart),
          clearInterval(retention)
        ),
      },
      {
        name: 'esperar a las conversaciones en curso',
        run: async () => {
          if (!(await sessions.drain(timeoutMs * 0.6)))
            throw new Error('alguna conversación no terminó a tiempo');
        },
      },
      { name: 'terminar la sincronización en curso', run: () => sync.stop() },
      { name: 'terminar los recordatorios en curso', run: () => remindersWorker.stop() },
      {
        name: 'cerrar el panel',
        run: () => Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve())))),
      },
      { name: 'cerrar WhatsApp', run: () => sessions.stopAll() },
      { name: 'cerrar MySQL', run: () => closeDb(db) },
    ],
    timeoutMs,
  );
  log.flush();
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const)
  process.on(signal, () => void shutdown(signal));
