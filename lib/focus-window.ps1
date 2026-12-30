param(
  [string[]]$TitleSuffix = @('DeepSeek', 'DSH'),
  [string]$TargetExecutable = ''
)

$ErrorActionPreference = 'Stop'

$baseDir = if ($env:DSH_HOME -and $env:DSH_HOME.Trim().Length -gt 0) { $env:DSH_HOME.Trim() } else { Join-Path $env:USERPROFILE '.dsh' }
$logDir = Join-Path $baseDir 'dsh-task-toast-summary'
$logPath = Join-Path $logDir 'focus.log'

function Write-Log([string]$text) {
  try {
    if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
    $info = $null
    try { $info = Get-Item -LiteralPath $logPath -ErrorAction SilentlyContinue } catch { }
    if ($info -and $info.Length -gt 65536) {
      try { Move-Item -LiteralPath $logPath -Destination ($logPath + '.1') -Force } catch { }
    }
    Add-Content -LiteralPath $logPath -Encoding UTF8 -Value ((Get-Date).ToString('HH:mm:ss.fff') + ' ' + $text)
  } catch { }
}

function Test-TitleMatch([string]$title) {
  foreach ($suffix in $TitleSuffix) {
    if ($suffix -and $title.IndexOf($suffix, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
  }
  return $false
}

Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class DshWinNotifyFocusNative {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr extra);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetActiveWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
}
'@

function Get-VisibleWindows {
  $script:found = New-Object System.Collections.ArrayList
  $enum = [DshWinNotifyFocusNative+EnumProc]{
    param([IntPtr]$h, [IntPtr]$l)
    try {
      if ([DshWinNotifyFocusNative]::IsWindowVisible($h)) {
        $len = [DshWinNotifyFocusNative]::GetWindowTextLength($h)
        if ($len -gt 0) {
          $sb = New-Object System.Text.StringBuilder ($len + 1)
          [void][DshWinNotifyFocusNative]::GetWindowText($h, $sb, $sb.Capacity)
          $title = $sb.ToString()
          if ($title.Length -gt 0) {
            $procId = [uint32]0
            [void][DshWinNotifyFocusNative]::GetWindowThreadProcessId($h, [ref]$procId)
            $pname = ''
            $pnamePath = ''
            try {
              $p = Get-Process -Id $procId -ErrorAction Stop
              $pname = $p.ProcessName
              try { $pnamePath = [string]$p.Path } catch { }
            } catch { }
            [void]$script:found.Add([pscustomobject]@{
              Hwnd = $h
              Pid = $procId
              Name = $pname
              Path = $pnamePath
              Title = $title
            })
          }
        }
      }
    } catch { }
    return $true
  }
  [void][DshWinNotifyFocusNative]::EnumWindows($enum, [IntPtr]::Zero)
  return @($script:found)
}

function Get-DshCandidates {
  param([object[]]$All, [string]$TargetExe)
  $candidates = @()
  if ($TargetExe.Length -gt 0) {
    $targetFull = ''
    $targetLeaf = ''
    try { $targetFull = [System.IO.Path]::GetFullPath($TargetExe) } catch { }
    try { $targetLeaf = [System.IO.Path]::GetFileNameWithoutExtension($TargetExe) } catch { }
    foreach ($item in $All) {
      $owned = $false
      if ($item.Path -and $targetFull) {
        try {
          $itemFull = [System.IO.Path]::GetFullPath([string]$item.Path)
          if ([System.StringComparer]::OrdinalIgnoreCase.Equals($itemFull, $targetFull)) { $owned = $true }
        } catch { }
      }
      if (-not $owned -and $targetLeaf -and [System.StringComparer]::OrdinalIgnoreCase.Equals($item.Name, $targetLeaf)) { $owned = $true }
      if ($owned) { $candidates += $item }
    }
    $titled = @($candidates | Where-Object { Test-TitleMatch ([string]$_.Title) })
    if ($titled.Count -gt 0) { $candidates = $titled }
  } else {
    # Compatibility for manual invocation: only a title match is available when
    # no owning executable was recorded. Normal toast activation always passes it.
    $candidates = @($All | Where-Object { Test-TitleMatch ([string]$_.Title) })
  }
  return @($candidates)
}

function Test-TargetProcessRunning([string]$TargetExe) {
  $targetLeaf = ''
  $targetFull = ''
  try { $targetLeaf = [System.IO.Path]::GetFileNameWithoutExtension($TargetExe) } catch { }
  try { $targetFull = [System.IO.Path]::GetFullPath($TargetExe) } catch { }
  if (-not $targetLeaf -or -not $targetFull) { return $false }
  $processes = @()
  try { $processes = @(Get-Process -Name $targetLeaf -ErrorAction SilentlyContinue) } catch { }
  foreach ($process in $processes) {
    try {
      $path = [string]$process.Path
      if ($path -and [System.StringComparer]::OrdinalIgnoreCase.Equals([System.IO.Path]::GetFullPath($path), $targetFull)) {
        return $true
      }
    } catch { }
  }
  return $false
}

$VK_MENU = 0x12
$KEYEVENTF_KEYUP = 0x0002
$attached = $false
$altDown = $false
$myThread = 0
$fgThread = 0
$exitCode = 4

try {
  $all = @(Get-VisibleWindows)
  $targetExe = ''
  if ($TargetExecutable -and $TargetExecutable.Trim().Length -gt 0) { $targetExe = $TargetExecutable.Trim().Trim('"') }
  $candidates = @(Get-DshCandidates -All $all -TargetExe $targetExe)
  $launchSteps = @()

  # If DSH has been fully closed, clicking its toast may launch it once. A running
  # process is never duplicated; we wait briefly for its window instead.
  if ($candidates.Count -eq 0 -and $targetExe.Length -gt 0) {
    $running = Test-TargetProcessRunning $targetExe
    $waitForWindow = $running
    if (-not $running) {
      if (Test-Path -LiteralPath $targetExe -PathType Leaf) {
        try {
          $launched = Start-Process -FilePath $targetExe -PassThru
          $launchSteps += ("launched=" + $launched.Id)
          $waitForWindow = $true
          Write-Log ("launching target=[" + $targetExe + "] pid=" + $launched.Id)
        } catch {
          $launchSteps += 'launch-failed'
          Write-Log ("launch-failed target=[" + $targetExe + "] error=" + $_.Exception.Message)
        }
      } else {
        $launchSteps += 'target-missing'
      }
    } else {
      $launchSteps += 'process-running'
    }

    if ($waitForWindow) {
      $deadline = (Get-Date).AddSeconds(20)
      while ($candidates.Count -eq 0 -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 700
        $all = @(Get-VisibleWindows)
        $candidates = @(Get-DshCandidates -All $all -TargetExe $targetExe)
      }
      if ($candidates.Count -gt 0) { $launchSteps += 'window-ready' }
      else { $launchSteps += 'window-timeout' }
    }
  }

  if ($candidates.Count -eq 0) {
    $launchText = if ($launchSteps.Count -gt 0) { ' launch=[' + ($launchSteps -join ' ') + ']' } else { '' }
    Write-Log ('no-window target=[' + $targetExe + '] visibleTitled=' + $all.Count + $launchText)
    $exitCode = 3
  } else {
    $fg = [DshWinNotifyFocusNative]::GetForegroundWindow()
    $fgPid = [uint32]0
    $fgThread = [DshWinNotifyFocusNative]::GetWindowThreadProcessId($fg, [ref]$fgPid)
    # Stay inside the verified DSH process set: another app whose title also
    # contains DSH/DeepSeek must never win merely because it is in front.
    $target = $candidates | Where-Object { $_.Pid -eq $fgPid } | Select-Object -First 1
    if (-not $target) {
      $preferred = @($candidates | Where-Object { $_.Name -match 'DeepSeek|dsh' })
      if ($preferred.Count -gt 0) { $target = $preferred | Select-Object -First 1 }
      else { $target = $candidates | Select-Object -First 1 }
    }
    $h = $target.Hwnd
    $wasIconic = [DshWinNotifyFocusNative]::IsIconic($h)
    if ($wasIconic) { $null = [DshWinNotifyFocusNative]::ShowWindow($h, 9) }

    $myThread = [DshWinNotifyFocusNative]::GetCurrentThreadId()
    $steps = @()
    if ($launchSteps.Count -gt 0) { $steps += $launchSteps }
    $ok = [DshWinNotifyFocusNative]::SetForegroundWindow($h)
    $steps += "SetForegroundWindow=$ok"

    if (-not $ok) {
      $attached = [DshWinNotifyFocusNative]::AttachThreadInput($myThread, $fgThread, $true)
      $steps += "AttachThreadInput=$attached"
      $null = [DshWinNotifyFocusNative]::BringWindowToTop($h)
      $ok = [DshWinNotifyFocusNative]::SetForegroundWindow($h)
      $steps += "SetForegroundWindow2=$ok"
      $null = [DshWinNotifyFocusNative]::SetActiveWindow($h)
      $null = [DshWinNotifyFocusNative]::SetFocus($h)
    }

    if (-not $ok) {
      [DshWinNotifyFocusNative]::keybd_event($VK_MENU, 0, 0, [UIntPtr]::Zero)
      $altDown = $true
      Start-Sleep -Milliseconds 40
      $ok = [DshWinNotifyFocusNative]::SetForegroundWindow($h)
      $steps += "alt+SetForegroundWindow=$ok"
      Start-Sleep -Milliseconds 40
    }

    if (-not $ok) {
      $null = [DshWinNotifyFocusNative]::ShowWindow($h, 6)
      Start-Sleep -Milliseconds 150
      $null = [DshWinNotifyFocusNative]::ShowWindow($h, 9)
      $steps += 'minimize+restore'
    }

    Start-Sleep -Milliseconds 250
    $nowFg = [DshWinNotifyFocusNative]::GetForegroundWindow()
    $nowPid = [uint32]0
    [void][DshWinNotifyFocusNative]::GetWindowThreadProcessId($nowFg, [ref]$nowPid)
    $isFg = ($nowFg -eq $h) -or ($nowPid -eq $target.Pid)
    $result = if ($isFg) { 'FOREGROUND' } else { 'not-foreground' }
    $exitCode = if ($isFg) { 0 } else { 4 }
    Write-Log ("targetPid=" + $target.Pid + " name=" + $target.Name + " candidates=" + $candidates.Count + " result=" + $result + " wasMinimized=$wasIconic fgPidNow=$nowPid title=[" + $target.Title + "] | " + ($steps -join ' '))
  }
} catch {
  Write-Log ("error: " + $_.Exception.Message)
  $exitCode = 5
} finally {
  if ($altDown) {
    try { [DshWinNotifyFocusNative]::keybd_event($VK_MENU, 0, $KEYEVENTF_KEYUP, [UIntPtr]::Zero) } catch { }
  }
  if ($attached) {
    try { [DshWinNotifyFocusNative]::AttachThreadInput($myThread, $fgThread, $false) } catch { }
  }
}
exit $exitCode
