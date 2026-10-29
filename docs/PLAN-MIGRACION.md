# Plan de mejoras de la auditoría y migración a MySQL

Rama: `mejoras/auditoria-mysql` (un commit por fase, sin push ni merge).

> El archivo `AUDITORIA.md` no estaba en el repositorio. La especificación de cada hallazgo
> es la descripción que acompaña a su ID en el encargo. Lo que no venía descrito ahí se marca
> en el informe final como "sin informe para verificar".

## Línea base (antes de tocar nada)

| Comando         | Resultado                         |
| --------------- | --------------------------------- |
| `npm run build` | OK (`tsc --noEmit`, 0 errores)    |
| `npm run lint`  | OK (eslint + prettier)            |
| `npm test`      | OK, 8 archivos, 72 tests en verde |

## Cómo está hecho hoy el acceso a datos

- `src/db/schema.ts`: tablas Drizzle **SQLite** (`tenants`, `conversations`, `messages`,
  `appointments`, `processed_messages`, `sent_messages`, `logs`). Fechas como texto ISO UTC.
  La configuración de cada negocio va entera como JSON en `tenants.config`.
- `src/db/client.ts`: abre `better-sqlite3` (WAL) y aplica las migraciones de `drizzle/` al arrancar.
- `src/db/repos.ts`: funciones **síncronas** sobre el `Db`; las usan el agente, las herramientas,
  el pipeline de WhatsApp, el panel y los scripts.
- `src/booking/service.ts`: reserva/cancela/reprograma. Serializa por negocio con una cola en
  memoria (`runExclusive`), llama a Google Calendar **antes** de guardar la cita y a Sheets
  **después**; si Google falla en la creación, la cita no se guarda (el cliente ve el error).
- `src/google/sheets.ts`: lee `A:L` entero para localizar filas; si la lectura falla, se trata
  como hoja vacía (SHE-01).

## Fases

| Fase | Contenido                                                                                      |
| ---- | ---------------------------------------------------------------------------------------------- |
| 0    | Línea base, este plan.                                                                         |
| 1    | SHE-01 (errores de Sheets) y COD-01 (prompt sin textos fijos del negocio de ejemplo).          |
| 2    | MySQL como fuente de verdad: mysql2 + Drizzle, migraciones con `GET_LOCK`, reserva con bloqueo |
|      | por negocio, test de concurrencia, script de importación desde SQLite, `mysql-setup.sql`.      |
| 3    | Outbox `sync_jobs` hacia Calendar y Sheets, worker con reintentos, reconciliación (COD-02).    |
| 4    | Seguridad: sesiones opacas, usuarios y roles, límites de login, límites de abuso, errores      |
|      | tipados, cabeceras, guía de Windows (SEG-01..06, UX-02, REN-01).                               |
| 5    | DevOps: backups, servicio NSSM, build real, apagado ordenado, alertas, `/health`, logs         |
|      | rotados, reintentos con Ollama, Baileys (OPS-01..04, COD-03..05, COM-02).                      |
| 6    | RGPD: aviso de privacidad, conservación y purga, borrado seguro, exportación, documentos       |
|      | legales en borrador (LEG-01..05, UX-01).                                                       |
| 7    | Rendimiento, UX y accesibilidad: purgas, fuentes locales, foco y contraste, contexto del LLM,  |
|      | estadísticas, cola de envíos proactivos y recordatorios (REN-03/04, ACC-01/02, COM-01, NEG-*). |
| 8    | CI en GitHub Actions con MySQL, cobertura, Playwright e2e, pre-commit (TST-01/02).             |
| 9    | Documentación: CHANGELOG, API, README, arquitectura (DOC-01).                                  |

## Decisiones de diseño

- **MySQL es la verdad.** Calendar y Sheets son proyecciones. Toda escritura de una cita y su
  trabajo de sincronización van en la misma transacción.
- **Sincronización por estado, no por operación.** El worker lee la cita actual de MySQL y hace
  que Calendar/Sheets la reflejen; la operación (`create/update/cancel/anonymize`) queda como
  registro. Así repetir un trabajo es inocuo.
- **Calendar idempotente:** el ID del evento se deriva del UUID de la cita, de modo que un
  reintento tras un fallo a medias no crea duplicados.
- **Sheets:** la fila se localiza leyendo solo la columna A; se mantienen las columnas A:L y la
  cabecera actuales.
- **IDs:** `appointments.id` pasa a UUID; el código visible para el cliente (`C-XXXXXX`) se conserva
  en `appointments.code`, que es lo que va en la columna A de la hoja y en los mensajes.
- **Tests de MySQL:** se usa `mysql-memory-server` (dependencia de desarrollo que descarga el binario
  oficial de MySQL a una carpeta temporal); en CI, un servicio `mysql:8.4`. Cada worker de Vitest
  usa su propia base `test_<n>`.
- **Importación desde SQLite:** se lee con `node:sqlite` (incluido en Node ≥ 22.13) en solo
  lectura, así `better-sqlite3` desaparece del todo.

## Reversión

Ver el apartado "Plan de reversión" del README: la versión SQLite sigue en `main` y el archivo
`data/bot.db` no se modifica en ningún momento.
