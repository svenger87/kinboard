# An update end to end on Windows (RFC-025 §9): an installed 1.0.0 finds a
# signed 1.0.1, asks (a window), the NSIS installer replaces it and 1.0.1
# starts and connects again. Then everything is removed.
#
# Both builds trust a throwaway key and read http://<dev-machine>:8790/
# latest.json, which must serve 1.0.1 (README, "Testing an update"); the
# mock server runs at -Mock. Run elevated in the signed-in session:
#   powershell -NoProfile -ExecutionPolicy Bypass -File test-win-update.ps1 `
#     -Setup C:\tw-app\Tiedenwerk_1.0.0_x64-setup.exe -Mock http://<dev-machine>:8766 -Out C:\tw-app\out-upd
param([string]$Setup, [string]$Mock, [string]$Out)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
New-Item -ItemType Directory -Force $Out | Out-Null
$log = "$Out\result.txt"; Set-Content $log ''
function Say($m) { "$(Get-Date -Format HH:mm:ss) $m" | Add-Content $log }
$script:pass = 0
function Ok($m) { $script:pass++; Say "ok   $m" }
function Fail($m) { throw $m }

$dir = Join-Path $env:LOCALAPPDATA 'Tiedenwerk'
$config = Join-Path $env:APPDATA 'de.tiedenwerk.desktop'
$data = Join-Path $env:LOCALAPPDATA 'de.tiedenwerk.desktop'
$appLog = Join-Path $data 'logs\tiedenwerk.log'
function StopApp { Get-Process tiedenwerk-desktop -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 1 }
function LogSince($from) { if (Test-Path $appLog) { @(Get-Content $appLog | Select-Object -Skip $from) } else { @() } }
function WaitLog($from, $pattern, $seconds) {
  for ($n = 0; $n -lt $seconds * 2; $n++) { if ((LogSince $from) -match $pattern) { return $true }; Start-Sleep -Milliseconds 500 }
  return $false
}

try {
  if (Test-Path $dir) { Fail "Tiedenwerk is installed already at $dir" }
  if (Test-Path $config) { Fail "app settings from an earlier run at $config" }
  $p = Start-Process $Setup -ArgumentList '/P' -PassThru
  if (-not $p.WaitForExit(180000)) { $p.Kill(); Fail "the 1.0.0 install did not finish" }
  StopApp
  $version = (Get-Item "$dir\tiedenwerk-desktop.exe").VersionInfo.ProductVersion
  if ($version -notlike '1.0.0*') { Fail "installed $version, not 1.0.0" }
  Ok "1.0.0 installed"

  # Its server, as if chosen on Connect before.
  New-Item -ItemType Directory -Force $config | Out-Null
  Set-Content -Path (Join-Path $config 'server-url') -Value "$Mock/" -NoNewline
  $from = if (Test-Path $appLog) { @(Get-Content $appLog).Count } else { 0 }
  Start-Process "$dir\tiedenwerk-desktop.exe" | Out-Null
  if (-not (WaitLog $from ' started \{"os":"windows","version":"1\.0\.0"\}' 30)) { Fail "1.0.0 did not start: $((LogSince $from) -join ' / ')" }
  if (-not (WaitLog $from ' connected ' 30)) { Fail "1.0.0 did not connect: $((LogSince $from) -join ' / ')" }
  Ok "1.0.0 starts and connects"

  # Thirty seconds after connecting it checks; a window asks, yes is focused.
  if (-not (WaitLog $from 'update-available' 90)) { Fail "no question about the update: $((LogSince $from | Select-Object -Last 5) -join ' / ')" }
  Start-Sleep 1
  $shell = New-Object -ComObject WScript.Shell
  $null = $shell.AppActivate('Tiedenwerk'); Start-Sleep -Milliseconds 500
  [Windows.Forms.SendKeys]::SendWait('{ENTER}')
  Ok "a window asks before installing"

  if (-not (WaitLog $from ' started \{"os":"windows","version":"1\.0\.1"\}' 180)) { Fail "1.0.1 did not start: $((LogSince $from | Select-Object -Last 6) -join ' / ')" }
  $version = (Get-Item "$dir\tiedenwerk-desktop.exe").VersionInfo.ProductVersion
  if ($version -notlike '1.0.1*') { Fail "installed $version after the update, not 1.0.1" }
  Ok "the installer replaced it; 1.0.1 started"
  # Two connections since the start: 1.0.0's and 1.0.1's.
  for ($n = 0; $n -lt 80 -and @((LogSince $from) -match ' connected ').Count -lt 2; $n++) { Start-Sleep -Milliseconds 500 }
  if (@((LogSince $from) -match ' connected ').Count -lt 2) { Fail "1.0.1 did not connect by itself" }
  $procs = @(Get-Process tiedenwerk-desktop -ErrorAction SilentlyContinue).Count
  if ($procs -ne 2) { Fail "after the update $procs processes, not the supervisor and the app" }
  Ok "1.0.1 connects to the same server by itself, under its supervisor"
  Say "$($script:pass) checks passed (update)"
} catch {
  Say "FAIL: $_"
} finally {
  StopApp
  if (Test-Path "$dir\uninstall.exe") {
    $u = Start-Process "$dir\uninstall.exe" -ArgumentList '/S' -PassThru; $null = $u.WaitForExit(120000)
    for ($n = 0; $n -lt 40 -and (Test-Path "$dir\tiedenwerk-desktop.exe"); $n++) { Start-Sleep -Milliseconds 500 }
  }
  Start-Sleep 3
  Remove-Item 'HKCU:\Software\Tiedenwerk' -Recurse -ErrorAction SilentlyContinue
  Remove-Item $config, $data -Recurse -Force -ErrorAction SilentlyContinue
  Say "left: installed=$(Test-Path $dir) config=$(Test-Path $config) data=$(Test-Path $data)"
  Say "done"
}
