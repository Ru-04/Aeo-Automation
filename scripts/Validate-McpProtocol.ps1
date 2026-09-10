#Requires -Version 5.1
<#
.SYNOPSIS
    Validates the seo-automation MCP server's protocol surface over a live
    Streamable HTTP connection, without Claude Code and without a model.

.DESCRIPTION
    Proves that the remote MCP application answers the protocol correctly, that
    it advertises exactly the approved eleven-tool surface, and that the surface
    contains no browser, shell, filesystem or administrative capability.

    Everything this script does is read-only. It never uploads, approves,
    starts, resumes, downloads or modifies anything, it never launches Playwright
    or Chrome, and it writes nothing except the optional report you ask for by
    name.

    THE TOKEN
    There is deliberately no -Token parameter. A parameter would place the
    credential in the PowerShell command history, in any transcript of the
    session, and in the process command line where other users can read it. The
    token is read interactively into a SecureString instead, is never written to
    a file, never echoed, never logged, and is checked against every response
    body so that a server which reflected it back would fail the run.

.PARAMETER Endpoint
    The MCP endpoint. Defaults to the loopback bring-up address.

.PARAMETER ManifestPath
    The expected surface manifest. Defaults to mcp-surface-manifest.json beside
    this script. tests/mcp-surface-manifest.test.ts asserts that this file still
    matches the running code, so a tool added or reworded without updating it
    fails the unit suite rather than passing silently here.

.PARAMETER TimeoutSeconds
    Per-request ceiling for ordinary requests. Default 20.

.PARAMETER ReportPath
    Optional. Writes the sanitized PASS/FAIL result as JSON. Contains check
    names, outcomes and HTTP status codes only.

.EXAMPLE
    .\Validate-McpProtocol.ps1

.EXAMPLE
    .\Validate-McpProtocol.ps1 -Endpoint http://127.0.0.1:3000/mcp -ReportPath .\validation.json

.NOTES
    Exit code 0 when every check passes, 1 when any check fails, 2 when the run
    could not be completed.
#>
[CmdletBinding()]
param(
    [string] $Endpoint = 'http://127.0.0.1:3000/mcp',
    [string] $ManifestPath,
    [int]    $TimeoutSeconds = 20,
    [string] $ReportPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# State
# ---------------------------------------------------------------------------

$script:Checks       = New-Object System.Collections.ArrayList
$script:Token        = $null
$script:TokenEchoed  = $false
$script:PathLeak     = $false
$script:Client       = $null
$script:ShortClient  = $null

# Anything that looks like a local filesystem location. The MCP contract says no
# response carries one; this is how that claim gets tested rather than trusted.
#
# The drive-letter branch requires a non-alphanumeric character before the
# letter. Without that guard it matches the "p://" inside every "http://", and
# the JSON Schema dialect URI that tools/list legitimately carries would be
# reported as a disclosure.
$script:PathPattern = '(?:(?<![A-Za-z0-9])[A-Za-z]:[\\/])|(?:\\\\[A-Za-z0-9_.-]+\\)|(?:/(?:home|Users|var|etc|tmp)/)'

function Add-Check {
    param(
        [Parameter(Mandatory)][string] $Group,
        [Parameter(Mandatory)][string] $Name,
        [Parameter(Mandatory)][bool]   $Passed,
        [string] $Detail = ''
    )
    # $Detail is printed. Only ever pass values that are safe to display:
    # status codes, tool names, field names, fixed strings.
    [void]$script:Checks.Add([pscustomobject]@{
        Group  = $Group
        Name   = $Name
        Passed = $Passed
        Detail = $Detail
    })
}

function Write-Section {
    param([string] $Text)
    Write-Host ''
    Write-Host $Text -ForegroundColor Cyan
    Write-Host ('-' * $Text.Length) -ForegroundColor DarkGray
}

# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

function Initialize-HttpClients {
    if (-not ('System.Net.Http.HttpClient' -as [type])) {
        Add-Type -AssemblyName System.Net.Http
    }
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.AllowAutoRedirect = $false

    $script:Client = New-Object System.Net.Http.HttpClient($handler)
    $script:Client.Timeout = [TimeSpan]::FromSeconds($TimeoutSeconds)

    # A separate, deliberately impatient client. Used for the one request whose
    # defect is that it never returns, where a timeout is the failure signal
    # rather than an accident.
    $shortHandler = New-Object System.Net.Http.HttpClientHandler
    $shortHandler.AllowAutoRedirect = $false
    $script:ShortClient = New-Object System.Net.Http.HttpClient($shortHandler)
    $script:ShortClient.Timeout = [TimeSpan]::FromSeconds(6)
}

function Get-HeaderValue {
    param($Response, [string] $Name)
    $values = $null
    if ($Response.Headers.TryGetValues($Name, [ref]$values)) { return (@($values) -join ', ') }
    if ($null -ne $Response.Content -and $Response.Content.Headers.TryGetValues($Name, [ref]$values)) {
        return (@($values) -join ', ')
    }
    return ''
}

<#
    Sends one request and returns @{ Status; Body; WwwAuthenticate; Allow;
    ContentType; SessionId; TimedOut }.

    Every body passes the credential and path sentinels here, so no caller can
    forget to check, and no body is returned to the report.
#>
function Invoke-McpRequest {
    param(
        [string]    $Method = 'POST',
        [string]    $Uri,
        [string]    $Body,
        [hashtable] $Headers = @{},
        [ValidateSet('Real', 'None', 'Override')]
        [string]    $Auth = 'Real',
        [string]    $AuthOverride,
        [switch]    $Impatient,
        # Set only by the traversal probe, which deliberately SENDS a path and
        # is answered with a validation message quoting the value it refused.
        # Without this the sentinel would report the script's own input as a
        # server disclosure.
        [switch]    $SendsAPath
    )

    if (-not $Uri) { $Uri = $Endpoint }
    $request = New-Object System.Net.Http.HttpRequestMessage(
        (New-Object System.Net.Http.HttpMethod($Method)),
        (New-Object System.Uri($Uri))
    )

    if ($PSBoundParameters.ContainsKey('Body') -and $null -ne $Body) {
        $request.Content = New-Object System.Net.Http.StringContent(
            $Body, [System.Text.Encoding]::UTF8, 'application/json')
    }

    # Accept must list both types or the transport answers 406. Callers that are
    # testing that refusal override it.
    if (-not $Headers.ContainsKey('Accept')) {
        $request.Headers.TryAddWithoutValidation('Accept', 'application/json, text/event-stream') | Out-Null
    }

    switch ($Auth) {
        'Real'     { $request.Headers.TryAddWithoutValidation('Authorization', "Bearer $($script:Token)") | Out-Null }
        'Override' { $request.Headers.TryAddWithoutValidation('Authorization', $AuthOverride) | Out-Null }
        'None'     { }
    }

    foreach ($key in $Headers.Keys) {
        if ($key -eq 'Host') { $request.Headers.Host = $Headers[$key]; continue }
        $request.Headers.TryAddWithoutValidation($key, $Headers[$key]) | Out-Null
    }

    $client = if ($Impatient) { $script:ShortClient } else { $script:Client }

    try {
        $response = $client.SendAsync($request).GetAwaiter().GetResult()
    }
    catch [System.Management.Automation.MethodInvocationException] {
        # Surface only the exception type. An exception object can carry the
        # request message, and the request message carries the Authorization
        # header.
        $inner = $_.Exception.InnerException
        $isTimeout = $false
        while ($null -ne $inner) {
            if ($inner -is [System.Threading.Tasks.TaskCanceledException] -or
                $inner -is [System.TimeoutException]) { $isTimeout = $true }
            $inner = $inner.InnerException
        }
        return @{
            Status = 0; Body = ''; WwwAuthenticate = ''; Allow = ''
            ContentType = ''; SessionId = ''; TimedOut = $isTimeout
            Failure = $_.Exception.InnerException.GetType().Name
        }
    }

    $text = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()

    if ($script:Token -and $text -and $text.Contains($script:Token)) { $script:TokenEchoed = $true }
    if (-not $SendsAPath -and $text -and ($text -match $script:PathPattern)) { $script:PathLeak = $true }

    $contentType = ''
    if ($null -ne $response.Content -and $null -ne $response.Content.Headers.ContentType) {
        $contentType = $response.Content.Headers.ContentType.MediaType
    }

    return @{
        Status          = [int]$response.StatusCode
        Body            = $text
        WwwAuthenticate = (Get-HeaderValue $response 'WWW-Authenticate')
        Allow           = (Get-HeaderValue $response 'Allow')
        ContentType     = $contentType
        SessionId       = (Get-HeaderValue $response 'Mcp-Session-Id')
        TimedOut        = $false
        Failure         = ''
    }
}

<#
    Pulls the JSON-RPC envelope out of a response.

    A successful call arrives as Server-Sent Events; a transport-level refusal
    arrives as plain JSON. Both shapes are read here so a caller never has to
    know which one it is about to get.
#>
function Get-RpcEnvelope {
    param([string] $Body)
    if (-not $Body) { return $null }
    foreach ($line in ($Body -split "`n")) {
        $trimmed = $line.TrimEnd("`r")
        if ($trimmed.StartsWith('data:')) {
            $payload = $trimmed.Substring(5).Trim()
            if ($payload) {
                try { return ($payload | ConvertFrom-Json) } catch { return $null }
            }
        }
    }
    if ($Body.TrimStart().StartsWith('{')) {
        try { return ($Body | ConvertFrom-Json) } catch { return $null }
    }
    return $null
}

<#
    Builds a JSON-RPC message.

    -Notification omits the id, which is the only thing that distinguishes a
    notification from a request. Sending one with an id makes it a request, the
    server answers it as a request, and the 202 that proves the notification
    path works never arrives.
#>
function New-RpcBody {
    param([string] $Method, $Params, [int] $Id = 1, [switch] $Notification)
    $message = [ordered]@{ jsonrpc = '2.0' }
    if (-not $Notification) { $message['id'] = $Id }
    $message['method'] = $Method
    if ($null -ne $Params) { $message['params'] = $Params }
    return ($message | ConvertTo-Json -Depth 12 -Compress)
}

# ---------------------------------------------------------------------------
# Deep JSON comparison
# ---------------------------------------------------------------------------

<#
    Compares an expected JSON value against an actual one, collecting the paths
    that differ.

    A whole-document string comparison would be simpler and wrong: property
    order is not significant in JSON, and a reordering would report a difference
    that is not one.
#>
function Compare-JsonValue {
    param($Expected, $Actual, [string] $Path, [System.Collections.ArrayList] $Differences)

    $expectedNull = ($null -eq $Expected)
    $actualNull   = ($null -eq $Actual)
    if ($expectedNull -and $actualNull) { return }
    if ($expectedNull -or $actualNull) { [void]$Differences.Add($Path); return }

    $expectedIsList = ($Expected -is [System.Collections.IList]) -and ($Expected -isnot [string])
    $actualIsList   = ($Actual   -is [System.Collections.IList]) -and ($Actual   -isnot [string])
    if ($expectedIsList -ne $actualIsList) { [void]$Differences.Add($Path); return }

    if ($expectedIsList) {
        if ($Expected.Count -ne $Actual.Count) { [void]$Differences.Add("$Path.length"); return }
        for ($i = 0; $i -lt $Expected.Count; $i++) {
            Compare-JsonValue $Expected[$i] $Actual[$i] "$Path[$i]" $Differences
        }
        return
    }

    # ConvertFrom-Json renders a JSON object as PSCustomObject and nothing else
    # as one, so this is an exact test. `-is [psobject]` would not be: in
    # PowerShell it is true of strings and integers too.
    $expectedIsObject = ($Expected -is [System.Management.Automation.PSCustomObject])
    $actualIsObject   = ($Actual   -is [System.Management.Automation.PSCustomObject])
    if ($expectedIsObject -ne $actualIsObject) { [void]$Differences.Add($Path); return }

    if ($expectedIsObject) {
        $expectedNames = @($Expected.PSObject.Properties.Name)
        $actualNames   = @($Actual.PSObject.Properties.Name)
        foreach ($name in $expectedNames) {
            if ($actualNames -notcontains $name) { [void]$Differences.Add("$Path.$name (missing)"); continue }
            Compare-JsonValue $Expected.$name $Actual.$name "$Path.$name" $Differences
        }
        foreach ($name in $actualNames) {
            if ($expectedNames -notcontains $name) { [void]$Differences.Add("$Path.$name (unexpected)") }
        }
        return
    }

    if ("$Expected" -cne "$Actual") { [void]$Differences.Add($Path) }
}

# Every property name declared anywhere in a JSON Schema, however deeply nested.
function Get-SchemaPropertyNames {
    param($Schema)
    $names = New-Object System.Collections.ArrayList
    if ($null -eq $Schema -or $Schema -isnot [System.Management.Automation.PSCustomObject]) { return $names }
    foreach ($property in $Schema.PSObject.Properties) {
        if ($property.Name -eq 'properties' -and $null -ne $property.Value) {
            foreach ($declared in $property.Value.PSObject.Properties) {
                [void]$names.Add($declared.Name)
                foreach ($nested in (Get-SchemaPropertyNames $declared.Value)) { [void]$names.Add($nested) }
            }
            continue
        }
        if ($property.Value -is [System.Collections.IList]) {
            foreach ($item in $property.Value) {
                foreach ($nested in (Get-SchemaPropertyNames $item)) { [void]$names.Add($nested) }
            }
            continue
        }
        if ($property.Value -is [System.Management.Automation.PSCustomObject]) {
            foreach ($nested in (Get-SchemaPropertyNames $property.Value)) { [void]$names.Add($nested) }
        }
    }
    return $names
}

# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------

Write-Host ''
Write-Host 'MCP protocol validation - seo-automation' -ForegroundColor White
Write-Host "Endpoint: $Endpoint" -ForegroundColor DarkGray
Write-Host 'Read-only. No browser, no worker, no writes, no model.' -ForegroundColor DarkGray

if (-not $ManifestPath) { $ManifestPath = Join-Path $PSScriptRoot 'mcp-surface-manifest.json' }
if (-not (Test-Path -LiteralPath $ManifestPath)) {
    Write-Host 'FATAL: the expected surface manifest was not found beside this script.' -ForegroundColor Red
    exit 2
}
$manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json

# --- credential -------------------------------------------------------------

Write-Host ''
$secure = Read-Host -Prompt 'Bearer token (input is hidden and is never stored)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try   { $script:Token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }

if ([string]::IsNullOrWhiteSpace($script:Token)) {
    Write-Host 'FATAL: no token was entered.' -ForegroundColor Red
    exit 2
}
# A pasted value often carries the scheme. Take it off rather than send
# "Bearer Bearer <token>" and report a puzzling 401.
if ($script:Token -match '^\s*Bearer\s+') {
    $script:Token = ($script:Token -replace '^\s*Bearer\s+', '')
    Write-Host "  note: a leading 'Bearer ' prefix was removed from the entered value." -ForegroundColor DarkYellow
}
$script:Token = $script:Token.Trim()

try {
    Initialize-HttpClients

    # -----------------------------------------------------------------------
    Write-Section 'A. Transport and authentication'
    # -----------------------------------------------------------------------

    $listBody = New-RpcBody -Method 'tools/list' -Params @{} -Id 1

    $r = Invoke-McpRequest -Body $listBody -Auth None
    $envelope = Get-RpcEnvelope $r.Body
    $code = ''
    if ($null -ne $envelope -and $envelope.PSObject.Properties.Name -contains 'code') { $code = $envelope.code }
    Add-Check 'A' 'Unauthenticated request is refused with 401' ($r.Status -eq 401) "HTTP $($r.Status)"
    Add-Check 'A' 'Refusal names MISSING_CREDENTIAL' ($code -eq 'MISSING_CREDENTIAL') "code=$code"
    Add-Check 'A' 'Challenge is a bare Bearer realm' ($r.WwwAuthenticate -like 'Bearer*realm=*') 'WWW-Authenticate present'
    Add-Check 'A' 'Challenge advertises no authorization server' (-not ($r.WwwAuthenticate -like '*resource_metadata*')) 'no resource_metadata'

    $r = Invoke-McpRequest -Body $listBody -Auth Override -AuthOverride 'Basic dXNlcjpwYXNz'
    $envelope = Get-RpcEnvelope $r.Body
    $code = ''
    if ($null -ne $envelope -and $envelope.PSObject.Properties.Name -contains 'code') { $code = $envelope.code }
    Add-Check 'A' 'A non-Bearer scheme is refused as malformed' (($r.Status -eq 401) -and ($code -eq 'MALFORMED_CREDENTIAL')) "HTTP $($r.Status) code=$code"

    # A fabricated value of the right shape. The real token is never varied and
    # never sent anywhere it might be logged as wrong.
    $r = Invoke-McpRequest -Body $listBody -Auth Override -AuthOverride ('Bearer ' + ('z' * 43))
    $envelope = Get-RpcEnvelope $r.Body
    $code = ''
    if ($null -ne $envelope -and $envelope.PSObject.Properties.Name -contains 'code') { $code = $envelope.code }
    Add-Check 'A' 'A wrong token is refused with 401 INVALID_TOKEN' (($r.Status -eq 401) -and ($code -eq 'INVALID_TOKEN')) "HTTP $($r.Status) code=$code"

    $base = [System.Uri]$Endpoint
    $r = Invoke-McpRequest -Uri ("$Endpoint" + '?access_token=placeholder-not-the-real-token') -Body $listBody
    Add-Check 'A' 'A credential in the query string is refused with 400' ($r.Status -eq 400) "HTTP $($r.Status)"

    $r = Invoke-McpRequest -Body $listBody -Headers @{ Host = 'unexpected.example' }
    Add-Check 'A' 'An unrecognised Host header is refused with 400' ($r.Status -eq 400) "HTTP $($r.Status)"

    $r = Invoke-McpRequest -Method 'PUT' -Body $listBody
    Add-Check 'A' 'An unsupported HTTP method is refused with 405' ($r.Status -eq 405) "HTTP $($r.Status)"

    # The gap this script was written after finding: a stateless endpoint must
    # not hand out a standalone SSE stream that nothing can ever write to.
    $r = Invoke-McpRequest -Method 'GET' -Impatient
    $getHeldOpen = $r.TimedOut
    Add-Check 'A' 'GET does not hold a dead SSE stream open' (-not $getHeldOpen) `
        $(if ($getHeldOpen) { 'connection held open until timeout' } else { "HTTP $($r.Status)" })
    Add-Check 'A' 'GET is refused with 405 and Allow: POST' `
        ((-not $getHeldOpen) -and ($r.Status -eq 405) -and ($r.Allow -match 'POST')) "HTTP $($r.Status)"

    foreach ($wellKnown in @('/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server')) {
        $uri = "$($base.Scheme)://$($base.Authority)$wellKnown"
        $r = Invoke-McpRequest -Method 'GET' -Uri $uri -Auth None
        Add-Check 'A' "No OAuth discovery at $wellKnown" ($r.Status -eq 404) "HTTP $($r.Status)"
    }

    # -----------------------------------------------------------------------
    Write-Section 'B. MCP protocol'
    # -----------------------------------------------------------------------

    $initBody = New-RpcBody -Method 'initialize' -Id 1 -Params @{
        protocolVersion = $manifest.requestedProtocolVersion
        capabilities    = @{}
        clientInfo      = @{ name = 'mcp-protocol-validation'; version = '1.0.0' }
    }
    $r = Invoke-McpRequest -Body $initBody
    Add-Check 'B' 'initialize returns 200' ($r.Status -eq 200) "HTTP $($r.Status)"
    Add-Check 'B' 'initialize is framed as Server-Sent Events' ($r.ContentType -eq 'text/event-stream') "content-type=$($r.ContentType)"
    Add-Check 'B' 'No session id is issued (endpoint is stateless)' ([string]::IsNullOrEmpty($r.SessionId)) 'no Mcp-Session-Id'

    $envelope = Get-RpcEnvelope $r.Body
    $negotiated = ''
    $serverName = ''
    $serverVersion = ''
    $hasTools = $false
    if ($null -ne $envelope -and $envelope.PSObject.Properties.Name -contains 'result') {
        $negotiated    = $envelope.result.protocolVersion
        $serverName    = $envelope.result.serverInfo.name
        $serverVersion = $envelope.result.serverInfo.version
        $hasTools      = ($envelope.result.capabilities.PSObject.Properties.Name -contains 'tools')
    }
    Add-Check 'B' 'Negotiated protocol version is supported' ($manifest.supportedProtocolVersions -contains $negotiated) "version=$negotiated"
    Add-Check 'B' 'Server identifies itself as the expected application' ($serverName -eq $manifest.server.name) "name=$serverName"
    Add-Check 'B' 'Server reports the expected version' ($serverVersion -eq $manifest.server.version) "version=$serverVersion"
    Add-Check 'B' 'Server advertises the tools capability' $hasTools 'capabilities.tools'

    $r = Invoke-McpRequest -Body (New-RpcBody -Method 'notifications/initialized' -Params @{} -Notification) `
        -Headers @{ 'MCP-Protocol-Version' = $negotiated }
    Add-Check 'B' 'initialized notification is accepted with 202' ($r.Status -eq 202) "HTTP $($r.Status)"

    $r = Invoke-McpRequest -Body $listBody -Headers @{ 'MCP-Protocol-Version' = '1999-01-01' }
    Add-Check 'B' 'An unsupported protocol version is refused with 400' ($r.Status -eq 400) "HTTP $($r.Status)"

    $r = Invoke-McpRequest -Body $listBody -Headers @{ Accept = 'application/json' }
    Add-Check 'B' 'An Accept header without text/event-stream is refused with 406' ($r.Status -eq 406) "HTTP $($r.Status)"

    $r = Invoke-McpRequest -Body '{ not json'
    Add-Check 'B' 'A malformed body is refused with 400' ($r.Status -eq 400) "HTTP $($r.Status)"

    # -----------------------------------------------------------------------
    Write-Section 'C. Tool surface'
    # -----------------------------------------------------------------------

    $r = Invoke-McpRequest -Body $listBody -Headers @{ 'MCP-Protocol-Version' = $negotiated }
    Add-Check 'C' 'tools/list returns 200' ($r.Status -eq 200) "HTTP $($r.Status)"

    $envelope = Get-RpcEnvelope $r.Body
    $live = @()
    if ($null -ne $envelope -and $envelope.PSObject.Properties.Name -contains 'result') { $live = @($envelope.result.tools) }

    Add-Check 'C' "Exactly $($manifest.toolCount) tools are exposed" ($live.Count -eq $manifest.toolCount) "count=$($live.Count)"

    $expectedNames = @($manifest.tools | ForEach-Object { $_.name } | Sort-Object)
    $liveNames     = @($live | ForEach-Object { $_.name } | Sort-Object)
    Add-Check 'C' 'Tool names match the approved surface exactly' `
        ((($expectedNames -join ',') -eq ($liveNames -join ','))) `
        $(if (($expectedNames -join ',') -eq ($liveNames -join ',')) { 'identical' }
          else { "unexpected=$(@(Compare-Object $expectedNames $liveNames | Where-Object SideIndicator -eq '=>' | ForEach-Object InputObject) -join ' ') missing=$(@(Compare-Object $expectedNames $liveNames | Where-Object SideIndicator -eq '<=' | ForEach-Object InputObject) -join ' ')" })

    foreach ($expected in $manifest.tools) {
        $actual = $live | Where-Object { $_.name -eq $expected.name } | Select-Object -First 1
        if ($null -eq $actual) {
            Add-Check 'C' "$($expected.name): present" $false 'absent from tools/list'
            continue
        }

        Add-Check 'C' "$($expected.name): title" ($actual.title -ceq $expected.title) `
            $(if ($actual.title -ceq $expected.title) { 'exact' } else { 'differs from the approved title' })

        Add-Check 'C' "$($expected.name): description" ($actual.description -ceq $expected.description) `
            $(if ($actual.description -ceq $expected.description) { 'exact' } else { 'differs from the approved description' })

        $differences = New-Object System.Collections.ArrayList
        Compare-JsonValue $expected.inputSchema $actual.inputSchema 'inputSchema' $differences
        Add-Check 'C' "$($expected.name): input schema" ($differences.Count -eq 0) `
            $(if ($differences.Count -eq 0) { 'deep match' } else { "differs at: $(@($differences) -join ', ')" })

        $readOnly = $false
        $destructive = $true
        $openWorld = $true
        if ($actual.PSObject.Properties.Name -contains 'annotations' -and $null -ne $actual.annotations) {
            if ($actual.annotations.PSObject.Properties.Name -contains 'readOnlyHint')    { $readOnly = [bool]$actual.annotations.readOnlyHint }
            if ($actual.annotations.PSObject.Properties.Name -contains 'destructiveHint') { $destructive = [bool]$actual.annotations.destructiveHint }
            if ($actual.annotations.PSObject.Properties.Name -contains 'openWorldHint')   { $openWorld = [bool]$actual.annotations.openWorldHint }
        }
        $annotationsMatch = ($readOnly -eq [bool]$expected.readOnlyHint) -and
                            ($destructive -eq [bool]$expected.destructiveHint) -and
                            ($openWorld -eq [bool]$expected.openWorldHint)
        Add-Check 'C' "$($expected.name): annotations" $annotationsMatch `
            "readOnly=$readOnly destructive=$destructive openWorld=$openWorld"

        $schemaOk = ($actual.inputSchema.type -eq 'object') -and
                    ($actual.inputSchema.PSObject.Properties.Name -contains 'additionalProperties') -and
                    ([bool]$actual.inputSchema.additionalProperties -eq $false)
        Add-Check 'C' "$($expected.name): rejects unknown fields" $schemaOk 'additionalProperties=false'
    }

    # -----------------------------------------------------------------------
    Write-Section 'D. Absence of dangerous capability'
    # -----------------------------------------------------------------------

    $offending = New-Object System.Collections.ArrayList
    foreach ($tool in $live) {
        foreach ($fragment in $manifest.forbiddenToolNameSubstrings) {
            if ($tool.name.ToLowerInvariant().Contains($fragment)) { [void]$offending.Add("$($tool.name)~$fragment") }
        }
    }
    Add-Check 'D' 'No browser, shell, filesystem or admin tool is exposed' ($offending.Count -eq 0) `
        $(if ($offending.Count -eq 0) { "checked $($manifest.forbiddenToolNameSubstrings.Count) forbidden fragments against $($live.Count) tools" } else { "matched: $(@($offending) -join ' ') " })

    $prohibited = @($manifest.prohibitedInputFields | ForEach-Object { $_.ToLowerInvariant() })
    $leakedFields = New-Object System.Collections.ArrayList
    foreach ($tool in $live) {
        foreach ($name in (Get-SchemaPropertyNames $tool.inputSchema)) {
            if ($prohibited -contains $name.ToLowerInvariant()) { [void]$leakedFields.Add("$($tool.name).$name") }
        }
    }
    Add-Check 'D' 'No tool accepts a path, profile, model or configuration field' ($leakedFields.Count -eq 0) `
        $(if ($leakedFields.Count -eq 0) { "checked $($prohibited.Count) prohibited names" } else { "found: $(@($leakedFields) -join ' ')" })

    $liveReadOnly = @($live | Where-Object {
            ($_.PSObject.Properties.Name -contains 'annotations') -and
            ($null -ne $_.annotations) -and
            ($_.annotations.PSObject.Properties.Name -contains 'readOnlyHint') -and
            ([bool]$_.annotations.readOnlyHint)
        } | ForEach-Object { $_.name } | Sort-Object)
    $expectedReadOnly = @($manifest.readOnlyTools | Sort-Object)
    Add-Check 'D' 'The read-only tool set is exactly as approved' `
        ((($liveReadOnly -join ',') -eq ($expectedReadOnly -join ','))) "readOnly=$($liveReadOnly -join ' ')"

    # A tool that does not exist cannot be called. Asserted at call time, not
    # only in the listing, because the listing is not what dispatch consults.
    foreach ($absent in @('browser_navigate', 'run_shell_command', 'read_file', 'write_file')) {
        $r = Invoke-McpRequest -Headers @{ 'MCP-Protocol-Version' = $negotiated } `
            -Body (New-RpcBody -Method 'tools/call' -Id 40 -Params @{ name = $absent; arguments = @{} })
        $envelope = Get-RpcEnvelope $r.Body
        $refused = $false
        if ($null -ne $envelope) {
            if ($envelope.PSObject.Properties.Name -contains 'error') { $refused = $true }
            elseif (($envelope.PSObject.Properties.Name -contains 'result') -and
                    ($envelope.result.PSObject.Properties.Name -contains 'isError')) { $refused = [bool]$envelope.result.isError }
        }
        Add-Check 'D' "Calling $absent is refused" $refused "HTTP $($r.Status)"
    }

    # -----------------------------------------------------------------------
    Write-Section 'E. Read-only behaviour'
    # -----------------------------------------------------------------------

    # Only the two tools that take no identifier which must already exist, touch
    # no workbook, start no Python and return no file bytes.
    Add-Check 'E' 'Only genuinely read-only tools are invoked' `
        ((@($manifest.safeToCallTools) -join ',') -eq 'check_readiness,get_run_status') `
        "invoked: $(@($manifest.safeToCallTools) -join ' ')"

    $r = Invoke-McpRequest -Headers @{ 'MCP-Protocol-Version' = $negotiated } `
        -Body (New-RpcBody -Method 'tools/call' -Id 50 -Params @{ name = 'check_readiness'; arguments = @{} })
    $envelope = Get-RpcEnvelope $r.Body
    $payload = $null
    $isError = $true
    if ($null -ne $envelope -and $envelope.PSObject.Properties.Name -contains 'result') {
        $isError = ($envelope.result.PSObject.Properties.Name -contains 'isError') -and [bool]$envelope.result.isError
        try { $payload = $envelope.result.content[0].text | ConvertFrom-Json } catch { $payload = $null }
    }
    Add-Check 'E' 'check_readiness succeeds' ((-not $isError) -and ($null -ne $payload)) "HTTP $($r.Status)"
    $shape = ($null -ne $payload) -and
             ($payload.PSObject.Properties.Name -contains 'ready') -and
             ($payload.PSObject.Properties.Name -contains 'taskScope') -and
             ($payload.PSObject.Properties.Name -contains 'platforms') -and
             ($payload.PSObject.Properties.Name -contains 'activeJobs')
    Add-Check 'E' 'check_readiness returns the documented shape' $shape 'ready, taskScope, platforms, activeJobs'

    $r = Invoke-McpRequest -Headers @{ 'MCP-Protocol-Version' = $negotiated } `
        -Body (New-RpcBody -Method 'tools/call' -Id 51 -Params @{
            name = 'get_run_status'; arguments = @{ jobId = 'protocol-validation-job-does-not-exist' } })
    $envelope = Get-RpcEnvelope $r.Body
    $category = ''
    $refused = $false
    if ($null -ne $envelope -and $envelope.PSObject.Properties.Name -contains 'result') {
        $refused = ($envelope.result.PSObject.Properties.Name -contains 'isError') -and [bool]$envelope.result.isError
        try { $category = ($envelope.result.content[0].text | ConvertFrom-Json).category } catch { $category = '' }
    }
    Add-Check 'E' 'An unknown job is refused as NOT_FOUND' ($refused -and ($category -eq 'NOT_FOUND')) "category=$category"

    $r = Invoke-McpRequest -Headers @{ 'MCP-Protocol-Version' = $negotiated } `
        -Body (New-RpcBody -Method 'tools/call' -Id 52 -Params @{
            name = 'get_run_status'; arguments = @{ jobId = 'protocol-validation-job'; extraField = 'nope' } })
    $envelope = Get-RpcEnvelope $r.Body
    $text = ''
    if ($null -ne $envelope -and $envelope.PSObject.Properties.Name -contains 'result') {
        try { $text = $envelope.result.content[0].text } catch { $text = '' }
    }
    Add-Check 'E' 'An unknown argument is rejected, not ignored' ($text -match 'nrecognized key') 'strict schema enforced at dispatch'

    $r = Invoke-McpRequest -Headers @{ 'MCP-Protocol-Version' = $negotiated } -SendsAPath `
        -Body (New-RpcBody -Method 'tools/call' -Id 53 -Params @{
            name = 'get_run_status'; arguments = @{ jobId = '../../etc/passwd' } })
    $envelope = Get-RpcEnvelope $r.Body
    $text = ''
    if ($null -ne $envelope -and $envelope.PSObject.Properties.Name -contains 'result') {
        try { $text = $envelope.result.content[0].text } catch { $text = '' }
    }
    Add-Check 'E' 'A path cannot stand in for an identifier' ($text -match 'server-issued identifier') 'traversal refused'

    # -----------------------------------------------------------------------
    Write-Section 'F. Disclosure'
    # -----------------------------------------------------------------------

    Add-Check 'F' 'No response echoed the credential' (-not $script:TokenEchoed) 'every body checked'
    Add-Check 'F' 'No response carried a filesystem path' (-not $script:PathLeak) 'every body checked'
}
catch {
    Write-Host ''
    Write-Host "FATAL: the run could not be completed ($($_.Exception.GetType().Name))." -ForegroundColor Red
    Write-Host '       Check that the MCP server is listening on the endpoint above.' -ForegroundColor DarkGray
    $script:Token = $null
    exit 2
}
finally {
    # The plaintext credential lives no longer than the run.
    $script:Token = $null
    if ($null -ne $script:Client)      { $script:Client.Dispose() }
    if ($null -ne $script:ShortClient) { $script:ShortClient.Dispose() }
    [System.GC]::Collect()
}

# ---------------------------------------------------------------------------
# Report
# ---------------------------------------------------------------------------

Write-Section 'Result'

foreach ($check in $script:Checks) {
    if ($check.Passed) {
        Write-Host ('  PASS  ' + $check.Name) -ForegroundColor Green
    }
    else {
        Write-Host ('  FAIL  ' + $check.Name) -ForegroundColor Red
        if ($check.Detail) { Write-Host ('        ' + $check.Detail) -ForegroundColor DarkYellow }
    }
}

$passed = @($script:Checks | Where-Object { $_.Passed }).Count
$failed = @($script:Checks | Where-Object { -not $_.Passed }).Count

Write-Host ''
if ($failed -eq 0) {
    Write-Host "PASS  $passed checks, 0 failures." -ForegroundColor Green
    Write-Host 'The MCP protocol surface is correct and contains no dangerous capability.' -ForegroundColor DarkGray
}
else {
    Write-Host "FAIL  $passed passed, $failed failed." -ForegroundColor Red
}
Write-Host 'Model-driven invocation is NOT covered by this run: it validates the' -ForegroundColor DarkGray
Write-Host 'protocol surface only, with no Claude client involved.' -ForegroundColor DarkGray

if ($ReportPath) {
    $report = [ordered]@{
        validatedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
        endpoint       = $Endpoint
        toolsExpected  = $manifest.toolCount
        passed         = $passed
        failed         = $failed
        outcome        = $(if ($failed -eq 0) { 'PASS' } else { 'FAIL' })
        checks         = @($script:Checks | ForEach-Object {
                [ordered]@{ group = $_.Group; name = $_.Name; outcome = $(if ($_.Passed) { 'PASS' } else { 'FAIL' }); detail = $_.Detail }
            })
    }
    $report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $ReportPath -Encoding utf8
    Write-Host ''
    Write-Host 'Sanitized report written. It contains check outcomes and status codes only.' -ForegroundColor DarkGray
}

if ($failed -eq 0) { exit 0 } else { exit 1 }
