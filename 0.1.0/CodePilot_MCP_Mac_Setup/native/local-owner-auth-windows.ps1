param([switch]$Authenticate)
$ErrorActionPreference = 'Stop'
if (-not $Authenticate) { [Console]::Error.Write('TRUST_OWNER_AUTH_DENIED'); exit 2 }

# Use Windows Hello when available, or the Windows credential dialog to verify
# the current Windows account. Only the verification result leaves this helper.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;

[StructLayout(LayoutKind.Sequential)]
public struct CodePilotPoint { public int x; public int y; }
[StructLayout(LayoutKind.Sequential)]
public struct CodePilotMessage {
  public IntPtr hwnd; public uint message; public UIntPtr wParam;
  public IntPtr lParam; public uint time; public CodePilotPoint point;
  public uint privateData;
}

public static class CodePilotWindowsHello {
  private const int RO_INIT_SINGLETHREADED = 0;
  private const int ASYNC_STARTED = 0;
  private const int ASYNC_COMPLETED = 1;
  private const int RESULT_VERIFIED = 0;
  private const int RESULT_DEVICE_NOT_PRESENT = 1;
  private const int RESULT_NOT_CONFIGURED = 2;
  // Windows ABI: IInspectable has six slots. IAsyncInfo is a separate
  // interface on the same object, so query it before reading Status.
  private const int REQUEST_VERIFICATION_SLOT = 6;
  private const int ASYNC_STATUS_SLOT = 7;
  private const int ASYNC_ERROR_CODE_SLOT = 8;
  private const int ASYNC_CANCEL_SLOT = 9;
  private const int OPERATION_GET_RESULTS_SLOT = 8;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CredentialDialog {
    public int Size;
    public IntPtr Parent;
    public string Message;
    public string Caption;
    public IntPtr Banner;
  }

  [DllImport("credui.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern uint CredUIPromptForCredentialsW(
    ref CredentialDialog dialog, string target, IntPtr reserved, uint authError,
    StringBuilder user, uint userChars, IntPtr password, uint passwordChars,
    ref int save, uint flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool LogonUserW(
    string user, string domain, IntPtr password, int logonType, int provider, out IntPtr token);
  [DllImport("kernel32.dll")]
  private static extern bool CloseHandle(IntPtr handle);

  private static string VerifyAccountPassword(IntPtr ownerWindow) {
    const uint doNotPersist = 0x00002;
    const uint alwaysShowUi = 0x00080;
    const uint genericCredentials = 0x40000;
    const int interactiveLogon = 2;
    const int passwordChars = 257;
    var zeroes = new byte[passwordChars * sizeof(char)];
    using (WindowsIdentity owner = WindowsIdentity.GetCurrent()) {
      if (owner.User == null || String.IsNullOrEmpty(owner.Name))
        return "TRUST_OWNER_AUTH_DENIED_WINDOWS_ACCOUNT_IDENTITY";
      var name = new StringBuilder(owner.Name, 514);
      var dialog = new CredentialDialog {
        Size = Marshal.SizeOf(typeof(CredentialDialog)),
        Parent = ownerWindow,
        Caption = "CodePilot Full Trust",
        Message = "Windows Hello is unavailable. Confirm Full Trust with your current Windows account password."
      };
      IntPtr credentialBuffer = Marshal.AllocHGlobal(zeroes.Length);
      IntPtr token = IntPtr.Zero;
      try {
        Marshal.Copy(zeroes, 0, credentialBuffer, zeroes.Length);
        int save = 0;
        uint prompt = CredUIPromptForCredentialsW(
          ref dialog, "CodePilot Full Trust", IntPtr.Zero, 0, name, (uint)name.Capacity,
          credentialBuffer, passwordChars, ref save, doNotPersist | alwaysShowUi | genericCredentials);
        if (prompt == 1223) return "TRUST_OWNER_AUTH_DENIED_WINDOWS_PASSWORD_CANCELED";
        if (prompt != 0) return "TRUST_OWNER_AUTH_DENIED_WINDOWS_PASSWORD_PROMPT_" + prompt;
        if (Marshal.ReadInt16(credentialBuffer) == 0)
          return "TRUST_OWNER_AUTH_DENIED_WINDOWS_PASSWORD_REQUIRED";
        string user = name.ToString();
        int separator = user.IndexOf('\\');
        string domain = separator >= 0 ? user.Substring(0, separator) : null;
        if (separator >= 0) user = user.Substring(separator + 1);
        else if (!user.Contains("@")) domain = ".";
        if (!LogonUserW(user, domain, credentialBuffer, interactiveLogon, 0, out token))
          return "TRUST_OWNER_AUTH_DENIED_WINDOWS_PASSWORD_LOGON_" + Marshal.GetLastWin32Error();
        using (var verified = new WindowsIdentity(token)) {
          return owner.User.Equals(verified.User)
            ? null
            : "TRUST_OWNER_AUTH_DENIED_WINDOWS_ACCOUNT_MISMATCH";
        }
      } finally {
        Marshal.Copy(zeroes, 0, credentialBuffer, zeroes.Length);
        Marshal.FreeHGlobal(credentialBuffer);
        if (token != IntPtr.Zero) CloseHandle(token);
      }
    }
  }

  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  private delegate int RequestVerification(
    IntPtr self, IntPtr window, IntPtr message, ref Guid iid, out IntPtr operation);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  private delegate int ReadInt32(IntPtr self, out int value);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  private delegate int CancelOperation(IntPtr self);

  private static T Method<T>(IntPtr self, int slot) where T : class {
    IntPtr table = Marshal.ReadIntPtr(self);
    IntPtr entry = Marshal.ReadIntPtr(table, slot * IntPtr.Size);
    return Marshal.GetDelegateForFunctionPointer(entry, typeof(T)) as T;
  }

  [DllImport("combase.dll", PreserveSig = true)]
  private static extern int RoInitialize(int initType);
  [DllImport("combase.dll")]
  private static extern void RoUninitialize();
  [DllImport("combase.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern int WindowsCreateString(string source, uint length, out IntPtr value);
  [DllImport("combase.dll", PreserveSig = true)]
  private static extern int WindowsDeleteString(IntPtr value);
  [DllImport("combase.dll", ExactSpelling = true)]
  private static extern int RoGetActivationFactory(
    IntPtr activatableClassId,
    ref Guid iid,
    out IntPtr factory);
  [DllImport("user32.dll", EntryPoint = "PeekMessageW")]
  private static extern bool PeekMessage(out CodePilotMessage message, IntPtr hwnd, uint min, uint max, uint remove);
  [DllImport("user32.dll")]
  private static extern bool TranslateMessage(ref CodePilotMessage message);
  [DllImport("user32.dll", EntryPoint = "DispatchMessageW")]
  private static extern IntPtr DispatchMessage(ref CodePilotMessage message);

  public static string Verify(IntPtr ownerWindow) {
    if (ownerWindow == IntPtr.Zero)
      return "TRUST_OWNER_AUTH_DENIED_WINDOW_REQUIRED";
    string failure = VerifyHello(ownerWindow);
    return failure == "TRUST_OWNER_AUTH_DENIED_WINRT_NOT_AVAILABLE"
      ? VerifyAccountPassword(ownerWindow)
      : failure;
  }

  private static string VerifyHello(IntPtr ownerWindow) {
    int init = RoInitialize(RO_INIT_SINGLETHREADED);
    if (init < 0) return "TRUST_OWNER_AUTH_DENIED_WINRT_INIT_" + init.ToString("X8");
    IntPtr className = IntPtr.Zero;
    IntPtr message = IntPtr.Zero;
    IntPtr factory = IntPtr.Zero;
    IntPtr operation = IntPtr.Zero;
    IntPtr asyncInfo = IntPtr.Zero;
    try {
      const string runtimeClass = "Windows.Security.Credentials.UI.UserConsentVerifier";
      const string prompt = "Confirm enabling CodePilot Full Trust for this Windows account.";
      int hr = WindowsCreateString(runtimeClass, (uint)runtimeClass.Length, out className);
      if (hr < 0) return "TRUST_OWNER_AUTH_DENIED_WINRT_CLASS_" + hr.ToString("X8");
      hr = WindowsCreateString(prompt, (uint)prompt.Length, out message);
      if (hr < 0) return "TRUST_OWNER_AUTH_DENIED_WINRT_MESSAGE_" + hr.ToString("X8");

      Guid factoryIid = new Guid("39E050C3-4E74-441A-8DC0-B81104DF949C");
      hr = RoGetActivationFactory(className, ref factoryIid, out factory);
      if (hr == unchecked((int)0x80004002) || hr == unchecked((int)0x80040154))
        return "TRUST_OWNER_AUTH_DENIED_WINRT_NOT_AVAILABLE";
      if (hr < 0) return "TRUST_OWNER_AUTH_DENIED_WINRT_FACTORY_" + hr.ToString("X8");

      Guid operationIid = new Guid("FD596FFD-2318-558F-9DBE-D21DF43764A5");
      hr = Method<RequestVerification>(factory, REQUEST_VERIFICATION_SLOT)(
        factory, ownerWindow, message, ref operationIid, out operation);
      if (hr < 0) return "TRUST_OWNER_AUTH_DENIED_WINRT_REQUEST_" + hr.ToString("X8");
      if (operation == IntPtr.Zero) return "TRUST_OWNER_AUTH_DENIED_WINRT_NO_OPERATION";

      Guid infoIid = new Guid("00000036-0000-0000-C000-000000000046");
      hr = Marshal.QueryInterface(operation, ref infoIid, out asyncInfo);
      if (hr < 0) return "TRUST_OWNER_AUTH_DENIED_WINRT_ASYNC_INFO_" + hr.ToString("X8");
      ReadInt32 readStatus = Method<ReadInt32>(asyncInfo, ASYNC_STATUS_SLOT);
      var elapsed = System.Diagnostics.Stopwatch.StartNew();
      int status = ASYNC_STARTED;
      while (status == ASYNC_STARTED && elapsed.Elapsed.TotalSeconds < 100) {
        CodePilotMessage queued;
        while (PeekMessage(out queued, IntPtr.Zero, 0, 0, 1)) {
          TranslateMessage(ref queued);
          DispatchMessage(ref queued);
        }
        Thread.Sleep(25);
        hr = readStatus(asyncInfo, out status);
        if (hr < 0) return "TRUST_OWNER_AUTH_DENIED_WINRT_STATUS_" + hr.ToString("X8");
      }
      if (status == ASYNC_STARTED) {
        Method<CancelOperation>(asyncInfo, ASYNC_CANCEL_SLOT)(asyncInfo);
        return "TRUST_OWNER_AUTH_DENIED_WINRT_TIMEOUT";
      }
      if (status != ASYNC_COMPLETED) {
        if (status == 2) return "TRUST_OWNER_AUTH_DENIED_WINRT_CANCELED";
        int asyncError;
        hr = Method<ReadInt32>(asyncInfo, ASYNC_ERROR_CODE_SLOT)(asyncInfo, out asyncError);
        return "TRUST_OWNER_AUTH_DENIED_WINRT_ASYNC_ERROR_" +
          (hr < 0 ? hr : asyncError).ToString("X8");
      }
      int result = -1;
      hr = Method<ReadInt32>(operation, OPERATION_GET_RESULTS_SLOT)(operation, out result);
      if (hr < 0) return "TRUST_OWNER_AUTH_DENIED_WINRT_RESULT_" + hr.ToString("X8");
      if (result == RESULT_DEVICE_NOT_PRESENT || result == RESULT_NOT_CONFIGURED)
        return "TRUST_OWNER_AUTH_DENIED_WINRT_NOT_AVAILABLE";
      return result == RESULT_VERIFIED
        ? null
        : "TRUST_OWNER_AUTH_DENIED_WINRT_RESULT_" + result.ToString();
    } catch {
      return "TRUST_OWNER_AUTH_DENIED_WINDOWS_HELLO_FAILED";
    } finally {
      if (asyncInfo != IntPtr.Zero) Marshal.Release(asyncInfo);
      if (operation != IntPtr.Zero) Marshal.Release(operation);
      if (factory != IntPtr.Zero) Marshal.Release(factory);
      if (message != IntPtr.Zero) WindowsDeleteString(message);
      if (className != IntPtr.Zero) WindowsDeleteString(className);
      RoUninitialize();
    }
  }
}
'@

Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'CodePilot Full Trust'
$form.Width = 460
$form.Height = 130
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$label = New-Object System.Windows.Forms.Label
$label.Text = 'Confirm this Full Trust scope in the Windows Security prompt.'
$label.Dock = [System.Windows.Forms.DockStyle]::Fill
$label.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
$form.Controls.Add($label)
$script:failure = 'TRUST_OWNER_AUTH_DENIED_WINRT_CANCELED'
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 150
$timer.Add_Tick({
  $timer.Stop()
  $label.Text = 'Waiting for Windows Security...'
  try {
    $script:failure = [CodePilotWindowsHello]::Verify($form.Handle)
  } catch {
    $script:failure = 'TRUST_OWNER_AUTH_DENIED_WINDOWS_HELLO_FAILED'
  }
  $form.Close()
})
$form.Add_Shown({ $timer.Start() })
try {
  [System.Windows.Forms.Application]::Run($form)
} finally {
  $timer.Dispose()
  $form.Dispose()
}
$failure = $script:failure
if ($null -eq $failure) {
  [Console]::Out.Write('{"ok":true}')
  exit 0
}
[Console]::Error.Write($failure)
exit 1
