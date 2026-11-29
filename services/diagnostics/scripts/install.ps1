param([Parameter(Mandatory=$true)] [string]$Python)
$ErrorActionPreference = 'Stop'
$package = Split-Path -Parent $PSScriptRoot
$venv = Split-Path -Parent (Split-Path -Parent $Python)
$marker = Join-Path $venv '.aiembodied-diagnostics-installed'
$manifest = Join-Path $package 'pyproject.toml'
if ((Test-Path $marker) -and ((Get-Item $marker).LastWriteTimeUtc -ge (Get-Item $manifest).LastWriteTimeUtc)) {
  return
}
if (Get-Command uv -ErrorAction SilentlyContinue) {
  uv pip install --python $Python --quiet -e $package
} else {
  & $Python -m pip install --quiet -e $package
}
if ($LASTEXITCODE -ne 0) { throw 'Could not install the shared diagnostics package.' }
Set-Content -Path $marker -Value (Get-Date -Format o)
