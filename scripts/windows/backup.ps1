<#
.SYNOPSIS
  Copia de seguridad cifrada del bot: MySQL + sesiones de WhatsApp + credenciales + .env (OPS-01).

.DESCRIPTION
  1. mysqldump --single-transaction --routines --triggers --events (una fila por INSERT, para poder
     verificar recuentos al restaurar).
  2. Copia sessions/, credentials/ y .env comprobando que los JSON de sesión se leen bien
     (si Baileys estaba escribiendo uno, se vuelve a copiar).
  3. Comprime con tar y cifra con AES-256-GCM (scripts/backup-crypt.mjs). La clave sale de un
     archivo (-KeyFile o AGENDO_BACKUP_KEYFILE) que no debe estar en la carpeta del bot ni en git.
  4. Comprueba que la copia se descifra y se lee, rota las antiguas (14 diarias, 8 semanales,
     12 mensuales) y deja el resultado en logs\backup-status.json (lo muestra /health/detalle).
  Si algo falla, avisa por ntfy/Telegram con los datos de .env y sale con código 1.

.EXAMPLE
  .\scripts\windows\backup.ps1 -Destination E:\CopiasAgendo -KeyFile C:\ClavesAgendo\backup.key
#>
[CmdletBinding()]
param(
  [string]$Destination = $env:AGENDO_BACKUP_DIR,
  [string]$KeyFile = $env:AGENDO_BACKUP_KEYFILE,
  [string]$AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$MysqlBin,
  [int]$KeepDaily = 14,
  [int]$KeepWeekly = 8,
  [int]$KeepMonthly = 12
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$envFile = Read-DotEnv (Join-Path $AppDir '.env')
$started = Get-Date
$stamp = $started.ToString('yyyyMMdd-HHmmss')
$kind = 'diaria'
if ($started.Day -eq 1) { $kind = 'mensual' } elseif ($started.DayOfWeek -eq 'Sunday') { $kind = 'semanal' }
$staging = Join-Path ([System.IO.Path]::GetTempPath()) "agendo-backup-$stamp"
$statusFile = Join-Path $AppDir 'logs\backup-status.json'
$archive = $null

function Write-Status([bool]$Ok, [string]$File, [string]$ErrorText) {
  New-Item -ItemType Directory -Force -Path (Split-Path $statusFile) | Out-Null
  $json = @{ ok = $Ok; at = (Get-Date).ToUniversalTime().ToString('o'); file = $File; error = $ErrorText } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($statusFile, $json, $Utf8NoBom)
  if ($Destination -and (Test-Path -LiteralPath $Destination)) {
    $line = "$((Get-Date).ToString('s'))`t$(if ($Ok) { 'OK' } else { 'ERROR' })`t$File`t$ErrorText"
    Add-Content -LiteralPath (Join-Path $Destination 'backup.log') -Value $line -Encoding UTF8
  }
}

try {
  if (-not $Destination) { throw 'Indica -Destination (o AGENDO_BACKUP_DIR): una ruta fuera de este disco, p. ej. un disco externo o un NAS.' }
  if (-not $KeyFile -or -not (Test-Path -LiteralPath $KeyFile)) { throw 'Indica -KeyFile (o AGENDO_BACKUP_KEYFILE) con la clave de cifrado de las copias.' }
  if ((Resolve-Path -LiteralPath $KeyFile).Path.StartsWith($AppDir, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'La clave de cifrado no puede estar dentro de la carpeta del bot.'
  }
  New-Item -ItemType Directory -Force -Path $Destination, $staging | Out-Null
  $db = Get-DbSettings $envFile
  $cnf = New-MysqlOptionFile $db $staging
  $node = Get-NodeExe
  $crypt = Join-Path $PSScriptRoot '..\backup-crypt.mjs'

  # 1. MySQL
  $content = Join-Path $staging 'contenido'
  New-Item -ItemType Directory -Force -Path $content | Out-Null
  $dump = Join-Path $content 'agendo.sql'
  Invoke-Checked (Find-MysqlTool 'mysqldump' $MysqlBin) @(
    "--defaults-extra-file=$cnf", '--single-transaction', '--routines', '--triggers', '--events',
    '--hex-blob', '--skip-extended-insert', '--no-tablespaces', '--set-gtid-purged=OFF',
    "--result-file=$dump", $db.Database
  )
  $counts = Get-DumpCounts $dump
  if ($counts.Count -eq 0) { throw 'El volcado de MySQL no contiene tablas.' }
  [System.IO.File]::WriteAllText((Join-Path $content 'recuentos.json'), ($counts | ConvertTo-Json -Compress), $Utf8NoBom)

  # 2. Files. Baileys may be writing a session file right now: copy again until every JSON parses.
  foreach ($dir in 'sessions', 'credentials') {
    $src = Join-Path $AppDir $dir
    if (-not (Test-Path -LiteralPath $src)) { continue }
    $dst = Join-Path $content $dir
    for ($try = 1; ; $try++) {
      & robocopy $src $dst /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "robocopy no pudo copiar $dir (código $LASTEXITCODE)" }
      $broken = @(Get-ChildItem -LiteralPath $dst -Recurse -Filter *.json -File | Where-Object {
          try { $null = [System.IO.File]::ReadAllText($_.FullName) | ConvertFrom-Json; $false } catch { $true }
        })
      if ($broken.Count -eq 0) { break }
      if ($try -ge 3) { throw "$dir tiene archivos JSON ilegibles: $($broken.Name -join ', ')" }
      Start-Sleep -Seconds 2
    }
  }
  if (Test-Path -LiteralPath (Join-Path $AppDir '.env')) { Copy-Item -LiteralPath (Join-Path $AppDir '.env') -Destination (Join-Path $content 'env') }

  # 3. Compress and encrypt
  $tarFile = Join-Path $staging 'copia.tar.gz'
  Invoke-Checked "$env:SystemRoot\System32\tar.exe" @('-czf', $tarFile, '-C', $content, '.')
  $archive = Join-Path $Destination "agendo-$stamp-$kind.agbk"
  Invoke-Checked $node @($crypt, 'encrypt', $tarFile, $archive, '--key-file', $KeyFile)

  # 4. Check the copy can be read back
  $check = Join-Path $staging 'comprobacion.tar.gz'
  Invoke-Checked $node @($crypt, 'decrypt', $archive, $check, '--key-file', $KeyFile)
  $listing = & "$env:SystemRoot\System32\tar.exe" -tzf $check
  if ($LASTEXITCODE -ne 0 -or -not ($listing -match 'agendo\.sql$')) { throw 'La copia cifrada no se puede leer de vuelta.' }

  # 5. Rotation
  $keep = @{ diaria = $KeepDaily; semanal = $KeepWeekly; mensual = $KeepMonthly }
  foreach ($k in $keep.Keys) {
    Get-ChildItem -LiteralPath $Destination -Filter "agendo-*-$k.agbk" -File |
      Sort-Object Name -Descending | Select-Object -Skip $keep[$k] | Remove-Item -Force
  }

  $sizeMb = [math]::Round((Get-Item -LiteralPath $archive).Length / 1MB, 2)
  Write-Status $true (Split-Path $archive -Leaf) $null
  Write-Host "Copia $kind correcta: $archive ($sizeMb MB, $($counts.Count) tablas)"
  exit 0
} catch {
  $message = $_.Exception.Message
  if ($archive -and (Test-Path -LiteralPath $archive)) { Remove-Item -LiteralPath $archive -Force }
  Write-Status $false '' $message
  Send-Alert $envFile 'Agendo: la copia de seguridad ha fallado' "$env:COMPUTERNAME - $message"
  Write-Error "La copia de seguridad ha fallado: $message" -ErrorAction Continue
  exit 1
} finally {
  if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
}
