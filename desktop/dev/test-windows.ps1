# The desktop shell on Windows, against dev/mock-server.py on another machine.
# The Windows side of dev/test-shell.sh: run it in the signed-in desktop
# session (a one-off scheduled task with /IT; a window started over SSH never
# reaches the screen), with a debug build (the trace is debug-only):
#   dev machine:  TIEDENWERK_MOCK_HOST=<LAN IP> python3 desktop/dev/mock-server.py
#   Windows: powershell -File test-windows.ps1 -Mock http://<LAN IP>:8766 -Exe C:\tw-app\tiedenwerk-desktop.exe
# Saved with a byte-order mark: Windows PowerShell 5 reads a file without one
# in the ANSI code page, and the button names below are not ASCII.
# It removes the app's settings, WebView2 profile and autostart entry before
# and after: the machine is left as it was found.
param(
  [Parameter(Mandatory)] [string]$Mock,
  [Parameter(Mandatory)] [string]$Exe,
  [string]$Out = "$env:TEMP\tw-app-test"
)
$ErrorActionPreference = 'Stop'
$Outside = $Mock -replace ':8766', ':8767'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class TwWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int x, int y, uint d, IntPtr e);
  [DllImport("user32.dll")] static extern void keybd_event(byte k, byte s, uint f, IntPtr e);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  public static int[] ClientSize(IntPtr h) { RECT r; GetClientRect(h, out r); return new int[] { r.R - r.L, r.B - r.T }; }
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public static string Describe(IntPtr h) { var c = new StringBuilder(256); var t = new StringBuilder(256); GetClassName(h, c, 256); GetWindowText(h, t, 256); return c + " '" + t + "' " + Size(h); }
  // The single-instance plugin's message window says it is visible; 16x16 at 0,0.
  static bool Tiny(IntPtr h) { RECT r; GetWindowRect(h, out r); return r.R - r.L < 64 && r.B - r.T < 64; }
  static bool Console(IntPtr h) { var c = new StringBuilder(256); GetClassName(h, c, 256); var s = c.ToString(); return s == "ConsoleWindowClass" || s == "PseudoConsoleWindow" || s == "CASCADIA_HOSTING_WINDOW_CLASS"; }
  // Visible standard dialogs of any process: WebView2's file chooser belongs
  // to its browser process, not the app.
  public static List<IntPtr> Dialogs() {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { if (IsWindowVisible(h)) { var c = new StringBuilder(64); GetClassName(h, c, 64); if (c.ToString() == "#32770") list.Add(h); } return true; }, IntPtr.Zero);
    return list;
  }
  public static List<IntPtr> Windows(int pid) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h) && GetWindowTextLength(h) > 0 && !Console(h) && !Tiny(h)) list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
  public static void Focus(IntPtr h) { keybd_event(0x12, 0, 0, IntPtr.Zero); keybd_event(0x12, 0, 2, IntPtr.Zero); SetForegroundWindow(h); }
  public static void ClickScreen(int x, int y) {
    SetCursorPos(x, y); mouse_event(2, 0, 0, 0, IntPtr.Zero); mouse_event(4, 0, 0, 0, IntPtr.Zero);
  }
  public static void Click(IntPtr h, int x, int y) {
    var p = new POINT { X = x, Y = y }; ClientToScreen(h, ref p); SetCursorPos(p.X, p.Y);
    mouse_event(2, 0, 0, 0, IntPtr.Zero); mouse_event(4, 0, 0, 0, IntPtr.Zero);
  }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr h);
  // Real key presses through the input stream (a low-level hook sees them).
  public static void Keys(params byte[] vks) {
    foreach (var k in vks) keybd_event(k, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(80);
    for (int i = vks.Length - 1; i >= 0; i--) keybd_event(vks[i], 0, 2, IntPtr.Zero);
  }
  public static void Move(IntPtr h, int x, int y) { var p = new POINT { X = x, Y = y }; ClientToScreen(h, ref p); SetCursorPos(p.X, p.Y); mouse_event(1, 0, 0, 0, IntPtr.Zero); }
  public static void RightClick(IntPtr h, int x, int y) {
    var p = new POINT { X = x, Y = y }; ClientToScreen(h, ref p); SetCursorPos(p.X, p.Y);
    mouse_event(8, 0, 0, 0, IntPtr.Zero); mouse_event(16, 0, 0, 0, IntPtr.Zero);
  }
  public static string Size(IntPtr h) { RECT r; GetWindowRect(h, out r); return (r.R - r.L) + "x" + (r.B - r.T) + "@" + r.L + "," + r.T; }
}
'@
[TwWin]::SetProcessDPIAware() | Out-Null

New-Item -ItemType Directory -Force $Out | Out-Null
$log = "$Out\result.txt"; Set-Content $log ''
$trace = "$Out\trace.jsonl"; Remove-Item $trace -ErrorAction SilentlyContinue
$script:pass = 0
function Say($m) { "$(Get-Date -Format HH:mm:ss) $m" | Add-Content $log }
function Ok($m) { $script:pass++; Say "ok   $m" }
function Fail($m) { throw $m }
function Get-Reports { (Invoke-WebRequest -UseBasicParsing "$Mock/test/reports" -TimeoutSec 5).Content }
function Count($text, $pattern) { @([regex]::Matches([string]$text, $pattern, 'Multiline')).Count }
function Trace { if (Test-Path $trace) { Get-Content $trace -Raw } else { '' } }
function WaitFor([scriptblock]$source, $pattern, $seconds, $need = 1) {
  for ($n = 0; $n -lt $seconds * 4; $n++) { if ((Count (& $source) $pattern) -ge $need) { return $true }; Start-Sleep -Milliseconds 250 }
  return $false
}
function Send($cmd) {
  $ran = Count (Get-Reports) "^cmd:$([regex]::Escape($cmd))$"
  Invoke-WebRequest -UseBasicParsing "$Mock/test/cmd?$([uri]::EscapeDataString($cmd))" -TimeoutSec 5 | Out-Null
  for ($n = 0; $n -lt 40; $n++) {
    if ((Invoke-WebRequest -UseBasicParsing "$Mock/test/cmd-pending" -TimeoutSec 5).Content -eq '0') {
      # Taken is not run: the page reports each command it acts on.
      if (WaitFor { Get-Reports } "^cmd:$([regex]::Escape($cmd))$" 3 ($ran + 1)) { return }
      Shot "stalled-$($cmd -replace '[^a-z]', '')"
      Fail "the page took command $cmd but never ran it"
    }
    Start-Sleep -Milliseconds 250
  }
  Fail "page never took command $cmd"
}
function Shot($name) {
  $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp = New-Object Drawing.Bitmap $b.Width, $b.Height
  [Drawing.Graphics]::FromImage($bmp).CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size)
  $bmp.Save("$Out\$name.jpg", [Drawing.Imaging.ImageFormat]::Jpeg); $bmp.Dispose()
}
# The question card is centred over the dashboard. A tap on its text (as a
# person's first touch) gives the window and the question the keyboard; then
# Enter says yes and Escape no, whatever size the language makes the buttons.
function AnswerQuestion([bool]$yes) {
  $size = [TwWin]::ClientSize($script:main)
  [TwWin]::Click($script:main, [int]($size[0] / 2), [int]($size[1] / 2) - 30); Start-Sleep -Milliseconds 400
  [Windows.Forms.SendKeys]::SendWait($(if ($yes) { '{ENTER}' } else { '{ESC}' }))
}
# Presses a button of a window by its visible name, through UI Automation
# (WebView2 exposes the page's buttons there): no pixel positions, no focus.
function PressButton($hwnd, [string[]]$names) {
  $root = [Windows.Automation.AutomationElement]::FromHandle($hwnd)
  for ($n = 0; $n -lt 20; $n++) {
    foreach ($name in $names) {
      $cond = New-Object Windows.Automation.AndCondition(
        (New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)),
        (New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty, $name)))
      $button = $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $cond)
      if ($button) { $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke(); return }
    }
    Start-Sleep -Milliseconds 250
  }
  Fail "no button named $($names -join ' / ')"
}
# Start or Search left open on the household's screen: the Windows key
# toggles it (Escape doesn't reliably close Search).
function StartOpen { [TwWin]::Describe([TwWin]::GetForegroundWindow()) -match '^Windows\.UI\.Core\.CoreWindow' }
function CloseStart {
  # Once: a second press would open it again.
  if (StartOpen) { [TwWin]::Keys(0x5B); Start-Sleep 3 }
  if (StartOpen) { Say "WARNING: Start may still be open on the screen" }
}
# $app is the watchdog's supervisor; the windows belong to its child.
$script:childId = 0
function AppPid {
  if ($script:childId -and (Get-Process -Id $script:childId -ErrorAction SilentlyContinue)) { return $script:childId }
  # The other tiedenwerk-desktop process (CIM's parent ids aren't readable
  # from the test's scheduled task).
  $c = Get-Process tiedenwerk-desktop -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $script:app.Id } | Select-Object -First 1
  $script:childId = if ($c) { [int]$c.Id } else { 0 }
  $script:childId
}
function Win { $p = AppPid; if (-not $p) { return ,@() }; @([TwWin]::Windows($p)) }
function ClickEl($id) {
  Send "locate:$id"
  if (-not (WaitFor { Get-Reports } "^rect:${id}:" 5)) { Fail "page did not locate $id" }
  $xy = ((Get-Reports) -split "`n" | Where-Object { $_ -like "rect:${id}:*" } | Select-Object -Last 1).Split(':')[2].Split(',')
  [TwWin]::Focus($script:main); Start-Sleep -Milliseconds 200
  [TwWin]::Click($script:main, [int]$xy[0], [int]$xy[1])
}
# A key combination for the dashboard: a tap on the page first, so the
# keyboard is in the page (where the app's keys are caught).
function PageKeys($keys, $pattern, $min = 1) {
  for ($try = 0; $try -lt 3; $try++) {
    [TwWin]::Focus($script:main); [TwWin]::Click($script:main, 640, 600); Start-Sleep -Milliseconds 500
    [Windows.Forms.SendKeys]::SendWait($keys)
    if (WaitFor { Trace } $pattern 3 $min) { return $true }
  }
  return $false
}
function TapPin([string]$pin) { foreach ($d in $pin.ToCharArray()) { PressButton $script:main @("$d"); Start-Sleep -Milliseconds 150 } }
# What powercfg /requests lists under one heading (DISPLAY, SYSTEM, ...);
# the test runs elevated, which powercfg needs.
function PowerRequests($heading) {
  $section = ''; $lines = @()
  foreach ($line in (powercfg /requests)) {
    if ($line -match '^([A-Z]+):\s*$') { $section = $Matches[1]; continue }
    if ($section -eq $heading) { $lines += $line }
  }
  $lines -join "`n"
}
function NewDialogs($before) { @([TwWin]::Dialogs() | Where-Object { $before -notcontains $_ }) }
function CloseSheet {
  $before = Count (Trace) '"sheet-closed"'
  [TwWin]::Click($script:main, 38, 32)
  if (-not (WaitFor { Trace } '"sheet-closed"' 5 ($before + 1))) { Fail "the sheet's X did not close it" }
}
function Clean {
  Get-Process tiedenwerk-desktop -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 1
  foreach ($d in "$env:APPDATA\de.tiedenwerk.desktop", "$env:LOCALAPPDATA\de.tiedenwerk.desktop") { Remove-Item -Recurse -Force $d -ErrorAction SilentlyContinue }
  foreach ($root in 'HKCU:', 'HKLM:') {
    foreach ($k in "$root\Software\Microsoft\Windows\CurrentVersion\Run", "$root\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run") {
      if (-not (Test-Path $k)) { continue }
      foreach ($n in (Get-Item $k).Property) {
        if ($n -eq 'Tiedenwerk' -or "$((Get-ItemProperty $k).$n)" -like '*tiedenwerk-desktop*') { Remove-ItemProperty $k $n; Say "removed autostart entry $k $n" }
      }
    }
  }
}

Clean
Invoke-WebRequest -UseBasicParsing "$Mock/test/reset" -TimeoutSec 5 | Out-Null
try {
  $env:TIEDENWERK_TEST_TRACE = $trace
  # This machine's radar belongs to the household's presence script.
  $env:TIEDENWERK_NO_RADAR = '1'
  Say "foreground before: $([TwWin]::Describe([TwWin]::GetForegroundWindow()))"
  $dialogsBefore = @([TwWin]::Dialogs())
  $script:app = Start-Process $Exe -PassThru -RedirectStandardError "$Out\app.log"
  for ($n = 0; $n -lt 60 -and (Win).Count -lt 1; $n++) { Start-Sleep -Milliseconds 250 }
  $setup = (Win)[0]; if (-not $setup) { Fail "the connect window never appeared" }
  Say "connect window $([TwWin]::Size($setup))"
  # Connect searches the network (discovery.rs): a unicast answer to its own
  # query, so Windows' firewall must not ask anyone about it.
  if (-not (WaitFor { Trace } '"discovered"' 10)) { Fail "Connect did not search the network" }
  Start-Sleep 2
  $asked = NewDialogs $dialogsBefore
  if ($asked.Count) { Shot firewall; Fail "searching the network opened a dialog: $(($asked | ForEach-Object { [TwWin]::Describe($_) }) -join ' | ')" }
  $other = @(Win | Where-Object { $_ -ne $setup })
  if ($other.Count) { Fail "searching the network opened a window: $(($other | ForEach-Object { [TwWin]::Describe($_) }) -join ' | ')" }
  Ok "Connect searches the network without a firewall question ($(((Trace) -split "`n" | Where-Object { $_ -match '"discovered"' } | Select-Object -First 1)))"
  # Into the address field (left of the button, middle of the card), then type.
  Start-Sleep 2; [TwWin]::Focus($setup); Start-Sleep -Milliseconds 300
  [TwWin]::Click($setup, 200, 328); Start-Sleep -Milliseconds 300
  [Windows.Forms.SendKeys]::SendWait('^a'); [Windows.Forms.SendKeys]::SendWait($Mock)
  [Windows.Forms.SendKeys]::SendWait('{ENTER}')
  if (-not (WaitFor { Trace } '"connected"' 15)) { Fail "did not connect" }
  if (-not (WaitFor { Get-Reports } '^loaded:' 15)) { Fail "the server page did not load" }
  Start-Sleep 1
  $w = Win; if ($w.Count -ne 1) { Fail "Connect stayed open beside the dashboard: $(($w | ForEach-Object { [TwWin]::Describe($_) }) -join ' | ')" }
  $script:main = $w[0]; Say "dashboard window $([TwWin]::Size($main))"
  # The whole window, close button included, is on the screen.
  $wa = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $parts = [TwWin]::Size($main) -split '[x@,]' | ForEach-Object { [int]$_ }
  if ($parts[2] -lt -8 -or $parts[3] -lt 0 -or $parts[2] + $parts[0] -gt $wa.Right + 8 -or $parts[3] + $parts[1] -gt $wa.Bottom + 8) { Fail "the dashboard window reaches past the screen: $([TwWin]::Size($main)), work area $($wa.Width)x$($wa.Height)" }
  Ok "connect opens one dashboard window"
  if (-not (WaitFor { Trace } '"identity-pinned"' 1)) { Fail "the server's key was not kept at the first connection" }
  if (-not (WaitFor { Trace } '"page-verified"' 10)) { Fail "the page load was not checked against the key" }
  Ok "the server's key is kept at the first connection; the page load is checked"
  $r = Get-Reports
  if ((Count $r '^online:true') -lt 1) { Fail "the page thinks it is offline" }
  Ok "the page sees the network (navigator.onLine)"
  if ((Count $r '^setup-command:denied') -lt 1) { Fail "the server page reached a setup command" }
  if ((Count $r '^hello:.*:mode,zoom,reload,display,layout,exit,presence\s*$') -lt 1) { Fail "hello: $r" }
  if ((Count $r '^disconnect-api:undefined') -lt 1) { Fail "the bridge still offers disconnect" }
  Ok "bridge: hello answers, setup commands refused, nothing beyond the RFC's list"

  Send iframe; Start-Sleep 3
  if ((Count (Trace) '"event":"sheet"') -ne 0) { Fail "an iframe from another site opened the sheet" }
  if ((Count (Get-Reports) '^GET /') -ne 1) { Fail "an iframe from another site reloaded the dashboard" }
  Ok "an iframe from another site stays an iframe"

  foreach ($case in @(@('click-blank', '/'), @('click-same', '/?same'), @('open', '/?opened'), @('leave', '/?left'))) {
    $cmd, $path = $case
    if ($cmd -eq 'open') { ClickEl opener } else { Send $cmd }
    $u = [regex]::Escape("$Outside$path")
    if (-not (WaitFor { Trace } "`"url`":`"$u`"" 8)) { Fail "$cmd did not open the sheet" }
    if (-not (WaitFor { Get-Reports } "^outside-bridge:none:$u\s*$" 8)) { Fail "${cmd}: the outside site did not report, or got the bridge" }
    $n = (Win).Count; if ($n -ne 1) { Fail "$cmd opened a window ($n windows)" }
    CloseSheet
    Ok "${cmd}: sheet in the window, no bridge there, X closes it"
  }
  $r = Get-Reports
  if ((Count $r '^outside-command:ALLOWED') -gt 0) { Fail "an outside site reached a native command" }
  # WebView2 asks about the top frame only, so leaving is refused before it loads.
  if ((Count $r '^GET /') -ne 1) { Fail "leaving the server reloaded the dashboard ($(Count $r '^GET /') loads)" }
  Ok "a page leaving the server stays, the site opens in the sheet"

  ClickEl own
  if (-not (WaitFor { Get-Reports } '^GET /\?own' 8)) { Fail "a new-tab link to the server did not stay in the window" }
  if ((Count (Trace) '"event":"sheet"') -ne 4) { Fail "a link to the server opened the sheet" }
  Ok "the server's own new-tab link stays in the window"

  # mailto in a window is not tried here: it would open a mail program on this machine.
  Send file; Send smb; Start-Sleep 2
  if (-not (WaitFor { Trace } 'smb:.*"link-dropped"' 5)) { Fail "smb: was not dropped" }
  if ((Count (Trace) '"link-system"') -ne 0) { Fail "a scheme reached the system" }
  Say "file: in the trace: $(Count (Trace) 'file:')"
  Ok "file: and smb: never reach the system"

  # In a window the file chooser opens (so the wall-screen check below can see one).
  $before = @([TwWin]::Dialogs())
  ClickEl file
  if (-not (WaitFor { Get-Reports } '^picked:pick' 5)) { Fail "the file input was never clicked" }
  $chooser = @()
  for ($n = 0; $n -lt 20 -and $chooser.Count -eq 0; $n++) { Start-Sleep -Milliseconds 250; $chooser = NewDialogs $before }
  if ($chooser.Count -eq 0) { Fail "the file chooser did not open in a window" }
  Say "file chooser: $([TwWin]::Describe($chooser[0]))"
  foreach ($h in $chooser) { [TwWin]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null }
  Start-Sleep 1
  if ((NewDialogs $before).Count -ne 0) { Fail "the file chooser did not close" }
  Ok "in a window the file chooser opens"

  # WebView2 refuses a top-level data: page by itself; the dashboard must still answer.
  Send replace; Start-Sleep 2; Send ping
  if (-not (WaitFor { Get-Reports } "^pong:$([regex]::Escape($Mock))/" 5)) { Fail "the dashboard was replaced by a data: page" }
  Ok "the dashboard replaced by a data: page stays the dashboard"

  $loads = Count (Get-Reports) '^GET /'
  Send blank
  if (-not (WaitFor { Get-Reports } '^GET /' 8 ($loads + 1))) { Fail "a dashboard sent to about:blank did not come back" }
  Ok "a dashboard sent to about:blank comes back"

  $menu = $false
  for ($try = 0; $try -lt 3 -and -not $menu; $try++) {
    [TwWin]::Focus($main); [TwWin]::Click($main, 640, 600); Start-Sleep -Milliseconds 500
    [Windows.Forms.SendKeys]::SendWait('^,'); $menu = WaitFor { Trace } '"kind":"menu"' 3
  }
  if (-not $menu) { Fail "Ctrl+, did not open the app menu" }
  # Copy log (§9), with a real click: the clipboard wants a gesture.
  # From the focused ✕: Start with the computer, Reload, Fullscreen, Copy log
  # (a window: no screen, layout or update rows). A key is a gesture too.
  Say "menu open; clearing the clipboard"
  try { [Windows.Forms.Clipboard]::SetText('nothing yet') } catch { Say "clipboard set: $_" }
  Start-Sleep 1
  Say "keys to Copy log"
  [Windows.Forms.SendKeys]::SendWait('{TAB 4}'); Start-Sleep -Milliseconds 300
  [Windows.Forms.SendKeys]::SendWait('{ENTER}')
  Say "reading the clipboard"
  $copied = ''
  for ($n = 0; $n -lt 20; $n++) {
    try { $copied = [Windows.Forms.Clipboard]::GetText() } catch { Say "clipboard get: $_" }
    if ($copied -match '^Tiedenwerk .* on windows') { break }; Start-Sleep -Milliseconds 250
  }
  if ($copied -notmatch '^Tiedenwerk .* on windows' -or $copied -notmatch ' started \{') { Fail "Copy log did not copy: $($copied.Substring(0, [Math]::Min(80, $copied.Length)))" }
  # Not $log: that is this script's own result file.
  $appLog = Join-Path $env:LOCALAPPDATA 'de.tiedenwerk.desktop\logs\tiedenwerk.log'
  if (-not (Test-Path $appLog)) { Fail "no log at $appLog" }
  Ok "Copy log puts the log's last lines on the clipboard; the log is in LocalAppData"
  # The keyboard is still in the menu (on Copy log).
  $hidden = Count (Trace) '"kind":"hidden"'
  Start-Sleep 1; [Windows.Forms.SendKeys]::SendWait('{ESC}')
  if (-not (WaitFor { Trace } '"kind":"hidden"' 5 ($hidden + 1))) { Fail "Escape did not close the menu" }
  Ok "Ctrl+, opens the app menu, Escape closes it"

  Invoke-WebRequest -UseBasicParsing "$Mock/test/down?on" -TimeoutSec 5 | Out-Null
  if (-not (WaitFor { Trace } '"kind":"reconnect"' 40)) { Fail "no reconnect notice while the server was down" }
  if ((Win).Count -ne 1) { Fail "the reconnect notice opened a window" }
  $loads = Count (Get-Reports) '^GET /'
  Invoke-WebRequest -UseBasicParsing "$Mock/test/down?off" -TimeoutSec 5 | Out-Null
  if (-not (WaitFor { Trace } '"online"' 25)) { Fail "did not notice the server again" }
  if (-not (WaitFor { Get-Reports } '^GET /' 10 ($loads + 1))) { Fail "did not reload after the outage" }
  Ok "an outage shows the notice inside the window; recovery reloads and hides it"

  Send kiosk
  if (-not (WaitFor { Trace } '"kind":"notice"' 5)) { Fail "becoming a wall screen did not ask first" }
  Start-Sleep 1; AnswerQuestion $false
  if (-not (WaitFor { Get-Reports } '^mode-error:declined' 5)) { Fail "saying no did not refuse" }
  if ((Count (Trace) '"kiosk":true') -gt 0) { Fail "became a wall screen without a yes" }
  Send kiosk
  if (-not (WaitFor { Trace } '"kind":"notice"' 5 2)) { Fail "the second request did not ask" }
  Start-Sleep 1; AnswerQuestion $true
  if (-not (WaitFor { Get-Reports } '^mode-ok:kiosk' 5)) { Fail "kiosk refused: $(Get-Reports)" }
  Start-Sleep 2
  $screen = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $size = [TwWin]::Size($main); Say "wall screen window $size, screen $($screen.Width)x$($screen.Height)"
  if (-not $size.StartsWith("$($screen.Width)x$($screen.Height)@0,0")) { Fail "wall screen is $size, not the whole screen" }
  Send click-blank
  if (-not (WaitFor { Trace } ([regex]::Escape("`"url`":`"$Outside/`"")) 8 2)) { Fail "no sheet on the wall screen" }
  CloseSheet
  Send mailto
  if (-not (WaitFor { Trace } '"link-ignored"' 5)) { Fail "mailto on a wall screen was not ignored" }
  $user = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run').PSObject.Properties | Where-Object { "$($_.Value)" -like '*tiedenwerk-desktop*' }
  $machine = (Get-ItemProperty 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run').PSObject.Properties | Where-Object { "$($_.Value)" -like '*tiedenwerk-desktop*' }
  Say "autostart after the wall screen: user $(if ($user) { $user.Name } else { 'none' }), machine $(if ($machine) { $machine.Name } else { 'none' })"
  if (-not $user) { Fail "a wall screen did not turn on start with the computer" }
  # This test runs elevated: the very case where the plugin's default chose the machine's key.
  if ($machine) { Fail "autostart went into the machine's key, for every user" }
  Ok "a wall screen only after a yes here; fills the screen; sheet works there; mailto ignored; autostart for this user only"

  # Staying awake (§7.3): the execution state, as powercfg sees it.
  if (-not (WaitFor { Trace } '"keep-awake"' 5)) { Fail "a wall screen did not ask to stay awake" }
  if ((Count (Trace) '"keep-awake-failed"') -gt 0) { Fail "keep-awake failed: $(Trace | Select-String keep-awake-failed)" }
  foreach ($heading in 'DISPLAY', 'SYSTEM') {
    if ((PowerRequests $heading) -notmatch 'tiedenwerk-desktop\.exe') { Fail "powercfg lists no $heading request from the app: $(PowerRequests $heading)" }
  }
  Ok "a wall screen keeps the display and the system awake (powercfg lists both)"

  # The night (§7.2): the display really goes off, and a touch wakes it.
  # The household's display logger (Task 7) records the panel's state.
  $displayLog = 'C:\tw-trial\hw\display.txt'
  $logged = if (Test-Path $displayLog) { @(Get-Content $displayLog).Count } else { -1 }
  $from = (Get-Date).ToUniversalTime().AddMinutes(-1).ToString('HH:mm')
  $to = (Get-Date).ToUniversalTime().AddHours(1).ToString('HH:mm')
  Send ('policy:{"night":"off","from":"' + $from + '","to":"' + $to + '","timeZone":"UTC","dayOffAfter":8}')
  if (-not (WaitFor { Get-Reports } '^policy-ok' 5)) { Fail "the display policy was refused: $(Get-Reports)" }
  if (-not (WaitFor { Trace } '"on":false,"why":"night"' 20)) { Fail "the night did not turn the display off" }
  Start-Sleep 3
  if ($logged -ge 0) {
    $after = @(Get-Content $displayLog | Select-Object -Skip $logged)
    Say "display log since: $($after -join ' | ')"
    if (-not ($after -match 'display 0')) { Fail "the panel did not go off (display log)" }
  }
  [TwWin]::Click($script:main, 640, 600)
  if (-not (WaitFor { Trace } '"on":true,"why":"night-touch"' 10)) { Fail "a touch did not wake the display at night" }
  Start-Sleep 3
  if ($logged -ge 0 -and -not ((Get-Content $displayLog -Tail 1) -match 'display 1')) { Fail "the panel did not come back on (display log)" }
  if (-not (WaitFor { Trace } '"on":false,"why":"night"' 20 2)) { Fail "the display stayed on after a touch at night" }
  Send ('policy:{"night":"clock","from":"' + $from + '","to":"' + $to + '","timeZone":"UTC","dayOffAfter":null}')
  if (-not (WaitFor { Trace } '"on":true,"why":"night-clock"' 10)) { Fail "the night clock did not bring the display back" }
  Start-Sleep 3
  if ($logged -ge 0 -and -not ((Get-Content $displayLog -Tail 1) -match 'display 1')) { Fail "the panel stayed off for the night clock" }
  Ok "at night the panel really goes off, a touch wakes it, the night clock keeps it on"

  Send layout:540x960
  if (-not (WaitFor { Trace } '"event":"zoom"' 5)) { Fail "match my layout did not zoom" }
  $zoom = ((Trace) -split "`n" | Where-Object { $_ -match '"event":"zoom"' } | Select-Object -Last 1)
  if ($zoom -match '"factor":1\.0\b') { Fail "a half-size layout kept zoom 1: $zoom" }
  Send layout:null
  if (-not (WaitFor { Trace } '"factor":1\.0' 5)) { Fail "no layout did not go back to zoom 1" }
  Ok "match my layout zooms ($zoom) and back"

  # Wall-screen polish (§5.1) and the five-tap corner (§5.4).
  [TwWin]::Move($script:main, 700, 900); Start-Sleep 4
  Send wall-state
  if (-not (WaitFor { Get-Reports } '^wall:' 5)) { Fail "the page did not report its wall state" }
  $wall = (Get-Reports) -split "`n" | Where-Object { $_ -match '^wall:' } | Select-Object -Last 1
  if ($wall.Trim() -ne 'wall:none:text:none') { Fail "wall state: $wall" }
  [TwWin]::Move($script:main, 710, 910); Start-Sleep -Milliseconds 500
  Send wall-state
  if (-not (WaitFor { Get-Reports } '^wall:' 5 2)) { Fail "the page did not report its wall state again" }
  $wall = (Get-Reports) -split "`n" | Where-Object { $_ -match '^wall:' } | Select-Object -Last 1
  if ($wall.Trim() -match ':none$') { Fail "the cursor stayed hidden after a move" }
  [TwWin]::RightClick($script:main, 700, 900); Start-Sleep 1
  Shot context-menu
  if ((Count (Get-Reports) '^contextmenu') -gt 0) { Fail "a right-click reached the page's context menu" }
  [TwWin]::Click($script:main, 700, 900)
  Ok "wall screen: no selection outside fields, cursor hides after 3 s, no context menu"
  $hidden = Count (Trace) '"kind":"hidden"'
  for ($n = 0; $n -lt 5; $n++) { [TwWin]::Click($script:main, 20, 20); Start-Sleep -Milliseconds 200 }
  if (-not (WaitFor { Trace } '"kind":"lock".*"then":"menu"' 5)) { Fail "five taps in the corner did not ask for the PIN" }
  Start-Sleep 1
  PressButton $main @('Cancel', 'Abbrechen')
  if (-not (WaitFor { Trace } '"kind":"hidden"' 5 ($hidden + 1))) { Fail "Cancel did not close the corner's PIN prompt" }
  Ok "five taps in the top-left corner open the PIN prompt for the menu"

  # The keys that lead out of the app (§6.1): Win, Alt+Tab, Alt+Esc,
  # Ctrl+Esc, Alt+F4. The household's banner window is there to switch to.
  [TwWin]::Click($script:main, 700, 900); Start-Sleep -Milliseconds 500
  if (-not (WaitFor { Trace } '"event":"keyhook"' 5)) { Fail "the keyboard hook did not start" }
  # A harmless key first (F24 does nothing anywhere): the real ones only
  # once the hook is seen to get keys, so a broken hook can't leave Start
  # open on the household's screen.
  $probes = Count (Trace) '"key-probe"'
  [TwWin]::Keys(0x87)
  if (-not (WaitFor { Trace } '"key-probe"' 3 ($probes + 1))) { Fail "the keyboard hook gets no keys (F24 never arrived)" }
  try {
  foreach ($combo in @(@{n = 'win'; k = [byte[]](0x5B)}, @{n = 'alt+tab'; k = [byte[]](0x12, 0x09)}, @{n = 'alt+esc'; k = [byte[]](0x12, 0x1B)},
                       @{n = 'ctrl+esc'; k = [byte[]](0x11, 0x1B)}, @{n = 'alt+f4'; k = [byte[]](0x12, 0x73)})) {
    [TwWin]::Keys($combo.k); Start-Sleep 1
    if (-not (WaitFor { Trace } ('"key-blocked".*"' + [regex]::Escape($combo.n) + '"|"key":"' + [regex]::Escape($combo.n) + '"') 3)) { Fail "$($combo.n) was not blocked" }
    $fg = [TwWin]::GetForegroundWindow()
    if ($fg -ne $script:main) { Shot "key-$($combo.n)"; Fail "$($combo.n) took the wall screen away: $([TwWin]::Describe($fg))" }
    if ($script:app.HasExited) { Fail "$($combo.n) closed the app" }
  }
  } catch { CloseStart; throw }
  Ok "Win, Alt+Tab, Alt+Esc, Ctrl+Esc and Alt+F4 don't leave the wall screen"

  # No file chooser on a wall screen. (Another site's frame follows the mode
  # the dashboard opened in on Windows: not tried here, it opened as a window.)
  $before = @([TwWin]::Dialogs())
  foreach ($el in 'file', 'detached') {
    $picked = if ($el -eq 'file') { 'pick' } else { 'detached' }
    ClickEl $el
    if (-not (WaitFor { Get-Reports } "^picked:$picked" 5)) { Fail "$el was never clicked" }
    Start-Sleep 2
    $opened = NewDialogs $before
    if ($opened.Count -ne 0) {
      foreach ($h in $opened) { [TwWin]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null }
      Fail "$el opened a file chooser on the wall screen"
    }
  }
  Ok "no file chooser on a wall screen: the page's input, a detached one"

  # Leaving a wall screen needs the family's Settings PIN (§5.4).
  Invoke-WebRequest -UseBasicParsing "$Mock/test/pin?4711" -TimeoutSec 5 | Out-Null
  if (-not (PageKeys '^+q' '"kind":"lock".*"then":"quit"')) { Fail "Ctrl+Shift+Q on a wall screen did not ask for the PIN" }
  Start-Sleep 1; TapPin '1234'
  if (-not (WaitFor { Get-Reports } '^pin-asked:invalid' 5)) { Fail "the PIN was not checked with the server" }
  if (-not (WaitFor { Trace } '"error":"wrong"' 5)) { Fail "a wrong PIN was not refused" }
  if ($app.HasExited) { Fail "a wrong PIN quit the app" }
  $hidden = Count (Trace) '"kind":"hidden"'
  PressButton $main @('Cancel', 'Abbrechen')
  if (-not (WaitFor { Trace } '"kind":"hidden"' 5 ($hidden + 1))) { Fail "Cancel did not close the PIN prompt" }
  if (-not (PageKeys '^,' '"then":"menu"')) { Fail "the menu on a wall screen did not ask for the PIN" }
  Start-Sleep 1; TapPin '4711'
  if (-not (WaitFor { Trace } '"unlocked"' 5)) { Fail "the right PIN did not unlock" }
  if (-not (WaitFor { Trace } '"kind":"menu"' 5 2)) { Fail "the menu did not open after the PIN" }
  $kept = "$env:APPDATA\de.tiedenwerk.desktop\settings-pin-hash"
  if (-not (Test-Path $kept)) { Fail "the right PIN was not kept for when the server is away" }
  if ((Get-Content $kept -Raw) -match '4711') { Fail "the PIN is kept in clear" }
  $closes = Count (Trace) '"action":"close"'
  PressButton $main @('Close', 'Schließen')
  if (-not (WaitFor { Trace } '"action":"close"' 5 ($closes + 1))) { Fail "the menu's X did not close it" }
  Ok "on a wall screen quitting and the menu ask for the PIN; a wrong one is refused, the right one kept as a hash"

  $offline = Count (Trace) '"event":"offline"'
  Invoke-WebRequest -UseBasicParsing "$Mock/test/down?on" -TimeoutSec 5 | Out-Null
  if (-not (WaitFor { Trace } '"event":"offline"' 30 ($offline + 1))) { Fail "the outage went unnoticed" }
  if (-not (PageKeys '^,' '"then":"menu"' 2)) { Fail "no PIN prompt while the server is away" }
  Start-Sleep 1; TapPin '4711'
  if (-not (WaitFor { Trace } '"online":false,"result":"ok"' 10)) { Fail "the kept PIN did not work while the server is away" }
  if (-not (WaitFor { Trace } '"unlocked"' 5 2)) { Fail "no unlock while the server is away" }
  $closes = Count (Trace) '"action":"close"'
  PressButton $main @('Close', 'Schließen')
  if (-not (WaitFor { Trace } '"action":"close"' 5 ($closes + 1))) { Fail "the menu's X did not close it" }
  $online = Count (Trace) '"event":"online"'
  Invoke-WebRequest -UseBasicParsing "$Mock/test/down?off" -TimeoutSec 5 | Out-Null
  if (-not (WaitFor { Trace } '"event":"online"' 30 ($online + 1))) { Fail "did not come back" }
  Ok "while the server is away the kept PIN still works"

  Send window
  if (-not (WaitFor { Get-Reports } '^mode-ok:window' 5)) { Fail "window mode refused" }
  Start-Sleep 1
  foreach ($heading in 'DISPLAY', 'SYSTEM') {
    if ((PowerRequests $heading) -match 'tiedenwerk-desktop\.exe') { Fail "a window still holds $heading awake" }
  }
  Ok "back to a window, which lets the system sleep"
  # In a window the hook lets every key through. (Not the Windows key
  # itself: that opens Start on the household's screen. The wall-screen check
  # above failed with Start open before the hook worked, so it can fail.)
  $probes = Count (Trace) '"key-probe"'; $blocked = Count (Trace) '"key-blocked"'
  # The dashboard has the foreground here. (Not Focus: its Alt tap and
  # SetForegroundWindow, then a key change, left Connect half-built on
  # 2026-11-30, unexplained.)
  [TwWin]::Keys(0x87)
  if (-not (WaitFor { Trace } '"key-probe"' 3 ($probes + 1))) { Fail "the hook stopped getting keys in a window" }
  if ((Count (Trace) '"key-blocked"') -ne $blocked) { Fail "a window blocks keys" }
  Ok "in a window the hook blocks nothing"

  # Another machine answers at the address: a new key.
  Invoke-WebRequest -UseBasicParsing "$Mock/test/identity?rotate" -TimeoutSec 5 | Out-Null
  if (-not (WaitFor { Trace } '"identity-lost"' 30)) { Fail "a changed server key went unnoticed" }
  for ($n = 0; $n -lt 40 -and (Win).Count -ne 1; $n++) { Start-Sleep -Milliseconds 500 }
  Say "windows settled after $($n / 2) s"
  if ((Win).Count -ne 1) { Shot changed-key; foreach ($x in Win) { Say "window $([TwWin]::Describe($x)) hung=$([TwWin]::IsHungAppWindow($x))" }; Say "foreground $([TwWin]::Describe([TwWin]::GetForegroundWindow()))" }
  $w = Win
  if ($w.Count -ne 1 -or $w[0] -eq $main) { Fail "expected only Connect after a changed key: $(($w | ForEach-Object { [TwWin]::Describe($_) }) -join ' | ')" }
  Ok "a changed server key closes the dashboard and Connect says so"
  # Someone here trusts it (desktop/ui/i18n.js `trustNew`, the system's language).
  PressButton $w[0] @('Trust the new key', 'Dem neuen Schlüssel vertrauen', 'Faire confiance à la nouvelle clé', '信任新密钥')
  if (-not (WaitFor { Trace } '"identity-trusted"' 15)) { Fail "trusting the new key did not keep it" }
  if (-not (WaitFor { Trace } '"connected"' 15 2)) { Fail "did not connect after trusting the new key" }
  if (-not (WaitFor { Trace } '"page-verified"' 10 2)) { Fail "the page under the new key was not verified" }
  Start-Sleep 1; $script:main = (Win)[0]
  Ok "trusting the new key here brings the dashboard back"

  # The watchdog (§7.5): the app dies, the supervisor starts it again.
  $dialogsBefore = @([TwWin]::Dialogs())
  $connected = ([regex]::Matches((Trace), '"connected"')).Count
  $old = AppPid
  Stop-Process -Id $old -Force
  if (-not (WaitFor { Trace } '"crashed"' 5)) { Fail "the supervisor did not notice the app dying" }
  if (-not (WaitFor { Trace } '"connected"' 30 ($connected + 1))) { Fail "the app did not come back after dying" }
  Start-Sleep 2
  if ((AppPid) -eq $old -or -not (AppPid)) { Fail "no new app process" }
  $asked = NewDialogs $dialogsBefore
  if ($asked.Count) { Shot crash-dialog; Fail "a dialog after the crash: $(($asked | ForEach-Object { [TwWin]::Describe($_) }) -join ' | ')" }
  if ((Win).Count -ne 1) { Fail "after a crash: $((Win).Count) windows" }
  $script:main = (Win)[0]
  Ok "an app that dies is started again by the supervisor and connects, no dialog"

  $closed = $false
  # What the title bar's X sends (xdotool windowclose on Linux).
  [TwWin]::PostMessage($main, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
  for ($n = 0; $n -lt 20; $n++) { if ($app.HasExited) { $closed = $true; break }; Start-Sleep -Milliseconds 250 }
  if (-not $closed) { Fail "closing the dashboard did not quit the app" }
  Ok "closing the dashboard quits"
  Say "$($script:pass) checks passed (windows)"
} catch { Say "FAIL: $_" }
finally {
  Clean
  Say "done"
}
