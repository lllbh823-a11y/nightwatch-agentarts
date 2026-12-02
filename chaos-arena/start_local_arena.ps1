$ErrorActionPreference = 'Stop'
$arenaPython = Join-Path (Split-Path -Parent $PSScriptRoot) '.venv/Scripts/python.exe'
if (-not (Test-Path -LiteralPath $arenaPython)) {
    $arenaPython = 'python'
}
& $arenaPython -B (Join-Path $PSScriptRoot 'local_arena.py')
exit $LASTEXITCODE
