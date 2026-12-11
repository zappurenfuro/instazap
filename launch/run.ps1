# Runs the server hidden, keeps a log, and reports a failed start. A second launch just reopens the browser.
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$data = if ($env:INSTAZAP_DATA) { $env:INSTAZAP_DATA } else { Join-Path $root 'data' }
$key = (Get-Content (Join-Path $data 'launch.key') -ErrorAction SilentlyContinue)
$port = if ($env:INSTAZAP_PORT) { $env:INSTAZAP_PORT } else { 4787 }
if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { Start-Process "http://127.0.0.1:$port/?k=$key"; exit 0 }
$log = Join-Path $root 'data\startup.log'
$p = Start-Process node -ArgumentList '--disable-warning=ExperimentalWarning', 'server/index.js' -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput $log -RedirectStandardError (Join-Path $root 'data\startup.err.log')
Start-Sleep -Seconds 3
if ($p.HasExited -and $p.ExitCode -ne 0) {
  $err = (Get-Content (Join-Path $root 'data\startup.err.log') -Raw -ErrorAction SilentlyContinue)
  Add-Type -AssemblyName PresentationFramework
  [void][Windows.MessageBox]::Show("Instazap could not start.`n`n$err", 'Instazap')
}
