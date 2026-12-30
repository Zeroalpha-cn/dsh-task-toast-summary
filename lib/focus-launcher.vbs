' dsh-task-toast-summary launcher (no console window).
'
' Windows starts this through the HKCU protocol registration
'   HKCU\Software\Classes\dsh-task-toast-summary\shell\open\command
' when the user clicks a notification. A pending-interaction toast carries a
' one-shot token in its URI; enqueue that token for the in-app Client, then
' focus DSH. Invalid URIs never enqueue a click. The Client acknowledges a
' successful Session navigation and only then is the token consumed.
Option Explicit

Dim shell, fso, qt, protocolKey, protocolPrefix, libDir, dataDir
Dim targetExe, script, psExe, command, uri, token, clickFile, tempFile
Dim stream, hex, i, amp, valid, ch, queueDir
Dim logFile, tokenId, idPos, baseMatch, queryPos, uriLen

qt = Chr(34)
protocolKey = "HKCU\Software\Classes\dsh-task-toast-summary"
protocolPrefix = "dsh-task-toast-summary://attention"
libDir = ""
dataDir = ""
targetExe = ""
uri = ""
token = ""
logFile = ""
tokenId = ""

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

Sub WriteLog(ByVal text)
  Dim logStream, previous
  On Error Resume Next
  If logFile = "" Then
    Err.Clear
    Exit Sub
  End If
  If fso.FileExists(logFile) Then
    If fso.GetFile(logFile).Size > 65536 Then
      previous = logFile & ".1"
      If fso.FileExists(previous) Then fso.DeleteFile previous, True
      fso.MoveFile logFile, previous
    End If
  End If
  Set logStream = fso.OpenTextFile(logFile, 8, True)
  If Err.Number = 0 Then
    logStream.WriteLine FormatDateTime(Now, 3) & " " & text
    logStream.Close
  End If
  Err.Clear
  On Error GoTo 0
End Sub

On Error Resume Next
libDir = shell.RegRead(protocolKey & "\DshWinNotifyLibDir")
dataDir = shell.RegRead(protocolKey & "\DshWinNotifyDataDir")
targetExe = shell.RegRead(protocolKey & "\TargetExecutable")
If WScript.Arguments.Count > 0 Then uri = CStr(WScript.Arguments(0))
On Error GoTo 0

If dataDir = "" And libDir <> "" Then dataDir = fso.GetParentFolderName(libDir)
If dataDir <> "" Then logFile = dataDir & "\launcher.log"
uriLen = Len(uri)
queryPos = InStr(uri, "?")
idPos = InStr(1, uri, "id=", vbTextCompare)
baseMatch = False
If uriLen >= Len(protocolPrefix) Then
  If LCase(Left(uri, Len(protocolPrefix))) = LCase(protocolPrefix) Then baseMatch = True
End If
WriteLog "received args=" & WScript.Arguments.Count & " targetExe=" & (targetExe <> "") & " len=" & uriLen & " base=" & baseMatch & " q=" & queryPos & " id=" & idPos

If libDir = "" Or Not fso.FileExists(libDir & "\focus-window.ps1") Then
  WriteLog "focus=missing-helper"
  WScript.Quit 3
End If

If baseMatch Then
  If idPos > 0 Then
    token = Mid(uri, idPos + 3)
    amp = InStr(token, "&")
    If amp > 0 Then token = Left(token, amp - 1)
    If Len(token) = 36 Then
      hex = "0123456789abcdef"
      valid = True
      For i = 1 To Len(token)
        ch = LCase(Mid(token, i, 1))
        If InStr(1, hex, ch, 1) = 0 Then
          valid = False
          Exit For
        End If
      Next
      If Not valid Then token = ""
    Else
      token = ""
    End If
  End If
End If

If token <> "" Then
  tokenId = LCase(Left(token, 8))
  WriteLog "uri=attention token=valid id=" & tokenId
  If dataDir = "" Then
    WriteLog "queue=fail reason=no-data-dir id=" & tokenId
  Else
    queueDir = dataDir & "\attention-clicks"
    On Error Resume Next
    If Not fso.FolderExists(dataDir) Then fso.CreateFolder(dataDir)
    If Not fso.FolderExists(queueDir) Then fso.CreateFolder(queueDir)
    If Err.Number <> 0 Then
      WriteLog "queue=fail reason=cannot-create-dir id=" & tokenId
      Err.Clear
    Else
      clickFile = queueDir & "\" & LCase(token) & ".txt"
      tempFile = clickFile & ".tmp"
      If fso.FileExists(clickFile) Then
        WriteLog "queue=already-present id=" & tokenId
      Else
        Set stream = fso.CreateTextFile(tempFile, True)
        If Err.Number = 0 Then
          stream.WriteLine token
          stream.Close
          fso.MoveFile tempFile, clickFile
        End If
        If Err.Number <> 0 Then
          WriteLog "queue=fail reason=write-error id=" & tokenId & " err=" & Err.Number
          If fso.FileExists(tempFile) Then fso.DeleteFile tempFile, True
          Err.Clear
        Else
          WriteLog "queue=ok id=" & tokenId
        End If
      End If
    End If
    On Error GoTo 0
  End If
Else
  If Len(uri) > Len("dsh-task-toast-summary://attention") Then
    WriteLog "uri=attention token=invalid"
  Else
    WriteLog "uri=other"
  End If
End If

script = libDir & "\focus-window.ps1"
psExe = shell.ExpandEnvironmentStrings("%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe")
If Not fso.FileExists(psExe) Then
  WriteLog "focus=fail reason=no-powershell"
  WScript.Quit 4
End If

command = qt & psExe & qt & " -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File " & qt & script & qt
If targetExe <> "" Then
  command = command & " -TargetExecutable " & qt & targetExe & qt
End If
On Error Resume Next
shell.Run command, 0, False
If Err.Number <> 0 Then
  WriteLog "focus=launch-failed err=" & Err.Number
  Err.Clear
Else
  WriteLog "focus=launched"
End If
On Error GoTo 0
