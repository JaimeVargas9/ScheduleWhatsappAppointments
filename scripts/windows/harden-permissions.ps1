<#
.SYNOPSIS
  Restringe con icacls los permisos NTFS de los datos sensibles del bot (SEG-06).

.DESCRIPTION
  Deja cada ruta accesible solo para SYSTEM, el grupo Administradores y la cuenta de Windows
  con la que corre el servicio del bot. Quita la herencia, así otros usuarios del equipo dejan
  de poder leer las sesiones de WhatsApp, la clave de Google o el .env.

  Ejecútalo en una PowerShell abierta como administrador. Prueba antes con -WhatIf.

.EXAMPLE
  .\scripts\windows\harden-permissions.ps1 -ServiceAccount "$env:COMPUTERNAME\agendo" -WhatIf
  .\scripts\windows\harden-permissions.ps1 -ServiceAccount "$env:COMPUTERNAME\agendo"
#>
[CmdletBinding(SupportsShouldProcess)]
param(
  [Parameter(Mandatory)][string]$ServiceAccount,
  [string]$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
)

$ErrorActionPreference = 'Stop'

# Ruta relativa a la carpeta del bot => permiso de la cuenta del servicio
# (M = modificar, RX = leer y ejecutar, R = solo leer).
$targets = [ordered]@{
  'sessions'    = 'M'   # Baileys guarda aquí las credenciales de WhatsApp y las actualiza.
  'logs'        = 'M'   # Logs con rotación.
  'credentials' = 'RX'  # Clave de la cuenta de servicio de Google: solo lectura.
  '.env'        = 'R'   # Contraseñas de MySQL, alertas, etc.: solo lectura.
  'data'        = 'RX'  # Copia del SQLite antiguo tras la migración.
}

$system = '*S-1-5-18'          # NT AUTHORITY\SYSTEM
$admins = '*S-1-5-32-544'      # BUILTIN\Administradores

foreach ($entry in $targets.GetEnumerator()) {
  $path = Join-Path $AppDir $entry.Key
  if (-not (Test-Path -LiteralPath $path)) {
    Write-Warning "No existe $path; se omite."
    continue
  }
  $isDir = (Get-Item -LiteralPath $path).PSIsContainer
  $inherit = if ($isDir) { '(OI)(CI)' } else { '' }
  $icaclsArgs = @(
    $path, '/inheritance:r',
    '/grant:r', "${system}:${inherit}F",
    '/grant:r', "${admins}:${inherit}F",
    '/grant:r', "${ServiceAccount}:${inherit}$($entry.Value)"
  )
  if ($PSCmdlet.ShouldProcess($path, "icacls $($icaclsArgs[1..($icaclsArgs.Length - 1)] -join ' ')")) {
    & icacls @icaclsArgs | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls ha fallado en $path" }
    # Lo que ya había dentro pasa a heredar solo los permisos nuevos.
    if ($isDir -and (Get-ChildItem -LiteralPath $path -Force | Select-Object -First 1)) {
      & icacls (Join-Path $path '*') /reset /T /C /Q | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "icacls /reset ha fallado dentro de $path" }
    }
    Write-Host "OK  $path  ->  SYSTEM y Administradores: control total; ${ServiceAccount}: $($entry.Value)"
  }
}

if (-not $WhatIfPreference) {
  Write-Host "`nComprueba el resultado con:  icacls `"$AppDir\sessions`""
}
