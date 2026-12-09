Option Explicit
Dim args, shell, nodePath, scriptPath, rc
Set args = WScript.Arguments
If args.Count <> 2 Then WScript.Quit 2
nodePath = args(0)
scriptPath = args(1)
If InStr(nodePath, Chr(34)) > 0 Or InStr(scriptPath, Chr(34)) > 0 Then WScript.Quit 2
If InStr(nodePath, "%") > 0 Or InStr(scriptPath, "%") > 0 Then WScript.Quit 2
Set shell = CreateObject("WScript.Shell")
rc = shell.Run(Chr(34) & nodePath & Chr(34) & " " & Chr(34) & scriptPath & Chr(34), 0, True)
WScript.Quit rc
