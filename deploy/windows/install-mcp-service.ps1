<#
.SYNOPSIS
    Prepares (and, only with -Install, registers) the SEO Automation MCP/API
    Windows service, hosted by the WinSW service wrapper.

.DESCRIPTION
    DRY RUN BY DEFAULT. Without -Install this script validates every input and
    writes the service definition it would register, changing no system state.

    WHY A WRAPPER IS NOT OPTIONAL

    A Windows service binary must connect to the Service Control Manager by
    calling StartServiceCtrlDispatcher within roughly 30 seconds of launch.
    node.exe is a console program and never does. Pointing "sc.exe create"
    straight at node.exe therefore produces a service that registers cleanly and
    then fails every start with error 1053 -- which the earlier version of this
    script did. WinSW is a supported, widely deployed host that speaks the SCM
    protocol and supervises the child process.

    WinSW is NOT vendored here. Download it yourself, verify its hash against
    the release page, and pass -WinswExe. A service host is exactly the kind of
    binary that should not arrive as an unverified blob inside someone else's
    repository.

    ACCOUNTS AND PASSWORDS

    -ServiceAccount takes any account. Built-in accounts (LocalSystem,
    "NT AUTHORITY\NetworkService", "NT AUTHORITY\LocalService") need no
    password. A domain or local user does, and by default this script does NOT
    write it to disk: it registers the service and prints the one command that
    sets the password afterwards. Pass -EmbedPasswordInDefinition only if you
    accept a credential at rest in the definition file, which is then ACLed to
    Administrators and the service account alone.

    APPLICATION CODE AND RUNTIME STORAGE ARE SEPARATE

    -ApplicationRoot holds the built code and is read-only to the service.
    -WorkspaceRoot holds the queue database, artifacts, outputs and browser
    profiles, and the service needs full control of it. The script refuses a
    workspace nested inside the application root: they have different lifecycles
    and different ACLs, and a storage root inside a git working tree is one
    "git clean -xdf" away from being deleted.

    SECRETS

    No secret is read, written or echoed by this script. The path to the
    protected secret file is set as a PER-SERVICE environment variable inside
    the service definition, not machine-wide with setx -- the previous version
    printed a setx line and then skipped it at install time, leaving the service
    unable to find its secret at all.

.PARAMETER Install
    Actually register the service. Omit for a dry run.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $ApplicationRoot,

    [Parameter(Mandatory = $true)]
    [string] $WorkspaceRoot,

    [Parameter(Mandatory = $true)]
    [string] $ConfigPath,

    [Parameter(Mandatory = $true)]
    [string] $SecretsFile,

    [Parameter(Mandatory = $true)]
    [string] $WinswExe,

    [Parameter(Mandatory = $true)]
    [string] $ServiceAccount,

    [securestring] $ServiceAccountPassword,

    [switch] $EmbedPasswordInDefinition,

    [string] $ServiceRoot,

    [string] $ServiceName = 'SeoAutomationMcp',

    [string] $DisplayName = 'SEO Automation MCP API',

    [string] $NodeExe = 'node.exe',

    [string] $LogDirectory,

    [switch] $Install
)

$ErrorActionPreference = 'Stop'

function Assert-Path([string] $Path, [string] $Label) {
    if (-not (Test-Path -LiteralPath $Path)) { throw "$Label not found: $Path" }
}

function Resolve-Full([string] $Path) { (Resolve-Path -LiteralPath $Path).Path }

function Test-Nested([string] $Child, [string] $Parent) {
    $c = [IO.Path]::GetFullPath($Child).TrimEnd('\') + '\'
    $p = [IO.Path]::GetFullPath($Parent).TrimEnd('\') + '\'
    return $c.StartsWith($p, [StringComparison]::OrdinalIgnoreCase)
}

$builtinAccounts = @('LocalSystem', 'NT AUTHORITY\NetworkService', 'NT AUTHORITY\LocalService')
$isBuiltinAccount = $builtinAccounts -contains $ServiceAccount

Assert-Path $ApplicationRoot 'ApplicationRoot'
Assert-Path $WorkspaceRoot   'WorkspaceRoot'
Assert-Path $ConfigPath      'ConfigPath'
Assert-Path $SecretsFile     'SecretsFile'
Assert-Path $WinswExe        'WinswExe'

$resolvedApp       = Resolve-Full $ApplicationRoot
$resolvedWorkspace = Resolve-Full $WorkspaceRoot
$resolvedConfig    = Resolve-Full $ConfigPath
$resolvedSecrets   = Resolve-Full $SecretsFile
$resolvedWinsw     = Resolve-Full $WinswExe

if (-not $ServiceRoot)   { $ServiceRoot   = Join-Path $resolvedWorkspace 'service' }
if (-not $LogDirectory)  { $LogDirectory  = Join-Path $resolvedWorkspace 'logs' }

$entryPoint = Join-Path $resolvedApp '.build\src\transport\mcp\main.js'
Assert-Path $entryPoint 'Built MCP entry point (run "npm run build" first)'

# Storage must not live inside the code. Different lifecycle, different ACL, and
# a workspace inside a working tree is destroyed by an ordinary "git clean".
if (Test-Nested $resolvedWorkspace $resolvedApp) {
    throw "WorkspaceRoot is inside ApplicationRoot ($resolvedWorkspace). Runtime storage must be separate from application code."
}
# The application refuses a secret file inside the working tree at load time.
# Refusing here means the mistake is caught before a service is built around it.
if (Test-Nested $resolvedSecrets $resolvedApp) {
    throw "SecretsFile is inside ApplicationRoot ($resolvedSecrets). Keep it outside the working tree so it cannot be committed."
}
if (Test-Nested $resolvedConfig $resolvedApp) {
    Write-Warning "ConfigPath is inside ApplicationRoot. It will be overwritten by the next release unpack; consider placing it beside the workspace."
}

if (-not $isBuiltinAccount -and -not $ServiceAccountPassword -and $Install) {
    Write-Warning "No -ServiceAccountPassword supplied. The service will be registered but cannot start until the password is set (the command is printed at the end)."
}
if ($EmbedPasswordInDefinition -and -not $ServiceAccountPassword) {
    throw "-EmbedPasswordInDefinition requires -ServiceAccountPassword."
}

$nodeCommand = Get-Command $NodeExe -ErrorAction SilentlyContinue
if (-not $nodeCommand) { throw "Could not resolve $NodeExe on PATH. Pass -NodeExe with a full path." }
$nodePath = $nodeCommand.Source

# WinSW binds a definition to a host by filename: <name>.exe reads <name>.xml
# sitting beside it.
$hostExe        = Join-Path $ServiceRoot "$ServiceName.exe"
$definitionPath = Join-Path $ServiceRoot "$ServiceName.xml"

$accountElement = if ($isBuiltinAccount) {
    "  <serviceaccount>`n    <username>$ServiceAccount</username>`n  </serviceaccount>"
} elseif ($EmbedPasswordInDefinition) {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR(
        [Runtime.InteropServices.Marshal]::SecureStringToBSTR($ServiceAccountPassword))
    "  <serviceaccount>`n    <username>$ServiceAccount</username>`n    <password>$([Security.SecurityElement]::Escape($plain))</password>`n    <allowservicelogon>true</allowservicelogon>`n  </serviceaccount>"
} else {
    "  <serviceaccount>`n    <username>$ServiceAccount</username>`n    <allowservicelogon>true</allowservicelogon>`n  </serviceaccount>"
}

$definition = @"
<service>
  <id>$ServiceName</id>
  <name>$DisplayName</name>
  <description>Serves the SEO Citation Automation MCP endpoint on loopback. Runs no browser: queued jobs execute in the worker scheduled task, which needs an interactive desktop.</description>

  <executable>$nodePath</executable>
  <arguments>"$entryPoint" --config "$resolvedConfig"</arguments>
  <workingdirectory>$resolvedApp</workingdirectory>

  <startmode>Automatic</startmode>

  <!-- Bounded, increasing backoff: 30s, 120s, 600s, counter resetting after a
       day. A process failing on bad configuration must not retry twice a
       second, and a crash-looping service should be visibly stopped. -->
  <onfailure action="restart" delay="30 sec"/>
  <onfailure action="restart" delay="120 sec"/>
  <onfailure action="restart" delay="600 sec"/>
  <resetfailure>1 day</resetfailure>

  <!-- Per-service, not machine-wide: only this service needs the secret path,
       and setx would publish it to every process on the host. -->
  <env name="SEO_MCP_SECRETS_FILE" value="$resolvedSecrets"/>

  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
  <logpath>$LogDirectory</logpath>

$accountElement
</service>
"@

Write-Host ''
Write-Host 'SEO Automation MCP service definition' -ForegroundColor Cyan
Write-Host '-------------------------------------'
Write-Host ("  service name    : {0}" -f $ServiceName)
Write-Host ("  service account : {0}{1}" -f $ServiceAccount, $(if ($isBuiltinAccount) { ' (built-in; no password)' } else { '' }))
Write-Host ("  application root: {0}   (read + execute)" -f $resolvedApp)
Write-Host ("  workspace root  : {0}   (full control)" -f $resolvedWorkspace)
Write-Host ("  configuration   : {0}" -f $resolvedConfig)
Write-Host ("  secret file     : configured; path is written into the service definition, not echoed here")
Write-Host ("  service host    : {0}" -f $hostExe)
Write-Host ("  definition      : {0}" -f $definitionPath)
Write-Host ("  logs            : {0}" -f $LogDirectory)
Write-Host ("  password on disk: {0}" -f $(if ($EmbedPasswordInDefinition) { 'YES -- definition will be ACLed to Administrators and the service account' } else { 'no' }))
Write-Host ''
Write-Host 'Before installing, confirm:' -ForegroundColor Yellow
Write-Host '  - "npm run deploy:preflight" reports GO, with the two privacy attestations made by a human'
Write-Host ('  - {0} holds SeServiceLogonRight and full control of the workspace root' -f $ServiceAccount)
Write-Host '  - the secret file is ACLed to that account alone'
Write-Host '  - the worker is installed as a SCHEDULED TASK, not as a service (README.md)'
Write-Host '  - this shell is elevated'
Write-Host ''

if (-not $Install) {
    Write-Host 'DRY RUN -- the definition that would be written:' -ForegroundColor Green
    Write-Host ''
    Write-Host $definition
    Write-Host ''
    Write-Host 'Commands that would run:' -ForegroundColor Green
    Write-Host ("  New-Item -ItemType Directory -Force '{0}'" -f $ServiceRoot)
    Write-Host ("  Copy-Item '{0}' '{1}'" -f $resolvedWinsw, $hostExe)
    Write-Host ("  Set-Content '{0}' <definition above>" -f $definitionPath)
    Write-Host ("  & '{0}' install" -f $hostExe)
    Write-Host ''
    Write-Host 'DRY RUN. Nothing was changed. Re-run with -Install to register the service.' -ForegroundColor Green
    return
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not (New-Object Security.Principal.WindowsPrincipal $identity).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Registering a service requires an elevated shell.'
}
if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
    throw "Service $ServiceName already exists. Remove it deliberately before recreating it."
}

New-Item -ItemType Directory -Force -Path $ServiceRoot   | Out-Null
New-Item -ItemType Directory -Force -Path $LogDirectory  | Out-Null
Copy-Item -LiteralPath $resolvedWinsw -Destination $hostExe -Force
Set-Content -LiteralPath $definitionPath -Value $definition -Encoding UTF8

if ($EmbedPasswordInDefinition) {
    # A credential at rest is only acceptable behind an explicit ACL.
    & icacls.exe $definitionPath /inheritance:r | Out-Null
    & icacls.exe $definitionPath /grant "*S-1-5-32-544:(R)" | Out-Null
    & icacls.exe $definitionPath /grant ("{0}:(R)" -f $ServiceAccount) | Out-Null
    Write-Host ('Definition ACLed to Administrators and {0}.' -f $ServiceAccount) -ForegroundColor Yellow
}

& $hostExe install
if ($LASTEXITCODE -ne 0) { throw "WinSW install failed with exit code $LASTEXITCODE" }

Write-Host ''
Write-Host ('Service {0} registered and set to start automatically. It has NOT been started.' -f $ServiceName) -ForegroundColor Green
if (-not $isBuiltinAccount -and -not $EmbedPasswordInDefinition) {
    Write-Host ''
    Write-Host 'Set the account password before starting (it is not stored by this script):' -ForegroundColor Yellow
    Write-Host ('  sc.exe config {0} obj= "{1}" password= "<password>"' -f $ServiceName, $ServiceAccount)
    Write-Host '  ...or set it in services.msc, which keeps it off the command line entirely.'
}
Write-Host ''
Write-Host ('Start it deliberately with: Start-Service {0}' -f $ServiceName)
