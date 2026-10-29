<#
.SYNOPSIS
  Restaura una copia hecha con backup.ps1, o la prueba sin tocar nada (OPS-01).

.DESCRIPTION
  -Test (recomendado, p. ej. una vez al mes): descifra la copia, la carga en una base temporal
  (agendo_restore_test), comprueba que cada tabla tiene las filas que tenía la copia, comprueba
  las sesiones y borra la base temporal. No toca el bot.

  -Force: restauración real. Para el servicio, carga la copia en la base del bot, guarda los
  sessions/, credentials/ y .env actuales en restore-anterior-<fecha>\ y pone los de la copia, y
  vuelve a arrancar el servicio.

.EXAMPLE
  .\scripts\windows\restore.ps1 -Archive E:\CopiasAgendo\agendo-20261029-030000-diaria.agbk -KeyFile C:\ClavesAgendo\backup.key -Test
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Archive,
  [string]$KeyFile = $env:AGENDO_BACKUP_KEYFILE,
  [string]$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$MysqlBin,
  [switch]$Test,
  [string]$TestDatabase = 'agendo_restore_test',
  [switch]$Force,
  [string]$ServiceName = 'Agendo'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

if (-not $Test -and -not $Force) { throw 'Usa -Test para probar la copia, o -Force para restaurarla de verdad sobre los datos actuales.' }
if (-not $KeyFile -or -not (Test-Path -LiteralPath $KeyFile)) { throw 'Indica -KeyFile con la clave de cifrado de las copias.' }

$envFile = Read-DotEnv (Join-Path $AppDir '.env')
$db = Get-DbSettings $envFile
$work = Join-Path ([System.IO.Path]::GetTempPath()) "agendo-restore-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Force -Path $work | Out-Null
$mysql = Find-MysqlTool 'mysql' $MysqlBin

function Invoke-Sql([string]$Cnf, [string]$Database, [string]$Sql) {
  $out = & $mysql "--defaults-extra-file=$Cnf" --batch --skip-column-names --database=$Database -e $Sql
  if ($LASTEXITCODE -ne 0) { throw "mysql terminó con código $LASTEXITCODE" }
  return $out
}

try {
  $tarFile = Join-Path $work 'copia.tar.gz'
  Invoke-Checked (Get-NodeExe) @((Join-Path $PSScriptRoot '..\backup-crypt.mjs'), 'decrypt', $Archive, $tarFile, '--key-file', $KeyFile)
  $content = Join-Path $work 'contenido'
  New-Item -ItemType Directory -Force -Path $content | Out-Null
  Invoke-Checked "$env:SystemRoot\System32\tar.exe" @('-xzf', $tarFile, '-C', $content)
  $dump = Join-Path $content 'agendo.sql'
  $expected = [System.IO.File]::ReadAllText((Join-Path $content 'recuentos.json')) | ConvertFrom-Json
  $cnf = New-MysqlOptionFile $db $work
  # "source" needs forward slashes, also on Windows.
  $source = 'source ' + $dump.Replace('\', '/')

  if ($Test) {
    Invoke-Sql $cnf $db.Database "DROP DATABASE IF EXISTS ``$TestDatabase``; CREATE DATABASE ``$TestDatabase`` CHARACTER SET utf8mb4;" | Out-Null
    try {
      Invoke-Sql $cnf $TestDatabase $source | Out-Null
      $problems = @()
      $rows = foreach ($p in $expected.PSObject.Properties) {
        $got = [int](Invoke-Sql $cnf $TestDatabase "SELECT COUNT(*) FROM ``$($p.Name)``")
        if ($got -ne [int]$p.Value) { $problems += "$($p.Name): esperadas $($p.Value), restauradas $got" }
        [pscustomobject]@{ Tabla = $p.Name; EnCopia = [int]$p.Value; Restauradas = $got }
      }
      $rows | Format-Table -AutoSize | Out-String | Write-Host
      $sessionFiles = @(Get-ChildItem -LiteralPath (Join-Path $content 'sessions') -Recurse -File -ErrorAction SilentlyContinue)
      Write-Host "Sesiones de WhatsApp en la copia: $($sessionFiles.Count) archivo(s). Credenciales: $(Test-Path (Join-Path $content 'credentials')). .env: $(Test-Path (Join-Path $content 'env'))"
      if ($problems.Count) { throw "Los recuentos no coinciden:`n  $($problems -join "`n  ")" }
      Write-Host 'Prueba de restauración correcta: la copia es válida.'
    } finally {
      Invoke-Sql $cnf $db.Database "DROP DATABASE IF EXISTS ``$TestDatabase``" | Out-Null
    }
    exit 0
  }

  # Real restore over the live data.
  $service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($service -and $service.Status -ne 'Stopped') {
    Write-Host "Parando el servicio $ServiceName…"
    Stop-Service -Name $ServiceName
    $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(60))
  }
  Invoke-Sql $cnf $db.Database $source | Out-Null
  $previous = Join-Path $AppDir "restore-anterior-$((Get-Date).ToString('yyyyMMdd-HHmmss'))"
  New-Item -ItemType Directory -Force -Path $previous | Out-Null
  foreach ($dir in 'sessions', 'credentials') {
    $restored = Join-Path $content $dir
    if (-not (Test-Path -LiteralPath $restored)) { continue }
    $live = Join-Path $AppDir $dir
    if (Test-Path -LiteralPath $live) { Move-Item -LiteralPath $live -Destination (Join-Path $previous $dir) }
    Copy-Item -LiteralPath $restored -Destination $live -Recurse
  }
  if (Test-Path -LiteralPath (Join-Path $content 'env')) {
    if (Test-Path -LiteralPath (Join-Path $AppDir '.env')) { Move-Item -LiteralPath (Join-Path $AppDir '.env') -Destination (Join-Path $previous 'env') }
    Copy-Item -LiteralPath (Join-Path $content 'env') -Destination (Join-Path $AppDir '.env')
  }
  Write-Host "Restaurado. Lo que había antes está en $previous (bórralo cuando compruebes que todo va bien)."
  if ($service) {
    Start-Service -Name $ServiceName
    Write-Host "Servicio $ServiceName arrancado."
  }
  exit 0
} catch {
  Write-Error "La restauración ha fallado: $($_.Exception.Message)" -ErrorAction Continue
  exit 1
} finally {
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
