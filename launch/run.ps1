# Runs the server hidden, keeps a log, and reports a failed start. A second launch just reopens the browser.
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
# Same folder the server uses: outside the program folder, so a newer release keeps your data.
$data = if ($env:INSTAZAP_DATA) { $env:INSTAZAP_DATA } else { Join-Path $env:LOCALAPPDATA 'Instazap' }
New-Item -ItemType Directory -Force -Path $data | Out-Null
$keyFile = @((Join-Path $data 'launch.key'), (Join-Path $root 'data\launch.key')) | Where-Object { Test-Path $_ } | Select-Object -First 1
$key = if ($keyFile) { (Get-Content $keyFile -ErrorAction SilentlyContinue) } else { '' }
$port = if ($env:INSTAZAP_PORT) { $env:INSTAZAP_PORT } else { 4787 }
if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { Start-Process "http://127.0.0.1:$port/?k=$key"; exit 0 }
$log = Join-Path $data 'startup.log'
$errLog = Join-Path $data 'startup.err.log'
$p = Start-Process node -ArgumentList '--disable-warning=ExperimentalWarning', 'server/index.js' -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput $log -RedirectStandardError $errLog
Start-Sleep -Seconds 3
if ($p.HasExited -and $p.ExitCode -ne 0) {
  $err = (Get-Content $errLog -Raw -ErrorAction SilentlyContinue)
  Add-Type -AssemblyName PresentationFramework
  [void][Windows.MessageBox]::Show("Instazap could not start.`n`n$err", 'Instazap')
}
