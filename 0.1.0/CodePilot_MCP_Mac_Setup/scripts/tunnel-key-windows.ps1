param(
    [Parameter(Mandatory = $true)][ValidateSet('save', 'load')][string]$Action,
    [Parameter(Mandatory = $true)][ValidatePattern('^(postman|boa-gbp|bbc-worker|tunnel_[a-z0-9_]{16,80})$')][string]$SecretId
)
$ErrorActionPreference = 'Stop'
$secureValue = $null
$pointer = [IntPtr]::Zero
$secretRoot = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CodePilotMCP\secrets'
$secretPath = Join-Path $secretRoot ($SecretId + '.xml')
try {
    if ($Action -eq 'save') {
        $secureValue = Read-Host "$SecretId API key (hidden; saved with Windows current-user DPAPI)" -AsSecureString
        if ($secureValue.Length -eq 0) { throw 'No key was entered.' }
        New-Item -ItemType Directory -Path $secretRoot -Force | Out-Null
        $credential = New-Object System.Management.Automation.PSCredential('CodePilot-Tunnel', $secureValue)
        $temporary = $secretPath + '.tmp'
        try {
            $credential | Export-Clixml -LiteralPath $temporary
            $acl = New-Object System.Security.AccessControl.FileSecurity
            $acl.SetAccessRuleProtection($true, $false)
            $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
            $acl.SetOwner($currentUser)
            $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($currentUser, 'FullControl', 'Allow')))
            Set-Acl -LiteralPath $temporary -AclObject $acl
            Move-Item -LiteralPath $temporary -Destination $secretPath -Force
        }
        finally {
            if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
        }
        Write-Host 'Stored for this Windows account. Re-run key to replace it.'
    }
    else {
        if (-not (Test-Path -LiteralPath $secretPath)) { throw 'Runtime key not configured.' }
        $credential = Import-Clixml -LiteralPath $secretPath
        if ($credential -isnot [System.Management.Automation.PSCredential]) { throw 'Invalid stored credential.' }
        $secureValue = $credential.Password
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureValue)
        [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer))
    }
}
catch {
    [Console]::Error.WriteLine('CodePilot credential operation failed. Configure the key again under this Windows account.')
    exit 1
}
finally {
    if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    if ($null -ne $secureValue) { $secureValue.Dispose() }
}
