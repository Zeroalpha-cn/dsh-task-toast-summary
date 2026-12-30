# Manual verification helper: briefly shows the full-screen overlay and checks
# that the foreground window did not change and the window is click-through.
# It never sends input to the foreground window and never calls SetForegroundWindow.
param(
  [int]$DurationMs = 2500
)

$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class DshOverlayVerify {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr FindWindow(string className, string windowName);
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int index);
}
'@

$root = Split-Path -Parent $PSScriptRoot
$overlay = Join-Path $root 'lib\overlay.ps1'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$stamp = [Guid]::NewGuid().ToString('N')
$inputFile = Join-Path $env:TEMP ("dsh-overlay-$stamp.json")
$resultFile = Join-Path $env:TEMP ("dsh-overlay-$stamp.result.txt")
$data = @{
  title = 'DSH 任务提醒'
  body = '已完成：全屏提示测试'
  durationMs = $DurationMs
  corner = 'top-right'
  kind = 'completion'
} | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText($inputFile, $data, (New-Object System.Text.UTF8Encoding($false)))
$before = [DshOverlayVerify]::GetForegroundWindow()
$args = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$overlay`" -InputFile `"$inputFile`" -Result `"$resultFile`""
$process = Start-Process -FilePath $powershell -ArgumentList $args -WindowStyle Hidden -PassThru
$overlayHandle = [IntPtr]::Zero
try {
  for ($i = 0; $i -lt 50; $i++) {
    Start-Sleep -Milliseconds 100
    $overlayHandle = [DshOverlayVerify]::FindWindow([NullString]::Value, 'DshToastOverlay')
    if ($overlayHandle -ne [IntPtr]::Zero -and [DshOverlayVerify]::IsWindowVisible($overlayHandle)) { break }
  }
  if ($overlayHandle -eq [IntPtr]::Zero) { throw 'overlay window did not appear' }
  $after = [DshOverlayVerify]::GetForegroundWindow()
  $style = [DshOverlayVerify]::GetWindowLongPtr($overlayHandle, -20).ToInt64()
  $required = @{
    noactivate = [bool]($style -band 0x08000000)
    toolwindow = [bool]($style -band 0x00000080)
    transparent = [bool]($style -band 0x00000020)
    layered = [bool]($style -band 0x00080000)
    topmost = [bool]($style -band 0x00000008)
  }
  $ok = ($before -eq $after) -and ($required.Values -notcontains $false)
  $process.WaitForExit(8000) | Out-Null
  $result = if (Test-Path -LiteralPath $resultFile) { Get-Content -Raw -LiteralPath $resultFile } else { '' }
  [pscustomobject]@{
    ok = $ok
    foregroundBefore = $before.ToInt64()
    foregroundAfter = $after.ToInt64()
    foregroundUnchanged = ($before -eq $after)
    exStyle = ('0x{0:X8}' -f ($style -band 0xFFFFFFFFL))
    noactivate = $required.noactivate
    toolwindow = $required.toolwindow
    transparent = $required.transparent
    layered = $required.layered
    topmost = $required.topmost
    result = $result.Trim()
  } | ConvertTo-Json -Compress
  if (-not $ok) { exit 1 }
} finally {
  if ($process -and -not $process.HasExited) { try { $process.Kill() } catch { } }
  Remove-Item -LiteralPath $inputFile, $resultFile -Force -ErrorAction SilentlyContinue
}
