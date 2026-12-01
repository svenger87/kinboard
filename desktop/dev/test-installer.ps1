# The Windows installer (RFC-025 §6.1, §7.6, §9): install as a wall screen,
# an update over it, uninstall; the PC's settings must end as they began.
#
# Run in the signed-in session, elevated (a scheduled task with /IT and
# /RL HIGHEST), so the installer's one permission prompt is answered by the
# task's rights instead of waiting on the screen:
#   powershell -NoProfile -ExecutionPolicy Bypass -File test-installer.ps1 `
#     -Setup C:\tw-app\Tiedenwerk_x64-setup.exe -Out C:\tw-app\out-inst
param([string]$Setup, [string]$Out)

$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force $Out | Out-Null
$log = "$Out\result.txt"; Set-Content $log ''
function Say($m) { "$(Get-Date -Format HH:mm:ss) $m" | Add-Content $log }
$script:pass = 0
function Ok($m) { $script:pass++; Say "ok   $m" }
function Fail($m) { throw $m }

$tip = 'HKCU:\Software\Microsoft\TabletTip\1.7'
$edge = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\EdgeUI'
$ours = 'HKCU:\Software\Tiedenwerk\WallScreen'
$run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$approved = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$dir = Join-Path $env:LOCALAPPDATA 'Tiedenwerk'

function Value($path, $name) {
  $item = Get-ItemProperty -Path $path -Name $name -ErrorAction SilentlyContinue
  if ($item) { "$($item.$name)" } else { 'none' }
}
function Settings {
  [ordered]@{
    autoInvoke = Value $tip 'EnableDesktopModeAutoInvoke'
    tipband = Value $tip 'TipbandDesiredVisibility'
    edgeSwipe = Value $edge 'AllowEdgeSwipe'
    edgeKey = [bool](Test-Path $edge)
    ours = [bool](Test-Path $ours)
    run = Value $run 'Tiedenwerk'
    approved = Value $approved 'Tiedenwerk'
  }
}
function Show($s) { ($s.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' ' }
function StopApp { Get-Process tiedenwerk-desktop -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 1 }
function Run($exe, $arguments) {
  $p = Start-Process $exe -ArgumentList $arguments -PassThru
  if (-not $p.WaitForExit(180000)) { $p.Kill(); Fail "$exe $arguments did not finish in three minutes" }
  Start-Sleep 2
  $p.ExitCode
}

try {
  if (Test-Path $dir) { Fail "Tiedenwerk is installed already at $dir; uninstall it first" }
  $before = Settings
  Say "before: $(Show $before)"
  if ($before.ours) { Fail "a wall-screen record from an earlier run is still there" }

  # Install, passive, as a wall screen: no question.
  $code = Run $Setup '/P /WALLSCREEN'
  StopApp
  if ($code -ne 0) { Fail "install exited with $code" }
  if (-not (Test-Path "$dir\tiedenwerk-desktop.exe")) { Fail "no app at $dir" }
  if (-not (Test-Path "$dir\uninstall.exe")) { Fail "no uninstaller at $dir" }
  Ok "installed for this user at $dir, without asking for anything"
  $on = Settings
  Say "wall screen: $(Show $on)"
  if ($on.autoInvoke -ne '1' -or $on.tipband -ne '1') { Fail "the touch keyboard is not set: $(Show $on)" }
  if ($on.edgeSwipe -ne '0') { Fail "edge swipes are not off: $(Show $on)" }
  $kept = Get-ItemProperty $ours
  if ($kept.PrevAutoInvoke -ne $before.autoInvoke -or $kept.PrevTipband -ne $before.tipband -or $kept.PrevEdgeSwipe -ne $before.edgeSwipe) {
    Fail "the values before were not kept: $($kept | Out-String)"
  }
  if ($kept.EdgeSet -ne 1) { Fail "the edge-swipe policy was set but not recorded as set" }
  Ok "as a wall screen: touch keyboard on tap, edge swipes off, the values before kept"

  # The installed app (a release build: no test trace, but its log) runs:
  # the supervisor and the app, a start and Connect's search in the log.
  $appLog = Join-Path $env:LOCALAPPDATA 'de.tiedenwerk.desktop\logs\tiedenwerk.log'
  $lines = if (Test-Path $appLog) { @(Get-Content $appLog).Count } else { 0 }
  Start-Process "$dir\tiedenwerk-desktop.exe" | Out-Null
  for ($n = 0; $n -lt 40; $n++) {
    $new = if (Test-Path $appLog) { @(Get-Content $appLog | Select-Object -Skip $lines) } else { @() }
    if ($new -match ' discovered ') { break }; Start-Sleep -Milliseconds 500
  }
  $procs = @(Get-Process tiedenwerk-desktop -ErrorAction SilentlyContinue)
  Say "installed app: $($procs.Count) processes; log: $(($new | ForEach-Object { $_.Substring(20) }) -join ' / ')"
  if ($procs.Count -ne 2) { Fail "expected the supervisor and the app, found $($procs.Count) processes" }
  if (-not ($new -match ' started \{"os":"windows"')) { Fail "the installed app did not log its start" }
  if (-not ($new -match ' discovered ')) { Fail "the installed app's Connect did not search the network" }
  StopApp
  Ok "the installed app starts under its supervisor, logs, and Connect searches the network"

  # An update over it: nothing asked, nothing changed, the record kept.
  $code = Run $Setup '/P /UPDATE'
  StopApp
  if ($code -ne 0) { Fail "the update install exited with $code" }
  $after = Settings
  if ((Show $after) -ne (Show $on)) { Fail "an update changed the settings: $(Show $after)" }
  $keptAgain = Get-ItemProperty $ours
  if ($keptAgain.PrevEdgeSwipe -ne $before.edgeSwipe) { Fail "an update overwrote the kept value" }
  Ok "an update over it changes nothing and keeps the record"

  # The app turns on "Start with the computer" as a wall screen: the two
  # values it writes (autostart.rs). The uninstaller must take both.
  if ($before.run -ne 'none' -or $before.approved -ne 'none') { Fail "a login entry for Tiedenwerk exists already" }
  Set-ItemProperty $run -Name Tiedenwerk -Value "`"$dir\tiedenwerk-desktop.exe`""
  if (-not (Test-Path $approved)) { New-Item $approved -Force | Out-Null }
  Set-ItemProperty $approved -Name Tiedenwerk -Value ([byte[]](2,0,0,0,0,0,0,0,0,0,0,0)) -Type Binary

  # Uninstall: everything as before.
  $code = Run "$dir\uninstall.exe" '/S'
  for ($n = 0; $n -lt 40 -and (Test-Path "$dir\tiedenwerk-desktop.exe"); $n++) { Start-Sleep -Milliseconds 500 }
  if (Test-Path "$dir\tiedenwerk-desktop.exe") { Fail "the app is still there after uninstalling" }
  # uninstall.exe hands over to a copy of itself and returns early: the
  # registry changes land a moment later.
  for ($n = 0; $n -lt 40 -and (Show (Settings)) -ne (Show $before); $n++) { Start-Sleep -Milliseconds 500 }
  $end = Settings
  Say "after uninstall: $(Show $end)"
  if ((Show $end) -ne (Show $before)) { Fail "uninstalling did not restore the settings: before $(Show $before), after $(Show $end)" }
  Ok "uninstalling removes the app, its login entry, and puts every setting back as it was"
  # Tauri keeps where it was installed (HKCU\Software\Tiedenwerk\Tiedenwerk)
  # unless "delete app data" is ticked: its choice, for a reinstall. Not ours
  # to keep on this PC after the test.
  Remove-Item 'HKCU:\Software\Tiedenwerk' -Recurse -ErrorAction SilentlyContinue
  Say "$($script:pass) checks passed (installer)"
} catch {
  Say "FAIL: $_"
} finally {
  StopApp
  # Whatever happened, this PC ends as it began: it is someone's screen.
  if (Test-Path "$dir\uninstall.exe") { Say "cleanup: uninstalling"; Run "$dir\uninstall.exe" '/S' | Out-Null; StopApp }
  if ($before) {
    $now = Settings
    if ((Show $now) -ne (Show $before)) {
      Say "cleanup: restoring $(Show $now) to $(Show $before)"
      foreach ($pair in @(@('EnableDesktopModeAutoInvoke', $before.autoInvoke), @('TipbandDesiredVisibility', $before.tipband))) {
        if ($pair[1] -eq 'none') { Remove-ItemProperty $tip -Name $pair[0] -ErrorAction SilentlyContinue }
        else { Set-ItemProperty $tip -Name $pair[0] -Value ([int]$pair[1]) -Type DWord }
      }
      if ($before.edgeSwipe -eq 'none') { Remove-ItemProperty $edge -Name AllowEdgeSwipe -ErrorAction SilentlyContinue }
      else { New-Item $edge -Force | Out-Null; Set-ItemProperty $edge -Name AllowEdgeSwipe -Value ([int]$before.edgeSwipe) -Type DWord }
      if (-not $before.edgeKey -and (Test-Path $edge)) {
        $k = Get-Item $edge; if ($k.ValueCount -eq 0 -and $k.SubKeyCount -eq 0) { Remove-Item $edge }
      }
      if (-not $before.ours) { Remove-Item 'HKCU:\Software\Tiedenwerk' -Recurse -ErrorAction SilentlyContinue }
      if ($before.run -eq 'none') { Remove-ItemProperty $run -Name Tiedenwerk -ErrorAction SilentlyContinue }
      if ($before.approved -eq 'none') { Remove-ItemProperty $approved -Name Tiedenwerk -ErrorAction SilentlyContinue }
      Say "cleanup: now $(Show (Settings))"
    }
  }
  Say "done"
}
