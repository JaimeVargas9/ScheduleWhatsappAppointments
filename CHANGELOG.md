# Changelog

Formato basado en [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/); el proyecto sigue
[versionado semántico](https://semver.org/lang/es/).

## [2.0.0] - 2026-10-29

Implementación del informe de auditoría y migración de SQLite a MySQL. Cambio mayor: hace falta
MySQL 8 y migrar los datos (`npm run db:import-sqlite`). Ver el plan de reversión en el README.

### Añadido

- **MySQL como única fuente de verdad** (mysql2 + Drizzle): fechas en UTC con `DATETIME(3)`,
  utf8mb4, pool con límites y keep-alive, migraciones versionadas al arrancar bajo `GET_LOCK` y
  `npm run db:migrate`. Tablas nuevas: `users`, `sessions`, `login_attempts`, `audit_log`,
  `sync_jobs`, `reminders`, `metrics`.
- Importador `npm run db:import-sqlite` (`--dry-run`): lee `data/bot.db` en solo lectura con
  `node:sqlite`, inserta por lotes en una transacción, es repetible y verifica recuentos y muestras.
- `scripts/mysql-setup.sql`: base, usuario dedicado con privilegios mínimos y escucha en local.
- **Outbox hacia Google**: cada cambio de una cita deja su trabajo en `sync_jobs` en la misma
  transacción; worker único con reintentos, backoff exponencial con jitter y pausa ante 429.
  Calendar con ID de evento determinista; Sheets localiza la fila por la columna A.
- **Reconciliación** (COD-02): `npm run sync:reconcile` y botón **Resincronizar**; estado de
  sincronización por cita y contador de pendientes y fallidos en la agenda.
- **Usuarios y roles** (UX-02): administradores y usuarios de negocio limitados a su negocio;
  pantalla **Cuenta y usuarios** y `npm run user:create`.
- **Límites contra abusos** (SEG-03/REN-01): recorte de mensajes largos, límite por número y
  minuto/hora, semáforo de conversaciones contra Ollama y plazo total por mensaje con derivación.
- **Alertas** por Telegram y ntfy (OPS-03/OPS-04) con deduplicación; `/health` y `/health/detalle`.
- Copias de seguridad cifradas (`backup.ps1`, `restore.ps1 -Test/-Force`, `backup-crypt.mjs`),
  servicio de Windows con NSSM (`install-service.ps1`, `uninstall-service.ps1`) y guía y script de
  bastionado (`docs/SEGURIDAD-WINDOWS.md`, `harden-permissions.ps1`).
- **RGPD**: aviso de privacidad en el primer mensaje con fecha registrada, URL de política
  obligatoria en modo en vivo, plazos de conservación por negocio con purga diaria, exportación
  JSON, borrado seguro con anonimización en Google reintentable, baja de negocio, registro de
  auditoría y borradores legales en `docs/legal/`.
- **Estadísticas** por rango de fechas con métricas anónimas y botones **Vino / No se presentó**.
- **Recordatorios** de cita configurables, enviados por una cola con espaciado y jitter (NEG-02).
- Presupuesto de contexto del modelo: recorte del historial antes de pasarse de `OLLAMA_NUM_CTX` y
  aviso en el panel (COM-01).
- Campos `pregunta_inicial` y `servicio_por_defecto` del negocio (COD-01).
- Tests de integración con MySQL real, test de concurrencia de reservas, e2e con Playwright
  (incluida una auditoría axe WCAG 2.2 A/AA de 8 páginas),
  cobertura con umbrales, GitHub Actions, comprobación de contraste WCAG y pre-commit ligero.
- `docs/API.md`, `docs/PLAN-MIGRACION.md`, este changelog, `renovate.json`.

### Cambiado

- Reservas en transacción `READ COMMITTED` con `SELECT … FOR UPDATE` sobre el negocio y control de
  versión optimista al cambiar citas. Si Google Calendar no responde, la reserva sigue con MySQL.
- Las citas tienen UUID como clave; el código visible `C-XXXXXX` se mantiene (mensajes, hoja y
  Calendar no cambian de formato).
- **Sesiones del panel opacas** (SEG-01): token aleatorio guardado con SHA-256, caducidad absoluta
  y por inactividad, revocación al salir y al cambiar la contraseña, rotación al entrar. Contraseñas
  con scrypt. El usuario del `.env` pasa a ser el primer administrador.
- Errores tipados 400/401/403/404/409 y 500 genérico con id de correlación (SEG-04).
- Cabeceras de seguridad y CSP sin scripts en línea (SEG-05); el script del login es un archivo.
- Fuente servida en local en lugar de Google Fonts (REN-04/LEG-05).
- Logs JSON a archivo con rotación diaria; `pino-pretty` solo en desarrollo; teléfonos y textos
  redactados.
- `npm run build` compila a `dist/` y `npm start` ejecuta lo compilado; `tsx` es de desarrollo.
- Apagado ordenado con SIGINT/SIGTERM (COD-03).
- Ollama: reintentos con backoff, errores claros con respuestas no JSON y timeouts, `num_ctx` y
  timeout configurables (COM-02). Máximo de vueltas de herramientas por mensaje: 5.
- Colores del panel ajustados a WCAG AA y foco visible en los campos (ACC-01/ACC-02); objetivos
  táctiles de al menos 24 px; iconos de FullCalendar ocultos a lectores de pantalla, tabla de citas
  accesible con teclado y etiqueta del campo «Forma de hablar».
- `gdpr:delete` usa el borrado seguro y admite `--export`.

### Corregido

- SHE-01: un error transitorio de Google Sheets (429, red, 5xx) ya no hace que la hoja se trate
  como vacía, lo que podía escribir la cabecera encima de datos existentes.
- COD-01: el prompt ya no lleva textos fijos del negocio de ejemplo («tipo de web», «Reunión
  inicial gratuita»).
- Los bloqueos `GET_LOCK` se nombran por base de datos (antes dos instalaciones en el mismo
  servidor MySQL se habrían bloqueado entre sí).

### Eliminado

- `better-sqlite3` y las migraciones SQLite (el importador usa `node:sqlite`).

## [1.0.0] - 2026-10-27

Primera versión: asistente de citas por WhatsApp con Ollama, Google Calendar y Sheets, SQLite y
panel de control.
