# Owner-only installation from the currently approved, clean Windows release.
$ErrorActionPreference = 'Stop'
$cfg = Join-Path $env:APPDATA 'CodePilotMCP'
$pin = Get-Content -LiteralPath (Join-Path $cfg 'approved-windows-release.json') -Raw | ConvertFrom-Json
$auto = Get-Content -LiteralPath (Join-Path $cfg 'runtime-auto-pin.json') -Raw | ConvertFrom-Json
if ($pin.commit -notmatch '^[0-9a-f]{40}$' -or $pin.release -ne $pin.commit.Substring(0, 7) -or $auto.commit -ne $pin.commit -or $auto.release -ne $pin.release) {
  throw 'AUTO_YT_SUPERVISOR_PIN_MISMATCH'
}
$root = Join-Path $env:USERPROFILE ("Documents\CodePilot-Releases\" + $pin.release + "\0.1.0\CodePilot_MCP_Mac_Setup")
if ((Resolve-Path (Join-Path $root 'scripts')).Path -ne $PSScriptRoot) {
  throw 'AUTO_YT_SUPERVISOR_APPROVED_RELEASE_REQUIRED'
}
Push-Location $root
try {
  if ((& git rev-parse HEAD) -ne $pin.commit -or $LASTEXITCODE -ne 0) { throw 'AUTO_YT_SUPERVISOR_RELEASE_UNVERIFIED' }
  $dirty = & git status --porcelain --untracked-files=no
  if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'AUTO_YT_SUPERVISOR_RELEASE_DIRTY' }
} finally {
  Pop-Location
}

$task = 'CodePilotMCP-AutonomousYouTubeWorker'
$node = Join-Path $env:USERPROFILE 'WebstormProjects\learning\.tools\nodejs\node.exe'
if (!(Test-Path -LiteralPath $node)) {
  $cmdNode = Get-Command node -ErrorAction SilentlyContinue
  if ($cmdNode) { $node = $cmdNode.Source }
}
if (!(Test-Path -LiteralPath $node)) { throw 'AUTO_YT_SUPERVISOR_NODE_MISSING' }

$entry = Join-Path $cfg 'autonomous-youtube-supervisor.mjs'
$launcher = Join-Path $cfg 'autonomous-youtube-supervisor.vbs'
$policy = Join-Path $cfg 'autonomous-youtube-supervisor.json'

& $node (Join-Path $root 'scripts\autonomous-youtube-worker.mjs') --check
if ($LASTEXITCODE -ne 0) { throw 'AUTO_YT_WORKER_PREFLIGHT_FAILED' }

Copy-Item -LiteralPath (Join-Path $root 'scripts\autonomous-youtube-supervisor.mjs') -Destination $entry -Force
Set-Content -LiteralPath $policy -Encoding ASCII -Value '{"schema":1,"enabled":true}'
$cmd = '""' + $node + '"" ""' + $entry + '""'
Set-Content -LiteralPath $launcher -Encoding Unicode -Value ('Set shell = CreateObject("WScript.Shell")' + [Environment]::NewLine + 'WScript.Quit shell.Run("' + $cmd + '", 0, True)')

$existing = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
if ($existing) {
  Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $task -Confirm:$false
}

$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
$action = New-ScheduledTaskAction -Execute (Join-Path $env:WINDIR 'System32\wscript.exe') -Argument ('//B //Nologo "' + $launcher + '"')
$logon = New-ScheduledTaskTrigger -AtLogOn -User $sid
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName $task -Action $action -Trigger @($logon, $repeat) -Principal $principal -Settings $settings | Out-Null
Start-ScheduledTask -TaskName $task
Write-Output 'AUTO_YT_SUPERVISOR_INSTALLED'
