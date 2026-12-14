Option Explicit
Dim fso, sh, here, nodeExe, bridgeJs, logFile, extraArgs, i, arg, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
bridgeJs = fso.BuildPath(here, "bridge.mjs")
logFile = fso.BuildPath(here, "bridge.log")
extraArgs = ""
If WScript.Arguments.Count > 0 Then
  For i = 0 To WScript.Arguments.Count - 1
    arg = WScript.Arguments(i)
    If InStr(arg, " ") > 0 Then
      extraArgs = extraArgs & " """ & Replace(arg, """", """""") & """"
    Else
      extraArgs = extraArgs & " " & arg
    End If
  Next
Else
  extraArgs = " --port 9223 --http 9224"
End If
cmd = """" & nodeExe & """ """ & bridgeJs & """" & extraArgs & " --log """ & logFile & """ --no-stdout-log"
sh.CurrentDirectory = here
sh.Run cmd, 0, False
