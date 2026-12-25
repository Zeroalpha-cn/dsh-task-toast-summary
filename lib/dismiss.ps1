# dsh-task-toast-summary - remove one attention toast from Windows notification history.
#
# Used as a fallback when the helper that originally showed a dismissible toast
# has already exited. The normal path calls ToastNotifier.Hide in notify.ps1 so
# the on-screen banner can be withdrawn as well.
#
# Invocation:
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File dismiss.ps1 `
#     -Tag <toast-tag> -Group <toast-group> [-AppId <aumid>] [-Result <result.txt>]
#
# Exit codes: 0 = history removal accepted, 1 = Windows notification layer failed.
param(
  [Parameter(Mandatory = $true)][string]$Tag,
  [Parameter(Mandatory = $true)][string]$Group,
  [string]$AppId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe',
  [string]$Result = ''
)

$ErrorActionPreference = 'Stop'

function Write-Result([string]$text) {
  if ([string]::IsNullOrEmpty($Result)) { return }
  try { Set-Content -LiteralPath $Result -Value $text -Encoding UTF8 -ErrorAction Stop } catch { }
}

if ($Tag.Length -gt 16 -or $Tag -notmatch '^[A-Za-z0-9._-]+$') {
  Write-Result 'invalid-tag'
  exit 1
}
if ($Group.Length -gt 64 -or $Group -notmatch '^[A-Za-z0-9._-]+$') {
  Write-Result 'invalid-group'
  exit 1
}

try {
  $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
} catch {
  Write-Result ('winrt-unavailable: ' + $_.Exception.Message)
  exit 1
}

try {
  [Windows.UI.Notifications.ToastNotificationManager]::History.Remove($Tag, $Group, $AppId)
  Write-Result 'removed'
  exit 0
} catch {
  Write-Result ('remove-failed: ' + $_.Exception.Message)
  exit 1
}
