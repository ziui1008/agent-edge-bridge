Option Explicit
Dim fso, sh, here, nodeExe, bridgeJs, logFile, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
bridgeJs = fso.BuildPath(here, "bridge.mjs")
logFile = fso.BuildPath(here, "bridge.log")
cmd = """" & nodeExe & """ """ & bridgeJs & """ --port 9223 --http 9224 --log """ & logFile & """"
sh.CurrentDirectory = here
sh.Run cmd, 0, False
