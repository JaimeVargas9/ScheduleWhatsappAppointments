# Seguridad del equipo Windows que ejecuta el bot (SEG-06)

El bot guarda en este equipo datos personales de clientes (MySQL), la sesión de WhatsApp de
cada negocio (`sessions/`), la clave de Google (`credentials/`) y contraseñas (`.env`). Quien
pueda copiar esos archivos puede leer conversaciones o hacerse pasar por el negocio en WhatsApp.
Nada de esto se puede activar desde el código: son pasos que tienes que hacer tú, una vez.

## 1. Cifrado del disco

**Windows 11 Pro / Enterprise: BitLocker.** En una PowerShell como administrador:

```powershell
manage-bde -status C:
manage-bde -on C: -RecoveryPassword -UsedSpaceOnly
manage-bde -protectors -get C:
```

Apunta la **clave de recuperación** que muestra el último comando y guárdala fuera del equipo
(en papel o en tu cuenta Microsoft). Sin ella, si falla el TPM, pierdes el disco. Si los backups
van a un disco externo, cífralo también: `manage-bde -on E: -RecoveryPassword`.

**Windows 11 Home (como este equipo): no trae BitLocker.** Mira si tienes «Cifrado del
dispositivo» en Configuración → Privacidad y seguridad → Cifrado del dispositivo y actívalo. Si
no aparece (depende del hardware), las opciones son pasar a Windows 11 Pro o usar VeraCrypt para
cifrar el disco del sistema. Los backups del bot van cifrados igualmente (ver `backup.ps1`).

## 2. Cuenta de Windows dedicada para el servicio

El servicio no debe correr con tu usuario ni como SYSTEM. Crea una cuenta local sin privilegios
(te pedirá la contraseña; pon una larga y guárdala en tu gestor de contraseñas):

```powershell
net user agendo * /add /passwordchg:no /expires:never
net localgroup Usuarios agendo /add
```

Después, al instalar el servicio con `scripts/windows/install-service.ps1`, pasa
`-ServiceAccount ".\agendo"`. NSSM le concede el derecho «Iniciar sesión como servicio». Para
comprobarlo: `secpol.msc` → Directivas locales → Asignación de derechos de usuario.

Esa cuenta necesita además leer la carpeta del bot y `node.exe`. Si el bot está en tu Escritorio,
muévelo antes a una carpeta neutra, por ejemplo `C:\Agendo`, y da lectura a la cuenta:

```powershell
icacls C:\Agendo /grant "agendo:(OI)(CI)RX"
```

## 3. Permisos NTFS de los datos sensibles

`scripts/windows/harden-permissions.ps1` deja `sessions/`, `logs/`, `credentials/`, `.env` y
`data/` accesibles solo para SYSTEM, Administradores y la cuenta del servicio, sin herencia:

```powershell
# Simulación: muestra lo que haría sin cambiar nada
.\scripts\windows\harden-permissions.ps1 -ServiceAccount "$env:COMPUTERNAME\agendo" -WhatIf
# Aplicarlo
.\scripts\windows\harden-permissions.ps1 -ServiceAccount "$env:COMPUTERNAME\agendo"
# Comprobarlo
icacls .\sessions
icacls .\.env
```

| Ruta           | Cuenta del servicio | Por qué                                      |
| -------------- | ------------------- | -------------------------------------------- |
| `sessions/`    | Modificar           | Baileys renueva las credenciales de WhatsApp |
| `logs/`        | Modificar           | Logs con rotación                            |
| `credentials/` | Leer                | Clave de la cuenta de servicio de Google     |
| `.env`         | Leer                | Contraseñas de MySQL y de alertas            |
| `data/`        | Leer                | Copia del SQLite antiguo (ya no se escribe)  |

Tras aplicarlo, tu propio usuario solo podrá abrir esos archivos desde una consola de
administrador. Es lo esperado.

## 4. MySQL

- Escucha solo en local: en `my.ini` (normalmente `C:\ProgramData\MySQL\MySQL Server 8.4\my.ini`),
  sección `[mysqld]`, `bind-address = 127.0.0.1` y `mysqlx-bind-address = 127.0.0.1`; reinicia el
  servicio `MySQL84`. Compruébalo con `netstat -ano | findstr 3306` (debe salir `127.0.0.1:3306`).
- Usuario dedicado con privilegios solo sobre su base: `scripts/mysql-setup.sql`.
- La carpeta de datos de MySQL (`C:\ProgramData\MySQL\...\Data`) queda protegida por el cifrado del
  disco del punto 1.

## 5. Panel de control

- El panel escucha solo en `127.0.0.1` y `::1`. No abras el puerto en el router ni en el firewall.
- Si alguna vez lo publicas (túnel o proxy inverso con HTTPS), pon `TRUST_PROXY=true` y
  `COOKIE_SECURE=always` en `.env`, y crea un usuario de panel por persona (nada de compartir).

## 6. Rutina

- Actualizaciones de Windows automáticas y Microsoft Defender activo.
- Bloqueo de pantalla con contraseña al minuto de inactividad.
- Revisa de vez en cuando la pantalla «Cuenta y usuarios» del panel y borra usuarios que ya no
  deban entrar.
