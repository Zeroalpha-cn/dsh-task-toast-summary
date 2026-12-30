# Read-only foreground/full-screen state used by the notification router.
# Output lines are exactly: normal, fullscreen, or exclusive.
# Polling is intentionally slow and does not touch the foreground process.
param(
  [int]$IntervalMs = 700
)

$ErrorActionPreference = 'Stop'

Add-Type @'
using System;
using System.Runtime.InteropServices;

public static class DshForegroundState {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("user32.dll")]
  private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

  [DllImport("user32.dll")]
  private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);

  [DllImport("shell32.dll")]
  private static extern int SHQueryUserNotificationState(out int state);

  public static string ReadState() {
    IntPtr hwnd = GetForegroundWindow();
    if (hwnd == IntPtr.Zero || !IsWindowVisible(hwnd)) return "normal";
    RECT window;
    if (!GetWindowRect(hwnd, out window)) return "normal";
    IntPtr monitor = MonitorFromWindow(hwnd, 2);
    if (monitor == IntPtr.Zero) return "normal";
    MONITORINFO info = new MONITORINFO();
    info.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
    if (!GetMonitorInfo(monitor, ref info)) return "normal";
    const int tolerance = 2;
    bool covers = window.Left <= info.rcMonitor.Left + tolerance
      && window.Top <= info.rcMonitor.Top + tolerance
      && window.Right >= info.rcMonitor.Right - tolerance
      && window.Bottom >= info.rcMonitor.Bottom - tolerance;
    if (!covers) return "normal";
    int state = 0;
    int hr = SHQueryUserNotificationState(out state);
    if (hr == 0) {
      if (state == 3) return "exclusive";
      if (state == 1 || state == 4) return "normal";
    }
    return "fullscreen";
  }
}
'@

$last = ''
while ($true) {
  try { $state = [DshForegroundState]::ReadState() } catch { $state = 'normal' }
  if ($state -ne $last) {
    [Console]::Out.WriteLine($state)
    [Console]::Out.Flush()
    $last = $state
  }
  Start-Sleep -Milliseconds $IntervalMs
}
