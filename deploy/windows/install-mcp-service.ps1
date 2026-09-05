<#
.SYNOPSIS
    Prepares (and, only with -Install, registers) the SEO Automation MCP/API
    Windows service.

.DESCRIPTION
    DRY RUN BY DEFAULT. Without -Install this script validates its inputs and
    prints the exact commands it would run, changing nothing. Phase 5A does not
    authorize passing -Install.

    This service runs the MCP/API process only. It never launches a browser, so
    Session 0 isolation does not affect it. The worker, which does launch headed
    Chrome, must NOT be installed as a service -- see README.md and
    install-worker-task.ps1.

    No secret appears in this file or in anything it writes. Secrets are supplied
    through SEO_MCP_SECRETS_FILE or through environment variables referenced from
    the runtime configuration as ${env:NAME}.

.PARAMETER Install
    Actually register the service. Omit for a dry run.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $ApplicationRoot,

    [Parameter(Mandatory = $true)]
    [string] $ConfigPath,

    [Parameter(Mandatory = $true)]
    [string] $ServiceAccount,

    [string] $ServiceName = 'SeoAutomationMcp',

    [string] $DisplayName = 'SEO Automation MCP API',

    [string] $NodeExe = 'node.exe',

    [string] $SecretsFile,

    [switch] $Install
)

$ErrorActionPreference = 'Stop'

function Assert-Path([string] $Path, [string] $Label) {
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "$Label not found: $Path"
    }
}

Assert-Path $ApplicationRoot 'ApplicationRoot'
Assert-Path $ConfigPath 'ConfigPath'

$entryPoint = Join-Path $ApplicationRoot '.build\src\transport\mcp\main.js'
Assert-Path $entryPoint 'Built MCP entry point (run "npm run build" first)'

# The secret file must live outside the working tree. The application refuses one
# inside it at load time; refusing here as well means the mistake is caught
# before a service is registered around it, not after.
if ($SecretsFile) {
    Assert-Path $SecretsFile 'SecretsFile'
    $resolvedSecrets = (Resolve-Path -LiteralPath $SecretsFile).Path
    $resolvedRoot = (Resolve-Path -LiteralPath $ApplicationRoot).Path
    if ($resolvedSecrets.StartsWith($resolvedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "SecretsFile is inside the application directory: $resolvedSecrets. Keep it outside the working tree so it cannot be committed."
    }
}

$nodePath = (Get-Command $NodeExe -ErrorAction SilentlyContinue)
if (-not $nodePath) { throw "Could not resolve $NodeExe on PATH. Pass -NodeExe with a full path." }

# sc.exe binPath wants one quoted string. The arguments carry no secret: a config
# path and a flag.
$binaryPath = '"{0}" "{1}" --config "{2}"' -f $nodePath.Source, $entryPoint, (Resolve-Path -LiteralPath $ConfigPath).Path

$commands = @(
    ('sc.exe create {0} binPath= "{1}" start= auto obj= "{2}" DisplayName= "{3}"' -f $ServiceName, $binaryPath, $ServiceAccount, $DisplayName),
    ('sc.exe description {0} "Serves the SEO Citation Automation MCP endpoint on loopback. Runs no browser. Queued jobs execute in the worker task."' -f $ServiceName),
    # Bounded, increasing backoff: 30s, then 120s, then 600s, counter resetting
    # after a day. A process failing on bad configuration must not retry twice a
    # second, and a crash-looping service should be visibly stopped.
    ('sc.exe failure {0} reset= 86400 actions= restart/30000/restart/120000/restart/600000' -f $ServiceName),
    ('sc.exe failureflag {0} 1' -f $ServiceName)
)

if ($SecretsFile) {
    $commands += ('setx /M SEO_MCP_SECRETS_FILE "{0}"   # or set it per-service in the registry Environment value' -f (Resolve-Path -LiteralPath $SecretsFile).Path)
}

Write-Host ''
Write-Host 'SEO Automation MCP service definition' -ForegroundColor Cyan
Write-Host '-------------------------------------'
Write-Host ("  service account : {0}" -f $ServiceAccount)
Write-Host ("  application root: {0}" -f (Resolve-Path -LiteralPath $ApplicationRoot).Path)
Write-Host ("  configuration   : {0}" -f (Resolve-Path -LiteralPath $ConfigPath).Path)
Write-Host ("  secrets file    : {0}" -f $(if ($SecretsFile) { 'configured (path not echoed to avoid it reaching scrollback)' } else { 'none' }))
Write-Host ''
Write-Host 'Before installing, confirm:' -ForegroundColor Yellow
Write-Host '  - "npm run deploy:preflight" reports GO'
Write-Host ('  - {0} holds SeServiceLogonRight and full control of the storage root' -f $ServiceAccount)
Write-Host '  - the secret file is ACLed to that account alone'
Write-Host '  - the worker is installed as a SCHEDULED TASK, not as a service (README.md)'
Write-Host ''

foreach ($command in $commands) { Write-Host "  $command" }
Write-Host ''

if (-not $Install) {
    Write-Host 'DRY RUN. Nothing was changed. Re-run with -Install to register the service.' -ForegroundColor Green
    return
}

if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
    throw "Service $ServiceName already exists. Remove it deliberately before recreating it."
}

foreach ($command in $commands) {
    if ($command -like 'setx*') { continue }
    Write-Host "RUN: $command"
    cmd.exe /c $command | Write-Host
    if ($LASTEXITCODE -ne 0) { throw "Command failed with exit code $LASTEXITCODE" }
}

Write-Host ''
Write-Host ('Service {0} registered and set to start automatically. It has NOT been started.' -f $ServiceName) -ForegroundColor Green
Write-Host ('Start it deliberately with: Start-Service {0}' -f $ServiceName)
