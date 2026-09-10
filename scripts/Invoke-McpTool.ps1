#Requires -Version 5.1
<#
.SYNOPSIS
    Calls one MCP tool on the seo-automation server from PowerShell, with the
    bearer token read interactively and never stored.

.DESCRIPTION
    A companion to Validate-McpProtocol.ps1 for the local functional integration
    test (HANDOFF.md 40). That script proves the protocol; this one drives the
    application through it, one tool per invocation, so that every step of the
    test is a separate deliberate act with its own output to read.

    THE TOKEN
    As in the validator, there is deliberately no -Token parameter: a parameter
    would put the credential in PowerShell history, in any session transcript,
    and in the process command line. It is read with Read-Host -AsSecureString,
    converted inside a try/finally that zeroes the unmanaged buffer, and dropped
    when the call returns. It is never printed and never written to a file.

    THREE TIERS OF CONSENT
    The tool being called decides which switch you must also pass. The tiers are
    not advisory: the call is refused without the matching switch.

      read-only         check_readiness, get_run_status, inspect_workbook,
                        download_output                         -- no switch
      prepare           upload_workbook, create_run_plan,
                        approve_run_plan                        -- -AllowPrepare
      execution gate    start_pilot, start_batch, resume_run,
                        approve_pilot                           -- -AllowExecutionGate

    The third tier exists because those four are the operations that make work
    eligible to run. `start_pilot` does not open a browser itself, but the row it
    writes to the durable queue is executable by the next worker that claims it,
    and nothing on the MCP surface can stand that row down again. A switch is a
    poor safety mechanism against a determined mistake; it is a good one against
    an absent-minded arrow-up.

.PARAMETER Tool
    The tool name.

.PARAMETER Arguments
    A hashtable of tool arguments. Every schema is strict, so an unknown key is
    rejected by the server rather than ignored.

.PARAMETER ArgumentsJson
    The arguments as a JSON string, for values awkward to express as a hashtable
    (a base64 workbook, for one). Mutually exclusive with -Arguments.

.PARAMETER Endpoint
    Defaults to the loopback bring-up address.

.PARAMETER OutFile
    Writes the tool's JSON result to a file instead of the console. Use it for
    results you need to read fields out of later, such as a workbook id or a
    plan hash.

.EXAMPLE
    .\Invoke-McpTool.ps1 -Tool check_readiness

.EXAMPLE
    .\Invoke-McpTool.ps1 -Tool get_run_status -Arguments @{ jobId = 'job-123' }

.NOTES
    Exit code 0 when the tool succeeded, 1 when the server refused it, 2 when
    the call could not be made.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Tool,
    [hashtable] $Arguments,
    [string]    $ArgumentsJson,
    [string]    $Endpoint = 'http://127.0.0.1:3000/mcp',
    [string]    $OutFile,
    [switch]    $AllowPrepare,
    [switch]    $AllowExecutionGate,
    [int]       $TimeoutSeconds = 60
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$READ_ONLY = @('check_readiness', 'get_run_status', 'inspect_workbook', 'download_output')
$PREPARE   = @('upload_workbook', 'create_run_plan', 'approve_run_plan')
$GATE      = @('start_pilot', 'start_batch', 'resume_run', 'approve_pilot')

if ($READ_ONLY -notcontains $Tool -and $PREPARE -notcontains $Tool -and $GATE -notcontains $Tool) {
    Write-Host "FATAL: '$Tool' is not one of the eleven approved tools." -ForegroundColor Red
    exit 2
}
if ($PREPARE -contains $Tool -and -not $AllowPrepare) {
    Write-Host "REFUSED: $Tool changes stored state. Re-run with -AllowPrepare." -ForegroundColor Yellow
    exit 2
}
if ($GATE -contains $Tool -and -not $AllowExecutionGate) {
    Write-Host "REFUSED: $Tool makes work eligible to execute." -ForegroundColor Yellow
    Write-Host "         Re-run with -AllowExecutionGate, and only with the worker stopped." -ForegroundColor DarkYellow
    exit 2
}
if ($PSBoundParameters.ContainsKey('Arguments') -and $PSBoundParameters.ContainsKey('ArgumentsJson')) {
    Write-Host 'FATAL: pass -Arguments or -ArgumentsJson, not both.' -ForegroundColor Red
    exit 2
}

if ($GATE -contains $Tool) {
    Write-Host ''
    Write-Host "  $Tool queues work. It does not execute it -- a worker must claim the job --" -ForegroundColor Yellow
    Write-Host '  but a queued row is executable by the next worker that claims it, and no' -ForegroundColor Yellow
    Write-Host '  MCP tool can cancel it. Confirm the worker is stopped before continuing.' -ForegroundColor Yellow
    Write-Host ''
}

# --- arguments --------------------------------------------------------------

if ($PSBoundParameters.ContainsKey('ArgumentsJson')) {
    $argumentJson = $ArgumentsJson
}
elseif ($PSBoundParameters.ContainsKey('Arguments')) {
    $argumentJson = $Arguments | ConvertTo-Json -Depth 12 -Compress
}
else {
    $argumentJson = '{}'
}
try { $null = $argumentJson | ConvertFrom-Json }
catch {
    Write-Host 'FATAL: the arguments are not valid JSON.' -ForegroundColor Red
    exit 2
}

# --- credential -------------------------------------------------------------

Write-Host ''
$secure = Read-Host -Prompt 'Bearer token (input is hidden and is never stored)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try   { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }

if ([string]::IsNullOrWhiteSpace($token)) {
    Write-Host 'FATAL: no token was entered.' -ForegroundColor Red
    exit 2
}
if ($token -match '^\s*Bearer\s+') { $token = ($token -replace '^\s*Bearer\s+', '') }
$token = $token.Trim()

# --- call -------------------------------------------------------------------

$body = @{
    jsonrpc = '2.0'
    id      = 1
    method  = 'tools/call'
    params  = @{ name = $Tool }
} | ConvertTo-Json -Depth 4 -Compress
# The arguments are spliced in as raw JSON rather than converted, so a base64
# payload is not reshaped by PowerShell's serializer on the way through.
$body = $body -replace '"name":"' + [regex]::Escape($Tool) + '"', ('"name":"' + $Tool + '","arguments":' + $argumentJson)

$client = $null
try {
    if (-not ('System.Net.Http.HttpClient' -as [type])) { Add-Type -AssemblyName System.Net.Http }
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds($TimeoutSeconds)

    $request = New-Object System.Net.Http.HttpRequestMessage(
        [System.Net.Http.HttpMethod]::Post, (New-Object System.Uri($Endpoint)))
    $request.Content = New-Object System.Net.Http.StringContent(
        $body, [System.Text.Encoding]::UTF8, 'application/json')
    $request.Headers.TryAddWithoutValidation('Accept', 'application/json, text/event-stream') | Out-Null
    $request.Headers.TryAddWithoutValidation('Authorization', "Bearer $token") | Out-Null

    $response = $client.SendAsync($request).GetAwaiter().GetResult()
    $raw = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    $status = [int]$response.StatusCode
}
catch {
    # Only the exception type. An exception object can carry the request message,
    # and the request message carries the Authorization header.
    Write-Host "FATAL: the call could not be made ($($_.Exception.GetType().Name))." -ForegroundColor Red
    Write-Host '       Is the MCP server listening on the endpoint above?' -ForegroundColor DarkGray
    $token = $null
    exit 2
}
finally {
    $token = $null
    if ($null -ne $client) { $client.Dispose() }
    [System.GC]::Collect()
}

if ($status -ne 200) {
    Write-Host "HTTP $status" -ForegroundColor Red
    Write-Host $raw
    exit 1
}

# A successful call arrives as Server-Sent Events.
$payload = $null
foreach ($line in ($raw -split "`n")) {
    $trimmed = $line.TrimEnd("`r")
    if ($trimmed.StartsWith('data:')) { $payload = $trimmed.Substring(5).Trim(); break }
}
if (-not $payload) {
    Write-Host 'FATAL: no JSON-RPC payload in the response.' -ForegroundColor Red
    exit 2
}

$envelope = $payload | ConvertFrom-Json
if ($envelope.PSObject.Properties.Name -contains 'error') {
    Write-Host 'JSON-RPC error:' -ForegroundColor Red
    $envelope.error | ConvertTo-Json -Depth 8
    exit 1
}

$text = $envelope.result.content[0].text
$isError = ($envelope.result.PSObject.Properties.Name -contains 'isError') -and [bool]$envelope.result.isError

if ($OutFile) {
    $text | Set-Content -LiteralPath $OutFile -Encoding utf8
    Write-Host "Result written to the file you named." -ForegroundColor DarkGray
}
else {
    Write-Host $text
}

if ($isError) {
    Write-Host ''
    Write-Host 'The server REFUSED this call. The category and code above say why.' -ForegroundColor Yellow
    exit 1
}
exit 0
