# Funciones compartidas por backup.ps1, restore.ps1 e install-service.ps1 (se cargan con ". .\common.ps1").
# Compatibles con Windows PowerShell 5.1.

$Utf8NoBom = New-Object System.Text.UTF8Encoding $false

function Read-DotEnv([string]$Path) {
  $values = @{}
  if (-not (Test-Path -LiteralPath $Path)) { return $values }
  foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
    $t = $line.Trim()
    if ($t -eq '' -or $t.StartsWith('#') -or -not $t.Contains('=')) { continue }
    $i = $t.IndexOf('=')
    $key = $t.Substring(0, $i).Trim()
    $value = $t.Substring($i + 1).Trim()
    if ($value.Length -ge 2 -and (($value[0] -eq '"' -and $value[-1] -eq '"') -or ($value[0] -eq "'" -and $value[-1] -eq "'"))) {
      $value = $value.Substring(1, $value.Length - 2)
    }
    $values[$key] = $value
  }
  return $values
}

function Get-DbSettings([hashtable]$Env) {
  if ($Env['DATABASE_URL']) {
    $u = [Uri]$Env['DATABASE_URL']
    $user, $pass = $u.UserInfo.Split(':', 2)
    $port = 3306
    if ($u.Port -gt 0) { $port = $u.Port }
    return @{
      Host = $u.Host; Port = $port; Database = $u.AbsolutePath.TrimStart('/')
      User = [Uri]::UnescapeDataString($user); Password = [Uri]::UnescapeDataString("$pass")
    }
  }
  $port = 3306
  if ($Env['DB_PORT']) { $port = [int]$Env['DB_PORT'] }
  $dbHost = '127.0.0.1'
  if ($Env['DB_HOST']) { $dbHost = $Env['DB_HOST'] }
  if (-not $Env['DB_USER'] -or -not $Env['DB_NAME']) { throw 'Faltan DB_USER/DB_NAME (o DATABASE_URL) en .env' }
  return @{ Host = $dbHost; Port = $port; Database = $Env['DB_NAME']; User = $Env['DB_USER']; Password = "$($Env['DB_PASSWORD'])" }
}

# The password goes in a temporary option file, never on the command line (visible in the process list).
function New-MysqlOptionFile([hashtable]$Db, [string]$Dir) {
  $path = Join-Path $Dir 'cliente.cnf'
  $text = "[client]`nhost=$($Db.Host)`nport=$($Db.Port)`nuser=$($Db.User)`npassword=`"$($Db.Password)`"`ndefault-character-set=utf8mb4`n"
  [System.IO.File]::WriteAllText($path, $text, $Utf8NoBom)
  return $path
}

function Find-MysqlTool([string]$Name, [string]$MysqlBin) {
  if ($MysqlBin) {
    $p = Join-Path $MysqlBin "$Name.exe"
    if (Test-Path -LiteralPath $p) { return $p }
    throw "No existe $p"
  }
  $cmd = Get-Command "$Name.exe" -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $found = Get-ChildItem 'C:\Program Files\MySQL' -Recurse -Filter "$Name.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { return $found.FullName }
  throw "No encuentro $Name.exe: añade la carpeta bin de MySQL al PATH o usa -MysqlBin"
}

function Invoke-Checked([string]$Exe, [string[]]$Arguments) {
  & $Exe @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$([System.IO.Path]::GetFileName($Exe)) terminó con código $LASTEXITCODE" }
}

# Row counts per table from a dump made with --skip-extended-insert (one INSERT per row).
function Get-DumpCounts([string]$DumpFile) {
  $counts = [ordered]@{}
  foreach ($line in [System.IO.File]::ReadLines($DumpFile)) {
    if ($line.StartsWith('CREATE TABLE `')) {
      $t = $line.Substring(14, $line.IndexOf('`', 14) - 14)
      $counts[$t] = 0
    } elseif ($line.StartsWith('INSERT INTO `')) {
      $t = $line.Substring(13, $line.IndexOf('`', 13) - 13)
      $counts[$t] = $counts[$t] + 1
    }
  }
  return $counts
}

function Send-Alert([hashtable]$Env, [string]$Title, [string]$Message) {
  try {
    if ($Env['ALERT_NTFY_URL']) {
      $headers = @{ Title = "=?UTF-8?B?$([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Title)))?="; Priority = 'high'; Tags = 'warning' }
      if ($Env['ALERT_NTFY_TOKEN']) { $headers['Authorization'] = "Bearer $($Env['ALERT_NTFY_TOKEN'])" }
      Invoke-RestMethod -Method Post -Uri $Env['ALERT_NTFY_URL'] -Headers $headers -Body ([Text.Encoding]::UTF8.GetBytes($Message)) -TimeoutSec 15 | Out-Null
    }
    if ($Env['ALERT_TELEGRAM_BOT_TOKEN'] -and $Env['ALERT_TELEGRAM_CHAT_ID']) {
      $body = @{ chat_id = $Env['ALERT_TELEGRAM_CHAT_ID']; text = "$Title`n`n$Message" } | ConvertTo-Json -Compress
      Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$($Env['ALERT_TELEGRAM_BOT_TOKEN'])/sendMessage" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 15 | Out-Null
    }
  } catch {
    Write-Warning "No se pudo enviar la alerta: $($_.Exception.Message)"
  }
}

function Get-NodeExe {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  if (Test-Path 'C:\Program Files\nodejs\node.exe') { return 'C:\Program Files\nodejs\node.exe' }
  throw 'No encuentro node.exe'
}
