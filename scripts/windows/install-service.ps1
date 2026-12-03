<#
.SYNOPSIS
  Instala el bot como servicio de Windows con NSSM (OPS-02).

.DESCRIPTION
  Requisitos:
    1. NSSM 2.24: descárgalo de https://nssm.cc/download, descomprime y copia win64\nssm.exe en
       C:\Tools\nssm\nssm.exe (o pasa la ruta con -Nssm).
    2. Haber compilado el bot: npm ci; npm run build
    3. MySQL instalado como servicio (por defecto "MySQL84"; mira el nombre en services.msc).
  El servicio arranca con Windows (inicio retrasado), depende de MySQL, se reinicia solo si se cae,
  se para con Ctrl+C (apagado ordenado, 30 s de margen) y guarda su salida en logs\ con rotación.
  Ejecútalo en una PowerShell abierta como administrador.

.EXAMPLE
  .\scripts\windows\install-service.ps1 -ServiceAccount ".\agendo"
#>
[CmdletBinding()]
param(
  [string]$Nssm = 'C:\Tools\nssm\nssm.exe',
  [string]$ServiceName = 'Agendo',
  [string]$MysqlService = 'MySQL84',
  # Cuenta de Windows dedicada (docs/SEGURIDAD-WINDOWS.md). Vacío = LocalSystem (no recomendado).
  [string]$ServiceAccount,
  [string]$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

if (-not (Test-Path -LiteralPath $Nssm)) {
  throw "No encuentro NSSM en $Nssm. Descárgalo de https://nssm.cc/download y copia win64\nssm.exe ahí (o usa -Nssm)."
}
$entry = Join-Path $AppDir 'dist\src\index.js'
if (-not (Test-Path -LiteralPath $entry)) { throw "Falta $entry. Ejecuta antes: npm ci; npm run build" }
if (-not (Get-Service -Name $MysqlService -ErrorAction SilentlyContinue)) {
  throw "No existe el servicio de MySQL '$MysqlService'. Pasa su nombre con -MysqlService (míralo en services.msc)."
}
if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
  throw "El servicio $ServiceName ya existe. Desinstálalo antes con uninstall-service.ps1."
}

$node = Get-NodeExe
$logs = Join-Path $AppDir 'logs'
New-Item -ItemType Directory -Force -Path $logs | Out-Null

function Set-Nssm([string[]]$NssmArgs) { Invoke-Checked $Nssm $NssmArgs }

Set-Nssm @('install', $ServiceName, $node, '--enable-source-maps', 'dist\src\index.js')
Set-Nssm @('set', $ServiceName, 'AppDirectory', $AppDir)
Set-Nssm @('set', $ServiceName, 'DisplayName', 'Agendo - asistente de citas por WhatsApp')
Set-Nssm @('set', $ServiceName, 'Description', 'Bot de citas por WhatsApp con IA local. Panel en http://localhost:3000')
Set-Nssm @('set', $ServiceName, 'AppEnvironmentExtra', 'NODE_ENV=production')
Set-Nssm @('set', $ServiceName, 'Start', 'SERVICE_DELAYED_AUTO_START')
Set-Nssm @('set', $ServiceName, 'DependOnService', $MysqlService)
# Reinicio ante cualquier salida, a los 10 s; un bucle de caídas se frena.
Set-Nssm @('set', $ServiceName, 'AppExit', 'Default', 'Restart')
Set-Nssm @('set', $ServiceName, 'AppRestartDelay', '10000')
Set-Nssm @('set', $ServiceName, 'AppThrottle', '30000')
# Parada ordenada: Ctrl+C (SIGINT en Node) y hasta 30 s antes de matar el árbol de procesos.
Set-Nssm @('set', $ServiceName, 'AppStopMethodConsole', '30000')
Set-Nssm @('set', $ServiceName, 'AppStopMethodWindow', '2000')
Set-Nssm @('set', $ServiceName, 'AppStopMethodThreads', '2000')
Set-Nssm @('set', $ServiceName, 'AppKillProcessTree', '1')
# Salida de consola a archivos con rotación (el bot escribe además sus propios logs rotados en logs\).
Set-Nssm @('set', $ServiceName, 'AppStdout', (Join-Path $logs 'servicio-salida.log'))
Set-Nssm @('set', $ServiceName, 'AppStderr', (Join-Path $logs 'servicio-errores.log'))
Set-Nssm @('set', $ServiceName, 'AppRotateFiles', '1')
Set-Nssm @('set', $ServiceName, 'AppRotateOnline', '1')
Set-Nssm @('set', $ServiceName, 'AppRotateBytes', '10485760')

if ($ServiceAccount) {
  $secure = Read-Host "Contraseña de Windows de $ServiceAccount" -AsSecureString
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  Set-Nssm @('set', $ServiceName, 'ObjectName', $ServiceAccount, $plain)
  $plain = $null
} else {
  Write-Warning 'El servicio correrá como LocalSystem. Mejor una cuenta dedicada: -ServiceAccount ".\agendo" (docs/SEGURIDAD-WINDOWS.md).'
}

Start-Service -Name $ServiceName
Start-Sleep -Seconds 5
Get-Service -Name $ServiceName | Format-Table Name, Status, StartType -AutoSize
Write-Host 'Comprueba que responde: Invoke-RestMethod http://localhost:3000/health'
