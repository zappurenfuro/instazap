# Creates an "Instazap" shortcut on the Desktop that starts the app without a terminal.
$target = Join-Path $PSScriptRoot 'Instazap.cmd'
$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Instazap.lnk'
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$s.TargetPath = $target
$s.WorkingDirectory = Split-Path -Parent $PSScriptRoot
$s.WindowStyle = 7
$s.Description = 'Instagram Reel publisher'
$s.Save()
Write-Output "Created $lnk"
