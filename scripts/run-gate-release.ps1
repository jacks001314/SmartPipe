<#
.SYNOPSIS
  Release gate: run one gate session and fail the build when the contract regressed.

.DESCRIPTION
  The scheduler owns source and artifacts; this script only submits a gate spec
  plus a baseline manifest, waits for the real machine, and maps the verdict to
  an exit code (0 = PASS, 1 = anything else). Wire it into the Syntropy build
  pipeline after artifacts are uploaded; a non-zero exit blocks the release.

  -Promote copies the manifest the build actually produced (gate.json
  current_methods) into the next baseline file, so every green build advances
  the baseline without a second product run.

.EXAMPLE
  .\scripts\run-gate-release.ps1 -SpecFile .dev\w13-gate-spec.json -BaselineFile .dev\gate-baseline.json
#>
param(
  [Parameter(Mandatory = $true)][string]$SpecFile,
  [Parameter(Mandatory = $true)][string]$BaselineFile,
  [string]$CurrentFile = '',
  [string]$Api = 'http://192.168.197.109:8092',
  [string]$Token = $env:SMARTPIPE_ADMIN_TOKEN,
  [int]$TimeoutMinutes = 30,
  [switch]$Promote,
  [string]$OutFile = ''
)
$ErrorActionPreference = 'Stop'
if (-not $Token) { throw 'admin token required: pass -Token or set SMARTPIPE_ADMIN_TOKEN' }
$headers = @{ Authorization = "Bearer $Token" }

function Get-Sha256Hex([byte[]]$bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { return ([System.BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '').ToLowerInvariant() }
  finally { $sha.Dispose() }
}

function Put-SessionInput([string]$SessionID, [string]$Name, [string]$Path) {
  $bytes = [System.IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $Path))
  $sha = Get-Sha256Hex $bytes
  $uri = "$Api/admin/test-sessions/$SessionID/inputs/$Name" + "?kind=file&sha256=$sha"
  Invoke-RestMethod -Method Put -Uri $uri -Headers $headers -ContentType 'application/json' -Body $bytes | Out-Null
  return @{ sha256 = $sha; bytes = $bytes.Length }
}

$spec = Get-Content -LiteralPath $SpecFile -Raw -Encoding UTF8 | ConvertFrom-Json
$baselineBytes = [System.IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $BaselineFile))
$baselineSha = Get-Sha256Hex $baselineBytes
$gate = $spec.engine.gate
if (-not $gate) { throw 'spec.engine.gate is required' }
$baselineName = if ($gate.baseline.input) { $gate.baseline.input } else { 'baseline' }

$entry = @($spec.engine.inputs | Where-Object { $_.name -eq $baselineName })
if (-not $entry) { throw "spec.engine.inputs has no '$baselineName' entry" }
$entry[0].sha256 = $baselineSha
$entry[0].bytes = $baselineBytes.Length
if (-not $entry[0].target) { $entry[0].target = 'baseline.json' }

if ($CurrentFile) {
  $currentBytes = [System.IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $CurrentFile))
  $currentName = if ($gate.current -and $gate.current.input) { $gate.current.input } else { 'current' }
  $currentEntry = @($spec.engine.inputs | Where-Object { $_.name -eq $currentName })
  if (-not $currentEntry) { throw "spec.engine.inputs has no '$currentName' entry" }
  $currentEntry[0].sha256 = Get-Sha256Hex $currentBytes
  $currentEntry[0].bytes = $currentBytes.Length
  if (-not $currentEntry[0].target) { $currentEntry[0].target = 'current.json' }
}

$body = $spec | ConvertTo-Json -Depth 12 -Compress
$created = (Invoke-RestMethod -Method Post -Uri "$Api/admin/test-sessions" -Headers $headers -ContentType 'application/json' -Body $body).data
$sessionID = $created.session.id
Write-Output "gate session: $sessionID"

Put-SessionInput $sessionID $baselineName $BaselineFile | Out-Null
if ($CurrentFile) {
  $currentName = if ($gate.current -and $gate.current.input) { $gate.current.input } else { 'current' }
  Put-SessionInput $sessionID $currentName $CurrentFile | Out-Null
}

$deadline = (Get-Date).AddMinutes($TimeoutMinutes)
$terminal = @('PASS', 'FAIL', 'BLOCKED', 'CANCELLED')
$detail = $null
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 5
  $detail = (Invoke-RestMethod -Uri "$Api/admin/test-sessions/$sessionID" -Headers $headers).data
  $summary = if ($null -ne $detail.summary) { $detail.summary } else { '' }
  Write-Output ("[{0:HH:mm:ss}] {1} {2}" -f (Get-Date), $detail.status, $summary)
  if ($terminal -contains $detail.status) { break }
}
if (-not $detail -or $terminal -notcontains $detail.status) {
  Write-Error "gate session $sessionID did not finish within $TimeoutMinutes minutes"
  exit 1
}
Write-Output ("RESULT {0}/{1} {2}" -f $detail.status, $detail.verdict, $detail.summary)

if ($Promote -and $detail.status -eq 'PASS') {
  $evidence = (Invoke-RestMethod -Uri "$Api/admin/test-sessions/$sessionID/evidence" -Headers $headers).data
  $target = if ($OutFile) { $OutFile } else { [System.IO.Path]::ChangeExtension((Resolve-Path -LiteralPath $BaselineFile), '.next.json') }
  $promoted = $false
  foreach ($item in $evidence) {
    if ($item.mime_type -notlike 'application/json*') { continue }
    try {
      $doc = Invoke-RestMethod -Uri "$Api/admin/test-sessions/$sessionID/evidence/$($item.sha256)" -Headers $headers
    } catch { continue }
    if (-not $doc.current_methods) { continue }
    $manifest = [ordered]@{ methods = @($doc.current_methods) }
    $json = $manifest | ConvertTo-Json -Depth 6
    [System.IO.File]::WriteAllText($target, $json, (New-Object System.Text.UTF8Encoding($false)))
    Write-Output "promoted baseline: $target ($($doc.current_methods.Count) methods)"
    $promoted = $true
    break
  }
  if (-not $promoted) { Write-Warning 'no gate.json with current_methods was found; baseline not promoted' }
}

if ($detail.status -ne 'PASS') {
  $detail.findings | ForEach-Object { Write-Output ("finding {0} {1} {2}" -f $_.id, $_.severity, $_.title) }
  exit 1
}
exit 0
