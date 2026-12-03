# API del panel

Servidor Hono en `src/admin/server.ts`, escuchando solo en `127.0.0.1` y `::1` (puerto `PORT`).
Todas las respuestas llevan CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: same-origin`, `Permissions-Policy`, `X-Robots-Tag: noindex` y, salvo los recursos
estáticos públicos, `Cache-Control: no-store`. Con HTTPS, también HSTS.

## Convenciones

- **Sesión**: cookie `panel_session` (opaca, `HttpOnly`, `SameSite=Strict`, `Secure` con HTTPS). Se
  obtiene con `POST /login`. Caduca por inactividad (`SESSION_IDLE_MINUTES`) y en todo caso a las
  `SESSION_ABSOLUTE_HOURS`.
- **Roles**: `admin` (todo) y `negocio` (solo su negocio). En la tabla, «sesión» = cualquier usuario
  con acceso a ese negocio; «admin» = solo administradores.
- **Escrituras** (`POST`, `PUT`, `DELETE`): si llevan cabecera `Origin`, debe ser la del propio panel
  (si no, `403`). Cuerpo máximo 1 MB (`413`). Cuerpos en JSON salvo `/login`.
- **Errores**: `{ "error": "mensaje" }` con estos códigos:

| Código | Cuándo                                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------- |
| 400    | Datos no válidos (validación Zod, confirmación incorrecta, fechas mal formadas)                                           |
| 401    | Sin sesión o sesión caducada (rutas `/api/*` y `/health/*`; el resto redirige a `/login`)                                 |
| 403    | Sin permiso (rol o negocio ajeno). Se comprueba antes de buscar el negocio                                                |
| 404    | No existe (o no es tuyo, en conversaciones)                                                                               |
| 409    | Conflicto: cita ya cancelada, cambiada por otra persona (versión), hueco ocupado, último admin…                           |
| 413    | Cuerpo demasiado grande                                                                                                   |
| 500    | `{ "error": "Error interno. Si se repite, comunica este código: abcd1234", "id": "abcd1234" }`; el detalle solo va al log |

## Públicas

| Método | Ruta                      | Respuesta                                                                                                                                                       |
| ------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/health`                 | `{ "status": "ok" \| "degraded" }`, sin detalles internos.                                                                                                      |
| GET    | `/login`                  | Página de acceso. `login.js`, `login.css`, `logo.svg` y `/fonts/*.woff2` también son públicos.                                                                  |
| GET    | `/vendor/fullcalendar.js` | FullCalendar + idioma español (caché 1 día).                                                                                                                    |
| POST   | `/login`                  | Formulario `user`, `password`. `302` a `/` con cookie, o a `/login?error=1` (mismo resultado para usuario inexistente, contraseña mala o bloqueo por intentos). |
| POST   | `/logout`                 | Revoca la sesión en el servidor y redirige a `/login`.                                                                                                          |

## Sesión y usuarios

| Método | Ruta                       | Rol    | Cuerpo                                                        | Respuesta                                                                                |
| ------ | -------------------------- | ------ | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| GET    | `/api/me`                  | sesión | —                                                             | `{ id, username, role, tenantId }`                                                       |
| POST   | `/api/me/password`         | sesión | `{ actual, nueva }` (nueva ≥ 10 caracteres)                   | `{ ok }`. Cierra todas las sesiones y abre una nueva.                                    |
| GET    | `/api/users`               | admin  | —                                                             | `[{ id, username, role, tenantId }]` (sin hashes)                                        |
| POST   | `/api/users`               | admin  | `{ username, password, role: "admin"\|"negocio", tenantId? }` | `201` usuario. `409` si ya existe.                                                       |
| POST   | `/api/users/:uid/password` | admin  | `{ password }`                                                | `{ ok }`. Cierra sus sesiones.                                                           |
| DELETE | `/api/users/:uid`          | admin  | —                                                             | `{ ok }`. `409` si eres tú o el último administrador.                                    |
| GET    | `/health/detalle`          | sesión | —                                                             | MySQL, Ollama, WhatsApp (de tus negocios), cola de sincronización, disco y última copia. |

## Negocios

| Método | Ruta                               | Rol    | Cuerpo / parámetros                                                 | Respuesta                                                                                                                                                                 |
| ------ | ---------------------------------- | ------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/overview`                    | sesión | —                                                                   | Usuario, estado de Ollama y Google, y por cada negocio visible: WhatsApp, citas de hoy y próximas, contadores y `sync: { pendientes, fallidos }`.                         |
| GET    | `/api/tenants/:id`                 | sesión | —                                                                   | Configuración completa (`src/tenants/schema.ts`).                                                                                                                         |
| POST   | `/api/tenants`                     | admin  | Configuración                                                       | `201`. `409` si el id existe.                                                                                                                                             |
| PUT    | `/api/tenants/:id`                 | sesión | Configuración (mismo `id`)                                          | Configuración guardada. Si cambian los recordatorios, recoloca los pendientes. En modo `live` exige `politica_privacidad_url`.                                            |
| GET    | `/api/tenants/:id/prompt-size`     | sesión | —                                                                   | `{ tokens, numCtx, porcentaje, aviso }` (COM-01).                                                                                                                         |
| GET    | `/api/tenants/:id/stats`           | sesión | `?desde=AAAA-MM-DD&hasta=AAAA-MM-DD` (por defecto, últimos 30 días) | `{ citasCreadas, canceladas, reprogramadas, derivadas, ausencias, herramientas: { ok, error, tasaError }, respuestaMediaMs, conversacionesAbandonadas }`. Solo agregados. |
| GET    | `/api/tenants/:id/whatsapp`        | sesión | —                                                                   | `{ status, qr (data URL), phone, needsRescan }`                                                                                                                           |
| POST   | `/api/tenants/:id/whatsapp/relink` | sesión | —                                                                   | Desvincula y genera un QR nuevo.                                                                                                                                          |

## Agenda y citas

| Método | Ruta                                            | Rol    | Cuerpo / parámetros                                    | Respuesta                                                                                                                                                                                    |
| ------ | ----------------------------------------------- | ------ | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/tenants/:id/events`                       | sesión | `?start&end` (ISO)                                     | `{ events, warning }`: citas (con `extendedProps.sync`: sincronizada/pendiente/error) y eventos ocupados de Google.                                                                          |
| GET    | `/api/tenants/:id/appointments/:aid/slots`      | sesión | `?date=AAAA-MM-DD`                                     | Horas libres ese día, contando como libre la de la propia cita.                                                                                                                              |
| POST   | `/api/tenants/:id/appointments/:aid/reschedule` | sesión | `{ inicio: "AAAA-MM-DDTHH:MM", nota?, avisar = true }` | `{ cita, aviso }`. `409` con alternativas si el hueco no está libre.                                                                                                                         |
| POST   | `/api/tenants/:id/appointments/:aid/cancel`     | sesión | `{ nota?, avisar = true }`                             | `{ cita, aviso }`. `409` si ya estaba cancelada.                                                                                                                                             |
| POST   | `/api/tenants/:id/appointments/:aid/status`     | sesión | `{ status: "completada" \| "ausente" }`                | `{ cita }`. Solo citas ya empezadas y no canceladas.                                                                                                                                         |
| GET    | `/api/tenants/:id/sheet`                        | sesión | —                                                      | Filas de Google Sheets (o las de MySQL con el mismo formato si no se puede leer).                                                                                                            |
| GET    | `/api/tenants/:id/sync`                         | sesión | —                                                      | `{ pendientes, fallidos }`                                                                                                                                                                   |
| POST   | `/api/tenants/:id/sync/reconcile`               | sesión | `{ dryRun = false }`                                   | Reactiva los fallidos y compara con Google: `{ calendar: { faltan, desfasadas, huerfanos }, sheets: { faltan, desfasadas, huerfanas }, errores, encolados, eventosBorrados, reintentados }`. |

`aviso` es `{ sent: true }` o `{ sent: false, reason }` (WhatsApp desconectado, número no permitido en
modo pruebas, máximo de envíos automáticos por hora…). Las cancelaciones y cambios se guardan en
MySQL y pasan a Google por la cola `sync_jobs`.

## Conversaciones y registros

| Método | Ruta                                 | Rol    | Respuesta                                                                 |
| ------ | ------------------------------------ | ------ | ------------------------------------------------------------------------- |
| GET    | `/api/tenants/:id/conversations`     | sesión | Lista con el último mensaje y si está derivada a una persona.             |
| GET    | `/api/conversations/:cid/messages`   | sesión | `{ conversation, messages }`. `404` si es de otro negocio.                |
| POST   | `/api/conversations/:cid/reactivate` | sesión | `{ ok }`: el asistente vuelve a contestar en ese chat.                    |
| GET    | `/api/logs`                          | sesión | Últimos 200 registros. Admin: `?tenant=` opcional; negocio: solo el suyo. |

## RGPD (solo administradores)

| Método | Ruta                                     | Cuerpo                                 | Respuesta                                                                                                                                        |
| ------ | ---------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/api/tenants/:id/clients/:phone/export` | —                                      | JSON descargable con citas y conversaciones del cliente (acceso y portabilidad). Auditado.                                                       |
| POST   | `/api/tenants/:id/clients/:phone/erase`  | `{ confirmacion: "<teléfono>" }`       | `{ citas, conversaciones }`. Borra conversaciones, anonimiza citas y encola la anonimización en Calendar y Sheets. Auditado.                     |
| GET    | `/api/tenants/:id/export`                | —                                      | JSON descargable con la configuración y los datos de todos sus clientes. Auditado.                                                               |
| POST   | `/api/tenants/:id/offboard`              | `{ confirmacion: "<id del negocio>" }` | `{ citas, conversaciones }`. Desvincula WhatsApp, borra datos personales y usuarios del negocio y lo da de baja. No toca su Calendar ni su hoja. |

## Panel

| Método | Ruta                   | Rol    | Respuesta                                                              |
| ------ | ---------------------- | ------ | ---------------------------------------------------------------------- |
| GET    | `/`, `/index.html`     | sesión | La aplicación, con el nonce CSP que usa FullCalendar para sus estilos. |
| GET    | `/app.js`, `/app.css`… | sesión | Recursos estáticos de `src/admin/public`.                              |
