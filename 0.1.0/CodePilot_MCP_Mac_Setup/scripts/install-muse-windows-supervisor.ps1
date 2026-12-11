# Owner-only installation from the currently approved, clean Windows release.
$ErrorActionPreference='Stop'
$cfg=Join-Path $env:APPDATA 'CodePilotMCP'
$pin=Get-Content -LiteralPath (Join-Path $cfg 'approved-windows-release.json') -Raw|ConvertFrom-Json
$auto=Get-Content -LiteralPath (Join-Path $cfg 'runtime-auto-pin.json') -Raw|ConvertFrom-Json
if($pin.commit -notmatch '^[0-9a-f]{40}$' -or $pin.release -ne $pin.commit.Substring(0,7) -or $auto.commit -ne $pin.commit -or $auto.release -ne $pin.release){throw 'MUSE_SUPERVISOR_PIN_MISMATCH'}
$root=Join-Path $env:USERPROFILE ("Documents\CodePilot-Releases\"+$pin.release+"\0.1.0\CodePilot_MCP_Mac_Setup")
if((Resolve-Path (Join-Path $root 'scripts')).Path -ne $PSScriptRoot){throw 'MUSE_SUPERVISOR_APPROVED_RELEASE_REQUIRED'}
Push-Location $root
try {if((& git rev-parse HEAD) -ne $pin.commit -or $LASTEXITCODE -ne 0){throw 'MUSE_SUPERVISOR_RELEASE_UNVERIFIED'}; $dirty=& git status --porcelain --untracked-files=no; if($LASTEXITCODE -ne 0 -or $dirty){throw 'MUSE_SUPERVISOR_RELEASE_DIRTY'}} finally {Pop-Location}
$task='CodePilotMCP-MuseWindowsSupervisor'
if(Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue){throw 'MUSE_SUPERVISOR_ALREADY_INSTALLED'}
$node=Join-Path $env:USERPROFILE 'WebstormProjects\learning\.tools\nodejs\node.exe'
$entry=Join-Path $cfg 'muse-windows-supervisor.mjs'
$launcher=Join-Path $cfg 'muse-windows-supervisor.vbs'
$policy=Join-Path $cfg 'muse-windows-supervisor.json'
foreach($f in @($entry,$launcher,$policy)){if(Test-Path -LiteralPath $f){throw 'MUSE_SUPERVISOR_EXISTING_FILES_REVIEW_REQUIRED'}}
if(!(Test-Path -LiteralPath $node)){throw 'MUSE_SUPERVISOR_NODE_MISSING'}
$muse=Get-Content -LiteralPath (Join-Path $cfg 'muse-local-runtime.json') -Raw|ConvertFrom-Json
if(Get-NetTCPConnection -State Listen -LocalPort $muse.port -ErrorAction SilentlyContinue){throw 'MUSE_SUPERVISOR_EXISTING_GATEWAY_STOP_OWNER_FIRST'}
& $node (Join-Path $root 'scripts\muse-local-runtime.mjs') preflight
if($LASTEXITCODE -ne 0){throw 'MUSE_SUPERVISOR_PREFLIGHT_FAILED'}
Copy-Item -LiteralPath (Join-Path $root 'scripts\muse-windows-supervisor.mjs') -Destination $entry
Set-Content -LiteralPath $policy -Encoding ASCII -Value '{"schema":1,"enabled":true}'
$cmd='""'+$node+'"" ""'+$entry+'""'
Set-Content -LiteralPath $launcher -Encoding Unicode -Value ('Set shell = CreateObject("WScript.Shell")' + [Environment]::NewLine + 'WScript.Quit shell.Run("'+$cmd+'", 0, True)')
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$principal=New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
$action=New-ScheduledTaskAction -Execute (Join-Path $env:WINDIR 'System32\wscript.exe') -Argument ('//B //Nologo "'+$launcher+'"')
$logon=New-ScheduledTaskTrigger -AtLogOn -User $sid
$repeat=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName $task -Action $action -Trigger @($logon,$repeat) -Principal $principal -Settings $settings | Out-Null
Start-ScheduledTask -TaskName $task
Write-Output 'MUSE_SUPERVISOR_INSTALLED'
