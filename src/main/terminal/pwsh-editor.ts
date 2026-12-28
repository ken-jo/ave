// Windows PSReadLine does not promise bracketed paste. Trigger its unbound F12 only at an
// attested empty prompt. The line and the one-shot commit never travel as console keys.
// Windows verifies the server process before any proof goes to the pipe. The host only
// accepts the fresh ticket from its own authenticated prompt, never the terminal nonce.
export function pwshEditorHooks(hostPid: number): string {
  return String.raw`
$global:__ave_editor = $false
if ($IsWindows -and $PSVersionTable.PSVersion.Major -ge 7 -and $ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {
  try {
    if (-not (Get-PSReadLineKeyHandler -Chord F12 -ErrorAction Stop) -and (Get-PSReadLineKeyHandler -Chord Enter -ErrorAction Stop).Function -eq 'AcceptLine') {
      Set-PSReadLineKeyHandler -Chord F12 -BriefDescription AveCommand -ErrorAction Stop -ScriptBlock {
        $ErrorActionPreference = 'Stop'
        $ticket = $global:__ave_ticket
        if (-not $ticket) { return }
        $pipe = $null
        $pending = $false
        $accepted = $false
        try {
          $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', "ave-editor-$PID-$global:__ave_prompt", [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::Asynchronous, [Security.Principal.TokenImpersonationLevel]::Identification)
          $pipe.Connect(100)
          if (-not ('AveEditorNative' -as [type])) {
            Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class AveEditorNative {
  [DllImport("kernel32.dll")] public static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle handle, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetConsoleProcessList([Out] uint[] ids, uint max);
}
'@
          }
          $server = [uint32]0
          if (-not [AveEditorNative]::GetNamedPipeServerProcessId($pipe.SafePipeHandle, [ref]$server) -or $server -ne HOST_PID) { return }
          $global:__ave_ticket = $null
          $utf = [Text.UTF8Encoding]::new($false, $true)
          $reader = [IO.StreamReader]::new($pipe, $utf)
          $writer = [IO.StreamWriter]::new($pipe, $utf)
          $writer.AutoFlush = $true
          $writer.NewLine = [string][char]10
          function Read-EditorReply {
            $read = $reader.ReadLineAsync()
            if (-not $read.Wait(4000)) { throw 'timeout' }
            $read.Result
          }
          function Test-EditorTarget([string]$expected) {
            $line = $null; $cursor = 0
            [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
            $ids = [uint32[]]::new(2)
            $loc = $executionContext.SessionState.Path.CurrentLocation
            [AveEditorNative]::GetConsoleProcessList($ids,2) -eq 1 -and $ids[0] -eq $PID -and
              $loc.Provider.Name -eq 'FileSystem' -and $loc.ProviderPath -ceq $global:__ave_dir -and
              [Environment]::CurrentDirectory -ceq $global:__ave_dir -and
              [string]::Equals($line,$expected,[StringComparison]::Ordinal) -and $cursor -eq $expected.Length
          }
          if (-not (Test-EditorTarget '')) { return }
          $writer.WriteLine($ticket)
          $payload = Read-EditorReply
          if (-not $payload -or -not (Test-EditorTarget '')) { return }
          $command = $utf.GetString([Convert]::FromBase64String($payload))
          $tokens = $null; $errors = $null
          $ast = [Management.Automation.Language.Parser]::ParseInput($command, [ref]$tokens, [ref]$errors)
          $invocation = $ast.EndBlock.Statements[0].PipelineElements[0]
          $cmdlet = $ExecutionContext.InvokeCommand.GetCommand($invocation.GetCommandName(), [Management.Automation.CommandTypes]::All)
          if ($errors.Count -ne 0 -or $ast.EndBlock.Statements.Count -ne 1 -or $ast.EndBlock.Statements[0].PipelineElements.Count -ne 1 -or
            $cmdlet.CommandType -ne 'Cmdlet' -or $cmdlet.ModuleName -notin @('Microsoft.PowerShell.Management','Microsoft.PowerShell.Utility','Microsoft.PowerShell.Core')) { return }
          $pending = $true
          [Microsoft.PowerShell.PSConsoleReadLine]::Insert($command)
          if (-not (Test-EditorTarget $command)) { return }
          $writer.WriteLine($payload)
          if ((Read-EditorReply) -cne 'accept' -or -not (Test-EditorTarget $command)) { return }
          [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
          $accepted = $true
          $pending = $false
          [Console]::Write("$([char]27)]133;C;cmdline_url=$(__ave_encode $command);$global:__ave_nonce$([char]7)")
        } catch {
        } finally {
          if ($pipe) { $pipe.Dispose() }
          if ($pending) { [Microsoft.PowerShell.PSConsoleReadLine]::RevertLine() }
          if (-not $accepted -and -not $global:__ave_ticket) { [Microsoft.PowerShell.PSConsoleReadLine]::InvokePrompt() }
        }
      }
      $global:__ave_editor = $true
    }
  } catch { }
}
`.replace("HOST_PID", String(hostPid));
}
