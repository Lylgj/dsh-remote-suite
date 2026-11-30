# dsh-session-notify -- taskbar flash helper.
#
# Two modes:
#   -Persistent      keep the taskbar button blinking until the target window gets the
#                    foreground (the user clicks back into DSH), up to -MaxMinutes.
#                    This is the default used by the plugin ("keep blinking until clicked").
#   (default) -Count flash N times and stop.
#
# Run by hand to check:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File flash.ps1 -Persistent -MaxMinutes 1
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File flash.ps1 -Count 4
#
# Behavior notes:
#   * If the target window already has the foreground, there is nothing to blink:
#     the run is skipped and the log says so.
#   * Any failure is swallowed and the script exits 0: flashing must never get in the way
#     of the agent loop.
#
# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads .ps1 files as ANSI when
# there is no BOM, so non-ASCII comments can break parsing on some code pages.
param(
  [int]$Count = 4,
  [switch]$Persistent,
  [int]$MaxMinutes = 15,
  [string]$ProcessNames = 'DeepSeek Harness',
  [string]$LogPath = ''
)

$ErrorActionPreference = 'SilentlyContinue'

# Optional one-line-per-action log, so a real flash (and a real *skip*) can be confirmed later.
# Kept ASCII and best-effort: logging must never affect the flash path.
function Write-Note([string]$msg) {
  if ([string]::IsNullOrWhiteSpace($script:NotePath)) { return }
  try {
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    Add-Content -LiteralPath $script:NotePath -Value ("{0} flash.ps1 {1}" -f $stamp, $msg) -Encoding ASCII
  } catch {
  }
}

$script:NotePath = $LogPath

try {
  Add-Type -Namespace SessionNotify -Name Win32 -MemberDefinition @'
[DllImport("user32.dll")]
public static extern bool FlashWindowEx(ref FLASHWINFO pwfi);
[DllImport("user32.dll")]
public static extern IntPtr GetForegroundWindow();

[StructLayout(LayoutKind.Sequential)]
public struct FLASHWINFO {
  public uint cbSize;
  public IntPtr hwnd;
  public uint dwFlags;
  public uint uCount;
  public uint dwTimeout;
}
'@

  # FLASHW_* flags
  $FLASHW_ALL       = 0x00000003  # flash both the caption and the taskbar button
  $FLASHW_TIMERNOFG = 0x0000000C  # keep flashing until the window is activated

  if ($Count -lt 0) { $Count = 0 }
  if (-not $Persistent -and $Count -eq 0) { exit 0 }

  $names = @()
  foreach ($n in ($ProcessNames -split ',')) {
    $t = $n.Trim()
    if ($t.Length -gt 0) { $names += $t }
  }
  if ($names.Count -eq 0) { $names = @('DeepSeek Harness') }

  foreach ($procName in $names) {
    # Processes without a main window (tray-only helpers) are filtered out by the zero handle.
    $targets = @(Get-Process -Name $procName | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })
    if ($targets.Count -eq 0) { Write-Note ("skip no-window name=" + $procName) }
    foreach ($p in $targets) {
      $hwnd = $p.MainWindowHandle
      if ($hwnd -eq [SessionNotify.Win32]::GetForegroundWindow()) {
        Write-Note ("skip foreground hwnd=" + $hwnd)
        continue
      }

      if ($Persistent) {
        $minutes = [Math]::Max(1, $MaxMinutes)
        $deadline = (Get-Date).AddMinutes($minutes)
        $rounds = 0
        $stoppedByFocus = $false
        Write-Note ("start persistent hwnd=" + $hwnd + " maxMinutes=" + $minutes)
        while ((Get-Date) -lt $deadline) {
          if ($hwnd -eq [SessionNotify.Win32]::GetForegroundWindow()) {
            $stoppedByFocus = $true
            break
          }
          $fi = New-Object SessionNotify.Win32+FLASHWINFO
          $fi.cbSize    = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($fi)
          $fi.hwnd      = $hwnd
          $fi.dwFlags   = $FLASHW_ALL
          $fi.uCount    = [uint32]1
          $fi.dwTimeout = 0
          [void][SessionNotify.Win32]::FlashWindowEx([ref]$fi)
          $rounds++
          Start-Sleep -Milliseconds 450
        }
        if ($stoppedByFocus) {
          Write-Note ("stop foreground hwnd=" + $hwnd + " rounds=" + $rounds)
        } else {
          Write-Note ("stop timeout hwnd=" + $hwnd + " rounds=" + $rounds)
        }
      } else {
        $fi = New-Object SessionNotify.Win32+FLASHWINFO
        $fi.cbSize    = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($fi)
        $fi.hwnd      = $hwnd
        $fi.dwFlags   = $FLASHW_ALL
        $fi.uCount    = [uint32]$Count
        $fi.dwTimeout = 0
        [void][SessionNotify.Win32]::FlashWindowEx([ref]$fi)
        Write-Note ("flash hwnd=" + $hwnd + " count=" + $Count)
      }
    }
  }

  exit 0
}
catch {
  exit 0
}
