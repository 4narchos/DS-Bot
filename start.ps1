#Requires -Version 5.1
# Forwards old usage to scripts/start.mjs. Plain (not an advanced) script: an advanced script
# evaluates parameter defaults in the caller's scope, where $PSScriptRoot is empty.
param(
    [string]$DataRoot = '',
    [switch]$PrepareOnly,
    [switch]$Dev
)

$arguments = @()
if ($DataRoot) { $arguments += @('--data-root', $DataRoot) }
if ($PrepareOnly) { $arguments += '--prepare-only' }
if ($Dev) { $arguments += '--dev' }
# 9009 when node is not on PATH, with a message from the shell command resolution.
& node (Join-Path $PSScriptRoot 'scripts/start.mjs') @arguments
exit $LASTEXITCODE
