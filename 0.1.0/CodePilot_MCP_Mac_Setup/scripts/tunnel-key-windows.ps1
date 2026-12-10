param(
    [Parameter(Mandatory = $true)][ValidateSet('save', 'load', 'save-provisioned')][string]$Action,
    [Parameter(Mandatory = $true)][ValidatePattern('^(postman|boa-gbp|bbc-worker|muse-local-worker|muse-local-connector|tunnel_[a-z0-9_]{16,80})$')][string]$SecretId,
    [Parameter(Mandatory = $false, ValueFromPipeline = $true)][System.Security.SecureString]$ProvisionedWorkerCredential
)
$ErrorActionPreference = 'Stop'
$secureValue = $null
$pointer = [IntPtr]::Zero
$stage = 'read secure input'
$secretRoot = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CodePilotMCP\secrets'
$secretPath = Join-Path $secretRoot ($SecretId + '.xml')
try {
    # CodePilot starts this helper with a deliberately filtered child environment.
    # Windows PowerShell then has no PSModulePath, so auto-loading security cmdlets
    # fails even though the inbox module is present. Import it by its system path.
    $stage = 'load secure module'
    $securityModule = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1'
    if (-not (Test-Path -LiteralPath $securityModule)) { throw 'Windows security module unavailable.' }
    Import-Module $securityModule -ErrorAction Stop
    if ($Action -eq 'save' -or $Action -eq 'save-provisioned') {
        if ($Action -eq 'save-provisioned') {
            if ($SecretId -ne 'bbc-worker' -or (Test-Path -LiteralPath $secretPath)) { throw 'Existing or invalid Worker credential; administrator review required.' }
            $value = [Console]::ReadLine()
            try {
                if ($value -notmatch '^[A-Za-z0-9._:-]{32,512}$') { throw 'Invalid provisioned credential.' }
                $secureValue = ConvertTo-SecureString $value -AsPlainText -Force
            } finally { $value = $null }
        } elseif ($null -ne $ProvisionedWorkerCredential) {
            if ($SecretId -ne 'bbc-worker') { throw 'Provisioned credential input is restricted to BBC Worker enrollment.' }
            $secureValue = $ProvisionedWorkerCredential.Copy()
        } else {
            $secureValue = Read-Host "$SecretId API key (hidden; saved with Windows current-user DPAPI)" -AsSecureString
        }
        $stage = 'validate secure input'
        if ($secureValue.Length -eq 0) { throw 'No key was entered.' }
        $stage = 'prepare secure storage'
        New-Item -ItemType Directory -Path $secretRoot -Force | Out-Null
        $credential = New-Object System.Management.Automation.PSCredential('CodePilot-Tunnel', $secureValue)
        $temporary = $secretPath + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
        try {
            $stage = 'encrypt credential'
            $credential | Export-Clixml -LiteralPath $temporary
            $stage = 'protect credential file permissions'
            $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
            $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
            if (-not (Test-Path -LiteralPath $icacls)) { throw 'Windows ACL utility unavailable.' }
            & $icacls $temporary '/inheritance:r' '/grant:r' "$($currentUser):(F)" 'SYSTEM:(F)' | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Windows ACL utility failed.' }
            $stage = 'finalize secure storage'
            if ($Action -eq 'save-provisioned') { [IO.File]::Move($temporary, $secretPath) } else { Move-Item -LiteralPath $temporary -Destination $secretPath -Force }
        }
        finally {
            if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
        }
        Write-Host 'Stored for this Windows account. Re-run key to replace it.'
    }
    else {
        $stage = 'load secure credential'
        if (-not (Test-Path -LiteralPath $secretPath)) { throw 'Runtime key not configured.' }
        $credential = Import-Clixml -LiteralPath $secretPath
        if ($credential -isnot [System.Management.Automation.PSCredential]) { throw 'Invalid stored credential.' }
        $secureValue = $credential.Password
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureValue)
        [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer))
    }
}
catch {
    [Console]::Error.WriteLine(("CodePilot credential operation failed while trying to {0} ({1}, HRESULT 0x{2:X8}). Configure the key again under this Windows account." -f $stage, $_.Exception.GetType().Name, $_.Exception.HResult))
    exit 1
}
finally {
    if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    if ($null -ne $secureValue) { $secureValue.Dispose() }
}
