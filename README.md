<p align="center">
  <img src="src/admin/public/logo.svg" alt="Logo de Agendo" width="88" />
</p>

<h1 align="center">Agendo · Citas por WhatsApp con IA local</h1>

<p align="center">
  Un recepcionista virtual para el WhatsApp de tu negocio: conversa con tus clientes, les ofrece huecos libres de verdad y deja la cita apuntada en Google Calendar y Google Sheets. Gratis, sin límites de mensajes y con la IA funcionando en tu propio ordenador.
</p>

<p align="center">
  <img alt="Node.js 22+" src="https://img.shields.io/badge/Node.js-22%2B-0e7c74" />
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-0f1b2d" />
  <img alt="IA local con Ollama" src="https://img.shields.io/badge/IA-Ollama%20local-0e7c74" />
  <img alt="Coste cero" src="https://img.shields.io/badge/coste-0%20%E2%82%AC-0f1b2d" />
  <img alt="Tests" src="https://img.shields.io/badge/tests-Vitest-0e7c74" />
</p>

---

## Qué es y por qué existe

Los negocios pequeños (una peluquería, un estudio de diseño, una clínica de fisioterapia, un taller…) reciben buena parte de sus citas por WhatsApp. Contestar a cada mensaje interrumpe el trabajo, y muchas soluciones automáticas dependen de APIs de pago con cupos de mensajes.

**Agendo** es una alternativa que se instala en un PC con Windows y cuesta **0 €**:

- **Atiende el WhatsApp del negocio** como un dispositivo vinculado más, igual que WhatsApp Web, escaneando un código QR.
- **Entiende lo que pide el cliente** con un modelo de lenguaje que corre en local con [Ollama]. Ninguna conversación sale a servicios de IA de terceros.
- **Consulta la agenda real** (el horario del negocio, sus festivos y los eventos de Google Calendar) y solo ofrece horas que de verdad están libres.
- **Reserva, cambia o cancela la cita** y la apunta en Google Calendar, en una hoja de Google Sheets y en su base de datos local.
- **Pasa la conversación a una persona** cuando el cliente lo pide, se enfada o pregunta algo que no sabe, y avisa al responsable por WhatsApp.
- **Varios negocios a la vez** desde un único programa, cada uno con su número, su configuración, su calendario y su hoja.
- **Panel web propio** para gente que no sabe de informática: agenda visual, listado de citas, conversaciones, el QR de WhatsApp y formularios sencillos para configurar el negocio.

> **Este repositorio solo contiene el programa.** No incluye ninguna cuenta, clave, número de WhatsApp ni dato de nadie. Para usarlo tienes que conectar tus propias cuentas: mira [Lo que necesitas para que funcione](#lo-que-necesitas-para-que-funcione).

## Una conversación real, paso a paso

> Ejemplo ficticio con el negocio de prueba incluido, un estudio de diseño web:

```text
Cliente:   Hola, tengo una panadería y quiero una web
Asistente: Te atiende el asistente virtual (IA) de Mi Estudio Web.
           ¡Genial! Te propongo una reunión inicial gratuita para ver qué necesitas.
           ¿Prefieres videollamada o llamada?
Cliente:   El jueves a las 10 por videollamada
           ⚙ consultar_disponibilidad → ocupado, alternativas reales
Asistente: Ese hueco ya está cogido. Te puedo ofrecer el jueves 29 de octubre
           a las 9:15, a las 11:15 o a las 11:30. ¿Cuál te viene mejor?
Cliente:   A las 11:15
Asistente: Perfecto. ¿A nombre de quién hago la reserva?
Cliente:   Marta Ruiz
           ⚙ crear_cita → comprueba de nuevo el hueco, crea el evento y la fila
Asistente: ¡Listo, Marta! Reunión inicial gratuita el jueves 29 de octubre
           a las 11:15 por videollamada. Te enviaremos el enlace antes.
```

Mientras tanto, en el panel aparece la conversación (con las consultas que ha hecho el asistente), la cita en la agenda y la fila nueva en la hoja.

## Cómo funciona por dentro

```text
 Cliente ──► Servidores de WhatsApp ──► TU PC ─────────────────────────────────────────┐
                                        │  1. Baileys recibe el mensaje (sesión QR)       │
                                        │  2. Filtros: grupos, duplicados, modo pruebas   │
                                        │  3. Prompt con datos del negocio + fecha de hoy │
                                        │  4. Ollama (qwen3:8b) decide qué hacer ─────────┼──► herramientas
                                        │  5. El código calcula huecos y valida todo ◄────┼─── consultar / crear /
                                        │  6. MySQL (+ cola hacia Calendar y Sheets)      │    cancelar / reprogramar
 Cliente ◄── Servidores de WhatsApp ◄───│  7. «Escribiendo…», pausa humana y respuesta    │
                                        └─────────────────────────────────────────────────┘
```

La IA **no toca la agenda directamente**. Pide cosas mediante herramientas (_tool calling_ de Ollama) y el código es quien decide:

| Herramienta                                              | Qué hace el código                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `consultar_disponibilidad`                               | Calcula huecos con el horario, los festivos, la antelación mínima, los días vista, el margen entre citas, el `freebusy` de Google y las citas guardadas. Devuelve libre u ocupado y hasta 5 alternativas: primero las del mismo día más cercanas a la hora pedida y después las de los días siguientes. |
| `crear_cita`                                             | Vuelve a comprobar el hueco **dentro de una transacción MySQL con bloqueo por negocio**, para que dos clientes no reserven el mismo hueco a la vez. Guarda la cita y, en la misma transacción, encola su paso a Calendar y Sheets.                                                                      |
| `ver_citas_cliente`, `cancelar_cita`, `reprogramar_cita` | Solo actúan sobre citas del teléfono que escribe. Al cancelar, la fila de la hoja cambia de estado; nunca se borra.                                                                                                                                                                                     |
| `derivar_a_humano`                                       | Pausa el asistente en ese chat y avisa al responsable. Se reactiva desde el panel.                                                                                                                                                                                                                      |
| `confirmar_cita`                                         | Cuando el negocio ha cambiado una cita desde la agenda y el cliente responde que le viene bien, la deja confirmada.                                                                                                                                                                                     |
| `listar_servicios`                                       | Devuelve servicios, duraciones, precios y modalidades.                                                                                                                                                                                                                                                  |

### Hecho para que un modelo pequeño no se equivoque

Los modelos que caben en un PC normal se confunden más que los grandes. Por eso las reglas importantes **están en el código, no solo en el prompt**:

- **Calendario de los próximos 14 días en el prompt**, para que «el jueves» sea siempre la fecha correcta.
- **Día de la semana comprobado**: si el cliente dice «viernes» y el modelo consulta un sábado, la herramienta devuelve un error y el modelo lo corrige solo.
- **Nombre obligatorio**: la cita solo se crea con un nombre que el cliente haya escrito en la conversación. El nombre del perfil de WhatsApp no vale.
- **Validador de respuestas**: si el modelo menciona una hora que no ha salido de una herramienta, o da una cita por confirmada sin haberla creado, la respuesta se rechaza y se le pide que lo haga bien.
- **Sin citas duplicadas**: si el cliente ya tiene una cita de ese servicio, el modelo tiene que reprogramarla en vez de crear otra.
- **Sin dobles reservas**: hay un bloqueo por negocio y una segunda comprobación justo antes de reservar.
- **Cambio de hora en España** gestionado con zonas horarias IANA (Luxon) y cubierto por tests.

### WhatsApp sin sorpresas

- Ignora grupos, estados, difusiones, canales y el historial que se sincroniza al conectar.
- **Modo pruebas**: solo contesta a los números permitidos. Con tu propio número puedes probarlo en el chat «Mensajes para ti».
- **Sin bucles**: guarda los IDs de los mensajes que envía para no responderse a sí mismo.
- **Orden y duplicados**: procesa los mensajes de cada cliente de uno en uno y descarta los repetidos.
- Muestra «escribiendo…», espera unos segundos antes de contestar y se reconecta solo. Si la sesión caduca, avisa para volver a escanear el QR.

- **Límites contra abusos**: recorta los mensajes enormes, limita los mensajes por número y minuto u hora sin llamar a la IA, atiende como mucho N conversaciones a la vez y, si una respuesta tarda demasiado, se disculpa y pasa el chat a una persona.

## Arquitectura: MySQL es la verdad

Todo lo que el bot sabe vive en **MySQL**: negocios, citas, conversaciones, mensajes, usuarios del panel, sesiones, registros y métricas. **Google Calendar y Google Sheets son copias para el negocio**: cada cambio de una cita se guarda en MySQL y, en la **misma transacción**, deja un trabajo en la tabla `sync_jobs` (patrón _outbox_). Un worker vacía esa cola con reintentos. Si Google falla, la cita queda guardada igual y el cliente no se entera; se refleja en Calendar y Sheets en cuanto Google vuelve.

```mermaid
flowchart LR
  WA[WhatsApp] -->|mensajes| BOT[Bot · Node.js]
  BOT -->|tool calling| OLL[Ollama local]
  BOT -->|cita + trabajo en la misma transacción| DB[(MySQL<br/>fuente de verdad)]
  PANEL[Panel web] --> DB
  DB -->|sync_jobs| W[Worker de sincronización<br/>reintentos, backoff, 429]
  W -->|crear / mover / cancelar / anonimizar| CAL[Google Calendar]
  W -->|fila por ID de cita| SH[Google Sheets]
  CAL -.->|freebusy: huecos ocupados a mano| BOT
  REC[Reconciliación<br/>sync:reconcile · Resincronizar] --> DB
  REC -.->|compara y corrige| CAL
  REC -.-> SH
  BK[backup.ps1 cifrado] --> DB
```

- **Sin dobles reservas**: cada reserva se hace en una transacción que bloquea la fila del negocio (`SELECT … FOR UPDATE`), comprueba solapes en MySQL y los huecos ocupados de Google Calendar, e inserta. Probado con 10 reservas simultáneas desde dos procesos: solo una se confirma.
- **Calendar idempotente**: el ID del evento se deriva del UUID de la cita, así que repetir un alta no crea duplicados. Sheets busca la fila solo en la columna A (el código `C-XXXXXX`), nunca lee la hoja entera para eso, y mantiene las columnas A:L y la cabecera.
- **Sincronización por estado**: el worker no repite operaciones, empuja el estado actual de la cita. Repetir un trabajo es inocuo.
- Los trabajos que fallan 12 veces quedan como **fallidos**, se avisa por Telegram/ntfy y se reactivan con **Resincronizar** en la agenda.

## El panel

En `http://localhost:3000`, con un usuario por persona. Solo se puede abrir desde el propio PC.

| Sección               | Para qué sirve                                                                                                                                                                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Resumen**           | Estado de WhatsApp, de la IA y de Google, citas de hoy y próximas, clientes que esperan a una persona y tareas pendientes.                                                                                                                                       |
| **Agenda**            | Citas y huecos ocupados en Google. Cada cita muestra si ya está en Calendar y Sheets; arriba hay un contador de cambios pendientes o fallidos y el botón **Resincronizar**. Cambiar de hora, cancelar y, en citas pasadas, marcar **Vino** / **No se presentó**. |
| **Listado de citas**  | La hoja de Google en forma de tabla, con buscador y filtro por estado.                                                                                                                                                                                           |
| **Conversaciones**    | Los chats y lo que consultó el asistente. Reactivar el asistente tras atender tú. Solo administradores: **Exportar sus datos** (JSON) y **Borrar datos de este cliente**.                                                                                        |
| **Estadísticas**      | Por rango de fechas: citas creadas, canceladas, cambiadas, derivadas, ausencias, conversaciones abandonadas, tiempo medio de respuesta y tasa de error de herramientas. Solo recuentos.                                                                          |
| **Mi negocio**        | Datos, servicios, horario, reglas, lo que sabe el asistente, Google, **recordatorios** y **privacidad** (URL de la política, aviso, plazos de conservación y baja del negocio).                                                                                  |
| **WhatsApp**          | El QR para vincular el número y el modo pruebas o en vivo.                                                                                                                                                                                                       |
| **Actividad**         | Lo último que ha pasado, en lenguaje normal.                                                                                                                                                                                                                     |
| **Cuenta y usuarios** | Cambiar tu contraseña. Los administradores crean usuarios de negocio, que solo ven su propio negocio.                                                                                                                                                            |

Seguridad del panel: sesiones aleatorias guardadas con hash que caducan, bloqueo progresivo tras intentos fallidos, roles, cabeceras de seguridad (CSP, X-Frame-Options, HSTS con HTTPS…) y errores sin detalles internos. Todas las rutas están en [docs/API.md](docs/API.md).

## Recordatorios

En **Mi negocio → Recordatorios**: activar, cuántas horas antes y el texto (con `{{nombre}}`, `{{servicio}}`, `{{fecha}}`, `{{hora}}`, `{{modalidad}}`, `{{direccion}}`, `{{codigo}}` y `{{negocio}}`). Si la cita se cancela, el recordatorio se anula; si se mueve, se programa uno nuevo. Si el cliente contesta **CONFIRMAR** o **CANCELAR**, el asistente lo gestiona. Si WhatsApp no está conectado se reintenta 3 veces.

> ⚠️ **Riesgo de bloqueo del número.** WhatsApp puede bloquear números que envían muchos mensajes que nadie ha pedido. Los mensajes que el bot envía por iniciativa propia (recordatorios y avisos desde el panel) salen **de uno en uno, espaciados unos segundos con variación aleatoria y con un máximo por hora**. Aun así, actívalos solo para clientes que han reservado y usa un número con historial.

## Legal y privacidad

> Esto describe lo que hace el programa. **No es asesoramiento legal ni garantiza el cumplimiento**; los documentos de [docs/legal/](docs/legal/) son borradores que debe revisar un profesional.

- **Ley de IA de la UE (art. 50)**: el primer mensaje de cada conversación dice que atiende un asistente virtual. Si el modelo no lo hace, el código lo añade.
- **Información RGPD**: el primer mensaje a cada cliente lleva un aviso de privacidad configurable con el enlace a la política del negocio; se guarda la fecha en que se informó. En modo **en vivo** la URL es obligatoria.
- **Conservación**: por negocio (por defecto, conversaciones 12 meses desde la última actividad y citas 24 meses); datos técnicos 30 días. Una purga diaria lo aplica y lo registra.
- **Acceso, portabilidad y supresión**: exportación en JSON y borrado desde el panel (solo administradores, con confirmación y registro de auditoría) o con `npm run gdpr:delete`. El borrado quita los datos personales de MySQL y encola la anonimización en Calendar y Sheets, que se reintenta hasta completarse: nunca queda un dato personal en Google sin forma de reintentar.
- **Baja de un negocio**: desconecta su WhatsApp y borra sus conversaciones, los datos personales de sus clientes y sus usuarios. Su Calendar y su hoja, que son suyos, no se tocan (descarga antes sus datos si los necesita).
- Los secretos solo están en `.env` y `credentials/`; los logs no guardan mensajes ni teléfonos completos.

> ⚠️ **Aviso importante.** WhatsApp no ofrece una forma oficial y gratuita de automatizar una cuenta; [Baileys] imita WhatsApp Web y WhatsApp podría bloquear el número. Usa un número dedicado al negocio y con historial, deja que el bot sobre todo responda y mantén Baileys actualizado.

## Tecnología

| Parte     | Elección                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------ |
| Lenguaje  | Node.js 22.13+ con TypeScript `strict`, compilado con `tsc` a `dist/`                            |
| WhatsApp  | [Baileys] 7 (multi-dispositivo, direcciones LID). Versión fijada: no hay 7.x estable todavía     |
| IA        | [Ollama] en local detrás de una interfaz `LLMProvider`; modelo por defecto `qwen3:8b`            |
| Datos     | **MySQL 8** (mysql2 + Drizzle ORM), migraciones versionadas aplicadas al arrancar con `GET_LOCK` |
| Agenda    | Google Calendar y Google Sheets (cuenta de servicio), como copias alimentadas por el outbox      |
| Panel     | Hono, HTML, CSS y JavaScript sin framework, FullCalendar; fuente servida en local                |
| Operación | Logs JSON con rotación (pino-roll), alertas Telegram/ntfy, `/health`, servicio con NSSM          |
| Calidad   | Vitest (con MySQL real), Playwright, ESLint, Prettier, contraste WCAG, GitHub Actions            |

```text
src/
  config/       carga y validación del .env
  db/           esquema MySQL, cliente, repositorios, métricas e importación desde SQLite
  tenants/      esquema de configuración de cada negocio
  whatsapp/     sesiones Baileys, flujo de entrada, límites y cola de envíos
  ai/           proveedor Ollama, prompt, presupuesto de contexto, agente, validador y herramientas
  scheduling/   cálculo de huecos y formato de fechas en español
  booking/      reservar, cancelar, reprogramar y asistencia, en transacción con bloqueo por negocio
  sync/         proyección a Google, outbox, worker y reconciliación
  google/       clientes de Calendar y Sheets
  reminders/    recordatorios de cita
  legal/        exportación, borrado RGPD, baja de negocio y purga por conservación
  ops/          alertas, salud y apagado ordenado
  admin/        servidor del panel, usuarios y sesiones, estadísticas y la web (public/)
scripts/        migraciones, importación, usuarios, reconciliación, RGPD, contraste y Windows (PowerShell)
tests/          unitarios e integración con MySQL; e2e/ con Playwright
docs/           API, seguridad de Windows, plan de migración y borradores legales
```

---

# Lo que necesitas para que funcione

| Pieza                                           | ¿Viene en el repositorio? | Qué tienes que hacer                                                            |
| ----------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------- |
| Código, panel, tests y negocio de ejemplo       | ✅ Sí                     | Nada.                                                                           |
| Dependencias (`node_modules/`)                  | ❌ No                     | `npm ci` ([paso 4](#4-instalar-y-arrancar)).                                    |
| IA (Ollama y el modelo)                         | ❌ No                     | [Paso 1](#1-instalar-nodejs-ollama-y-el-modelo).                                |
| **MySQL 8**                                     | ❌ No                     | [Paso 2](#2-instalar-y-preparar-mysql).                                         |
| Archivo `.env`                                  | ❌ No                     | Copiar `.env.example` a `.env` y rellenarlo ([paso 4](#4-instalar-y-arrancar)). |
| Clave de Google (`credentials/google-key.json`) | ❌ No                     | [Paso 3](#3-google-cuenta-de-servicio-calendario-y-hoja).                       |
| Número de WhatsApp                              | ❌ No                     | Vincularlo escaneando el QR del panel.                                          |
| Datos de tu negocio                             | ❌ No (solo un ejemplo)   | Rellenarlos en **Mi negocio**.                                                  |

### Requisitos del equipo

- **Windows 10 u 11** (también macOS y Linux con los comandos equivalentes). Sin Docker ni WSL.
- **Node.js 22.13 o superior** y **MySQL 8.0/8.4** (o MariaDB 10.6+ con `utf8mb4_unicode_ci`).
- **IA**: 16 GB de RAM y, a ser posible, una GPU NVIDIA con 8 GB ([tabla de modelos](#qué-modelo-elijo)).
- **Disco**: ~6 GB para el modelo y espacio para MySQL y copias.
- Equipo encendido y con internet mientras quieras que el asistente conteste.

> 🔒 **Nunca subas ni compartas** `.env`, `credentials/`, `sessions/`, `data/` ni las copias de seguridad. Si se filtra la clave de Google, bórrala en Google Cloud y crea otra.

---

# Instalación paso a paso (Windows)

## 1. Instalar Node.js, Ollama y el modelo

1. **Node.js 22 LTS**: <https://nodejs.org> (compruébalo con `node -v`).
2. **Ollama**: <https://ollama.com/download> (o `winget install Ollama.Ollama`).
3. Descarga el modelo:
   ```bash
   ollama pull qwen3:8b
   ```

### ¿Qué modelo elijo?

| Modelo                       | Descarga | Necesita                                    | Cuándo usarlo                                                              |
| ---------------------------- | -------- | ------------------------------------------- | -------------------------------------------------------------------------- |
| `qwen3:4b`                   | ~2,6 GB  | GPU de 4 GB o 8 GB de RAM                   | Equipos modestos. Comete más errores.                                      |
| **`qwen3:8b`** (por defecto) | ~5,2 GB  | **GPU de 8 GB** (o 16 GB de RAM, más lento) | **Recomendado.** El único de su tamaño que reservó, cambió y canceló bien. |
| `qwen2.5:7b`                 | ~4,7 GB  | GPU de 6-8 GB                               | A menudo no llama a las herramientas.                                      |
| `qwen3:14b`                  | ~9,3 GB  | GPU de 12 GB o más                          | Más fiable si tu equipo lo permite.                                        |

Si un negocio tiene mucha información, sube `OLLAMA_NUM_CTX` (el panel avisa cuando hace falta).

## 2. Instalar y preparar MySQL

1. Instala **MySQL Community Server 8.4 LTS** con el instalador MSI de <https://dev.mysql.com/downloads/mysql/> (o `winget install Oracle.MySQL`). Elige «Server only», configúralo como **servicio de Windows** que arranca con el sistema y apunta la contraseña de `root`.
2. Haz que solo escuche en este equipo: en `C:\ProgramData\MySQL\MySQL Server 8.4\my.ini`, sección `[mysqld]`, pon `bind-address = 127.0.0.1` y `mysqlx-bind-address = 127.0.0.1`, y reinicia el servicio (`Restart-Service MySQL84` en una PowerShell de administrador).
3. Edita `scripts/mysql-setup.sql`, cambia `CAMBIA_ESTA_CONTRASEÑA` por una contraseña larga y ejecútalo:
   ```bash
   mysql -u root -p < scripts/mysql-setup.sql
   ```
   Crea la base `agendo` (utf8mb4) y el usuario `agendo` con privilegios solo sobre ella. Después vuelve a poner el placeholder en el archivo para no dejar la contraseña escrita.

## 3. Google: cuenta de servicio, calendario y hoja

1. En <https://console.cloud.google.com> crea un proyecto (**Ubicación: Sin organización**).
2. Activa **Google Calendar API** y **Google Sheets API**.
3. **IAM → Cuentas de servicio → Crear**, sin roles. En **Claves → Agregar clave → JSON**, descarga la clave y guárdala como `credentials/google-key.json`.
4. Comparte el **calendario** del negocio con el email de la cuenta de servicio («Hacer cambios y ver todos los detalles») y la **hoja** como **Editor**.
5. Pega el ID del calendario y el enlace de la hoja en **Mi negocio → Google**. La pestaña (`Citas`) y la cabecera se crean solas.

## 4. Instalar y arrancar

```bash
npm ci
```

```bash
copy .env.example .env
```

Rellena en `.env` al menos: `DB_PASSWORD` (la de `mysql-setup.sql`), `ADMIN_USER` y `ADMIN_PASSWORD` (solo sirven para crear el primer administrador), `ALLOWED_TEST_NUMBERS` y un canal de alertas (`ALERT_NTFY_URL` o `ALERT_TELEGRAM_*`). Todas las variables están explicadas en `.env.example`.

```bash
npm run db:migrate
```

```bash
npm run seed
```

```bash
npm run dev
```

Abre <http://localhost:3000>, entra con el administrador, ve a **WhatsApp** y escanea el QR desde **WhatsApp → Dispositivos vinculados** en el móvil del negocio. Para crear más usuarios: **Cuenta y usuarios** o `npm run user:create -- --username ana --role negocio --tenant mi-negocio`.

## 5. Si vienes de la versión con SQLite

La versión anterior guardaba todo en `data/bot.db`. El importador lo lee **en solo lectura** (no lo modifica), copia todo a MySQL en una transacción por lotes, se puede repetir sin duplicar y compara recuentos y filas de muestra:

1. Para el bot y haz una copia de `data/` (con `bot.db-wal` y `bot.db-shm` si existen).
2. Simulación (no escribe nada, solo lee y valida):
   ```bash
   npm run db:import-sqlite -- --dry-run
   ```
3. Importación real (sobre una base MySQL recién creada):
   ```bash
   npm run db:import-sqlite
   ```
4. Arranca y pulsa **Resincronizar** en la agenda de cada negocio, o:
   ```bash
   npm run sync:reconcile -- --dry-run
   ```
   y después sin `--dry-run`. Las citas antiguas conservan su código (`C-XXXXXX`) y su evento de Calendar.

Los negocios importados mantienen el comportamiento anterior del prompt (`pregunta_inicial` y `servicio_por_defecto` se rellenan con lo que antes iba fijo).

## 6. Probar con un solo móvil («Mensajes para ti»)

Pon tu propio número en los números de prueba, escribe en el chat contigo mismo y mira la conversación, la cita en la **Agenda** y la fila en el **Listado de citas**. Para probar la IA sin WhatsApp ni Google (usa un negocio temporal `probar-ia` que se borra al terminar):

```bash
npm run probar:ia -- "Hola" "Quiero una reunión el jueves a las 10 por videollamada" "A nombre de Ana López" "Sí"
```

## 7. Ponerlo en producción

1. **Compilar**:
   ```bash
   npm run build
   ```
2. **Servicio de Windows** con [NSSM](https://nssm.cc/download) (copia `win64\nssm.exe` a `C:\Tools\nssm\`). Crea antes la cuenta de Windows dedicada ([docs/SEGURIDAD-WINDOWS.md](docs/SEGURIDAD-WINDOWS.md)) y, en una PowerShell de administrador:
   ```powershell
   .\scripts\windows\install-service.ps1 -ServiceAccount ".\agendo" -MysqlService MySQL84
   ```
   Arranca con Windows, depende de MySQL, se reinicia si se cae, se para de forma ordenada y guarda sus logs en `logs\`. Para quitarlo: `.\scripts\windows\uninstall-service.ps1`.
3. **Copias de seguridad** diarias, cifradas y fuera de este disco. Genera una clave y guárdala **fuera** de la carpeta del bot (y una copia en tu gestor de contraseñas):
   ```powershell
   New-Item -ItemType Directory C:\ClavesAgendo; node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))" > C:\ClavesAgendo\backup.key
   ```
   Prueba una copia y prográmala a las 3:00:
   ```powershell
   .\scripts\windows\backup.ps1 -Destination E:\CopiasAgendo -KeyFile C:\ClavesAgendo\backup.key
   ```
   ```powershell
   schtasks /Create /TN "Agendo backup" /SC DAILY /ST 03:00 /RU SYSTEM /RL HIGHEST /TR "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\Agendo\scripts\windows\backup.ps1 -Destination E:\CopiasAgendo -KeyFile C:\ClavesAgendo\backup.key"
   ```
   Guarda 14 diarias, 8 semanales y 12 mensuales; si falla, avisa por ntfy/Telegram y lo muestra `/health/detalle`. Una vez al mes, **prueba una restauración** en una base temporal (no toca nada):
   ```powershell
   .\scripts\windows\restore.ps1 -Archive E:\CopiasAgendo\<copia>.agbk -KeyFile C:\ClavesAgendo\backup.key -Test
   ```
   Restauración real (para el servicio, carga la copia y guarda lo actual en `restore-anterior-<fecha>\`): cambia `-Test` por `-Force`. Para descifrar una copia a mano: `node scripts/backup-crypt.mjs decrypt <copia> salida.tar.gz --key-file <clave>`.
4. **Alertas**: con `ALERT_NTFY_URL` (instala la app ntfy y suscríbete a un tema con nombre difícil de adivinar) o con un bot de Telegram (`@BotFather` → token; escribe a tu bot y saca tu `chat_id` en `https://api.telegram.org/bot<token>/getUpdates`). Avisa si WhatsApp se desvincula o no reconecta, si Ollama o MySQL caen, si hay cambios que no llegan a Google, si falla o se retrasa la copia y si el disco se llena. Repite como mucho una vez cada 30 minutos por problema.
5. **Seguridad del equipo**: cifrado de disco, cuenta dedicada y permisos NTFS ([docs/SEGURIDAD-WINDOWS.md](docs/SEGURIDAD-WINDOWS.md)).
6. **Salud**: `GET /health` responde `{"status":"ok"}` o `"degraded"` (vale para un monitor externo); `/health/detalle` (con sesión) da el estado de MySQL, WhatsApp, Ollama, la cola, el disco y la última copia.
7. **Antes de pasar un negocio a «en vivo»**: [docs/legal/checklist-rgpd-negocio.md](docs/legal/checklist-rgpd-negocio.md).

## 8. Solución de problemas

| Problema                                     | Solución                                                                                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **«Configuración .env inválida: DB\_…»**     | Faltan `DB_USER`, `DB_PASSWORD` o `DB_NAME` (o `DATABASE_URL`). Mira `.env.example`.                                                              |
| **`ECONNREFUSED 127.0.0.1:3306`**            | MySQL está parado: `Get-Service MySQL84`, `Start-Service MySQL84`.                                                                                |
| **`Access denied for user 'agendo'`**        | La contraseña de `.env` no coincide con la de `mysql-setup.sql`: `ALTER USER 'agendo'@'localhost' IDENTIFIED BY '...'` como `root`.               |
| **«No hay usuarios del panel»**              | Pon `ADMIN_USER` y `ADMIN_PASSWORD` en `.env` y arranca: se crea el primer administrador.                                                         |
| **No puedo entrar (demasiados intentos)**    | Espera unos minutos (bloqueo progresivo) o cambia la contraseña con `npm run user:create -- --username <tú> --reset-password`.                    |
| **Contador «cambios sin pasar a Google»**    | Mira el error en **Actividad** (calendario no compartido, clave de Google…), corrígelo y pulsa **Resincronizar**.                                 |
| **«Hay que volver a vincularlo»**            | La sesión de WhatsApp se cerró: escanea el QR nuevo.                                                                                              |
| **«Asistente IA: parado» / falta el modelo** | `ollama serve` / `ollama pull qwen3:8b`.                                                                                                          |
| **Respuestas lentas o «tardando demasiado»** | `ollama ps` debe mostrar `100% GPU`; usa un modelo más pequeño, baja `OLLAMA_CONCURRENCY` o sube `MESSAGE_DEADLINE_SECONDS`.                      |
| **El servicio no arranca**                   | Mira `logs\servicio-errores.log` y `logs\agendo.*.log`. Comprueba que se hizo `npm run build` y que la cuenta del servicio puede leer la carpeta. |
| **La copia falla**                           | `logs\backup-status.json` y `backup.log` en el destino. Suele ser `mysqldump` fuera del PATH (usa `-MysqlBin`) o la clave sin acceso.             |
| **Puerto 3000 ocupado**                      | Cambia `PORT` en `.env`.                                                                                                                          |

## Tests

```bash
npm test
```

Los tests de integración usan **MySQL de verdad**: si no defines `TEST_DB_HOST`, se descarga una vez el binario oficial de MySQL 8.4 (`mysql-memory-server`, ~250 MB en la carpeta temporal) y se arranca solo durante los tests. Para usar tu propio servidor, crea un usuario de pruebas y define `TEST_DB_HOST`, `TEST_DB_PORT`, `TEST_DB_USER` y `TEST_DB_PASSWORD`: cada worker crea y vacía su base `test_N` (nunca toca `agendo`).

```bash
npm run test:coverage
```

```bash
npm run test:e2e
```

Los e2e (Playwright) levantan un panel de prueba con MySQL real y Google simulado y usan Microsoft Edge (en CI, Chromium). Incluyen una auditoría con axe (WCAG 2.2 A/AA) de las páginas principales, la comprobación de objetivos táctiles de 24 px y la ausencia de bloqueos de la CSP. `.github/workflows/ci.yml` ejecuta build, lint, tests con cobertura, `npm audit` y e2e con un servicio MySQL. Hay un _pre-commit_ ligero (lint-staged) que se instala con `npm ci`.

## Comandos

| Comando                                                                   | Para qué                                                                   |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `npm run dev`                                                             | Bot y panel con recarga automática.                                        |
| `npm run build` / `npm start`                                             | Comprobar tipos y compilar a `dist/` / arrancar lo compilado (producción). |
| `npm run db:migrate`                                                      | Aplicar migraciones (el bot también lo hace al arrancar).                  |
| `npm run db:import-sqlite -- [--dry-run] [--sqlite ruta]`                 | Importar el SQLite de la versión anterior.                                 |
| `npm run sync:reconcile -- [--tenant id] [--dry-run]`                     | Comparar MySQL con Calendar y Sheets y corregirlos.                        |
| `npm run user:create -- --username x --role admin\|negocio [--tenant id]` | Crear un usuario del panel (`--reset-password` para cambiar la clave).     |
| `npm run seed`                                                            | Crear el negocio de ejemplo.                                               |
| `npm run tenant:create -- --file negocio.json`                            | Alta o actualización de un negocio desde un JSON.                          |
| `npm run gdpr:delete -- --tenant id --phone tel [--export f.json]`        | Exportar y borrar los datos de un cliente.                                 |
| `npm run probar:ia -- "mensaje 1" "mensaje 2"`                            | Conversar con la IA con Google simulado.                                   |
| `npm test` / `npm run test:coverage` / `npm run test:e2e`                 | Tests.                                                                     |
| `npm run lint`                                                            | ESLint, Prettier y contraste WCAG de los colores del panel.                |

## Plan de reversión

Si algo falla tras pasar a MySQL, se puede volver a la versión con SQLite sin perder lo que había **hasta la migración**:

1. Para el servicio: `Stop-Service Agendo` (o `.\scripts\windows\uninstall-service.ps1`).
2. Vuelve al código anterior: `git checkout main` (la versión SQLite sigue en `main`; esta rama no se ha fusionado).
3. Restaura `data/bot.db` desde la copia del paso 5.1 si hiciera falta (el importador nunca lo modifica).
4. `npm ci` y `npm start`. La versión antigua lee `DATABASE_FILE=./data/bot.db` y `ADMIN_USER`/`ADMIN_PASSWORD` del `.env`: vuelve a añadir `DATABASE_FILE` si lo quitaste.
5. Las citas y mensajes creados **después** de la migración están solo en MySQL: expórtalos antes (`mysqldump agendo` o la copia de `backup.ps1`) para pasarlos a mano; la hoja de Google tiene todas las citas.

[Ollama]: https://ollama.com
[Baileys]: https://github.com/WhiskeySockets/Baileys
