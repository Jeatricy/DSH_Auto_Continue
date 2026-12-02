# Run from Windows PowerShell or pwsh in the DSH Desktop shell.
[CmdletBinding()]
param([switch]$Installed)
$ErrorActionPreference = 'Stop'
if (!$env:DSH_NODE_EXECUTABLE -or !$env:DSH_INSTALL_DIR) {
    throw 'Set DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR to the DSH Desktop runtime and CLI package.'
}
$start = [Diagnostics.ProcessStartInfo]::new($env:DSH_NODE_EXECUTABLE)
$start.WorkingDirectory = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$start.Arguments = 'test/integration.cjs'
if ($Installed) { $start.Arguments += ' --installed' }
$start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
$start.UseShellExecute = $false
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$process = [Diagnostics.Process]::Start($start)
try {
    $stderr = $process.StandardError.ReadToEndAsync()
    $stdout = $process.StandardOutput.ReadToEndAsync()
    if (!$process.WaitForExit(30000)) {
        $process.Kill()
        throw 'Offline integration test exceeded 30 real seconds.'
    }
    [Console]::Out.Write($stdout.Result)
    [Console]::Error.Write($stderr.Result)
    exit $process.ExitCode
} finally {
    $process.Dispose()
}
