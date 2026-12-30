param(
  [string]$SourceRoot = (Split-Path -Parent $PSScriptRoot)
)

$ErrorActionPreference = 'Stop'

$sourceLauncher = Join-Path $SourceRoot 'lib\focus-launcher.vbs'
if (-not (Test-Path -LiteralPath $sourceLauncher -PathType Leaf)) {
  throw "launcher not found: $sourceLauncher"
}

$testKey = 'DshTaskToastSummarySmoke-' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
$regPath = "HKCU:\Software\Classes\$testKey"
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$work = Join-Path $tempRoot ('dsh-toast-launcher-' + [Guid]::NewGuid().ToString('N'))
$libDir = Join-Path $work 'lib'
$dataDir = Join-Path $work 'data'
$queueDir = Join-Path $dataDir 'attention-clicks'
$vbs = Join-Path $work 'focus-launcher.vbs'
$marker = Join-Path $work 'helper-ran.txt'
$registryCreated = $false

function Invoke-Launcher([string]$Uri) {
  $arguments = '//nologo "' + $vbs + '" "' + $Uri + '"'
  $process = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\wscript.exe') -ArgumentList $arguments -PassThru -WindowStyle Hidden
  if (-not $process.WaitForExit(15000)) {
    try { $process.Kill() } catch { }
    throw 'wscript did not finish within 15 seconds'
  }
  if ($process.ExitCode -ne 0) {
    throw "wscript exited with code $($process.ExitCode)"
  }
}

function Read-LauncherLog {
  $log = Join-Path $dataDir 'launcher.log'
  if (-not (Test-Path -LiteralPath $log -PathType Leaf)) { return '' }
  return [IO.File]::ReadAllText($log, [Text.Encoding]::UTF8)
}

try {
  New-Item -ItemType Directory -Path $libDir, $dataDir, $queueDir -Force | Out-Null
  $source = [IO.File]::ReadAllText($sourceLauncher, [Text.Encoding]::UTF8)
  $patched = $source.Replace('HKCU\Software\Classes\dsh-task-toast-summary', "HKCU\Software\Classes\$testKey")
  if ($patched -eq $source) { throw 'could not scope the launcher protocol key for the test' }
  [IO.File]::WriteAllText($vbs, $patched, [Text.Encoding]::ASCII)
  $escapedMarker = $marker.Replace("'", "''")
  $stub = @(
    "param([string]`$TargetExecutable = '')"
    "Add-Content -LiteralPath '$escapedMarker' -Value 'helper-ran' -Encoding UTF8"
    "exit 0"
  ) -join "`r`n"
  [IO.File]::WriteAllText((Join-Path $libDir 'focus-window.ps1'), $stub, [Text.Encoding]::UTF8)

  New-Item -Path $regPath -Force | Out-Null
  $registryCreated = $true
  Set-ItemProperty -Path $regPath -Name '(default)' -Value 'URL:DSH Task Toast Summary Smoke Protocol'
  New-ItemProperty -Path $regPath -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $regPath -Name 'DshWinNotifyLibDir' -Value $libDir -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $regPath -Name 'DshWinNotifyDataDir' -Value $dataDir -PropertyType String -Force | Out-Null
  New-ItemProperty -Path $regPath -Name 'TargetExecutable' -Value '' -PropertyType String -Force | Out-Null

  $tokenA = 'a' * 36
  $tokenB = 'b' * 36
  $tokenC = 'c' * 36
  Invoke-Launcher ("dsh-task-toast-summary://attention?id=" + $tokenA)
  Invoke-Launcher ("dsh-task-toast-summary://attention?id=" + $tokenB)
  Invoke-Launcher ("dsh-task-toast-summary://attention?id=" + $tokenA)
  Invoke-Launcher ("dsh-task-toast-summary://attention/?id=" + $tokenC)
  Invoke-Launcher 'dsh-task-toast-summary://attention?id=short'
  Invoke-Launcher 'dsh-task-toast-summary://attention?id=zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'

  $files = @(Get-ChildItem -LiteralPath $queueDir -Filter '*.txt' -File | Sort-Object Name)
  if ($files.Count -ne 3) { throw "expected exactly three queued clicks, found $($files.Count)" }
  if ($files[0].Name -ne "$tokenA.txt" -or $files[1].Name -ne "$tokenB.txt" -or $files[2].Name -ne "$tokenC.txt") {
    throw 'queued click files were not named for all independent tokens'
  }
  if ((Get-Content -Raw -LiteralPath $files[0].FullName).Trim() -ne $tokenA) { throw 'first queued token content mismatch' }
  if ((Get-Content -Raw -LiteralPath $files[1].FullName).Trim() -ne $tokenB) { throw 'second queued token content mismatch' }
  if ((Get-Content -Raw -LiteralPath $files[2].FullName).Trim() -ne $tokenC) { throw 'normalized-path queued token content mismatch' }
  if ((Get-ChildItem -LiteralPath $queueDir -File | Where-Object { $_.Name -like '*.tmp' }).Count -ne 0) {
    throw 'temporary click files were left behind'
  }

  $deadline = (Get-Date).AddSeconds(5)
  while (-not (Test-Path -LiteralPath $marker -PathType Leaf) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) { throw 'the focus helper stub was not started' }

  $log = Read-LauncherLog
  if ($log -notmatch 'queue=ok id=aaaaaaaa') { throw 'successful queue write was not logged' }
  if ($log -notmatch 'queue=ok id=bbbbbbbb') { throw 'second queue write was not logged' }
  if ($log -notmatch 'queue=ok id=cccccccc') { throw 'a normalized attention path with a slash was not accepted' }
  if ($log -notmatch 'queue=already-present') { throw 'repeating a valid click was not observable in the test log' }
  if ($log -notmatch 'token=invalid') { throw 'malformed tokens were not diagnosed' }
  if ($log -notmatch 'focus=launched') { throw 'focus helper launch was not logged' }
  if ($log.Contains($tokenA) -or $log.Contains($tokenB) -or $log.Contains($tokenC)) { throw 'launcher log leaked a raw navigation token' }

  Write-Output '[launcher] valid tokens enqueue independently; invalid URIs do not'
  Write-Output '[launcher] helper launch, queue diagnostics, and redacted logging passed'
} finally {
  if ($registryCreated -and $testKey.StartsWith('DshTaskToastSummarySmoke-', [StringComparison]::Ordinal)) {
    try { Remove-Item -LiteralPath $regPath -Recurse -Force } catch { }
  }
  $resolvedWork = [IO.Path]::GetFullPath($work)
  if ($resolvedWork.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase)) {
    try { Remove-Item -LiteralPath $resolvedWork -Recurse -Force } catch { }
  }
}
