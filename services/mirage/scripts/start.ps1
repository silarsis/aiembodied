<#
.SYNOPSIS
  Start the Mirage daemon (the avatars' virtual terminal) in a container (see ..\README.md).
  Uses wslc (WSL's built-in container runtime) when it is installed, otherwise Docker.

.DESCRIPTION
  The token comes from the caller's MIRAGE_AUTH_TOKEN environment variable. When OP_SERVICE_ACCOUNT_TOKEN
  is set (a read-only 1Password service account), it is handed to the daemon the same way, so Mirage can
  read the credentials that workspace configs point at with op:// references. The places file is a
  JSON array of the host folders the terminal may see, each mounted at its containerPath:
  [{"name": "home-echo", "hostPath": "C:\\Users\\me\\Documents\\echo", "containerPath": "/places/home-echo/echo", "readOnly": false}]

.EXAMPLE
  $env:MIRAGE_AUTH_TOKEN = '<token>'
  .\scripts\start.ps1 -PlacesFile "$env:APPDATA\aiembodied\mirage\places.json"   # http://127.0.0.1:8765
  .\scripts\start.ps1 -PlacesFile places.json -Runtime docker                   # or set MIRAGE_RUNTIME=docker
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$PlacesFile,
  [int]$Port = 8765,
  [string]$Name = 'aiembodied-mirage',
  [string]$Image = 'ghcr.io/astral-sh/uv:python3.12-bookworm-slim',
  [string]$MirageVersion = '0.1.0',
  [ValidateSet('auto', 'wslc', 'docker')]
  [string]$Runtime = $(if ($env:MIRAGE_RUNTIME) { $env:MIRAGE_RUNTIME } else { 'auto' })
)
$ErrorActionPreference = 'Stop'

if (-not $env:MIRAGE_AUTH_TOKEN) { throw 'Set MIRAGE_AUTH_TOKEN to the daemon token before running this script.' }

if ($Runtime -eq 'auto') {
  if (Get-Command wslc -ErrorAction SilentlyContinue) { $Runtime = 'wslc' }
  elseif (Get-Command docker -ErrorAction SilentlyContinue) { $Runtime = 'docker' }
  else { throw 'Neither wslc (WSL 2.9.3+, run "wsl --update") nor Docker is installed.' }
} elseif (-not (Get-Command $Runtime -ErrorAction SilentlyContinue)) {
  throw "$Runtime is not installed or not on PATH."
}

# One -v argument per place. A writable folder is made when it is missing; a read-only one
# (the repository, say) must exist, because making it would hide a wrong path.
# Windows PowerShell 5.1 hands a parsed JSON array down the pipe as one item; Write-Output unrolls it.
$places = @((Get-Content -Raw -Path $PlacesFile | ConvertFrom-Json) | Write-Output)
$volumes = @()
foreach ($place in $places) {
  if ($place.name -notmatch '^[a-z0-9-]+$') { throw "Place name '$($place.name)' may only have lowercase letters, digits and hyphens." }
  if (-not $place.hostPath) { throw "Place '$($place.name)' has no hostPath." }
  if ($place.containerPath -notmatch "^/places/$($place.name)/[^:/]+$") { throw "Place '$($place.name)' has a bad containerPath: '$($place.containerPath)'." }
  if (-not (Test-Path -LiteralPath $place.hostPath)) {
    if ($place.readOnly) { throw "The read-only place '$($place.name)' needs its folder: $($place.hostPath) does not exist." }
    New-Item -ItemType Directory -Force -Path $place.hostPath | Out-Null
  }
  $mount = "$($place.hostPath):$($place.containerPath)"
  if ($place.readOnly) { $mount += ':ro' }
  $volumes += @('-v', $mount)
}

# The tokens go in through a file, so they never show up on a command line or in this script's output.
$envFile = Join-Path $env:TEMP "aiembodied-mirage-$PID.env"
$envLines = @(
  'MIRAGE_AUTH_MODE=token',
  "MIRAGE_AUTH_TOKEN=$env:MIRAGE_AUTH_TOKEN",
  'MIRAGE_HOME=/mirage',
  'UV_CACHE_DIR=/uvcache'
)
if ($env:OP_SERVICE_ACCOUNT_TOKEN) { $envLines += "OP_SERVICE_ACCOUNT_TOKEN=$env:OP_SERVICE_ACCOUNT_TOKEN" }
Set-Content -Path $envFile -Encoding ascii -Value $envLines
$command = @('uv', 'run', '--with', "mirage-ai[monty,1password]==$MirageVersion", 'uvicorn', 'mirage.server.daemon:app', '--host', '0.0.0.0', '--port', '8765')
$storage = @('-v', 'aiembodied-mirage-home:/mirage', '-v', 'aiembodied-mirage-uv:/uvcache')

# This script only runs when nothing answers on the port or the places changed, so start from a
# fresh container each time. The workspace and the package cache live in the named volumes. Under
# ErrorActionPreference Stop, Windows PowerShell turns a native command's stderr into an error,
# and rm writes one when there is no old container to remove.
try {
  if ($Runtime -eq 'wslc') {
    # wslc publishes ports on 127.0.0.1 by default; the explicit address says so.
    try { wslc rm -f $Name *> $null } catch { }
    wslc run -d --name $Name -p "127.0.0.1:${Port}:8765" --env-file $envFile @storage @volumes $Image @command | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "wslc could not start $Name (see 'wslc logs $Name')." }
  } else {
    try { docker info *> $null } catch { }
    if ($LASTEXITCODE -ne 0) { throw 'Docker is installed but not running. Start Docker Desktop and try again.' }
    try { docker rm -f $Name *> $null } catch { }
    docker run -d --name $Name --restart unless-stopped -p "127.0.0.1:${Port}:8765" --env-file $envFile @storage @volumes $Image @command | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "docker could not start $Name." }
  }
} finally {
  Remove-Item -Force -ErrorAction SilentlyContinue $envFile
}
Write-Output "Mirage is starting at http://127.0.0.1:$Port ($Runtime container $Name)."
