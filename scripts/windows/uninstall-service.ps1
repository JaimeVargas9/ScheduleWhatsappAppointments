<#
.SYNOPSIS
  Para y elimina el servicio de Windows del bot. No borra datos, logs ni sesiones.
.EXAMPLE
  .\scripts\windows\uninstall-service.ps1
#>
[CmdletBinding(SupportsShouldProcess)]
param(
  [string]$Nssm = 'C:\Tools\nssm\nssm.exe',
  [string]$ServiceName = 'Agendo'
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Nssm)) { throw "No encuentro NSSM en $Nssm (usa -Nssm)." }
if (-not (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) {
  Write-Host "El servicio $ServiceName no está instalado."
  exit 0
}
if ($PSCmdlet.ShouldProcess($ServiceName, 'parar y eliminar el servicio')) {
  & $Nssm stop $ServiceName | Out-Null
  & $Nssm remove $ServiceName confirm
  if ($LASTEXITCODE -ne 0) { throw "nssm remove terminó con código $LASTEXITCODE" }
  Write-Host "Servicio $ServiceName eliminado. Para arrancar el bot a mano: npm start"
}
