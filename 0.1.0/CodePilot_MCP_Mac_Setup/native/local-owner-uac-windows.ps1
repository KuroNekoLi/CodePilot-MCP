param([switch]$Authenticate, [switch]$CheckAvailability)

$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32;

public static class CodePilotUacApproval {
  private const int TokenSessionId = 12;
  private const int TokenElevationType = 18;
  private const int Full = 2;
  private const int Limited = 3;
  private const uint TokenQuery = 0x0008;
  private const string Failure = "TRUST_OWNER_AUTH_DENIED_UAC_";
  private const string PolicyPath = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System";

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool GetTokenInformation(IntPtr token, int informationClass,
    out int result, int size, out int actualSize);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr LoadLibraryEx(string path, IntPtr reserved, uint flags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr FindResource(IntPtr module, IntPtr name, IntPtr type);
  [DllImport("kernel32.dll")]
  private static extern IntPtr LoadResource(IntPtr module, IntPtr resource);
  [DllImport("kernel32.dll")]
  private static extern uint SizeofResource(IntPtr module, IntPtr resource);
  [DllImport("kernel32.dll")]
  private static extern IntPtr LockResource(IntPtr resource);
  [DllImport("kernel32.dll")]
  private static extern bool FreeLibrary(IntPtr module);

  private static int TokenValue(IntPtr token, int informationClass) {
    int value, size;
    if (!GetTokenInformation(token, informationClass, out value, sizeof(int), out size))
      throw new Win32Exception(Marshal.GetLastWin32Error());
    return value;
  }

  private static bool ConsentPolicyEnabled() {
    using (RegistryKey policy = Registry.LocalMachine.OpenSubKey(PolicyPath)) {
      if (policy == null) return false;
      int prompt = (int)policy.GetValue("ConsentPromptBehaviorAdmin", 5);
      return (int)policy.GetValue("EnableLUA", 1) == 1
        && (int)policy.GetValue("PromptOnSecureDesktop", 1) == 1
        && (prompt == 2 || prompt == 5);
    }
  }

  private static bool HasNonElevatingManifest(string executable) {
    // Read the executable's manifest as data. A Windows binary that declares
    // autoElevate is unsuitable as evidence of consent under the default UAC policy.
    IntPtr module = LoadLibraryEx(executable, IntPtr.Zero, 0x22);
    if (module == IntPtr.Zero) return false;
    try {
      IntPtr resource = FindResource(module, new IntPtr(1), new IntPtr(24));
      if (resource == IntPtr.Zero) return false;
      uint size = SizeofResource(module, resource);
      IntPtr data = LockResource(LoadResource(module, resource));
      if (data == IntPtr.Zero || size == 0 || size > 65536) return false;
      var bytes = new byte[(int)size];
      Marshal.Copy(data, bytes, 0, bytes.Length);
      using (var buffer = new MemoryStream(bytes))
      using (var reader = new StreamReader(buffer, Encoding.UTF8, true)) {
        string manifest = reader.ReadToEnd();
        // Reject autoElevate even if false, and accept only the standard
        // asInvoker manifest. The UAC request must come from the runas verb.
        return manifest.IndexOf("asInvoker", StringComparison.OrdinalIgnoreCase) >= 0
          && manifest.IndexOf("autoElevate", StringComparison.OrdinalIgnoreCase) < 0;
      }
    } finally {
      FreeLibrary(module);
    }
  }

  public static string Verify(bool checkOnly) {
    using (WindowsIdentity owner = WindowsIdentity.GetCurrent()) {
      if (!Environment.UserInteractive || TokenValue(owner.Token, TokenSessionId) == 0)
        return Failure + "INTERACTIVE_SESSION_REQUIRED";
      if (!ConsentPolicyEnabled())
        return Failure + "SECURE_CONSENT_POLICY_REQUIRED";
      if (TokenValue(owner.Token, TokenElevationType) != Limited)
        return Failure + "UNELEVATED_ADMIN_REQUIRED";

      string systemDirectory = Environment.SystemDirectory;
      string executable = Path.Combine(systemDirectory, "ping.exe");
      if (!HasNonElevatingManifest(executable))
        return Failure + "WINDOWS_PROBE_UNAVAILABLE";
      if (checkOnly) return null;

      // Elevate a fixed, Windows-owned binary with a harmless loopback-only
      // request. No CodePilot scripts, repo code, or caller arguments run elevated.
      var start = new ProcessStartInfo {
        FileName = executable,
        Arguments = "-n 6 -w 500 127.0.0.1",
        WorkingDirectory = systemDirectory,
        UseShellExecute = true,
        Verb = "runas",
        WindowStyle = ProcessWindowStyle.Hidden
      };
      try {
        using (Process approved = Process.Start(start)) {
          IntPtr token;
          if (approved == null || !OpenProcessToken(approved.Handle, TokenQuery, out token))
            return Failure + "TOKEN_UNAVAILABLE";
          try {
            using (var identity = new WindowsIdentity(token)) {
              return owner.User.Equals(identity.User)
                  && TokenValue(token, TokenSessionId) == TokenValue(owner.Token, TokenSessionId)
                  && TokenValue(token, TokenElevationType) == Full
                  && ConsentPolicyEnabled()
                ? null : Failure + "TOKEN_MISMATCH";
            }
          } finally {
            CloseHandle(token);
          }
        }
      } catch (Win32Exception error) {
        return error.NativeErrorCode == 1223
          ? Failure + "CANCELED"
          : Failure + "LAUNCH_" + error.NativeErrorCode;
      }
    }
  }
}
'@

  if (-not ($Authenticate -xor $CheckAvailability)) {
    throw 'Invalid local UAC helper invocation'
  }
  $failure = [CodePilotUacApproval]::Verify([bool]$CheckAvailability)
  if ($null -eq $failure) {
    [Console]::Out.Write('{"ok":true}')
    exit 0
  }
  [Console]::Error.Write($failure)
  exit 1
} catch {
  [Console]::Error.Write('TRUST_OWNER_AUTH_DENIED_UAC_HELPER')
  exit 1
}
