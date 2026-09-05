<#
.SYNOPSIS
    Prepares (and, only with -Install, registers) the SEO Automation worker as a
    Task Scheduler task in a logged-on interactive session.

.DESCRIPTION
    DRY RUN BY DEFAULT. Without -Install this script validates its inputs and
    prints what it would register, changing nothing. Phase 5A does not authorize
    passing -Install.

    A SCHEDULED TASK, NOT A SERVICE, AND DELIBERATELY SO.

    The worker launches headed Chrome against manually authenticated browser
    profiles. Windows services run in Session 0, which has no interactive
    desktop, so a service-hosted worker would fail at the first browser launch --
    or, worse, hang at a stage that has already submitted a prompt, and a
    submitted prompt is never resubmitted.

    The task therefore runs with LogonType = Interactive and
    "Run only when user is logged on". The machine needs a logged-on session;
    a locked screen is fine, a signed-out machine is not. See README.md.

.PARAMETER Install
    Actually register the task. Omit for a dry run.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $ApplicationRoot,

    [Parameter(Mandatory = $true)]
    [string] $ConfigPath,

    [Parameter(Mandatory = $true)]
    [string] $InteractiveAccount,

    [string] $TaskName = 'SeoAutomationWorker',

    [string] $NodeExe = 'node.exe',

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

$entryPoint = Join-Path $ApplicationRoot '.build\src\worker\main.js'
Assert-Path $entryPoint 'Built worker entry point (run "npm run build" first)'

$nodePath = (Get-Command $NodeExe -ErrorAction SilentlyContinue)
if (-not $nodePath) { throw "Could not resolve $NodeExe on PATH. Pass -NodeExe with a full path." }

$resolvedRoot = (Resolve-Path -LiteralPath $ApplicationRoot).Path
$resolvedConfig = (Resolve-Path -LiteralPath $ConfigPath).Path

Write-Host ''
Write-Host 'SEO Automation worker scheduled task' -ForegroundColor Cyan
Write-Host '------------------------------------'
Write-Host ("  interactive account: {0}" -f $InteractiveAccount)
Write-Host ("  application root   : {0}" -f $resolvedRoot)
Write-Host ("  configuration      : {0}" -f $resolvedConfig)
Write-Host ("  command            : {0} {1} --config {2}" -f $nodePath.Source, $entryPoint, $resolvedConfig)
Write-Host ''
Write-Host 'Task settings:' -ForegroundColor Cyan
Write-Host '  trigger        : at logon of the interactive account'
Write-Host '  logon type     : Interactive (run only when the user is logged on)'
Write-Host '  restart        : 3 attempts, 5 minutes apart'
Write-Host '  execution limit: none -- a thirty-row batch runs for hours, and a task'
Write-Host '                   killed at an arbitrary boundary is the crash the'
Write-Host '                   recovery path has to treat as REVIEW_REQUIRED'
Write-Host '  battery        : does not stop on battery, does not require AC'
Write-Host ''
Write-Host 'Confirm before installing:' -ForegroundColor Yellow
Write-Host ('  - {0} is the account whose browser profiles were authenticated by hand' -f $InteractiveAccount)
Write-Host '  - the MCP service is installed separately (install-mcp-service.ps1)'
Write-Host '  - "npm run deploy:preflight" reports GO'
Write-Host '  - no profile lease is currently held'
Write-Host ''

if (-not $Install) {
    Write-Host 'DRY RUN. Nothing was changed. Re-run with -Install to register the task.' -ForegroundColor Green
    return
}

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    throw "Scheduled task $TaskName already exists. Remove it deliberately before recreating it."
}

$action = New-ScheduledTaskAction -Execute $nodePath.Source `
    -Argument ('"{0}" --config "{1}"' -f $entryPoint, $resolvedConfig) `
    -WorkingDirectory $resolvedRoot

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $InteractiveAccount

# Interactive, not ServiceAccount: the browser needs a desktop, and the profiles
# belong to this user.
$principal = New-ScheduledTaskPrincipal -UserId $InteractiveAccount -LogonType Interactive -RunLevel Limited

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 5) `
    -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable

Register-ScheduledTask -TaskName $TaskName `
    -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description 'Claims SEO citation benchmark jobs from the durable queue and executes them in headed Chrome. Requires a logged-on interactive session.' | Out-Null

Write-Host ''
Write-Host ('Task {0} registered. It has NOT been started.' -f $TaskName) -ForegroundColor Green
Write-Host ('Start it deliberately with: Start-ScheduledTask -TaskName {0}' -f $TaskName)
