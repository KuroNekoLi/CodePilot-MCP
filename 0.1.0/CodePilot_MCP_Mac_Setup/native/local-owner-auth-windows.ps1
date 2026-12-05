param([switch]$Authenticate)
$ErrorActionPreference = 'Stop'
if (-not $Authenticate) { [Console]::Error.Write('TRUST_OWNER_AUTH_DENIED'); exit 2 }

# Windows credential UI is owned by Windows. Credentials are verified against
# the current user's logon authority and are never returned to CodePilot.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CodePilotCredentialPrompt {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDUI_INFO {
    public int cbSize; public IntPtr hwndParent; public string pszMessageText;
    public string pszCaptionText; public IntPtr hbmBanner;
  }
  [DllImport("credui.dll", CharSet=CharSet.Unicode)]
  public static extern int CredUIPromptForWindowsCredentials(
    ref CREDUI_INFO pUiInfo, int dwAuthError, ref uint pulAuthPackage,
    IntPtr pvInAuthBuffer, uint ulInAuthBufferSize, out IntPtr ppvOutAuthBuffer,
    out uint pulOutAuthBufferSize, ref bool pfSave, int dwFlags);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredUnPackAuthenticationBuffer(int dwFlags,
    IntPtr pAuthBuffer, uint cbAuthBuffer, StringBuilder pszUserName,
    ref int pcchMaxUserName, StringBuilder pszDomainName,
    ref int pcchMaxDomainName, StringBuilder pszPassword,
    ref int pcchMaxPassword);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool LogonUser(string user, string domain, string password,
    int logonType, int logonProvider, out IntPtr token);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
}
'@

$ui = New-Object CodePilotCredentialPrompt+CREDUI_INFO
$ui.cbSize = [Runtime.InteropServices.Marshal]::SizeOf($ui)
$ui.hwndParent = [CodePilotCredentialPrompt]::GetConsoleWindow()
$ui.pszCaptionText = 'CodePilot Full Trust'
$ui.pszMessageText = '驗證目前 Windows 使用者以啟用已檢視的 Full Trust 範圍。'
$authPackage = 0
$save = $false
$buffer = [IntPtr]::Zero
$bufferSize = 0
$token = [IntPtr]::Zero
try {
  $result = [CodePilotCredentialPrompt]::CredUIPromptForWindowsCredentials(
    [ref]$ui, 0, [ref]$authPackage, [IntPtr]::Zero, 0,
    [ref]$buffer, [ref]$bufferSize, [ref]$save, 0x1)
  if ($result -ne 0) { throw 'TRUST_OWNER_AUTH_DENIED' }
  $user = New-Object Text.StringBuilder 512; $domain = New-Object Text.StringBuilder 512
  $password = New-Object Text.StringBuilder 512
  $userLen = 512; $domainLen = 512; $passwordLen = 512
  if (-not [CodePilotCredentialPrompt]::CredUnPackAuthenticationBuffer(0, $buffer, $bufferSize, $user, [ref]$userLen, $domain, [ref]$domainLen, $password, [ref]$passwordLen)) { throw 'TRUST_OWNER_AUTH_DENIED' }
  if (-not [CodePilotCredentialPrompt]::LogonUser($user.ToString(), $domain.ToString(), $password.ToString(), 2, 0, [ref]$token)) { throw 'TRUST_OWNER_AUTH_DENIED' }
  [Console]::Out.Write('{"ok":true}')
} catch {
  [Console]::Error.Write('TRUST_OWNER_AUTH_DENIED')
  exit 1
} finally {
  if ($token -ne [IntPtr]::Zero) { [void][CodePilotCredentialPrompt]::CloseHandle($token) }
  if ($buffer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($buffer) }
  if ($password) { $password.Clear() }
}
