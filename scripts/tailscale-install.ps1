<#
.SYNOPSIS
    Production AIO — Tailscale venue bootstrap (Windows).

.DESCRIPTION
    Windows counterpart to scripts/tailscale-install.sh. Installs Tailscale on a
    venue-side box (Beelink SER8 / mini-PC) and joins it to the PAIO tailnet
    tagged 'tag:paio-venue', so a remote operator tagged 'tag:paio-operator' can
    reach the audio console through the tailnet for the vendor-app workflows
    (X32-Edit, TF Editor, CL/QL Editor, SQ4You, Qu-Pad).

    The ACL — not this script — is what restricts the operator to
    console-IP:port. This box only ever *is* reached; it does not route out.

    Idempotent: safe to re-run.

.PARAMETER TailnetHostname
    Tailnet machine name. Defaults to this box's Windows computer name.

.PARAMETER AdvertiseRoutes
    Opt-in. Comma-separated CIDRs to advertise, for when the console is NOT on
    the same subnet as this box. Must be approved in the admin console after.

.PARAMETER Tags
    Override tags. Default: tag:paio-venue

.PARAMETER DryRun
    Print what would run; change nothing.

.EXAMPLE
    $env:TAILSCALE_AUTHKEY = "tskey-auth-..."
    powershell -ExecutionPolicy Bypass -File scripts\tailscale-install.ps1

.EXAMPLE
    $env:TAILSCALE_AUTHKEY = "tskey-auth-..."
    powershell -ExecutionPolicy Bypass -File scripts\tailscale-install.ps1 `
        -TailnetHostname firstbaptist-booth -AdvertiseRoutes 192.168.10.0/24

.NOTES
    Run from an ELEVATED PowerShell. The auth key is read from the
    TAILSCALE_AUTHKEY environment variable and is never written to the log.
#>

[CmdletBinding()]
param(
    [string] $TailnetHostname = "",
    [string] $AdvertiseRoutes = "",
    [string] $Tags            = "tag:paio-venue",
    [switch] $DryRun
)

# Native commands (tailscale.exe, msiexec) are checked explicitly via
# $LASTEXITCODE / .ExitCode below. Leaving ErrorActionPreference on 'Stop' would
# make PowerShell 7.4+ throw on any stderr line or non-zero exit from them,
# which would bypass the specific, actionable error messages here. Cmdlets that
# genuinely must abort carry an explicit -ErrorAction Stop.
$ErrorActionPreference = 'Continue'
$PSNativeCommandUseErrorActionPreference = $false

$PaioDir = Join-Path $env:USERPROFILE '.productionaio'
$LogFile = Join-Path $PaioDir 'tailscale-install.log'
$MsiUrl  = 'https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi'

function Write-Log {
    param([string] $Message)
    $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    Add-Content -Path $LogFile -Value "[$stamp] $Message" -ErrorAction SilentlyContinue
}

function Say {
    param([string] $Message)
    Write-Host $Message
    Write-Log $Message
}

function Step {
    param([string] $Message)
    Write-Host ""
    Write-Host "==> $Message"
    Write-Log "STEP: $Message"
}

function Warn {
    param([string] $Message)
    Write-Warning $Message
    Write-Log "WARN: $Message"
}

function Die {
    param([string] $Message)
    if ($script:KeyFile) { Remove-Item $script:KeyFile -Force -ErrorAction SilentlyContinue }
    Write-Log "FATAL: $Message"
    Write-Host ""
    Write-Host "ERROR: $Message" -ForegroundColor Red
    Write-Host "Install log: $LogFile"
    exit 1
}

function Test-Administrator {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($id)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-TailscaleExe {
    # Prefer PATH, then the two standard install locations.
    $cmd = Get-Command tailscale.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    foreach ($p in @(
        "$env:ProgramFiles\Tailscale\tailscale.exe",
        "${env:ProgramFiles(x86)}\Tailscale\tailscale.exe"
    )) {
        if (Test-Path $p) { return $p }
    }
    return $null
}

# Strip anything key-shaped before it reaches the log or the console.
function Remove-Secrets {
    param([string] $Text)
    if (-not $Text) { return $Text }
    return [regex]::Replace($Text, 'tskey-[A-Za-z0-9_-]+', 'tskey-***REDACTED***')
}

# ---------------------------------------------------------------------------
# Preflight
# ---------------------------------------------------------------------------

New-Item -ItemType Directory -Path $PaioDir -Force | Out-Null
if (-not (Test-Path $LogFile)) { New-Item -ItemType File -Path $LogFile -Force | Out-Null }

Write-Log "=============================================================="
Write-Log "Production AIO Tailscale venue install starting (Windows)"
Write-Log "User: $env:USERNAME  Host: $env:COMPUTERNAME"

Write-Host "Production AIO - Tailscale venue bootstrap (Windows)"
Write-Host "===================================================="
if ($DryRun) { Write-Host "(dry run - nothing will be changed)" }

Step "Preflight"

if (-not (Test-Administrator)) {
    Die "This script must run from an ELEVATED PowerShell (Run as Administrator). Installing Tailscale and starting its service both require it."
}

$AuthKey = $env:TAILSCALE_AUTHKEY
if ([string]::IsNullOrWhiteSpace($AuthKey)) {
    Write-Host ""
    Write-Host "ERROR: TAILSCALE_AUTHKEY is not set." -ForegroundColor Red
    Write-Host ""
    Write-Host "Generate a pre-authorized, ephemeral key tagged tag:paio-venue in the PAIO"
    Write-Host "Tailscale admin console (Settings -> Keys -> Generate auth key), then:"
    Write-Host ""
    Write-Host '    $env:TAILSCALE_AUTHKEY = "tskey-auth-..."'
    Write-Host '    powershell -ExecutionPolicy Bypass -File scripts\tailscale-install.ps1'
    Write-Host ""
    Write-Host "See docs/install/tailscale-runbook.md, Step 1."
    Write-Log "FATAL: TAILSCALE_AUTHKEY unset"
    exit 1
}
if (-not $AuthKey.StartsWith('tskey-')) {
    Warn "TAILSCALE_AUTHKEY does not start with 'tskey-'. If authentication fails below, check that the whole key was copied."
}
Say "  Host: $env:COMPUTERNAME   tags: $Tags"

Step "Checking internet reachability"
try {
    Invoke-WebRequest -Uri 'https://tailscale.com/' -UseBasicParsing -TimeoutSec 15 -Method Head -ErrorAction Stop | Out-Null
    Say "  Internet OK (reached tailscale.com)."
} catch {
    Die "Cannot reach tailscale.com. The venue box needs outbound internet (HTTPS 443, plus UDP 41641 for direct connections) before Tailscale can be installed or can join the tailnet."
}

# ---------------------------------------------------------------------------
# Install
# ---------------------------------------------------------------------------

Step "Installing Tailscale"

$ts = Get-TailscaleExe
if ($ts) {
    Say "  Tailscale already installed at $ts. Skipping install."
} elseif ($DryRun) {
    Write-Host "  [dry-run] download $MsiUrl and run msiexec /i ... /quiet"
    $ts = 'tailscale.exe'
} else {
    $msi = Join-Path $env:TEMP 'tailscale-setup-paio.msi'
    Say "  Downloading the official Tailscale MSI."
    try {
        Invoke-WebRequest -Uri $MsiUrl -OutFile $msi -UseBasicParsing -TimeoutSec 300 -ErrorAction Stop
    } catch {
        Die "Failed to download the Tailscale MSI from $MsiUrl - $($_.Exception.Message)"
    }

    Say "  Running the installer (silent)."
    $proc = Start-Process -FilePath 'msiexec.exe' `
        -ArgumentList @('/i', "`"$msi`"", '/quiet', '/norestart') `
        -Wait -PassThru -ErrorAction Stop
    if ($proc.ExitCode -ne 0) {
        Die "msiexec returned exit code $($proc.ExitCode). See $LogFile and the Windows event log."
    }
    Remove-Item $msi -Force -ErrorAction SilentlyContinue

    $ts = Get-TailscaleExe
    if (-not $ts) { Die "Installer reported success but tailscale.exe was not found." }
    Say "  Installed: $ts"
}

Step "Ensuring the Tailscale service is running"
if ($DryRun) {
    Write-Host "  [dry-run] Set-Service Tailscale -StartupType Automatic; Start-Service Tailscale"
} else {
    $svc = Get-Service -Name 'Tailscale' -ErrorAction SilentlyContinue
    if (-not $svc) {
        Warn "The 'Tailscale' service was not found. 'tailscale up' below will report the real error if the daemon is truly absent."
    } else {
        # Both calls are no-ops when already in the desired state.
        Set-Service -Name 'Tailscale' -StartupType Automatic -ErrorAction SilentlyContinue
        if ($svc.Status -ne 'Running') { Start-Service -Name 'Tailscale' -ErrorAction Stop }
        Say "  Tailscale service running and set to start automatically."
    }
    # Let the service open its socket before we talk to it.
    for ($i = 0; $i -lt 10; $i++) {
        & $ts status --json 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) { break }
        Start-Sleep -Seconds 1
    }
}

# ---------------------------------------------------------------------------
# Join the tailnet
# ---------------------------------------------------------------------------

Step "Joining the PAIO tailnet"

# Hand the key to tailscale via a private file rather than on the command line,
# so it never shows up in the process list / Task Manager command column.
$KeyFile = $null
if (-not $DryRun) {
    $KeyFile = Join-Path $PaioDir (".authkey-" + [guid]::NewGuid().ToString("N"))
    Set-Content -Path $KeyFile -Value $AuthKey -NoNewline -Encoding ascii
    # Owner-only: break inheritance, then grant just this user and SYSTEM.
    try {
        $acl = Get-Acl $KeyFile
        $acl.SetAccessRuleProtection($true, $false)
        $acl.Access | ForEach-Object { $acl.RemoveAccessRule($_) | Out-Null }
        foreach ($who in @("$env:USERDOMAIN\$env:USERNAME", 'NT AUTHORITY\SYSTEM')) {
            $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule(
                $who, 'FullControl', 'Allow'))) | Out-Null
        }
        Set-Acl -Path $KeyFile -AclObject $acl
    } catch {
        Warn "Could not tighten permissions on the temporary key file; it is deleted immediately after use."
    }
}

$upArgs = @(
    'up',
    "--auth-key=file:$KeyFile",
    "--advertise-tags=$Tags",
    '--accept-routes=false',
    '--advertise-exit-node=false',
    '--unattended',          # keep the tunnel up with no user logged in
    '--reset'
)
if ($TailnetHostname) { $upArgs += "--hostname=$TailnetHostname" }
if ($AdvertiseRoutes) {
    $upArgs += "--advertise-routes=$AdvertiseRoutes"
    Say "  Advertising subnet route(s): $AdvertiseRoutes"
    Say "  NOTE: subnet routes must be APPROVED in the Tailscale admin console"
    Say "        (Machines -> this machine -> Edit route settings) before the"
    Say "        operator can reach anything through them."
}

$printable = "tailscale up --auth-key=file:*** --advertise-tags=$Tags --accept-routes=false --advertise-exit-node=false --unattended --reset"
if ($TailnetHostname) { $printable += " --hostname=$TailnetHostname" }
if ($AdvertiseRoutes) { $printable += " --advertise-routes=$AdvertiseRoutes" }
Write-Host "  $printable"
Write-Log "RUN: $printable"

if ($DryRun) {
    Write-Host "  [dry-run] not executing"
} else {
    $upOut = (& $ts @upArgs 2>&1 | Out-String)
    $upRc  = $LASTEXITCODE
    if ($KeyFile) { Remove-Item $KeyFile -Force -ErrorAction SilentlyContinue }
    $upOut = Remove-Secrets $upOut
    if ($upOut.Trim()) { Write-Log "tailscale up output: $($upOut.Trim())" }

    if ($upRc -ne 0) {
        Write-Host $upOut
        if ($upOut -match 'key is invalid|invalid key|expired|not found') {
            Die "The auth key was rejected. Keys are single-use unless marked reusable, and expire (90 days max). Generate a fresh pre-authorized key tagged $Tags and re-run. See runbook Step 1 / Troubleshooting."
        } elseif ($upOut -match 'tag') {
            Die "Tag assignment was rejected. The auth key itself must be created with tag $Tags, and that tag must have a tagOwner in the ACL. See docs/install/tailscale-acl-template.hujson."
        } else {
            Die "'tailscale up' failed (exit $upRc). See $LogFile."
        }
    }
    Say "  Joined."
}

# ---------------------------------------------------------------------------
# Verify + report
# ---------------------------------------------------------------------------

Step "Verifying"

if ($DryRun) {
    Write-Host "  [dry-run] tailscale status"
    Write-Host ""
    Write-Host "Done (dry run)."
    exit 0
}

$statusOut = (& $ts status 2>&1 | Out-String)
Write-Host $statusOut
Write-Log "tailscale status:"
Write-Log $statusOut

$ip4 = (& $ts ip -4 2>$null | Select-Object -First 1)
$ip6 = (& $ts ip -6 2>$null | Select-Object -First 1)

$dnsName = 'unknown'
$tagList = ''
try {
    # ConvertFrom-Json gives us the Self record directly; no text slicing needed.
    $json = (& $ts status --json 2>$null | Out-String) | ConvertFrom-Json
    if ($json.Self.DNSName) { $dnsName = $json.Self.DNSName.TrimEnd('.') }
    if ($json.Self.Tags)    { $tagList = ($json.Self.Tags -join ',') }
} catch {
    Warn "Could not parse 'tailscale status --json'; the IP above is still authoritative."
}

if (-not $ip4) {
    Die "No Tailscale IPv4 address assigned. The machine did not fully come up - check the status output above and $LogFile."
}
if (-not $tagList) {
    Warn "This machine reports NO tags. The auth key must be created with '$Tags' applied, otherwise the operator ACL will not match it. Re-issue a tagged key and re-run, or set the tag on the machine in the admin console."
    $tagList = "(none - see warning above; expected $Tags)"
}

$routes = if ($AdvertiseRoutes) { $AdvertiseRoutes } else { 'none' }

Write-Host ""
Write-Host "========================================================================"
Write-Host "  RECORD THIS IN THE CUSTOMER RECORD"
Write-Host "========================================================================"
Write-Host "  Machine name (tailnet) : $dnsName"
Write-Host "  Tailscale IPv4         : $ip4"
Write-Host "  Tailscale IPv6         : $(if ($ip6) { $ip6 } else { 'n/a' })"
Write-Host "  Tags                   : $tagList"
Write-Host "  Local hostname         : $env:COMPUTERNAME"
Write-Host "  Advertised routes      : $routes"
Write-Host "  Install log            : $LogFile"
Write-Host "========================================================================"
Write-Host ""
Write-Host "NEXT (runbook Steps 4-5):"
Write-Host "  1. Find the console IP on the venue LAN:   ping <console-ip>"
Write-Host "  2. Add the ACL rule in the Tailscale admin console so tag:paio-operator"
Write-Host "     can reach ${ip4}:<console-port> and nothing else."
Write-Host "     Template: docs/install/tailscale-acl-template.hujson"
Write-Host ""

Write-Log "Reported: ip4=$ip4 dns=$dnsName tags=$tagList"
Write-Log "Install completed successfully."
Write-Host "Done."
